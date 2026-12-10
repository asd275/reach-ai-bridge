# -*- coding: utf-8 -*-
"""部署探针 —— 在一台新机器上跑起来，把环境自检与运行状态通过 HTTP 暴露出来。

存在意义：验证"别人拿到这个仓库能不能用"，最麻烦的不是代码，是环境。
新机器上装完依赖、跑起服务，往往只能靠人截图描述；有了这个探针，另一台机器
可以随时拉它的自检结果、跑固定冒烟任务、读日志，不用来回问。

只用标准库，零依赖。克隆完仓库就能跑：

    python tools/deploy_probe.py --port 8899

启动后会打印一个访问密钥。除了首页，所有接口都要带 ?k=<key>：

    GET  /                 说明（无需密钥）
    GET  /status?k=        主机名、平台、启动时长
    GET  /env?k=           环境自检：Python、依赖、Chromium、配置、关键文件、git
    GET  /port?k=          本机若干端口是否在监听（判断服务有没有起来）
    GET  /jobs?k=          可用冒烟任务列表
    GET  /run?job=xxx&k=   执行一个冒烟任务（白名单，见 JOBS）
    GET  /log?name=xxx&k=  读 _probe_logs 下某个日志的尾部
    GET  /sh?cmd=...&k=    执行任意命令 —— 仅当启动时加了 --allow-cmd

要让局域网外也能访问，加隧道：

    --tunnel quick                  Cloudflare 快速隧道，免账号，打印 trycloudflare.com 地址
    --tunnel named --hostname h    用 CF_TUNNEL_TOKEN 环境变量起命名隧道
    --tunnel none                  只监听本机/局域网

--allow-cmd 会把"能执行任意命令"的口子开到公网上。除非你确定这个 URL 只有自己知道，
否则不要开；默认关闭，白名单任务足够定位绝大多数部署问题。
"""
import argparse
import json
import os
import platform
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

VERSION = "1.0"
PROBE_FILE = os.path.abspath(__file__)
TOOLS_DIR = os.path.dirname(PROBE_FILE)
REPO = os.path.dirname(TOOLS_DIR)
SITE = os.path.join(REPO, "course-site")
LOG_DIR = os.path.join(REPO, "_probe_logs")

KEY = secrets.token_urlsafe(12)
START_TS = time.time()
ALLOW_CMD = False
PUBLIC_URL = None


# ---------- 小工具 ----------
def _safe_console():
    """Windows 控制台默认 GBK，打印中文和 emoji 容易炸。"""
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


def sh(cmd, timeout=120, cwd=None, env=None):
    """跑一条命令，返回 (code, stdout, stderr)，永不抛异常。"""
    try:
        p = subprocess.run(cmd, shell=True, cwd=cwd or REPO,
                           capture_output=True, timeout=timeout,
                           env=env or os.environ.copy())
        out = (p.stdout or b"").decode("utf-8", "replace")
        err = (p.stderr or b"").decode("utf-8", "replace")
        return p.returncode, out, err
    except subprocess.TimeoutExpired:
        return -1, "", "超时 %ss" % timeout
    except Exception as e:
        return -1, "", "%s: %s" % (type(e).__name__, e)


def py():
    return sys.executable


def rel(p):
    try:
        return os.path.relpath(p, REPO)
    except Exception:
        return p


# ---------- 自检 ----------
def _pkg(mod, dist=None):
    from importlib import metadata, util
    try:
        ok = util.find_spec(mod) is not None
    except Exception:
        ok = False
    ver = None
    if ok:
        try:
            ver = metadata.version(dist or mod)
        except Exception:
            ver = "未知"
    return {"ok": ok, "version": ver}


def _git_head():
    try:
        head = open(os.path.join(REPO, ".git", "HEAD"), encoding="utf-8").read().strip()
        if head.startswith("ref:"):
            ref = head.split(":", 1)[1].strip()
            return open(os.path.join(REPO, ".git", ref), encoding="utf-8").read().strip()[:12]
        return head[:12]
    except Exception:
        return None


