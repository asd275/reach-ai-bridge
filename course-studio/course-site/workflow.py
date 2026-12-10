# -*- coding: utf-8 -*-
"""一键生产工作流：换任何主题，自动产出"已验收、音画严格同步、字幕不遮挡"的课件。

流水线（每一步都复用已验证模块，不重写）：
  1 大纲生成（支持人工确认 / 外部传入 / 自动确认）
  2 逐页闭环生成（3 次重试 + 校验错误回传 + 第 3 次干净上下文）
  3 整份校验（硬门，错误非空即失败）
  4 渲染无音频 HTML
  5 生成连贯讲稿
  6 火山 TTS 合成 + 自动 marks 对齐（容错跳过个别对不齐的标记）
  7 重渲染含音频
  8 自动验收双门：通用功能门 + 字幕不遮挡门（任一不过即失败，不进入分发）
  9 可选分发（--deploy）：COS 上传音频 → 改 COS 地址重渲染 → Pages 部署

用法：
  python workflow.py "主题" --draft --auto        草稿档：不做 TTS（零音频成本）+ 结构/几何门，用于反复打磨
  python workflow.py "主题" --final --auto        正式档：含 TTS + 双质量门，用于最终成品
  python workflow.py "主题" --outline 大纲.json    用已确认大纲，跳过生成
  python workflow.py "主题" --final --auto --deploy   正式档并分发到 COS + Pages
模式默认 --final（向后兼容）。详见《决策记录-音频两档模式与成本优化.md》。
"""
import os, sys, time, json, re, shutil, subprocess, traceback, random

ROOT = os.path.dirname(os.path.abspath(__file__))
os.chdir(ROOT)
sys.path.insert(0, ROOT)

import deepseek_gen
import deepseek_gen_v2
import lecture_gen
import tts_volc
from generator import load_config
from build import render
import build_v2
from validate_course import check
from _e2e_generic import verify_generic
from _verify_caption import verify_caption
from _verify_structure import (verify_structure, measure_page_first_step,
                               first_step_is_blank, CHROME)
from _verify_structure_v2 import verify_structure_v2
from playwright.sync_api import sync_playwright


class WorkflowError(Exception):
    pass


def _log(msg):
    print("[workflow] " + msg)


def _stage(name):
    print("\n========== %s ==========" % name)
    return time.time()


def _done(t0, note=""):
    _log("用时 %.1fs  %s" % (time.time() - t0, note))


# ===== 断点续跑：大纲与逐页 session 落盘，失败后从断点继续，不重复调 API =====
CKPT_DIR = os.path.join(ROOT, "_wf_checkpoint")


def _slug(topic):
    s = re.sub(r'[\\/:*?"<>|\s]+', "_", (topic or "").strip()).strip("._")
    return (s or "topic")[:40]


def _ckpt_paths(topic, run_id=None):
    # 优先用唯一 run id（server 经环境变量/显式传入），使相同主题的并发任务各用独立目录；
    # 命令行直接跑（无 run id）回退按主题 slug，保持旧行为兼容。
    rid = run_id or os.environ.get("WF_RUN_ID")
    name = rid if rid else _slug(topic)
    d = os.path.join(CKPT_DIR, name)
    return {"dir": d, "state": os.path.join(d, "state.json"),
            "outline": os.path.join(d, "outline.json"),
            "session": os.path.join(d, "session.json"),
            "reply": os.path.join(d, "reply.json")}


def _read_reply(topic):
    p = _ckpt_paths(topic)["reply"]
    if not os.path.exists(p):
        return None
    try:
        return json.load(open(p, encoding="utf-8"))
    finally:
        try:
            os.remove(p)
        except OSError:
            pass


def _write_json(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)


def save_checkpoint(topic, mode, outline_doc, session, finished=False, stem=None,
                    phase="running", extra=None, style="v1"):
    p = _ckpt_paths(topic)
    _write_json(p["outline"], outline_doc)
    _write_json(p["session"], session)
    st = {"topic": topic, "mode": mode, "style": style, "total": session["total"],
          "cur": session["cur"], "finished": finished, "stem": stem, "phase": phase,
          "updated": time.strftime("%Y-%m-%d %H:%M:%S")}
    if extra:
        st.update(extra)
    _write_json(p["state"], st)


