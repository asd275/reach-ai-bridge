"网站入口：澄清 → 大纲（可编辑确认）→ 逐页生成 → 校验 → 渲染 → 出链接"
import os, sys, subprocess, threading, uuid, json, time, re

from fastapi import FastAPI, UploadFile, File, Form
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.base import BaseHTTPMiddleware
from pydantic import BaseModel

from generator import load_config, provider_options, set_active_provider
from build import render
from validate_course import check

ROOT = os.path.dirname(os.path.abspath(__file__))
OUT_DIR = os.path.join(ROOT, "static", "courses")
os.makedirs(OUT_DIR, exist_ok=True)
# 持久“生成时间”：重渲染只刷新文件 mtime，不改变这里的 created，保证最新生成的课稳定排最前
META_PATH = os.path.join(ROOT, "static", "courses_meta.json")
FEATURED_PATH = os.path.join(ROOT, "static", "featured.json")
_meta_lock = threading.Lock()


def _load_featured():
    """精选课件文件名（有序），用于置顶展览；前端只拿 featured 布尔，不暴露名次。"""
    try:
        with open(FEATURED_PATH, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, list) else []
    except Exception:
        return []


def _has_audio(fn):
    """正式（成品）课：audio/<stem>/manifest.json 存在且 full 非空；草稿无完整音频。"""
    stem = os.path.splitext(fn)[0]
    mf = os.path.join(OUT_DIR, "audio", stem, "manifest.json")
    try:
        with open(mf, encoding="utf-8") as f:
            data = json.load(f)
        return bool(data.get("full"))
    except Exception:
        return False

def _load_meta():
    try:
        with open(META_PATH, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}

def _save_meta(meta):
    tmp = META_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False)
    os.replace(tmp, META_PATH)

app = FastAPI(title="语法课生成器", version="0.2")

# 部署首启提示：服务能开，但没密钥生成一定失败。别让人提交任务后才发现。
try:
    if not ((load_config().get("api_key") or "").strip()):
        print("[提示] 还没有配置模型密钥：复制 course-site/config.example.json 为 config.json "
              "并填 api_key，否则生成会失败（接口本身仍可用）。详见 docs/DEPLOY.md。")
except Exception:
    pass


class HtmlNoCacheMiddleware(BaseHTTPMiddleware):
    """课件 HTML 每次使用前必须回源验证（配合 ETag：未变 304、已变取新），
    避免浏览器/CDN 启发式缓存旧版；mp3 等静态资源仍正常缓存。"""
    async def dispatch(self, request, call_next):
        resp = await call_next(request)
        path = request.url.path
        if path.startswith("/courses/") and path.endswith(".html"):
            resp.headers["Cache-Control"] = "no-cache, must-revalidate"
        return resp


app.add_middleware(HtmlNoCacheMiddleware)
JOBS = {}

# ===== 完整工作流（workflow.py）子进程任务：网页一键触发，不引入数据库 =====
WF_TASKS = {}
WF_LOG_DIR = os.path.join(ROOT, "_wf_logs")
os.makedirs(WF_LOG_DIR, exist_ok=True)
_WF_LOCK = threading.Lock()
WF_STATE_PATH = os.path.join(ROOT, "wf_tasks.json")


def _pid_alive(pid):
    """检测进程是否存活（不依赖 Popen 对象，重启后用于认领孤儿生成进程）。"""
    if not pid:
        return False
    if os.name == "nt":
        # Windows 上 os.kill(pid,0) 对自身/特殊 pid 会误报 WinError 87 参数错误，
        # 统一用 tasklist 按 pid 过滤判定（隐藏窗口下同样可靠）
        try:
            out = subprocess.run(["tasklist", "/FI", "PID eq %d" % pid, "/NH"],
                                 capture_output=True, text=True, timeout=10)
            return str(pid) in out.stdout
        except Exception:
            return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except Exception:
        return False


def _persist_wf():
    """把任务的可序列化字段落盘（Popen/文件对象不写），供 server 重启后认领。"""
    data = []
    for t in WF_TASKS.values():
        proc = t.get("proc")
        pid = proc.pid if proc is not None else t.get("pid")
        data.append({"id": t.get("id"), "topic": t.get("topic"),
                     "style": t.get("style"), "mode": t.get("mode"),
                     "deploy": t.get("deploy"), "log": t.get("log"),
                     "started": t.get("started"), "pid": pid})
    tmp = WF_STATE_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(tmp, WF_STATE_PATH)


def _recover_wf():
    """server 启动时从磁盘恢复任务，并按 pid 判断生成进程是否仍在运行。"""
    if not os.path.exists(WF_STATE_PATH):
        return
    try:
        data = json.load(open(WF_STATE_PATH, encoding="utf-8"))
    except Exception:
        return
    for rec in data:
        t = dict(rec)
        t["proc"] = None
        t["logfile"] = None
        t["orphan"] = True   # 标记为认领来的孤儿任务（proc 不可用），与"进程是否存活"解耦
        t["recovered"] = _pid_alive(rec.get("pid"))
        WF_TASKS[rec["id"]] = t

_recover_wf()

WF_CKPT_DIR = os.path.join(ROOT, "_wf_checkpoint")


