# -*- coding: utf-8 -*-
"""火山引擎豆包语音大模型 TTS —— 讲课视频模式（一条完整音轨 + 时间点驱动画面）。

流程：
  lecture.json 连贯讲稿 → 逐段合成 mp3 → ffprobe 取时长 →
  ffmpeg 无缝拼接成一条 full.mp3 → 计算每步边界 cuts → 写 manifest。

设计约束：
- 纯 urllib 调 TTS（本机无 requests/httpx），ProxyHandler({}) 直连；
  ffmpeg/ffprobe 用 subprocess 调用，避免 shell 转义。
- 生成时一次性合成、静态托管，零服务器运行成本；无用户系统/数据库。
- 一条完整音频，播放端不再逐段加载，彻底消除段间加载停顿。
"""
import base64
import json
import os
import re
import subprocess
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.abspath(__file__))
COURSES_DIR = os.path.join(ROOT, "static", "courses")
AUDIO_ROOT = os.path.join(COURSES_DIR, "audio")
TTS_CONFIG = os.path.join(ROOT, "tts_config.json")
ENDPOINT = "https://openspeech.bytedance.com/api/v3/tts/unidirectional"
from _paths import FFMPEG_BIN as BIN  # 自动探测：FFMPEG_BIN 环境变量 > C:\ffmpeg\*\bin > PATH
FFMPEG = os.path.join(BIN, "ffmpeg.exe")
FFPROBE = os.path.join(BIN, "ffprobe.exe")

DEFAULT_SPEAKER = "zh_female_yingyujiaoxue_uranus_bigtts"
RETRY_CODES = {55000000}


# ---------- 配置 ----------
def load_tts_config():
    if not os.path.exists(TTS_CONFIG):
        raise SystemExit("缺少 tts_config.json，参考 tts_config.example.json 填写。")
    cfg = json.load(open(TTS_CONFIG, encoding="utf-8"))
    if not cfg.get("api_key"):
        raise SystemExit("tts_config.json 缺少必需字段：api_key")
    cfg.setdefault("resource_id", "seed-tts-2.0")
    cfg.setdefault("speaker", DEFAULT_SPEAKER)
    cfg.setdefault("format", "mp3")
    cfg.setdefault("sample_rate", 24000)
    cfg.setdefault("speech_rate", 0)
    cfg.setdefault("loudness_rate", 0)
    cfg.setdefault("emotion", None)
    cfg.setdefault("emotion_scale", 4)
    cfg.setdefault("timeout", 90)
    return cfg


# ---------- 课件 / 讲稿 ----------
def extract_pages(html):
    m = re.search(r"const PAGES\s*=\s*", html)
    if not m:
        raise ValueError("找不到 const PAGES")
    pages, _ = json.JSONDecoder().raw_decode(html, m.end())
    return pages


def _as_int(v):
    return v if isinstance(v, int) else int(v)


def build_step_index(pages):
    """从 PAGES 展开扁平步骤：key + 0 基 pi + 1 基 si。"""
    idx = []
    for pi, pg in enumerate(pages):
        for si in range(1, _as_int(pg["s"]) + 1):
            idx.append({"key": "p%02d_%d" % (pi + 1, si), "pi": pi, "si": si})
    return idx


def load_lecture(out_dir, pages):
    """读 lecture.json，返回与 step_index 对齐的文本列表。"""
    lp = os.path.join(out_dir, "lecture.json")
    if not os.path.exists(lp):
        raise SystemExit("缺少 lecture.json，请先运行 lecture_gen.py 生成连贯讲稿。")
    lec = json.load(open(lp, encoding="utf-8"))
    text_map = {s["key"]: s["text"] for s in lec["steps"]}
    index = build_step_index(pages)
    missing = [s["key"] for s in index if s["key"] not in text_map]
    if missing:
        raise RuntimeError("lecture.json 缺少步骤：%s" % missing)
    return [text_map[s["key"]] for s in index], index