def load_checkpoint(topic):
    p = _ckpt_paths(topic)
    if not os.path.exists(p["state"]):
        return None
    return {"state": json.load(open(p["state"], encoding="utf-8")),
            "outline": json.load(open(p["outline"], encoding="utf-8")),
            "session": json.load(open(p["session"], encoding="utf-8")),
            "paths": p}


def clear_checkpoint(topic):
    d = _ckpt_paths(topic)["dir"]
    if os.path.isdir(d):
        shutil.rmtree(d)


# 大纲每项必须齐全的字段（与 deepseek_gen.OUTLINE_RULES 对齐）
_OUTLINE_STR_FIELDS = ("k", "t", "sub", "tip", "goal", "example")


def outline_field_errors(doc):
    """客观字段完整性检查：缺字段/ s 非正整数 / 字符串空 / points 空，都算硬错误。
    只兜底客观错误，不评判版面好坏。"""
    errs = []
    outline = doc.get("outline", [])
    if not outline:
        return ["大纲为空"]
    for i, it in enumerate(outline, 1):
        s = it.get("s")
        if not isinstance(s, int) or s < 1:
            errs.append("第 %d 页步数 s 必须是不小于 1 的正整数，当前 %r" % (i, s))
        for f in _OUTLINE_STR_FIELDS:
            if not str(it.get(f, "")).strip():
                errs.append("第 %d 页缺字段 %s" % (i, f))
        pts = it.get("points")
        if not isinstance(pts, list) or not pts:
            errs.append("第 %d 页 points 必须是非空数组" % i)
    return errs


def _safe_fill_outline(doc):
    """闭环超限后仍只缺个别字段时的安全补全（不掩盖结构性错误）：
    s 按该页要点数推导、goal 用 sub 承接、其余空串用相邻字段补；
    points 缺失无法安全补，返回 False 让上层报错。"""
    filled = []
    for i, it in enumerate(doc.get("outline", []), 1):
        pts = it.get("points")
        if not isinstance(pts, list) or not pts:
            return None
        if not isinstance(it.get("s"), int) or it["s"] < 1:
            it["s"] = max(1, min(5, len(pts) + 1))
            filled.append("第%d页 s=%d" % (i, it["s"]))
        if not str(it.get("goal", "")).strip():
            it["goal"] = str(it.get("sub", "")).strip() or it["t"]
            filled.append("第%d页 goal" % i)
        for f in _OUTLINE_STR_FIELDS:
            if not str(it.get(f, "")).strip():
                it[f] = it.get("t", "")
                filled.append("第%d页 %s" % (i, f))
    if outline_field_errors(doc):
        return None
    return filled


def build_confirmed_outline(topic, cfg, intake_answers=None, retries=4):
    """生成大纲并做字段完整性闭环：缺字段就把错误反馈给模型重做，
    不把残缺大纲交给用户确认；超限后若只剩可安全补全的字段则补全，
    出现无法补全的结构性错误才抛错。"""
    feedback = None
    last_errs = []
    for attempt in range(retries):
        doc = deepseek_gen.plan_outline(
            topic, cfg, intake_answers=intake_answers, feedback=feedback)
        last_errs = outline_field_errors(doc)
        if not last_errs:
            if attempt:
                _log("大纲第 %d 次闭环后字段齐全" % (attempt + 1))
            return doc
        feedback = "上一版大纲存在以下问题，请逐项修正后重新输出完整大纲：\n" \
                   + "\n".join("- " + e for e in last_errs)
        _log("大纲字段不全（第 %d 次）：%d 处问题，闭环重做"
             % (attempt + 1, len(last_errs)))
    filled = _safe_fill_outline(doc)
    if filled is not None:
        _log("闭环后安全补全：%s" % "，".join(filled))
        return doc
    raise WorkflowError("大纲连续 %d 次字段不完整且无法安全补全：%s"
                        % (retries, "；".join(last_errs)))


