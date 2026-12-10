# -*- coding: utf-8 -*-
"""通用自由页修复：把几何门问题作为客观反馈，让模型重新自由布局，验证通过后写回。
repair_page(course_path, page_index, detail, config)。"""
import json, os, re, tempfile
from playwright.sync_api import sync_playwright
import free_v2_gen as F
from deepseek_gen import _chat, _parse
from _geometry_gate import PAGE_JS

from _paths import CHROME  # 自动探测：CHROME_PATH 环境变量 > ms-playwright > 系统 Chrome/Edge
SEC_RE = r'<section class="page(?: active)?">.*?</section>'


def _classify_violations(violations):
    """把违规条目分成两类：
    canvas —— 卡片整体定位坐标超出 freecanvas/画布（条目含"越画布"）；
    inside —— 卡片内承载文字元素相对该卡片越界（条目含"@"坐标）。"""
    canvas, inside = [], []
    for v in violations:
        if "越画布" in v:
            canvas.append(v)
        else:
            inside.append(v)
    return canvas, inside


def _feedback_text(detail):
    parts = []
    if detail.get("empty"):
        parts.append("页面没有任何可见内容（整页塌缩，通常是标签未闭合，或内部用 height:100% "
                     "反向依赖了空父级）。请确保所有标签正确闭合、用有自然高度的内容撑开，不要只靠 height:100%。")
    if "violations" in detail:
        canvas, inside = _classify_violations(detail["violations"])
        if canvas:
            # 这是本轮真实根因：卡片整体（而不是卡片内文字）被写死坐标锚到 freecanvas 之外
            parts.append("【根因：卡片整体的定位坐标超出了内容区域，不是卡片内部文字问题】违规条目：%s。"
                         "freecanvas 可用高度只有约 592px、可用宽约 1224px（布局坐标 top≈106 起）。"
                         "你之前用 position:absolute 写死了卡片的 top/left，把卡片锚到了 freecanvas 之外，"
                         "自适应只保证卡片内部不裁切、约束不了卡片所在位置。"
                         "请按本质修复、不要只微调卡片内部：把承载文字的卡片改成 flex/grid 正常流，"
                         "位置交给引擎约束在 freecanvas 内，删掉写死的 top/left；"
                         "若正常流确实无法表达而必须 absolute，请自己核算 left/top 加卡片自身宽高后 "
                         "right≤1224、bottom≤592；内容确实放不下就精简文字、减少卡片或拆到下一页，"
                         "不要缩字号、不要硬塞。按最终态预算保证不互相遮挡，装饰层加 aria-hidden。"
                         % canvas)
        if inside:
            parts.append("【卡片内文字相对卡片越界】违规条目：%s。根因通常是给卡片写死了 height、"
                         "想用 overflow:hidden 裁切，或用 position:absolute 让文字脱离卡片。"
                         "去掉卡片固定 height 改 height:auto（保底只用 min-height）；不要用 overflow:hidden"
                         "（引擎已强制 overflow:visible）；把文字放进卡片正常文档流，靠 padding、换行"
                         "（overflow-wrap:break-word、min-width:0）收在边界内，卡片随文字自动撑开；"
                         "文字确实过多就精简或拆卡片、拆页，不要缩字号或截断。"
                         % inside)
    if "topPct" in detail:
        parts.append("顶部留白 %d%%、内容下沉失衡。请让内容垂直居中、上下留白均衡，"
                     "顶部和底部留白都不要超过 25%%。" % detail["topPct"])
    if "bottomPct" in detail:
        parts.append("底部留白 %d%%、内容上浮失衡。请让内容垂直居中、上下留白均衡，"
                     "顶部和底部留白都不要超过 25%%。" % detail["bottomPct"])
    if "clipped" in detail:
        parts.append("缩放到实际窗口后画布被舞台裁切（%s）。请确认画布固定 1280×720、由引擎 contain 等比缩放，不要自行加会溢出舞台的定位。"
                     % detail["clipped"])
    return "；".join(parts)


def _get_pages(doc):
    i = doc.find("const PAGES = ")
    start = doc.find("[", i)
    depth = 0
    j = start
    while True:
        if doc[j] == "[":
            depth += 1
        elif doc[j] == "]":
            depth -= 1
            if depth == 0:
                break
        j += 1
    return json.loads(doc[start:j + 1]), doc[i:j + 1]