def _chromium_dirs():
    """Playwright 内核装在用户缓存里，不在 venv。找找有没有。"""
    home = os.path.expanduser("~")
    bases = [
        os.path.join(home, "AppData", "Local", "ms-playwright"),
        os.path.join(home, ".cache", "ms-playwright"),
        os.path.join(home, "Library", "Caches", "ms-playwright"),
    ]
    found = {}
    for b in bases:
        if os.path.isdir(b):
            try:
                found[b] = sorted(os.listdir(b))
            except Exception:
                found[b] = ["(无法读取)"]
    return {
        "dirs": found,
        "chrome_path_env": os.environ.get("CHROME_PATH") or None,
        "verdict": "有内核目录" if any(any("chromium" in x for x in v) for v in found.values())
                   else "没找到 chromium，需要 playwright install chromium",
    }


def _config_state():
    """只看结构不读密钥，避免把凭据泄露到公网。"""
    out = {}
    for fn in ("config.json", "tts_config.json", "cos_config.json"):
        p = os.path.join(SITE, fn)
        if not os.path.exists(p):
            out[fn] = {"exists": False}
            continue
        try:
            d = json.load(open(p, encoding="utf-8"))
        except Exception as e:
            out[fn] = {"exists": True, "parsed": False, "error": str(e)[:80]}
            continue
        keys = list(d.keys())[:12]
        item = {"exists": True, "parsed": True, "top_keys": keys}
        if fn == "config.json":
            provs = d.get("providers") or {}
            item["active_provider"] = d.get("active_provider")
            item["providers"] = {
                k: {"has_key": bool((v.get("api_key") or "").strip()),
                    "model": v.get("model"), "base_url": v.get("base_url")}
                for k, v in provs.items() if isinstance(v, dict)
            }
            if not provs:
                item["has_key"] = bool((d.get("api_key") or "").strip())
        out[fn] = item
    return out


def _key_files():
    checks = {
        "course-site/workflow.py": os.path.join(SITE, "workflow.py"),
        "course-site/slide_emit.py": os.path.join(SITE, "slide_emit.py"),
        "course-site/server.py": os.path.join(SITE, "server.py"),
        "course-site/template.html": os.path.join(SITE, "template.html"),
        "course-site/validate_course.py": os.path.join(SITE, "validate_course.py"),
        "tools/deck-style.js": os.path.join(TOOLS_DIR, "deck-style.js"),
        "tools/preview.js": os.path.join(TOOLS_DIR, "preview.js"),
        "styles/free-canvas/figures.js": os.path.join(REPO, "styles", "free-canvas", "figures.js"),
        "styles/free-canvas/tokens.json": os.path.join(REPO, "styles", "free-canvas", "tokens.json"),
        "requirements.txt": os.path.join(REPO, "requirements.txt"),
    }
    return {k: {"exists": os.path.exists(v),
                "size": (os.path.getsize(v) if os.path.exists(v) else 0)} for k, v in checks.items()}


def _examples():
    d = os.path.join(REPO, "examples")
    if not os.path.isdir(d):
        return {"dir": False, "html": []}
    hits = []
    for root, _, files in os.walk(d):
        for f in files:
            if f.endswith(".html"):
                hits.append(rel(os.path.join(root, f)))
    return {"dir": True, "html": sorted(hits)}


def _venv_state():
    cands = [os.path.join(REPO, ".venv"), os.path.join(SITE, ".venv")]
    out = {"running_python": py(), "running_in_venv": sys.prefix != sys.base_prefix, "found": []}
    for c in cands:
        exe = os.path.join(c, "Scripts", "python.exe") if os.name == "nt" else os.path.join(c, "bin", "python")
        out["found"].append({"path": rel(c), "exists": os.path.isdir(c), "python": os.path.exists(exe)})
    return out


def _port_open(port, host="127.0.0.1", t=0.7):
    try:
        with socket.socket() as s:
            s.settimeout(t)
            return s.connect_ex((host, port)) == 0
    except Exception:
        return False


def _lan_ips():
    """列出本机可能被局域网访问的 IPv4。连一个外部地址取出口 IP 是最省事的办法，
    不发包、不依赖外网可达。"""
    ips = []
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(0.5)
        try:
            s.connect(("8.8.8.8", 80))
            ips.append(s.getsockname()[0])
        finally:
            s.close()
    except Exception:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip not in ips and not ip.startswith("127."):
                ips.append(ip)
    except Exception:
        pass
    return ips