# ---------- 单段合成（V3） ----------
def _raw_post(payload, cfg):
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(ENDPOINT, data=data, method="POST")
    req.add_header("X-Api-Key", cfg["api_key"])
    req.add_header("X-Api-Resource-Id", cfg["resource_id"])
    req.add_header("Content-Type", "application/json")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(req, timeout=cfg["timeout"]) as r:
        return r.read().decode("utf-8")


def parse_stream(text):
    dec = json.JSONDecoder()
    n = len(text)
    i = 0
    audio = b""
    words = []
    finished = False
    err = None
    while i < n:
        while i < n and text[i] in " \t\r\n":
            i += 1
        if i >= n:
            break
        obj, i = dec.raw_decode(text, i)
        code = obj.get("code")
        if code == 20000000:
            finished = True
        if obj.get("data"):
            audio += base64.b64decode(obj["data"])
        sent = obj.get("sentence")
        if sent and sent.get("words"):
            words.extend(sent["words"])
        if code not in (0, 20000000):
            err = obj
    return audio, finished, err, words


def norm(s):
    """规范化用于触发词匹配：去标点/空白、小写；中文（UNICODE 下为 \\w）保留。"""
    return re.sub(r"[\s\W_]+", "", s, flags=re.UNICODE).lower()


def _cue_parts(cue):
    """把触发词拆成匹配单元：连续英文=一个整词单元，中文逐字单元。"""
    return re.findall(r"[a-z]+|[^\sa-z]", norm(cue))


def align_marks_for_step(step_marks, words, cut, strict=True):
    """对齐 cue 到该段 words，返回带完整音轨绝对时间的标记。

    英文按整词边界匹配（避免 he 命中 whether 内部）；中文逐字、短语可跨 word。
    默认顺序游标（同一 step 内从上一命中位置之后找）；marker 可显式 cue_occ
    指定在整段里第几个匹配，用于触发词多次出现且需跳过时。

    strict=True（默认）：任一标记找不到就 raise，供手工/单页严格校验。
    strict=False：单个标记找不到就跳过并记入 dropped，返回 (out, dropped)，
    保证一个标记对不上不会让整节课中断。
    """
    units = []
    for wi, w in enumerate(words):
        nw = norm(w.get("word", ""))
        if re.search(r"[a-z]", nw):
            units.append((nw, wi))
        else:
            for ch in nw:
                units.append((ch, wi))
    toks = [u for u, _ in units]
    out = []
    dropped = []
    cursor = 0
    for m in step_marks:
        parts = _cue_parts(m["cue"])
        matches = [s for s in range(0, len(toks) - len(parts) + 1)
                   if toks[s:s + len(parts)] == parts]
        if not matches:
            msg = "标记触发词未找到：%s cue=%r" % (m["key"], m["cue"])
            if strict:
                raise RuntimeError(msg)
            dropped.append({"key": m["key"], "cue": m["cue"], "reason": msg})
            continue
        if m.get("cue_occ"):
            if m["cue_occ"] > len(matches):
                msg = "cue_occ 越界：%s cue=%r occ=%d 实际匹配%d" % (
                    m["key"], m["cue"], m["cue_occ"], len(matches))
                if strict:
                    raise RuntimeError(msg)
                dropped.append({"key": m["key"], "cue": m["cue"], "reason": msg})
                continue
            hit_pos = matches[m["cue_occ"] - 1]
        else:
            later = [s for s in matches if s >= cursor]
            if not later:
                msg = "顺序游标已越过触发词：%s cue=%r，可改用 cue_occ" % (m["key"], m["cue"])
                if strict:
                    raise RuntimeError(msg)
                dropped.append({"key": m["key"], "cue": m["cue"], "reason": msg})
                continue
            hit_pos = later[0]
        cursor = hit_pos + len(parts)
        wi = units[hit_pos][1]
        end_wi = units[hit_pos + len(parts) - 1][1]
        rec = dict(m)
        rec["t"] = round(cut + words[wi]["startTime"], 3)
        rec["te"] = round(cut + words[end_wi]["endTime"], 3)
        rec["hit"] = words[wi].get("word", "")
        out.append(rec)
    return (out, dropped) if not strict else out