def _measure_candidate(pg, page_index, gap_limit):
    """遍历该页所有分步态，收集违规并集与留白/塌缩问题，返回 (违规sorted, 其他detail)。"""
    s_total = pg.evaluate("PAGES[%d].s" % page_index)
    all_v, gap = set(), {}
    for k in range(1, s_total + 1):
        pg.evaluate("goPage(%d);si=%d;applyStep(true)" % (page_index, k))
        pg.wait_for_timeout(90)
        r = pg.evaluate(PAGE_JS)
        for v in r["violations"]:
            all_v.add(v)
        if r.get("empty"):
            gap["empty"] = True
        if r["topPct"] is not None and r["topPct"] > gap_limit:
            gap["topPct"] = r["topPct"]
        if r["bottomPct"] is not None and r["bottomPct"] > gap_limit:
            gap["bottomPct"] = r["bottomPct"]
    return sorted(all_v), gap


def _write_back(doc, course_path, old, sections, page_index, cand, _get_pages):
    new_section = '<section class="page%s"><div class="freecanvas">%s</div></section>' \
                  % (" active" if page_index == 0 else "", cand["html"])
    doc = doc.replace(old, new_section)
    meta_arr2, old_meta = _get_pages(doc)
    meta_arr2[page_index]["s"] = int(cand["s"])
    doc = doc.replace(old_meta, "const PAGES = " + json.dumps(meta_arr2, ensure_ascii=False))
    open(course_path, "w", encoding="utf-8").write(doc)


def repair_page(course_path, page_index, detail, config, gap_limit=25):
    """返回 {"status":fixed/improved/failed, "s":步数或None, "count":剩余违规数,
    "remaining":剩余违规条目}。不再要求一次零违规：改善即写回，由外层多轮迭代。"""
    doc = open(course_path, encoding="utf-8").read()
    sections = re.findall(SEC_RE, doc, re.S)
    old = sections[page_index]
    tpl_path = os.path.abspath(os.path.join(
        os.path.dirname(course_path), "..", "..", "free_v2_template.html"))
    tpl = open(tpl_path, encoding="utf-8").read()
    system = "你是资深自由课件设计师，只输出 JSON。\n\n" + F.FREE_BRIEF
    user = ("这是本课件第 %d 页之前的 HTML：\n%s\n\n【客观质量门反馈：上一版布局失败】%s\n"
            "保持该页原有信息不丢，重新设计，只输出 {\"s\":步数,\"html\":页面内部HTML片段}。"
            % (page_index + 1, old, _feedback_text(detail)))

    baseline = len(detail.get("violations", []))
    best = None  # (违规数, cand)
    for attempt in range(3):
        msg, _ = _chat([{"role": "system", "content": system},
                        {"role": "user", "content": user}],
                       config, thinking=True, max_tokens=12000, temperature=0.5)
        cand = _parse(msg["content"])
        verr = F.validate_free_page(cand)
        if verr:
            print("  校验失败：%s" % verr)
            continue
        # 拼临时完整文件做几何验证
        meta_arr, _ = _get_pages(doc)
        meta_arr[page_index]["s"] = int(cand["s"])
        new_this = '<section class="page%s"><div class="freecanvas">%s</div></section>' \
                   % (" active" if page_index == 0 else "", cand["html"])
        vs = list(sections)
        vs[page_index] = new_this
        vh = tpl.replace("__TITLE__", "课件").replace("__MICO__", "课")
        vh = vh.replace("__TOPBAR_TT__", "课件")
        vh = vh.replace("__PAGES_HTML__", "\n".join(vs))
        vh = vh.replace("/*__PAGES_META__*/", json.dumps(meta_arr, ensure_ascii=False))
        vpath = os.path.join(tempfile.gettempdir(), "repair_free.html")
        open(vpath, "w", encoding="utf-8").write(vh)
        with sync_playwright() as p:
            br = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox"])
            pg = br.new_page(viewport={"width": 1280, "height": 900})
            jse = []
            pg.on("pageerror", lambda e: jse.append(str(e)))
            pg.goto("file:///" + vpath.replace("\\", "/"), wait_until="domcontentloaded")
            pg.wait_for_timeout(400)
            vlist, gap = _measure_candidate(pg, page_index, gap_limit)
            br.close()
        vcount = len(vlist) + len(gap) + len(jse)
        print("  第%d次几何验证：违规%d（%s） gap=%s JS=%s"
              % (attempt + 1, len(vlist), vlist[:4], gap, jse))
        if vcount == 0:
            _write_back(doc, course_path, old, sections, page_index, cand, _get_pages)
            return {"status": "fixed", "s": int(cand["s"]), "count": 0, "remaining": []}
        if best is None or vcount < best[0]:
            best = (vcount, cand, vlist)
    if best is not None and best[0] < baseline:
        _write_back(doc, course_path, old, sections, page_index, best[1], _get_pages)
        print("  改善写回：%d → %d，下一轮继续" % (baseline, best[0]))
        return {"status": "improved", "s": int(best[1]["s"]),
                "count": best[0], "remaining": best[2]}
    return {"status": "failed", "s": None, "count": baseline,
            "remaining": detail.get("violations", [])}