def _wf_resume_info(topic, run_id=None):
    """找该任务未完成断点：优先按 run id 精确定位，回退按 state.topic 匹配（兼容历史断点）。"""
    if not os.path.isdir(WF_CKPT_DIR):
        return None
    if run_id:
        sp0 = os.path.join(WF_CKPT_DIR, run_id, "state.json")
        if os.path.exists(sp0):
            try:
                st0 = json.load(open(sp0, encoding="utf-8"))
                if not st0.get("finished"):
                    return {"cur": st0.get("cur", 0), "total": st0.get("total", 0)}
            except Exception:
                pass
    for name in os.listdir(WF_CKPT_DIR):
        sp = os.path.join(WF_CKPT_DIR, name, "state.json")
        if not os.path.exists(sp):
            continue
        try:
            st = json.load(open(sp, encoding="utf-8"))
        except Exception:
            continue
        if st.get("topic") == topic and not st.get("finished"):
            return {"cur": st.get("cur", 0), "total": st.get("total", 0)}
    return None


def _wf_ckpt_state(topic, run_id=None):
    """返回该任务 checkpoint 的 state：优先按 run id 精确定位，回退按 topic 匹配。"""
    if not os.path.isdir(WF_CKPT_DIR):
        return None
    if run_id:
        sp0 = os.path.join(WF_CKPT_DIR, run_id, "state.json")
        if os.path.exists(sp0):
            try:
                return json.load(open(sp0, encoding="utf-8"))
            except Exception:
                pass
    for name in os.listdir(WF_CKPT_DIR):
        sp = os.path.join(WF_CKPT_DIR, name, "state.json")
        if not os.path.exists(sp):
            continue
        try:
            st = json.load(open(sp, encoding="utf-8"))
        except Exception:
            continue
        if st.get("topic") == topic:
            return st
    return None


def _wf_ckpt_outline(topic, run_id=None):
    if not os.path.isdir(WF_CKPT_DIR):
        return None
    if run_id:
        op0 = os.path.join(WF_CKPT_DIR, run_id, "outline.json")
        if os.path.exists(op0):
            try:
                return json.load(open(op0, encoding="utf-8"))
            except Exception:
                pass
    for name in os.listdir(WF_CKPT_DIR):
        op = os.path.join(WF_CKPT_DIR, name, "outline.json")
        sp = os.path.join(WF_CKPT_DIR, name, "state.json")
        if os.path.exists(op) and os.path.exists(sp):
            try:
                st = json.load(open(sp, encoding="utf-8"))
            except Exception:
                continue
            if st.get("topic") == topic:
                try:
                    return json.load(open(op, encoding="utf-8"))
                except Exception:
                    return None
    return None

# 用户跳过澄清时的默认需求口径
DEFAULT_ANSWERS = {"受众": "高中生", "水平": "基础一般", "目标": "系统讲全", "skipped": True}


class JobIn(BaseModel):
    topic: str
    method: str = ""


class IntakeIn(BaseModel):
    answers: dict | None = None
    skipped: bool = False


class OutlineIn(BaseModel):
    outline_doc: dict


class ApproveIn(BaseModel):
    outline_doc: dict | None = None


class WorkflowIn(BaseModel):
    topic: str
    style: str = "v1"            # v1=经典组件风 / v2=手绘卡通风 / free=自由画布
    content_mode: str = "auto"   # auto=智能自动 / teach=教学 / science=科普
    mode: str = "final"          # draft=草稿（零 TTS，结构门）/ final=正式（完整 9 阶段）
    deploy: bool = False         # 是否在完成后分发到 COS + Pages
    confirm: bool = False        # 黑框确认模式：澄清/大纲处暂停等确认
    reply: dict | None = None    # 前端对暂停点的回复（answers/outline/approve）