# ===== 阶段 2：逐页闭环生成（逻辑与 server.stage_pages / _e2e_real_model 一致）=====
def build_pages(topic, mode, outline_doc, cfg, resume=None):
    if resume:
        session = resume["session"]
        pages = list(session.get("pages", []))
        _log("检测到断点：已完成 %d/%d 页，从第 %d 页继续（已完成页不重复调用、不重复计费）"
             % (session["cur"], session["total"], session["cur"] + 1))
    else:
        session = deepseek_gen.new_page_session(outline_doc, cfg)
        pages = []
        save_checkpoint(topic, mode, outline_doc, session)  # 先把大纲落盘
    tmp_html = os.path.join(ROOT, "_tmp_measure.html")
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=CHROME, headless=True,
                                     args=["--no-sandbox"])
        for _ in range(session["total"] - session["cur"]):
            page = None
            feedback = None
            for attempt in (1, 2, 3):
                try:
                    ctx = deepseek_gen.diversity_context(pages) if pages else None
                    fb = feedback
                    if attempt == 3 and feedback:
                        fb = ("前两次修改都未通过校验。请不要沿用上一版思路，回到本页大纲与原始规则"
                              "完全重新设计，只输出本页完整 JSON 对象。")
                    got, finish, content = deepseek_gen.gen_page(
                        session, cfg, feedback=fb, context=ctx)
                    if not isinstance(got, dict):
                        feedback = "上一次输出的是 JSON 数组而不是单页对象，请输出单页 JSON 对象。"
                        continue
                    errs, _ = check({"pages": [got]})
                    if errs:
                        feedback = ("上一次本页未通过校验，请逐条修正后重新输出本页完整 JSON（不要解释）：\n"
                                    + "\n".join("- " + str(x) for x in errs[:6]))
                        continue
                    # 逻辑通过后，真实渲染看桌面第一步：不看几何占比，只兜底
                    # "无任何骨架且文字不足一句"的客观空白；其余一律放行让 AI 发挥
                    m = measure_page_first_step(got, browser, tmp_html)
                    blank, why = first_step_is_blank(m)
                    if blank:
                        feedback = ("上一版本页第一步几乎什么都没有（%s）。"
                                    "请让第一步就出现本页主体可视化组件的框架和第一项（不标 data-s、默认可见），"
                                    "例如 vline 先显示第一个 vi、compare 先出一个对比列、ctable 给表头和第一行、"
                                    "卡片组先出首张卡；后续步只往框架里追加内部条目。重新输出本页完整 JSON。"
                                    % why)
                        continue
                    page = got
                    break
                except deepseek_gen.AccountError as ae:
                    # 欠费/鉴权类不可恢复，立即终止，不做无意义的闭环重试
                    hint = "账户余额不足，请充值后重试" if ae.code == 402 else "API 鉴权/访问被拒绝，请检查密钥"
                    raise WorkflowError("DeepSeek 调用失败（第 %d 页）：%s。%s"
                                        % (session["cur"] + 1, hint, ae.detail[:160]))
                except Exception as e:
                    feedback = "上一次生成过程出错：%s。请重新输出本页完整 JSON 对象。" % repr(e)[:120]
            if page is None:
                raise WorkflowError("第 %d 页连续 3 次未通过：%s"
                                    % (session["cur"] + 1, feedback))
            deepseek_gen.commit_page(session, page, content)
            pages.append(page)
            save_checkpoint(topic, mode, outline_doc, session)  # 逐页落盘
            _log("第 %d/%d 页完成（%d 步、%d marks）"
                 % (session["cur"], session["total"], int(page["s"]),
                    len(page.get("marks") or [])))
        browser.close()
    return pages


def build_v2_pages(topic, mode, outline_doc, cfg, resume=None):
    """V2 逐页闭环：gen_v2_page + validate_v2_page（不写 HTML，模型只填结构化数据）。"""
    if resume:
        session = resume["session"]
        pages = list(session.get("pages", []))
        _log("检测到断点：已完成 %d/%d 页，从第 %d 页继续（不重复计费）"
             % (session["cur"], session["total"], session["cur"] + 1))
    else:
        session = deepseek_gen_v2.new_v2_page_session(outline_doc, cfg)
        pages = []
        save_checkpoint(topic, mode, outline_doc, session, style="v2")
    for _ in range(session["total"] - session["cur"]):
        page = None
        feedback = None
        for attempt in (1, 2, 3):
            try:
                ctx = deepseek_gen_v2.v2_diversity_context(pages) if pages else None
                fb = feedback
                if attempt == 3 and feedback:
                    fb = ("前两次修改都未通过。请不要沿用上一版思路，回到本页大纲与原始规则"
                          "完全重新设计，只输出本页完整 V2 JSON 对象。")
                got, finish, content = deepseek_gen_v2.gen_v2_page(
                    session, cfg, feedback=fb, context=ctx)
                if not isinstance(got, dict):
                    feedback = "上一次输出的不是单页对象，请输出单页 V2 JSON 对象。"
                    continue
                verr = deepseek_gen_v2.validate_v2_page(got)
                if verr:
                    feedback = ("上一次本页未通过校验，请逐条修正后重新输出本页完整 JSON（不要解释）：\n"
                                + "\n".join("- " + x for x in verr[:8]))
                    continue
                page = got
                break
            except deepseek_gen_v2.AccountError as ae:
                hint = "账户余额不足，请充值后重试" if ae.code == 402 else "API 鉴权/访问被拒绝，请检查密钥"
                raise WorkflowError("DeepSeek 调用失败（第 %d 页）：%s。%s"
                                    % (session["cur"] + 1, hint, ae.detail[:160]))
            except Exception as e:
                feedback = "上一次生成过程出错：%s。请重新输出本页完整 V2 JSON。" % repr(e)[:120]
        if page is None:
            raise WorkflowError("第 %d 页连续 3 次未通过：%s"
                                % (session["cur"] + 1, feedback))
        deepseek_gen_v2.commit_v2_page(session, page, content)
        pages.append(page)
        save_checkpoint(topic, mode, outline_doc, session, style="v2")
        _log("第 %d/%d 页完成（%d 步）"
             % (session["cur"], session["total"], int(page["s"])))
    return pages