def synthesize_one(text, cfg, retries=3):
    audio_params = {
        "format": cfg["format"],
        "sample_rate": cfg["sample_rate"],
        "speech_rate": cfg["speech_rate"],
        "loudness_rate": cfg["loudness_rate"],
        "enable_subtitle": True,
    }
    if cfg.get("emotion"):
        audio_params["emotion"] = cfg["emotion"]
        audio_params["emotion_scale"] = cfg["emotion_scale"]
    payload = {
        "user": {"uid": "courseware"},
        "req_params": {
            "text": text,
            "speaker": cfg["speaker"],
            "audio_params": audio_params,
        },
    }
    last = None
    for attempt in range(retries):
        try:
            body = _raw_post(payload, cfg)
            raw, _fin, err, words = parse_stream(body)
            if err is not None:
                last = err
                if err.get("code") not in RETRY_CODES:
                    break
            elif raw:
                return raw, words
            else:
                last = {"error": "空音频"}
        except urllib.error.HTTPError as e:
            last = {"http": e.code, "body": e.read().decode("utf-8", "replace")[:300]}
            if e.code in (401, 403):
                break
        except urllib.error.URLError as e:
            last = {"error": repr(e)}
        time.sleep(1.5 * (attempt + 1))
    raise RuntimeError("合成失败：%r | 文本：%s" % (last, text[:30]))


# ---------- ffprobe / ffmpeg ----------
def probe_duration(path):
    out = subprocess.run(
        [FFPROBE, "-v", "error", "-show_entries", "format=duration",
         "-of", "csv=p=0", path],
        capture_output=True, text=True, check=True)
    return float(out.stdout.strip())


def concat_full(seg_paths, full_path):
    """写 concat 列表，用 ffmpeg 重新编码拼接，保证完全无缝。"""
    list_path = os.path.join(os.path.dirname(full_path), "_concat.txt")
    with open(list_path, "w", encoding="utf-8") as f:
        for p in seg_paths:
            f.write("file '%s'\n" % p.replace("\\", "/").replace("'", "\\'"))
    subprocess.run(
        [FFMPEG, "-y", "-f", "concat", "-safe", "0", "-i", list_path,
         "-c:a", "libmp3lame", "-q:a", "2", full_path],
        capture_output=True, check=True)
    os.remove(list_path)


# ---------- 主流程 ----------
def load_marker_defs():
    try:
        import _markers_src
    except Exception:
        return []
    return list(_markers_src.MARKS)


def marker_defs_from_pages(pages):
    """把各页 DeepSeek 自动生成的 marks（按本页 si 绑定）展开成全局 marker 定义。
    输出字段与手工 _markers_src 一致，可直接喂 align_marks_for_step。"""
    out = []
    for pi, pg in enumerate(pages):
        for mk in pg.get("marks") or []:
            si = _as_int(mk["si"])
            rec = {
                "key": "p%02d_%d" % (pi + 1, si),
                "cue": mk.get("cue") or mk["text"],
                "text": mk["text"],
                "kind": mk["kind"],
            }
            for f in ("scope", "occ", "cue_occ", "color"):
                if mk.get(f) is not None:
                    rec[f] = mk[f]
            out.append(rec)
    return out


def _clean_marker(r):
    o = {"t": r["t"], "te": r["te"], "kind": r["kind"], "text": r["text"]}
    for f in ("scope", "occ", "color"):
        if r.get(f) is not None:
            o[f] = r[f]
    return o