def _save_snapshot():
    json.dump(JOBS, open(os.path.join(ROOT, "jobs.json"), "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)


def _public(job):
    """返回给前端时剥离庞大的逐页会话消息。"""
    j = dict(job)
    j.pop("session", None)
    return j


# ===== 大纲与单页校验（复用校验器） =====
def validate_outline(doc):
    errs = []
    outline = doc.get("outline", [])
    if not outline:
        return ["大纲为空"]
    if len(outline) < 1:
        errs.append("大纲至少需要 1 页")
    for i, item in enumerate(outline, 1):
        s = item.get("s")
        if not isinstance(s, int) or s < 1:
            errs.append("第 %d 页步数 s 必须是不小于 1 的正整数，当前 %r" % (i, s))
        for f in ("k", "t", "sub", "tip"):
            if not item.get(f):
                errs.append("第 %d 页缺字段 %s" % (i, f))

    # 步数多样性：禁止所有页统一步数，或几乎全是同一个值（锚定 3 的老问题）
    svals = [it.get("s") for it in outline if isinstance(it.get("s"), int)]
    if svals:
        from collections import Counter
        cnt = Counter(svals)
        if len(cnt) == 1:
            errs.append("全部 %d 页步数都是 %d，禁止每页统一步数，请按各页复杂度差异化（简单页 1-2、复杂页 4 以上）"
                        % (len(svals), svals[0]))
        elif len(cnt) == 2 and max(cnt.values()) / len(svals) > 0.8:
            common = cnt.most_common(1)[0]
            errs.append("步数几乎雷同：%d 页里有 %d 页是 %d 步，请拉开差异，按内容复杂度定步数"
                        % (len(svals), common[1], common[0]))
    return errs


def normalize_outline(doc):
    """模型偶发漏字段时做安全补全：s 非法（非正整数）补 3，其余缺字符串补空，保证大纲可编辑。"""
    for i, it in enumerate(doc.get("outline", []), 1):
        it.setdefault("id", i)
        if not isinstance(it.get("s"), int) or it["s"] < 1:
            it["s"] = 3
        it.setdefault("goal", "")
        it.setdefault("points", [])
        for f in ("k", "t", "sub", "tip", "example"):
            it.setdefault(f, "")
    return doc


def check_one_page(page):
    errs, _ = check({"pages": [page]})
    return errs


# ===== 阶段 A：澄清 → 大纲（到 outline_ready 暂停） =====
def stage_intake(job_id):
    import deepseek_gen
    job = JOBS[job_id]
    cfg = load_config()
    try:
        intake = deepseek_gen.plan_intake(job["topic"], cfg)
        job["intake"] = intake
        if intake.get("need_clarification"):
            job["status"] = "intake_pending"
            _save_snapshot()
            return
        _gen_outline(job_id, None)
    except Exception as e:
        job["status"] = "error"
        job["errors"] = [repr(e)]
        _save_snapshot()


def _gen_outline(job_id, answers):
    import deepseek_gen
    job = JOBS[job_id]
    cfg = load_config()
    try:
        job["status"] = "outline_generating"
        _save_snapshot()
        doc = None
        feedback = None
        for _ in (1, 2):
            doc = deepseek_gen.plan_outline(job["topic"], cfg, answers,
                                            job.get("method", ""), feedback=feedback)
            normalize_outline(doc)
            verr = validate_outline(doc)
            if not verr:
                break
            feedback = "；".join(verr)
        if validate_outline(doc):
            job["status"] = "error"
            job["errors"] = validate_outline(doc)
            _save_snapshot()
            return
        job["outline_doc"] = doc
        job["status"] = "outline_ready"
        _save_snapshot()
    except Exception as e:
        job["status"] = "error"
        job["errors"] = [repr(e)]
        _save_snapshot()


# ===== 阶段 B：确认后逐页生成 → 校验 → 渲染 =====
def stage_pages(job_id):
    import deepseek_gen
    job = JOBS[job_id]
    cfg = load_config()
    outline_doc = job["outline_doc"]

    verr = validate_outline(outline_doc)
    if verr:
        job["status"] = "error"
        job["errors"] = verr
        _save_snapshot()
        return

    try:
        session = deepseek_gen.new_page_session(outline_doc, cfg)
        job["session"] = session
        job["total_pages"] = session["total"]
        job["cur_page"] = 0
        pages = []
        job["status"] = "page_generating"
        _save_snapshot()

        for _ in range(session["total"]):
            page = None
            content = None
            feedback = None
            last_err = None
            for attempt in (1, 2, 3):       # 闭环重试：把校验错误回传，第3次回到干净上下文
                try:
                    ctx = deepseek_gen.diversity_context(pages) if pages else None
                    fb = feedback
                    if attempt == 3 and feedback:
                        fb = "前两次修改都未通过校验。请不要沿用上一版思路，回到本页大纲与原始规则完全重新设计，只输出本页完整 JSON 对象。"
                    got, finish, content = deepseek_gen.gen_page(session, cfg, feedback=fb, context=ctx)
                    if not isinstance(got, dict):
                        feedback = "上一次输出的是 JSON 数组而不是单页对象，请输出单页 JSON 对象。"
                        last_err = [feedback]
                        continue
                    perr = check_one_page(got)
                    if perr:
                        feedback = ("上一次本页未通过校验，请逐条修正后重新输出本页完整 JSON（不要解释）：\n"
                                    + "\n".join("- " + str(x) for x in perr[:6]))
                        last_err = perr
                        continue
                    page = got
                    break
                except Exception as e:
                    feedback = "上一次生成过程出错：%s。请重新输出本页完整 JSON 对象。" % repr(e)[:120]
                    last_err = [repr(e)]
            if page is None:
                job["status"] = "error"
                job["errors"] = last_err or ["第 %d 页生成失败" % (session["cur"] + 1)]
                _save_snapshot()
                return
            # 校验通过后才推进会话状态，保证重试不污染、不错位
            deepseek_gen.commit_page(session, page, content)
            pages.append(page)
            job["cur_page"] = session["cur"]
            _save_snapshot()

        doc = {"meta": outline_doc.get("meta", {}), "pages": pages}
        errs, warns = check(doc, full=True)
        job["warnings"] = warns
        if errs:
            job["status"] = "error"
            job["errors"] = errs
            _save_snapshot()
            return

        job["status"] = "rendering"
        _save_snapshot()
        out = os.path.join(OUT_DIR, job_id + ".html")
        render(doc, out)

        job["status"] = "done"
        job["url"] = "/courses/" + job_id + ".html"
        job["pages"] = len(pages)
        job["steps"] = sum(p["s"] for p in pages)
    except Exception as e:
        job["status"] = "error"
        job["errors"] = [repr(e)]
    _save_snapshot()


# ===== 接口 =====
@app.post("/api/jobs")
def create_job(body: JobIn):
    topic = body.topic.strip()
    if not topic:
        return {"ok": False, "error": "主题不能为空"}
    job_id = uuid.uuid4().hex[:10]
    JOBS[job_id] = {"id": job_id, "topic": topic, "method": body.method,
                    "status": "queued", "errors": [], "warnings": [], "cur_page": 0}
    _save_snapshot()
    threading.Thread(target=stage_intake, args=(job_id,), daemon=True).start()
    return {"ok": True, "id": job_id}


@app.post("/api/jobs/{job_id}/intake")
def submit_intake(job_id: str, body: IntakeIn):
    job = JOBS.get(job_id)
    if not job:
        return {"ok": False, "error": "任务不存在"}
    if job["status"] != "intake_pending":
        return {"ok": False, "error": "当前状态不接受澄清回答：%s" % job["status"]}
    answers = DEFAULT_ANSWERS if body.skipped else body.answers
    job["answers"] = answers
    threading.Thread(target=_gen_outline, args=(job_id, answers), daemon=True).start()
    return {"ok": True}


@app.post("/api/jobs/{job_id}/outline")
def save_outline(job_id: str, body: OutlineIn):
    job = JOBS.get(job_id)
    if not job:
        return {"ok": False, "error": "任务不存在"}
    if job["status"] != "outline_ready":
        return {"ok": False, "error": "当前状态不能保存大纲：%s" % job["status"]}
    job["outline_doc"] = body.outline_doc
    _save_snapshot()
    return {"ok": True}


@app.post("/api/jobs/{job_id}/approve")
def approve_outline(job_id: str, body: ApproveIn):
    job = JOBS.get(job_id)
    if not job:
        return {"ok": False, "error": "任务不存在"}
    if body.outline_doc is not None:
        job["outline_doc"] = body.outline_doc
    if job["status"] != "outline_ready":
        return {"ok": False, "error": "当前状态不能确认：%s" % job["status"]}
    verr = validate_outline(job["outline_doc"])
    if verr:
        return {"ok": False, "error": "大纲校验未通过", "details": verr}
    threading.Thread(target=stage_pages, args=(job_id,), daemon=True).start()
    return {"ok": True}


# ===== 完整工作流：子进程跑 workflow.py，网页看实时进度 =====
import re as _re

def _wf_public(tid):
    t = WF_TASKS[tid]
    proc = t.get("proc")
    if proc is not None:
        rc = proc.poll()
    elif t.get("orphan"):
        # 重启后认领的孤儿生成进程：用 pid 存活判断；进程已结束按 0 处理，再用日志产物复核
        rc = None if _pid_alive(t.get("pid")) else 0
    else:
        rc = t.get("returncode")
    if rc is not None and t.get("logfile") and not t.get("_closed"):
        try:
            t["logfile"].close()
        except Exception:
            pass
        t["_closed"] = True
    status = "running" if rc is None else ("done" if rc == 0 else "failed")
    # 确认模式下子进程正常退出可能是"暂停等确认"，读 checkpoint 的 phase 覆盖状态
    await_data = None
    if rc == 0:
        ck = _wf_ckpt_state(t["topic"], run_id=tid)
        if ck and ck.get("phase") in ("await_intake", "await_outline"):
            phase = ck["phase"]
            status = "intake_pending" if phase == "await_intake" else "outline_pending"
            await_data = ck
    log = ""
    try:
        with open(t["log"], encoding="utf-8", errors="replace") as f:
            log = f.read()
    except Exception:
        pass
    stages = _re.findall(r"={5,}\s*(.+?)\s*={5,}", log)
    course_url = None
    m = _re.search(r"[\\/]((?:wf|free)_\d+)\.html", log)
    if m:
        course_url = "/courses/%s.html" % m.group(1)
    # 认领的孤儿进程已结束却找不到产物，判失败而非误报成功
    if t.get("orphan") and rc == 0 and not course_url:
        status = "failed"
    out = {"id": tid, "topic": t["topic"], "style": t.get("style", "v1"),
           "mode": t["mode"], "deploy": t["deploy"], "status": status, "returncode": rc,
           "started": time.strftime("%H:%M:%S", time.localtime(t["started"])),
           "stages": stages, "log": log, "course_url": course_url,
           "resume": _wf_resume_info(t["topic"], run_id=tid) if status == "failed" else None,
           "pid": proc.pid if proc is not None else t.get("pid")}
    if await_data:
        if status == "intake_pending":
            out["questions"] = await_data.get("questions", [])
        else:
            out["outline_doc"] = _wf_ckpt_outline(t["topic"], run_id=tid)
    return out


@app.post("/api/workflow")
def start_workflow(body: WorkflowIn):
    topic = body.topic.strip()
    if not topic:
        return {"ok": False, "error": "主题不能为空"}
    if body.mode not in ("draft", "final"):
        return {"ok": False, "error": "mode 只能是 draft 或 final"}
    if body.style not in ("v1", "v2", "free"):
        return {"ok": False, "error": "style 只能是 v1、v2 或 free"}
    if body.content_mode not in ("auto", "teach", "science"):
        return {"ok": False, "error": "content_mode 只能是 auto、teach 或 science"}
    tid = uuid.uuid4().hex[:10]
    log_path = os.path.join(WF_LOG_DIR, tid + ".log")
    if body.style == "free":
        # 自由画布：run_free.py 自带大纲→逐页自由生成→几何门+自动修复，无音频、无确认档
        # 内容模式经 --mode 透传（auto/teach/science），决定口吻而非版式
        args = [sys.executable, "-u", "run_free.py", topic, "--mode", body.content_mode]
        # 勾选分发时透传 --deploy，由 run_free 走统一的 _pages_deploy 部署链路
        if body.deploy:
            args.append("--deploy")
    else:
        args = [sys.executable, "-u", "workflow.py", topic, "--auto",
                "--" + body.mode, "--style", body.style]
        if body.deploy:
            args.append("--deploy")
        if body.confirm:
            args.append("--confirm")
            if body.reply:
                # 前端对暂停点的回复先落盘，子进程启动时读取
                import workflow as _wf
                rp = _wf._ckpt_paths(topic, run_id=tid)["reply"]
                os.makedirs(os.path.dirname(rp), exist_ok=True)
                json.dump(body.reply, open(rp, "w", encoding="utf-8"),
                          ensure_ascii=False)
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"   # 子进程日志按 UTF-8 输出，避免中文乱码
    env["NO_PROXY"] = "*"
    env["WF_RUN_ID"] = tid   # 传给子进程，使 checkpoint 按唯一任务 id 隔离（相同主题并发不串）
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    lf = open(log_path, "wb")
    proc = subprocess.Popen(args, cwd=ROOT, stdout=lf, stderr=subprocess.STDOUT,
                            env=env, creationflags=creationflags)
    with _WF_LOCK:
        WF_TASKS[tid] = {"id": tid, "topic": topic, "style": body.style,
                         "mode": body.mode, "deploy": body.deploy, "proc": proc,
                         "log": log_path, "logfile": lf, "started": time.time()}
    _persist_wf()
    return {"ok": True, "id": tid}


@app.get("/api/workflow")
def list_workflow():
    return JSONResponse([_wf_public(t) for t in WF_TASKS], headers=NO_STORE)


@app.get("/api/workflow/{tid}")
def get_workflow(tid: str):
    if tid not in WF_TASKS:
        return JSONResponse({"ok": False, "error": "任务不存在"}, headers=NO_STORE)
    return JSONResponse(_wf_public(tid), headers=NO_STORE)


NO_STORE = {"Cache-Control": "no-store, no-cache, must-revalidate"}


@app.get("/api/jobs")
def list_jobs():
    return JSONResponse([_public(j) for j in JOBS.values()], headers=NO_STORE)


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str):
    job = JOBS.get(job_id)
    content = _public(job) if job else {"ok": False, "error": "任务不存在"}
    # no-store：轮询响应绝不能被 Cloudflare 缓存，否则会一直拿到旧状态
    return JSONResponse(content, headers=NO_STORE)


@app.get("/api/config")
def get_config():
    cfg = load_config()
    return JSONResponse(
        {"has_key": bool(cfg.get("api_key")), "model": cfg.get("model"),
         "base_url": cfg.get("base_url"), "provider": cfg.get("provider"),
         "providers": provider_options()}, headers=NO_STORE)


class ProviderIn(BaseModel):
    provider: str


@app.post("/api/provider")
def switch_provider(body: ProviderIn):
    """切换默认大模型供应商并落盘。正在跑的生成任务是独立子进程、启动时已固化配置，不受影响。"""
    try:
        cfg = set_active_provider(body.provider.strip())
    except ValueError as e:
        return JSONResponse({"ok": False, "error": str(e)}, headers=NO_STORE)
    except Exception as e:
        return JSONResponse({"ok": False, "error": "写入配置失败：%r" % e}, headers=NO_STORE)
    return JSONResponse(
        {"ok": True, "provider": cfg.get("provider"), "model": cfg.get("model"),
         "has_key": bool(cfg.get("api_key")), "providers": provider_options()},
        headers=NO_STORE)


@app.get("/api/courses")
def list_courses():
    """扫描持久化产物目录，让首页能留存并打开已生成课件（重启不丢）。"""
    items = []
    with _meta_lock:
        meta = _load_meta()
        changed = False
        for fn in os.listdir(OUT_DIR):
            if not fn.endswith(".html"):
                continue
            fp = os.path.join(OUT_DIR, fn)
            title, npages = "", 0
            try:
                txt = open(fp, encoding="utf-8").read()
                mark = txt.find("const PAGES = ")
                if mark >= 0:
                    start = txt.find("[", mark)
                    pages, _ = json.JSONDecoder().raw_decode(txt, start)
                    npages = len(pages)
                    if pages:
                        title = pages[0].get("t", "")
            except Exception:
                pass
            st = os.stat(fp)
            # 首次见到的文件登记其生成时间；之后重渲染刷新 mtime 也不改变已登记的 created
            created = meta.get(fn)
            if created is None:
                created = st.st_mtime
                meta[fn] = created
                changed = True
            items.append({"name": fn, "url": "/courses/" + fn, "title": title,
                          "pages": npages, "mtime": st.st_mtime, "created": created,
                          "has_audio": _has_audio(fn),
                          "time": time.strftime("%Y-%m-%d %H:%M", time.localtime(created)),
                          "size": st.st_size})
        if changed:
            _save_meta(meta)
    # 两分类：精选/成品（featured 或 has_audio）在前，草稿（非精选且无音频）在后。
    # 精选（featured）按 featured.json 顺序置顶，不再强制有音频——优秀无音频科普也可加精；
    # 非精选的有音频成品按 created 倒序。只给布尔、不返回名次。
    featured = _load_featured()
    forder = {fn: i for i, fn in enumerate(featured)}
    for it in items:
        it["featured"] = it["name"] in forder

    def _key(it):
        if it["featured"]:  # 精选（含无音频科普），置顶
            return (0, forder[it["name"]], 0.0)
        if it["has_audio"]:  # 其余有音频成品
            return (1, 0, -it["created"])
        return (2, 0, -it["created"])  # 草稿
    items.sort(key=_key)

    # 杂志拼贴成片（D55）：独立目录、Canvas 引擎，无 const PAGES / 音频，单独标 kind，
    # 不参与上面的 featured/音频排序；前端据此渲染独立"杂志拼贴"分区。
    collage_dir = os.path.join(ROOT, "static", "collage")
    collage_items = []
    if os.path.isdir(collage_dir):
        for fn in os.listdir(collage_dir):
            if not fn.endswith(".html") or fn == "index.html":
                continue
            fp = os.path.join(collage_dir, fn)
            ctitle = ""
            try:
                head = open(fp, encoding="utf-8", errors="ignore").read(4000)
                m = re.search(r"<title>(.*?)</title>", head, re.S | re.I)
                if m:
                    ctitle = m.group(1).strip()
            except OSError:
                pass
            st = os.stat(fp)
            collage_items.append({
                "name": fn, "url": "/collage/" + fn, "title": ctitle,
                "pages": 0, "mtime": st.st_mtime, "created": st.st_mtime,
                "has_audio": False, "featured": False, "kind": "collage",
                "time": time.strftime("%Y-%m-%d %H:%M", time.localtime(st.st_mtime)),
                "size": st.st_size})
    collage_items.sort(key=lambda it: -it["created"])
    items.extend(collage_items)
    return JSONResponse(items, headers=NO_STORE)


@app.get("/")
def index():
    # no-store：让 Cloudflare 不缓存首页 HTML，前端改动回源即时生效
    return FileResponse(
        os.path.join(ROOT, "index.html"),
        headers={"Cache-Control": "no-store, no-cache, must-revalidate"},
    )


app.mount("/courses", StaticFiles(directory=OUT_DIR), name="courses")


# ================= Beta 实验室（独立链路，不改动/不影响上方稳定引擎）=================
import re
BETA_DIR = os.path.join(ROOT, "static", "beta")
BETA_LOG_DIR = os.path.join(ROOT, "beta_logs")
os.makedirs(BETA_DIR, exist_ok=True)
os.makedirs(BETA_LOG_DIR, exist_ok=True)
BETA_TASKS = {}
_BETA_LOCK = threading.Lock()


class BetaIn(BaseModel):
    topic: str


def _beta_public(t):
    proc = t["proc"]
    rc = proc.poll()
    status = "running" if rc is None else ("done" if rc == 0 else "error")
    stem, passed = None, None
    log_txt = ""
    try:
        log_txt = open(t["log"], encoding="utf-8", errors="replace").read()
        m = re.search(r"STEM=(\w+)", log_txt)
        if m:
            stem = m.group(1)
        mp = re.search(r"PASSED=(True|False)", log_txt)
        if mp:
            passed = mp.group(1) == "True"
    except Exception:
        pass
    tail = log_txt[-1500:]
    return {"id": t["id"], "topic": t["topic"], "status": status,
            "stem": stem, "passed": passed, "log": tail}


@app.post("/api/beta")
def start_beta(body: BetaIn):
    topic = body.topic.strip()
    if not topic:
        return {"ok": False, "error": "主题不能为空"}
    tid = uuid.uuid4().hex[:10]
    log_path = os.path.join(BETA_LOG_DIR, tid + ".log")
    args = [sys.executable, "-u", "beta_orchestrator.py", topic]
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    env["NO_PROXY"] = "*"
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    lf = open(log_path, "wb")
    proc = subprocess.Popen(args, cwd=ROOT, stdout=lf, stderr=subprocess.STDOUT,
                            env=env, creationflags=creationflags)
    with _BETA_LOCK:
        BETA_TASKS[tid] = {"id": tid, "topic": topic, "proc": proc,
                           "log": log_path, "logfile": lf, "started": time.time()}
    return {"ok": True, "id": tid}


@app.get("/api/beta/{tid}")
def get_beta(tid: str):
    if tid not in BETA_TASKS:
        return JSONResponse({"ok": False, "error": "Beta 任务不存在"}, headers=NO_STORE)
    return JSONResponse(_beta_public(BETA_TASKS[tid]), headers=NO_STORE)


def _beta_disk_items():
    """扫描 static/beta 下的产物文件（BETA_TASKS 内存态在重启后会丢失，磁盘文件仍在）。
    主题与客观门结果从 beta_runs/<stem>.json 读取，读不到则用文件名兜底。"""
    items = []
    try:
        names = [n for n in os.listdir(BETA_DIR) if n.endswith(".html")]
    except Exception:
        return items
    for name in names:
        stem = name[:-5]
        topic, passed = None, None
        rpt = os.path.join(ROOT, "beta_runs", stem + ".json")
        try:
            rj = json.load(open(rpt, encoding="utf-8"))
            topic = rj.get("topic")
            passed = rj.get("passed")
        except Exception:
            pass
        try:
            mtime = os.path.getmtime(os.path.join(BETA_DIR, name))
        except Exception:
            mtime = 0
        items.append({"id": stem, "topic": topic or stem, "status": "done",
                      "stem": stem, "passed": passed, "log": "", "mtime": mtime})
    return items


@app.get("/api/beta")
def list_beta():
    # 先放磁盘产物，再用内存任务覆盖同 stem（内存含实时状态/日志，优先级更高）
    merged = {it["stem"]: it for it in _beta_disk_items()}
    for t in BETA_TASKS.values():
        pub = _beta_public(t)
        key = pub.get("stem") or pub["id"]
        pub["mtime"] = t.get("started", time.time())
        merged[key] = pub
    out = sorted(merged.values(), key=lambda x: x.get("mtime", 0), reverse=True)
    return JSONResponse(out, headers=NO_STORE)


app.mount("/beta", StaticFiles(directory=BETA_DIR), name="beta")


# ================= 叙事版（滚动分幕，独立链路，不改动/不影响上方稳定引擎与 Beta 实验台）=================
STORY_DIR = os.path.join(ROOT, "static", "story")
STORY_LOG_DIR = os.path.join(ROOT, "story_logs")
STORY_RUNS_DIR = os.path.join(ROOT, "story_runs")
os.makedirs(STORY_DIR, exist_ok=True)
os.makedirs(STORY_LOG_DIR, exist_ok=True)
os.makedirs(STORY_RUNS_DIR, exist_ok=True)
STORY_TASKS = {}
_STORY_LOCK = threading.Lock()


class StoryIn(BaseModel):
    topic: str


def _story_public(t):
    proc = t["proc"]
    rc = proc.poll()
    status = "running" if rc is None else ("done" if rc == 0 else "error")
    stem, passed = None, None
    log_txt = ""
    try:
        log_txt = open(t["log"], encoding="utf-8", errors="replace").read()
        m = re.search(r"STEM=(\w+)", log_txt)
        if m:
            stem = m.group(1)
        mp = re.search(r"PASSED=(True|False)", log_txt)
        if mp:
            passed = mp.group(1) == "True"
    except Exception:
        pass
    return {"id": t["id"], "topic": t["topic"], "status": status,
            "stem": stem, "passed": passed, "log": log_txt[-1500:]}


def _story_disk_items():
    """扫描 static/story 产物（STORY_TASKS 内存态重启即丢），topic/passed 从 story_runs 读。"""
    items = []
    try:
        names = [n for n in os.listdir(STORY_DIR) if n.endswith(".html")]
    except Exception:
        return items
    for name in names:
        stem = name[:-5]
        topic, passed = None, None
        rpt = os.path.join(STORY_RUNS_DIR, stem + ".json")
        try:
            rj = json.load(open(rpt, encoding="utf-8"))
            topic = rj.get("topic")
            passed = rj.get("passed")
        except Exception:
            pass
        try:
            mtime = os.path.getmtime(os.path.join(STORY_DIR, name))
        except Exception:
            mtime = 0
        items.append({"id": stem, "topic": topic or stem, "status": "done",
                      "stem": stem, "passed": passed, "log": "", "mtime": mtime})
    return items


@app.post("/api/story")
def start_story(body: StoryIn):
    topic = body.topic.strip()
    if not topic:
        return {"ok": False, "error": "主题不能为空"}
    tid = uuid.uuid4().hex[:10]
    log_path = os.path.join(STORY_LOG_DIR, tid + ".log")
    args = [sys.executable, "-u", "story_orchestrator.py", topic]
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    env["NO_PROXY"] = "*"
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    lf = open(log_path, "wb")
    proc = subprocess.Popen(args, cwd=ROOT, stdout=lf, stderr=subprocess.STDOUT,
                            env=env, creationflags=creationflags)
    with _STORY_LOCK:
        STORY_TASKS[tid] = {"id": tid, "topic": topic, "proc": proc,
                            "log": log_path, "logfile": lf, "started": time.time()}
    return {"ok": True, "id": tid}


@app.get("/api/story/{tid}")
def get_story(tid: str):
    if tid not in STORY_TASKS:
        return JSONResponse({"ok": False, "error": "叙事任务不存在"}, headers=NO_STORE)
    return JSONResponse(_story_public(STORY_TASKS[tid]), headers=NO_STORE)


@app.get("/api/story")
def list_story():
    merged = {it["stem"]: it for it in _story_disk_items()}
    for t in STORY_TASKS.values():
        pub = _story_public(t)
        key = pub.get("stem") or pub["id"]
        pub["mtime"] = t.get("started", time.time())
        merged[key] = pub
    out = sorted(merged.values(), key=lambda x: x.get("mtime", 0), reverse=True)
    return JSONResponse(out, headers=NO_STORE)


app.mount("/story", StaticFiles(directory=STORY_DIR), name="story")

# 确定性杂志拼贴链路（D53 起，D54 幕内分步）：独立静态目录，与正式课件/Beta/叙事版隔离
# html=True：访问 /collage/ 时返回目录内自动生成的 index.html 索引页（见 _build_collage_index.py）
COLLAGE_DIR = os.path.join(ROOT, "static", "collage")
os.makedirs(COLLAGE_DIR, exist_ok=True)
app.mount("/collage", StaticFiles(directory=COLLAGE_DIR, html=True), name="collage")

# ===== 拼贴上传生成链路（D56）：上传文档 + 一句话 → 现有 GPT 编排 → 客观门 → 成片 =====
COLLAGE_LOG_DIR = os.path.join(ROOT, "_collage_logs")
COLLAGE_SOURCE_DIR = os.path.join(COLLAGE_DIR, "source")
os.makedirs(COLLAGE_LOG_DIR, exist_ok=True)
os.makedirs(COLLAGE_SOURCE_DIR, exist_ok=True)
COLLAGE_TASKS = {}
_COLLAGE_LOCK = threading.Lock()
COLLAGE_STATE_PATH = os.path.join(ROOT, "collage_tasks.json")
COLLAGE_ALLOWED_EXT = {".pdf", ".txt", ".docx"}
COLLAGE_MAX_BYTES = 20 * 1024 * 1024


def _persist_collage():
    """任务可序列化字段落盘，供 server 重启后认领在跑的生成进程。"""
    data = []
    for t in COLLAGE_TASKS.values():
        proc = t.get("proc")
        pid = proc.pid if proc is not None else t.get("pid")
        data.append({"id": t.get("id"), "topic": t.get("topic"),
                     "brief": t.get("brief"), "source": t.get("source"),
                     "log": t.get("log"), "started": t.get("started"), "pid": pid})
    tmp = COLLAGE_STATE_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(tmp, COLLAGE_STATE_PATH)


def _recover_collage():
    """启动时从磁盘恢复任务，按 pid 判断生成进程是否仍在运行。"""
    if not os.path.exists(COLLAGE_STATE_PATH):
        return
    try:
        data = json.load(open(COLLAGE_STATE_PATH, encoding="utf-8"))
    except Exception:
        return
    for rec in data:
        t = dict(rec)
        t["proc"] = None
        t["logfile"] = None
        t["orphan"] = True
        t["recovered"] = _pid_alive(rec.get("pid"))
        COLLAGE_TASKS[rec["id"]] = t


_recover_collage()


def _collage_public(t):
    proc = t.get("proc")
    if proc is not None:
        rc = proc.poll()
    elif t.get("orphan"):
        rc = None if _pid_alive(t.get("pid")) else 0
    else:
        rc = t.get("returncode")
    if rc is not None and t.get("logfile") and not t.get("_closed"):
        try:
            t["logfile"].close()
        except Exception:
            pass
        t["_closed"] = True
    status = "running" if rc is None else ("done" if rc == 0 else "failed")

    log = ""
    try:
        log = open(t["log"], encoding="utf-8", errors="replace").read()
    except Exception:
        pass
    stages = re.findall(r"={5,}\s*(.+?)\s*={5,}", log)
    stem = None
    m = re.search(r"STEM=(\w+)", log)
    if m:
        stem = m.group(1)
    course_url = "/collage/%s.html" % stem if stem else None
    script_url = "/collage/%s.md" % stem if stem else None
    if t.get("orphan") and rc == 0 and not course_url:
        status = "failed"
    errors = []
    em = re.search(r"ERROR:\s*(.+)", log)
    if em:
        errors.append(em.group(1).strip())
    return {"id": t["id"], "topic": t.get("topic", ""), "brief": t.get("brief", ""),
            "status": status, "stages": stages, "log": log, "course_url": course_url,
            "errors": errors, "script_url": script_url,
            "started": time.strftime("%H:%M:%S", time.localtime(t.get("started", time.time())))}


@app.post("/api/collage/generate")
async def start_collage(file: UploadFile | None = File(None),
                        brief: str = Form(""), topic: str = Form("")):
    brief = (brief or "").strip()
    topic = (topic or "").strip()
    if not brief:
        return JSONResponse({"ok": False, "error": "一句话要求必填"}, headers=NO_STORE)

    tid = uuid.uuid4().hex[:10]
    saved_source = ""
    if file is not None and file.filename:
        ext = os.path.splitext(file.filename)[1].lower()
        if ext not in COLLAGE_ALLOWED_EXT:
            return JSONResponse({"ok": False, "error": "仅支持 PDF / TXT / DOCX"}, headers=NO_STORE)
        data = await file.read()
        if len(data) > COLLAGE_MAX_BYTES:
            return JSONResponse({"ok": False, "error": "文件超过 20MB"}, headers=NO_STORE)
        saved_source = os.path.join(COLLAGE_SOURCE_DIR, tid + ext)
        with open(saved_source, "wb") as f:
            f.write(data)
    elif not topic:
        return JSONResponse({"ok": False, "error": "未上传文档时主题必填"}, headers=NO_STORE)

    stem = "collage_" + time.strftime("%m%d%H%M%S") + uuid.uuid4().hex[:4]
    out_html = os.path.join(COLLAGE_DIR, stem + ".html")
    out_json = os.path.join(COLLAGE_DIR, stem + ".json")
    out_script = os.path.join(COLLAGE_DIR, stem + ".md")

    args = [sys.executable, "-u", "run_collage.py",
            "--brief", brief, "--out-html", out_html, "--out-json", out_json,
            "--out-script", out_script]
    if topic:
        args += ["--topic", topic]
    if saved_source:
        args += ["--source", saved_source]

    log_path = os.path.join(COLLAGE_LOG_DIR, tid + ".log")
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    env["NO_PROXY"] = "*"
    env["WF_RUN_ID"] = tid
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    lf = open(log_path, "wb")
    proc = subprocess.Popen(args, cwd=ROOT, stdout=lf, stderr=subprocess.STDOUT,
                            env=env, creationflags=creationflags)
    with _COLLAGE_LOCK:
        COLLAGE_TASKS[tid] = {"id": tid, "topic": topic, "brief": brief,
                              "source": saved_source, "proc": proc,
                              "log": log_path, "logfile": lf, "started": time.time()}
    _persist_collage()
    return {"ok": True, "id": tid}


@app.get("/api/collage/{tid}")
def get_collage(tid: str):
    if tid not in COLLAGE_TASKS:
        return JSONResponse({"ok": False, "error": "拼贴任务不存在"}, headers=NO_STORE)
    return JSONResponse(_collage_public(COLLAGE_TASKS[tid]), headers=NO_STORE)


@app.get("/api/collage")
def list_collage():
    out = [_collage_public(t) for t in COLLAGE_TASKS.values()]
    out.sort(key=lambda x: x.get("started", ""), reverse=True)
    return JSONResponse(out, headers=NO_STORE)