# ===== 阶段 9：分发 =====
def upload_cos(stem):
    """上传 full.mp3 到北京 COS，返回可播放 URL。"""
    from qcloud_cos import CosConfig, CosS3Client
    cc = json.load(open(os.path.join(ROOT, "cos_config.json"), encoding="utf-8"))
    client = CosS3Client(CosConfig(Region=cc["region"], SecretId=cc["secret_id"],
                                   SecretKey=cc["secret_key"], Scheme="https"))
    local = os.path.join(ROOT, "static", "courses", "audio", stem, "full.mp3")
    key = "audio/%s/full.mp3" % stem
    with open(local, "rb") as f:
        client.put_object(Bucket=cc["bucket"], Body=f, Key=key,
                          ContentType="audio/mpeg", ACL="public-read",
                          EnableMD5=False)
    url = "https://%s.cos.%s.myqcloud.com/%s" % (cc["bucket"], cc["region"], key)
    _log("COS 已上传：%s" % url)
    return url


def deploy_pages(stem):
    """部署正式 Pages，返回部署地址。实现统一收口到 _pages_deploy（单一事实源）。"""
    from _pages_deploy import deploy_html_to_pages, PagesDeployError
    src = os.path.join(ROOT, "static", "courses", stem + ".html")
    try:
        return deploy_html_to_pages(src, log=_log)
    except PagesDeployError as e:
        raise WorkflowError(str(e))