def env_report():
    return {
        "probe_version": VERSION,
        "when": time.strftime("%Y-%m-%d %H:%M:%S"),
        "host": {
            "hostname": socket.gethostname(),
            "platform": platform.platform(),
            "system": platform.system(),
            "release": platform.release(),
            "machine": platform.machine(),
        },
        "python": {
            "version": platform.python_version(),
            "executable": py(),
            "in_venv": sys.prefix != sys.base_prefix,
        },
        "repo": {
            "root": REPO,
            "root_exists": os.path.isdir(REPO),
            "site_exists": os.path.isdir(SITE),
            "git_head": _git_head(),
            "venv": _venv_state(),
        },
        "deps": {
            "fastapi": _pkg("fastapi"),
            "uvicorn": _pkg("uvicorn"),
            "playwright": _pkg("playwright"),
            "pypdf": _pkg("pypdf"),
            "requests": _pkg("requests"),
            "cos": _pkg("qcloud_cos", "cos-python-sdk-v5"),
        },
        "browser": _chromium_dirs(),
        "config": _config_state(),
        "key_files": _key_files(),
        "examples": _examples(),
        "ports": {str(p): _port_open(p) for p in (8000, 8123, 8899, 5173)},
        "tooling": {
            "node": shutil.which("node"),
            "cloudflared": shutil.which("cloudflared"),
            "ffmpeg": shutil.which("ffmpeg"),
        },
    }


# ---------- 冒烟任务（白名单） ----------
def job_smoke_slide():
    """用仓库自带示例课件跑一次 slide 导出，不花钱、不用密钥。"""
    ex = _examples()["html"]
    pick = next((x for x in ex if "english" in x), None) or (ex[0] if ex else None)
    if not pick:
        return {"ok": False, "reason": "examples 里没有 html，仓库不完整？"}
    out = os.path.join(LOG_DIR, "_smoke.slide.json")
    os.makedirs(LOG_DIR, exist_ok=True)
    cmd = '"%s" slide_emit.py "%s" "%s"' % (py(), os.path.join(REPO, pick), out)
    t0 = time.time()
    code, so, se = sh(cmd, timeout=600, cwd=SITE)
    tail = (so + "\n" + se).strip().splitlines()[-12:]
    stat = None
    if os.path.exists(out):
        try:
            d = json.load(open(out, encoding="utf-8"))
            slides = d.get("nativeSlides") or []
            el = sum(len(s.get("slide", {}).get("elements", [])) for s in slides)
            stat = {"pages": len(slides), "elements": el}
        except Exception as e:
            stat = {"error": str(e)[:120]}
    return {"ok": code == 0, "code": code, "input": pick, "seconds": round(time.time() - t0, 1),
            "stat": stat, "tail": tail}