def synth_course(course_html_path, cfg, force=False):
    stem = os.path.splitext(os.path.basename(course_html_path))[0]
    out_dir = os.path.join(AUDIO_ROOT, stem)
    os.makedirs(out_dir, exist_ok=True)

    pages = extract_pages(open(course_html_path, encoding="utf-8").read())
    texts, index = load_lecture(out_dir, pages)

    # 优先用页面自动生成的 marks；页面没有 marks（如旧手工产物）才回退 _markers_src
    auto_marks = marker_defs_from_pages(pages)
    marker_defs = auto_marks if auto_marks else load_marker_defs()
    marks_by_key = {}
    for m in marker_defs:
        marks_by_key.setdefault(m["key"], []).append(m)

    words_path = os.path.join(out_dir, "words.json")
    words_cache = (json.load(open(words_path, encoding="utf-8"))
                   if os.path.exists(words_path) else {})

    seg_paths = []
    cuts = []
    acc = 0.0
    new_count = 0
    all_markers = []
    all_dropped = []
    for step, text in zip(index, texts):
        key = step["key"]
        seg = os.path.join(out_dir, key + ".mp3")
        # 段缺失、或缺少该段词时间戳（旧产物）时重新合成，保证能对齐重点
        if force or not os.path.exists(seg) or key not in words_cache:
            raw, words = synthesize_one(text, cfg)
            open(seg, "wb").write(raw)
            words_cache[key] = words
            new_count += 1
        words = words_cache[key]
        cut = round(acc, 3)
        cuts.append(cut)
        if key in marks_by_key:
            aligned, dropped = align_marks_for_step(
                marks_by_key[key], words, cut, strict=False)
            all_markers.extend(aligned)
            all_dropped.extend(dropped)
        seg_paths.append(seg)
        acc += probe_duration(seg)

    json.dump(words_cache, open(words_path, "w", encoding="utf-8"),
              ensure_ascii=False)

    full_path = os.path.join(out_dir, "full.mp3")
    concat_full(seg_paths, full_path)

    all_markers.sort(key=lambda r: r["t"])
    manifest = {
        "full": "/courses/audio/%s/full.mp3" % stem,
        "cuts": cuts,
        "steps": index,
        "duration": round(probe_duration(full_path), 3),
        "markers": [_clean_marker(r) for r in all_markers],
        "dropped": all_dropped,
    }
    mf = os.path.join(out_dir, "manifest.json")
    json.dump(manifest, open(mf, "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)
    if all_dropped:
        print("  [跳过] %d 个标记未能对齐：" % len(all_dropped))
        for d in all_dropped:
            print("    -", d["key"], d["cue"], "|", d["reason"])
    return manifest, mf, new_count


def plan_course(course_html_path):
    pages = extract_pages(open(course_html_path, encoding="utf-8").read())
    out_dir = os.path.join(
        AUDIO_ROOT, os.path.splitext(os.path.basename(course_html_path))[0])
    texts, _ = load_lecture(out_dir, pages)
    return list(zip(build_step_index(pages), texts))


def _find_course(name):
    if os.path.exists(name):
        return name
    fp = os.path.join(COURSES_DIR, name)
    if os.path.exists(fp):
        return fp
    if not name.endswith(".html"):
        fp2 = fp + ".html"
        if os.path.exists(fp2):
            return fp2
    raise SystemExit("找不到课件：%s" % name)


if __name__ == "__main__":
    import sys
    if len(sys.argv) < 2:
        raise SystemExit("用法：python tts_volc.py <课件名或路径> [--force] [--dry-run]")
    target = _find_course(sys.argv[1])
    if "--dry-run" in sys.argv:
        plan = plan_course(target)
        print("dry-run：共 %d 步，讲稿与步骤对齐" % len(plan))
        for step, text in plan[:5]:
            print(" ", step["key"], "(%d字)" % len(text), text[:32])
        if len(plan) > 5:
            print("  …（其余 %d 步略）" % (len(plan) - 5))
        sys.exit(0)
    do_force = "--force" in sys.argv
    cfg = load_tts_config()
    print("音色：%s | 完整音轨模式" % cfg["speaker"])
    manifest, mf, n = synth_course(target, cfg, force=do_force)
    print("新合成 %d 段；完整音轨时长 %.1f 秒；manifest：%s"
          % (n, manifest["duration"], mf))