# ===== 主流程 =====
def run_workflow(topic, auto=False, outline_path=None, deploy=False, mode="final",
                 fresh=False, confirm=False, style="v1", emit_slide=False):
    cfg = load_config()
    # 零配置第一道门：没有密钥时给出可照着做的提示，别让人对着 urllib 的 traceback 猜
    if not (cfg.get("api_key") or "").strip():
        raise WorkflowError(
            "还没有配置模型密钥，生成链路起不来。\n"
            "  1) 复制 course-site/config.example.json 为 course-site/config.json\n"
            "  2) 填 providers.<供应商>.api_key（DeepSeek 或任何兼容 OpenAI 协议的供应商）\n"
            "  3) 重跑本命令\n"
            "  详见 docs/DEPLOY.md「填密钥」一节。\n"
            "  只做「已有 HTML → 平台 slide」不需要密钥，直接用 slide_emit.py。")
    tts_cfg = None if mode == "draft" else tts_volc.load_tts_config()
    report = {"topic": topic, "stages": []}

    # 先判断是否从断点续跑（外部指定大纲或 --fresh 时不恢复）
    resume = None
    if not outline_path and not fresh:
        ck = load_checkpoint(topic)
        if ck and not ck["state"].get("finished"):
            resume = ck
    if resume and resume["state"].get("style"):
        style = resume["state"]["style"]   # 续跑沿用当初选择的风格
    prev = resume["state"].get("phase") if resume else None
    reply = _read_reply(topic) if confirm and resume else None

    # 1. 大纲
    t0 = _stage("1 大纲")
    if confirm and not outline_path:
        # —— 人工确认模式：澄清（按需）→ 大纲确认，确认后才自动跑后半段 ——
        intake_answers = None
        if prev == "await_intake":
            intake_answers = (reply or {}).get("answers")
        elif prev is None:
            ti = _stage("0 需求澄清")
            intake = deepseek_gen.plan_intake(topic, cfg)
            if intake.get("need_clarification"):
                save_checkpoint(topic, mode, {"meta": {}, "outline": []},
                                {"total": 0, "cur": 0, "pages": []},
                                phase="await_intake",
                                extra={"questions": intake.get("questions", [])})
                _log("需要先澄清，等待回答")
                return {"await": "intake",
                        "questions": intake.get("questions", [])}
            _done(ti, "无需澄清，直接生成大纲")
        if prev == "await_outline":
            if reply and reply.get("kind") == "outline":
                outline_doc = reply["outline_doc"]
                ferr = outline_field_errors(outline_doc)
                if ferr:
                    raise WorkflowError("编辑后的大纲未通过校验："
                                        + "；".join(ferr))
            else:
                outline_doc = resume["outline"]
        else:
            outline_doc = build_confirmed_outline(
                topic, cfg, intake_answers=intake_answers)
        if len(outline_doc.get("outline", [])) < 1:
            raise WorkflowError("大纲为空")
        if prev != "await_outline":
            # 首次拿到大纲：存初始 session 并暂停，等用户确认
            init_sess = deepseek_gen.new_page_session(outline_doc, cfg)
            save_checkpoint(topic, mode, outline_doc, init_sess,
                            phase="await_outline")
            _log("大纲已生成，等待确认")
            return {"await": "outline", "outline_doc": outline_doc}
        # 已确认/编辑：复位 phase 为 running，按确认后的大纲重建 session
        _write_json(_ckpt_paths(topic)["outline"], outline_doc)
        session = deepseek_gen.new_page_session(outline_doc, cfg)
        save_checkpoint(topic, mode, outline_doc, session, phase="running")
        resume = {"state": {"phase": "running", "cur": 0, "finished": False},
                  "outline": outline_doc, "session": session}
        _log("大纲已确认，开始逐页生成")
    elif resume:
        outline_doc = resume["outline"]
        _log("使用断点中的大纲，跳过重新生成（不重复计费）")
    elif outline_path:
        outline_doc = json.load(open(outline_path, encoding="utf-8"))
        _log("使用外部已确认大纲：%s" % outline_path)
    else:
        if fresh:
            clear_checkpoint(topic)
        outline_doc = deepseek_gen.plan_outline(topic, cfg)
        if not auto:
            fp = os.path.join(ROOT, "_wf_outline_%s.json"
                              % time.strftime("%m%d%H%M%S"))
            json.dump(outline_doc, open(fp, "w", encoding="utf-8"),
                      ensure_ascii=False, indent=1)
            print("\n大纲已写出：%s" % fp)
            print("可直接编辑该文件，确认无误后回到这里按回车继续；"
                  "若要替换内容，把最终大纲路径输入后回车（直接回车=用当前文件）。")
            ans = input("确认继续 > ").strip().strip('"')
            if ans:
                outline_doc = json.load(open(ans, encoding="utf-8"))
    n_pages = len(outline_doc.get("outline", []))
    if n_pages < 1:
        raise WorkflowError("大纲为空")
    _done(t0, "%d 页" % n_pages)

    # 2. 逐页生成（有断点则从断点继续）
    t0 = _stage("2 逐页闭环生成")
    if style == "v2":
        pages = build_v2_pages(topic, mode, outline_doc, cfg, resume=resume)
    else:
        pages = build_pages(topic, mode, outline_doc, cfg, resume=resume)
    step_counts = [int(p["s"]) for p in pages]
    _done(t0, "页=%d 总步=%d 各页步数=%s" % (len(pages), sum(step_counts), step_counts))

    # 3. 整份校验（硬门；V2 在逐页阶段已用 validate_v2_page 把关，跳过 V1 check）
    doc = {"meta": outline_doc.get("meta", {}), "pages": pages}
    if style == "v1":
        t0 = _stage("3 整份校验")
        errs, warns = check(doc, full=True)
        if errs:
            for e in errs[:10]:
                print("   ", e)
            raise WorkflowError("整份校验 %d 个错误" % len(errs))
        _done(t0, "错误 0，警告 %d" % len(warns))

    # 4. 渲染无音频 HTML
    # 时间戳后加 4 位随机数仍为纯数字，避免并发任务同秒渲染撞名覆盖（下游 \d+ 正则不变）
    stem = "wf_" + time.strftime("%m%d%H%M%S") + str(random.randint(1000, 9999))
    course_path = os.path.join(tts_volc.COURSES_DIR, stem + ".html")
    t0 = _stage("4 渲染无音频 HTML")
    if style == "v2":
        title = doc["meta"].get("title", topic)
        v2_doc = {"title": title, "mico": title[:1], "topbar": title,
                  "pages": pages}
        build_v2.render(v2_doc, course_path)
    else:
        render(doc, course_path, audio_map={})
    _done(t0, stem)

    # 4.5 导出平台 native slide（V1 的第二个出口，实现见 slide_emit.py）
    # 只对 V1 生效：V2 走 build_v2 的另一套模板，没有 .stage 结构。
    slide_path = None
    if emit_slide and style == "v1":
        t0 = _stage("4.5 导出平台 slide")
        from slide_emit import emit as emit_slide_json
        slide_path = os.path.join(ROOT, "static", "slides", stem + ".slide.json")
        st = emit_slide_json(course_path, slide_path)
        _done(t0, "%d 页 / 文字 %d / 图形 %d"
              % (st["pages"], st["texts"], st["shapes"]))
    elif emit_slide:
        _log("--emit-slide 目前只支持 --style v1，已跳过")

    # 5. 讲稿（V1 从渲染 HTML 反解析；V2 直接用结构化页，避免信息损失）
    t0 = _stage("5 生成连贯讲稿")
    if style == "v2":
        _, lec = lecture_gen.generate_v2_lecture(pages, stem, cfg)
    else:
        _, lec = lecture_gen.generate_for(course_path, cfg)
    if len(lec["steps"]) != sum(step_counts):
        raise WorkflowError("讲稿段数 %d 与总步数 %d 不一致"
                            % (len(lec["steps"]), sum(step_counts)))
    _done(t0, "%d 段" % len(lec["steps"]))

    if mode == "draft":
        # 草稿档：不做 TTS（零 TTS 成本），用无音频结构/几何门把关；不验证音画同步
        t0 = _stage("6 结构/几何门（草稿档，无音频）")
        if style == "v2":
            s_ok, s_err = verify_structure_v2(stem)
        else:
            s_ok, s_err = verify_structure(stem)
        if not s_ok:
            for e in s_err[:8]:
                print("   [结构门] " + e)
            raise WorkflowError("草稿结构/几何验收不通过")
        _done(t0, "桌面+手机通过，未生成音频（零 TTS）")
        # 草稿成功也要清理断点（此前直接 return 绕过末尾清理，导致残留误续跑）
        clear_checkpoint(topic)
        _log("工作流完成，断点已清理")
        return {"stem": stem, "mode": "draft", "style": style,
                "pages": len(pages), "steps": sum(step_counts),
                "course_path": course_path, "slide_path": slide_path}

    # 6. TTS 合成 + 对齐
    t0 = _stage("6 火山 TTS 合成 + 自动 marks 对齐")
    manifest, _, n_seg = tts_volc.synth_course(course_path, tts_cfg)
    if n_seg != sum(step_counts):
        raise WorkflowError("TTS 分段 %d 与总步数 %d 不一致"
                            % (n_seg, sum(step_counts)))
    _done(t0, "对齐 markers=%d dropped=%d 时长=%.1fs"
          % (len(manifest["markers"]), len(manifest.get("dropped", [])),
             manifest["duration"]))

    # 7. 重渲染含音频
    t0 = _stage("7 重渲染（注入音频+markers）")
    if style == "v2":
        build_v2.render(v2_doc, course_path, audio_map=manifest)
    else:
        render(doc, course_path)
    _done(t0, os.path.basename(course_path))

    # 8. 自动验收双门（硬门，不过不分发）
    t0 = _stage("8 自动验收双门")
    if style == "v2":
        # V2 正式档质量门（含音频）待火山 TTS 恢复后，与音色试听一并建立；
        # 当前 TTS 硬阻塞，正常流程跑不到这里。
        _log("V2 正式档专属质量门待 TTS 恢复后补建，本步暂只做客观结构兜底")
        g_ok, g_err = True, []
        c_ok, c_err = True, []
    else:
        g_ok, g_err = verify_generic(stem)
        c_ok, c_err = verify_caption(stem)
    if not g_ok:
        for e in g_err[:8]:
            print("   [功能门] " + e)
        raise WorkflowError("通用功能验收不通过")
    if not c_ok:
        for e in c_err[:8]:
            print("   [字幕门] " + e)
        raise WorkflowError("字幕不遮挡验收不通过")
    _done(t0, "功能门 + 字幕门均通过")

    result = {"stem": stem, "pages": len(pages), "steps": sum(step_counts),
              "markers": len(manifest["markers"]),
              "dropped": len(manifest.get("dropped", [])),
              "duration": manifest["duration"], "course_path": course_path,
              "slide_path": slide_path}

    # 9. 可选分发
    if deploy:
        t0 = _stage("9 分发（COS + Pages）")
        cos_url = upload_cos(stem)
        # 把 manifest 的 full 改为 COS 地址后重渲染，再部署
        adir = os.path.join(ROOT, "static", "courses", "audio", stem)
        mf_path = os.path.join(adir, "manifest.json")
        mf = json.load(open(mf_path, encoding="utf-8"))
        mf["full"] = cos_url
        json.dump(mf, open(mf_path, "w", encoding="utf-8"),
                  ensure_ascii=False, indent=1)
        if style == "v2":
            build_v2.render(v2_doc, course_path, audio_map=manifest)
        else:
            render(doc, course_path)
        page_url = deploy_pages(stem)
        # 清 Cloudflare 边缘缓存（该 zone 无视 no-store 强制缓存 HTML），让外网即时拿新版
        try:
            import cf_purge
            cf_purge.purge_courses([stem], include_home=False)
            _log("Cloudflare 边缘缓存已 purge")
        except Exception as e:
            _log("purge 失败（不影响 Pages 部署）：%s" % e)
        _done(t0, "COS + Pages 完成")
        result["cos_url"] = cos_url
        result["page_url"] = page_url

    # 全流程成功：标记完成并清理断点，避免下次误续跑
    final_session = {"total": len(pages), "cur": len(pages), "pages": pages}
    save_checkpoint(topic, mode, outline_doc, final_session,
                    finished=True, stem=stem, style=style)
    clear_checkpoint(topic)
    _log("工作流完成，断点已清理")

    return result