def job_smoke_serve():
    """临时起一次服务，探首页和 /api/courses，然后关掉。"""
    port = 8897
    cmd = '"%s" -m uvicorn server:app --port %d' % (py(), port)
    try:
        p = subprocess.Popen(cmd, shell=True, cwd=SITE,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    except Exception as e:
        return {"ok": False, "reason": "起不来：%s" % e}
    res = {"port": port}
    try:
        deadline = time.time() + 25
        while time.time() < deadline and not _port_open(port):
            time.sleep(0.5)
        res["listening"] = _port_open(port)
        for path in ("/", "/api/courses"):
            import urllib.request
            try:
                with urllib.request.urlopen("http://127.0.0.1:%d%s" % (port, path), timeout=8) as r:
                    body = r.read()
                    res[path] = {"status": r.status, "bytes": len(body)}
            except Exception as e:
                res[path] = {"error": "%s: %s" % (type(e).__name__, e)}
    finally:
        try:
            p.terminate()
            p.wait(timeout=8)
        except Exception:
            try:
                p.kill()
            except Exception:
                pass
    res["ok"] = bool(res.get("listening")) and res.get("/", {}).get("status") == 200
    return res


def job_env():
    return env_report()


JOBS = {
    "env": (job_env, "环境自检（同 /env）"),
    "smoke_slide": (job_smoke_slide, "用示例课件跑 slide 导出（约 30–60 秒，零成本）"),
    "smoke_serve": (job_smoke_serve, "起一次服务探首页与 /api/courses（约 30 秒）"),
}


# ---------- HTTP ----------
def _json_bytes(obj):
    return json.dumps(obj, ensure_ascii=False, indent=1).encode("utf-8")


class Handler(BaseHTTPRequestHandler):
    server_version = "deploy-probe/" + VERSION

    def log_message(self, fmt, *a):
        sys.stderr.write("[%s] %s\n" % (time.strftime("%H:%M:%S"), fmt % a))

    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        try:
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
        except Exception:
            pass

    def _q(self):
        return parse_qs(urlparse(self.path).query)

    def do_GET(self):
        path = urlparse(self.path).path.rstrip("/") or "/"
        q = self._q()

        if path == "/":
            html = ("<!doctype html><meta charset=utf-8><title>deploy probe</title>"
                    "<body style='font:15px/1.7 system-ui;max-width:640px;margin:60px auto;padding:0 20px'>"
                    "<h2>部署探针 v%s</h2>"
                    "<p>这台机器：<b>%s</b> · %s</p>"
                    "<p>带密钥的接口：</p><ul>"
                    "<li><code>/status?k=KEY</code> 状态</li>"
                    "<li><code>/env?k=KEY</code> 环境自检</li>"
                    "<li><code>/jobs?k=KEY</code> 冒烟任务</li>"
                    "<li><code>/run?job=smoke_slide&k=KEY</code> 跑一次导出</li>"
                    "<li><code>/log?name=_smoke.slide.json&k=KEY</code> 读日志</li>"
                    "</ul><p>密钥在启动它的终端里。</p></body>"
                    % (VERSION, socket.gethostname(), platform.platform()))
            return self._send(200, html.encode("utf-8"), "text/html; charset=utf-8")

        if q.get("k", [""])[0] != KEY:
            return self._send(403, _json_bytes({"ok": False, "error": "密钥不对：请求要带 ?k=<启动时打印的 key>"}))

        try:
            if path == "/status":
                return self._send(200, _json_bytes({
                    "ok": True, "probe_version": VERSION, "hostname": socket.gethostname(),
                    "platform": platform.platform(), "python": platform.python_version(),
                    "uptime_sec": round(time.time() - START_TS, 1),
                    "allow_cmd": ALLOW_CMD, "public_url": PUBLIC_URL,
                    "repo": REPO,
                }))
            if path == "/env":
                return self._send(200, _json_bytes({"ok": True, "env": env_report()}))
            if path == "/port":
                return self._send(200, _json_bytes({"ok": True, "ports": {
                    str(p): _port_open(p) for p in (8000, 8123, 8897, 8899, 5173)}}))
            if path == "/jobs":
                return self._send(200, _json_bytes({"ok": True, "jobs": [
                    {"name": k, "desc": v[1]} for k, v in JOBS.items()]}))
            if path == "/run":
                name = q.get("job", [""])[0]
                if name not in JOBS:
                    return self._send(400, _json_bytes({"ok": False, "error": "没有这个任务", "jobs": list(JOBS)}))
                t0 = time.time()
                try:
                    r = JOBS[name][0]()
                except Exception:
                    r = {"ok": False, "error": traceback.format_exc()[-1500:]}
                r["job"] = name
                r["seconds_total"] = round(time.time() - t0, 1)
                return self._send(200, _json_bytes(r))
            if path == "/log":
                name = q.get("name", ["_smoke.slide.json"])[0]
                tail = int(q.get("tail", ["60"])[0])
                p = os.path.abspath(os.path.join(LOG_DIR, name))
                if not p.startswith(os.path.abspath(LOG_DIR)):
                    return self._send(400, _json_bytes({"ok": False, "error": "路径不合法"}))
                if not os.path.exists(p):
                    names = sorted(os.listdir(LOG_DIR)) if os.path.isdir(LOG_DIR) else []
                    return self._send(404, _json_bytes({"ok": False, "error": "没有这个日志", "available": names}))
                lines = open(p, encoding="utf-8", errors="replace").read().splitlines()
                return self._send(200, _json_bytes({"ok": True, "name": name,
                                                    "lines": len(lines), "tail": lines[-tail:]}))
            if path == "/sh":
                if not ALLOW_CMD:
                    return self._send(403, _json_bytes({
                        "ok": False, "error": "未开启。要用 /sh 请在启动时加 --allow-cmd（会把任意命令执行暴露到公网，慎用）"}))
                cmd = q.get("cmd", [""])[0]
                if not cmd:
                    return self._send(400, _json_bytes({"ok": False, "error": "缺少 cmd"}))
                code, so, se = sh(cmd, timeout=int(q.get("timeout", ["120"])[0]))
                return self._send(200, _json_bytes({"ok": code == 0, "code": code,
                                                    "stdout": so[-8000:], "stderr": se[-4000:]}))
            return self._send(404, _json_bytes({"ok": False, "error": "没有这个路径"}))
        except Exception:
            return self._send(500, _json_bytes({"ok": False, "error": traceback.format_exc()[-1500:]}))


# ---------- 隧道 ----------
def _find_cloudflared():
    for c in (shutil.which("cloudflared"),
              os.path.join(TOOLS_DIR, "cloudflared.exe" if os.name == "nt" else "cloudflared"),
              r"C:\Program Files (x86)\cloudflared\cloudflared.exe",
              r"C:\Program Files\cloudflared\cloudflared.exe"):
        if c and os.path.exists(c):
            return c
    return None


PUBLISH_TOPIC = None


def _publish(url):
    """把探针地址推到 ntfy.sh/<topic>，方便远程随时取最新地址。失败不影响主流程。"""
    if not PUBLISH_TOPIC:
        return
    try:
        import socket
        import time
        import urllib.request
        body = "probe-up\nurl=%s\nkey=%s\nhost=%s\ntime=%s" % (
            url, KEY, socket.gethostname(),
            time.strftime("%Y-%m-%d %H:%M:%S"),
        )
        req = urllib.request.Request(
            "https://ntfy.sh/" + PUBLISH_TOPIC,
            data=body.encode("utf-8"),
            headers={"Title": "probe-online", "Tags": "computer"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=15) as r:
            r.read()
        print("  已上报地址到 ntfy.sh/%s" % PUBLISH_TOPIC)
    except Exception as e:
        print("  ！上报地址失败（不影响探针）：%s" % e)


def _watch_quick_tunnel(proc, box):
    import re
    pat = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com")
    for line in iter(proc.stderr.readline, b""):
        s = line.decode("utf-8", "replace").rstrip()
        if s:
            sys.stderr.write("  [tunnel] %s\n" % s)
        m = pat.search(s)
        if m and not box.get("url"):
            box["url"] = m.group(0)
            globals()["PUBLIC_URL"] = m.group(0)
            print("\n" + "=" * 66)
            print("  公网地址： %s" % m.group(0))
            print("  另一台机器可以直接拉： %s/env?k=%s" % (m.group(0), KEY))
            print("=" * 66 + "\n")
            _publish(m.group(0))
        if not box.get("url") and ("429" in s or "provisioning failed" in s.lower()):
            print("\n！ 快速隧道没建起来：%s" % s[:110])
            print("  Cloudflare 对匿名 quick tunnel 有限流，第一次常报 429，等 30 秒重跑通常就成。真起不来再看退路：")
            print("   1) 两台机器在同一个局域网 → 直接用启动时打印的 http://<局域网IP>:端口，不走隧道")
            print("   2) 命名隧道：Cloudflare 后台建隧道，Public Hostname 指到 http://localhost:<探针端口>，")
            print("      拿到 token 后在新机器设 CF_TUNNEL_TOKEN，改用 --tunnel named")
            print("   3) 两台都装 Tailscale、登同一账号，直连 100.x.x.x:<端口>")
            print("  探针本身还在正常工作，本地和局域网访问不受影响。\n")


def start_tunnel(mode, port, hostname=None):
    if mode == "none":
        return None
    cf = _find_cloudflared()
    if not cf:
        print("！ 没找到 cloudflared。")
        print("  Windows: 去 https://github.com/cloudflare/cloudflared/releases 下 cloudflared-windows-amd64.exe，")
        print("           改名 cloudflared.exe 放到 tools/ 下，再重启探针。")
        print("  Linux/macOS: 装好后确认 which cloudflared 有输出。")
        print("  也可以先用 --tunnel none，靠局域网 IP 访问。")
        return None

    if mode == "quick":
        cmd = [cf, "tunnel", "--url", "http://127.0.0.1:%d" % port, "--no-autoupdate"]
    elif mode == "named":
        token = os.environ.get("CF_TUNNEL_TOKEN", "").strip()
        if not token:
            print("！ --tunnel named 需要环境变量 CF_TUNNEL_TOKEN（Cloudflare 后台那条隧道的 token）。")
            return None
        cmd = [cf, "tunnel", "--no-autoupdate", "run", "--token", token]
        if hostname:
            print("  提醒：命名隧道的 ingress（hostname → 端口）要在 Cloudflare 侧配好，")
            print("        本探针只负责把 cloudflared 拉起来，改不了云端配置。")
    else:
        print("！ 不认识的 --tunnel 取值：%s" % mode)
        return None

    print("→ 启动隧道：%s" % " ".join(cmd[:3]))
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    box = {}
    if mode == "quick":
        threading.Thread(target=_watch_quick_tunnel, args=(p, box), daemon=True).start()
    else:
        print("  命名隧道若已配好，访问 https://%s/env?k=%s" % (hostname or "<你的域名>", KEY))
    return p


# ---------- 入口 ----------
def main():
    global ALLOW_CMD
    _safe_console()
    ap = argparse.ArgumentParser(description="course-studio 部署探针")
    ap.add_argument("--port", type=int, default=8899)
    ap.add_argument("--host", default="0.0.0.0", help="默认 0.0.0.0，局域网可直连；只想本机用就填 127.0.0.1")
    ap.add_argument("--tunnel", default="none", choices=["none", "quick", "named"])
    ap.add_argument("--hostname", default=None, help="命名隧道对应的域名，仅用于打印提示")
    ap.add_argument("--allow-cmd", action="store_true", help="开启 /sh 任意命令（危险）")
    ap.add_argument("--publish", default=None,
                    help="把探针地址上报到 ntfy.sh/<这个topic>，远程随时取最新地址（URL 每次重启会变，用它省得手抄）")
    a = ap.parse_args()
    ALLOW_CMD = a.allow_cmd
    globals()["PUBLISH_TOPIC"] = a.publish

    LAN = "0.0.0.0" in (a.host,)

    print("=" * 66)
    print("  部署探针 v%s" % VERSION)
    print("  仓库： %s" % REPO)
    print("  密钥： %s" % KEY)
    print("  监听： http://%s:%d/" % (a.host, a.port))
    if a.host == "0.0.0.0":
        ips = _lan_ips()
        if ips:
            print("  同一局域网的另一台机器这样访问：")
            for ip in ips:
                print("      http://%s:%d/env?k=%s" % (ip, a.port, KEY))
        else:
            print("  没探到局域网 IP，用 ipconfig / ifconfig 自己看一眼。")
    if a.allow_cmd:
        print("  ！ /sh 已开启：任何拿到 URL+密钥的人都能在这台机器上执行命令。")
    print("=" * 66)

    t = start_tunnel(a.tunnel, a.port, a.hostname)

    # 上报地址：隧道型等拿到公网地址后由 _watch_quick_tunnel 上报；
    # 这里兜底处理「不走隧道」和「隧道 40 秒还没起来」两种情况。
    def _fallback_publish():
        if a.tunnel == "quick":
            import time
            time.sleep(40)
            if globals().get("PUBLIC_URL"):
                return
        ips = _lan_ips() or []
        if ips:
            _publish("http://%s:%d" % (ips[0], a.port))

    if PUBLISH_TOPIC:
        threading.Thread(target=_fallback_publish, daemon=True).start()

    srv = ThreadingHTTPServer((a.host, a.port), Handler)
    print("\n就绪。Ctrl+C 停止。\n")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n收工。")
    finally:
        srv.server_close()
        if t:
            try:
                t.terminate()
            except Exception:
                pass


if __name__ == "__main__":
    main()