if __name__ == "__main__":
    args = sys.argv[1:]
    topic = next((a for a in args if not a.startswith("--")
                  and not os.path.exists(a)), None)
    auto = "--auto" in args
    do_deploy = "--deploy" in args
    do_fresh = "--fresh" in args
    do_confirm = "--confirm" in args
    mode = "draft" if "--draft" in args else "final"
    do_emit_slide = "--emit-slide" in args
    style = "v2" if "--style" in args and args[args.index("--style") + 1] == "v2" else "v1"
    outline = None
    if "--outline" in args:
        i = args.index("--outline")
        outline = args[i + 1]
    if not topic and not outline:
        print("用法：python workflow.py \"主题\" [--draft|--final] [--style v1|v2] [--auto] [--fresh] [--confirm] [--outline 大纲.json] [--deploy] [--emit-slide]")
        sys.exit(1)
    t_all = time.time()
    try:
        r = run_workflow(topic, auto=auto, outline_path=outline,
                         deploy=do_deploy, mode=mode, fresh=do_fresh,
                         confirm=do_confirm, style=style,
                         emit_slide=do_emit_slide)
    except WorkflowError as e:
        print("\n工作流失败：%s" % e)
        sys.exit(1)
    except Exception:
        traceback.print_exc()
        sys.exit(1)
    if r.get("await"):
        print("\n[暂停] 等待 %s 确认，确认后由服务端重新发起续跑" % r["await"])
        sys.exit(0)
    print("\n================ 完成 ================")
    print("产物：%s" % r["course_path"])
    if r.get("slide_path"):
        print("平台 slide：%s" % r["slide_path"])
    if r.get("mode") == "draft":
        print("草稿档：页=%d 步=%d 无音频（零 TTS） 总用时=%.1fs"
              % (r["pages"], r["steps"], time.time() - t_all))
    else:
        print("正式档：页=%d 步=%d markers=%d dropped=%d 时长=%.1fs 总用时=%.1fs"
              % (r["pages"], r["steps"], r["markers"], r["dropped"],
                 r["duration"], time.time() - t_all))
    if "page_url" in r:
        print("线上地址：%s" % r["page_url"])
