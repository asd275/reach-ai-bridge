# -*- coding: utf-8 -*-
"""V2 渲染器：V2 结构化 doc（模型填、不含标签样式）→ 单文件静态 HTML。
结构/同步契约固化在模板；本模块只负责把组件数据转成对应 class 的 HTML，
场景由 primitives_v2 原语组合，模型不写裸 path。"""
import json, os
import primitives_v2 as P

HERE = os.path.dirname(os.path.abspath(__file__))
TEMPLATE = os.path.join(HERE, "template_v2.html")
VB = "0 0 400 480"   # 竖向画布，匹配半宽高窄容器（实测比例约 0.82）
GY = 345             # 地面线（提高以压缩天空占比，减少上方留白）
W, H = 400, 480


# ============ 场景模板：固定布局，模型只填参数 ============
def _one_person(cx, s, pp):
    return P.person(cx, GY, s=s, shirt=pp.get("shirt", "blue"),
                    hat=pp.get("hat"), hair=pp.get("hair"),
                    mood=pp.get("mood", "smile"), label=pp.get("label"))


def scene_portrait(pr):
    pp = pr.get("params", {})
    body = P.box(0, 0, W, GY, fill=pp.get("sky", "b"), rx=0)
    body += P.ground(0, GY, W, H - GY)
    body += _one_person(200, 1.85, pp)
    if pp.get("bubble"):
        body += P.bubble(40, 26, 320, 96, pp["bubble"], tail="bm")
    return P.svg_wrap(VB, body)


def scene_meeting(pr):
    pp = pr.get("params", {})
    people = pp.get("people", [])
    n = len(people)
    body = P.box(0, 0, W, GY, fill=pp.get("sky", "white"), rx=0)
    body += P.ground(0, GY, W, H - GY)
    if n <= 2:
        cxs, s = [110, 290], 1.55
    else:
        cxs, s = [70, 200, 330], 1.15
    for i, per in enumerate(people[:len(cxs)]):
        body += _one_person(cxs[i], s, per)
    if pp.get("arrow") and n >= 2:
        body += P.arrow(cxs[0] + 48, 195, cxs[1] - 48, 195, color="r")
    return P.svg_wrap(VB, body)


def scene_building(pr):
    pp = pr.get("params", {})
    floors = pp.get("floors", [])
    body = P.box(0, 0, W, GY, fill="b", rx=0)
    body += P.ground(0, GY, W, H - GY)
    # 地基
    body += P.box(90, GY, 220, 72, fill="n", rx=0)
    body += P.label(200, GY + 44, pp.get("base", "基础"), size=18,
                    color="white", anchor="middle")
    # 楼层（自下而上）
    fh = 42
    top = GY - fh * max(1, len(floors))
    for i, f in enumerate(floors):
        y = GY - fh * (i + 1)
        c = ["v", "o", "g", "b"][i % 4]
        body += P.box(104, y, 192, fh, fill=c, rx=6)
        body += P.label(200, y + 28, f, size=15, anchor="middle")
    if pp.get("arrow"):
        body += P.arrow(340, GY + 36, 340, top + 12, color="r")
    return P.svg_wrap(VB, body)


def scene_flow(pr):
    pp = pr.get("params", {})
    steps = pp.get("steps", [])
    n = max(1, len(steps))
    body = P.box(0, 0, W, H, fill="white", rx=0)
    bw, bh = 210, 72
    gap = 32
    total = n * bh + (n - 1) * gap
    y0 = (H - total) / 2
    for i, t in enumerate(steps):
        x = (W - bw) / 2
        y = y0 + i * (bh + gap)
        body += P.box(x, y, bw, bh, fill="v")
        body += P.label(W / 2, y + 45, t, size=17, color="white", anchor="middle")
        if i < n - 1:
            ay = y + bh
            body += P.arrow(W / 2, ay + 6, W / 2, ay + gap - 6)
    return P.svg_wrap(VB, body)


def scene_compare(pr):
    pp = pr.get("params", {})
    cols = pp.get("columns", [])
    n = max(1, len(cols))
    body = P.box(0, 0, W, H, fill="white", rx=0)
    cw, ch = 290, 112
    gap = 22
    total = n * ch + (n - 1) * gap
    y0 = (H - total) / 2
    palette = ["v", "g", "o", "b"]
    for i, c in enumerate(cols):
        x = (W - cw) / 2
        y = y0 + i * (ch + gap)
        body += P.box(x, y, cw, ch, fill=palette[i % 4], rx=12)
        body += P.label(x + 24, y + 40, c.get("title", ""), size=17,
                        color="white", anchor="start")
        items = c.get("items", [])
        body += P.label(x + 24, y + 82, " · ".join(items), size=14,
                        bold=False)
    return P.svg_wrap(VB, body)


SCENE_FUNCS = {
    "portrait": scene_portrait, "meeting": scene_meeting,
    "building": scene_building, "flow": scene_flow, "compare": scene_compare,
}


def render_scene(pr):
    if not pr:
        return ""
    fn = SCENE_FUNCS.get(pr.get("type"))
    if not fn:  # 未识别类型安全降级为通用几何场景
        body = P.box(0, 0, W, H, fill="white", rx=0)
        return P.svg_wrap(VB, body)
    return fn(pr)


# ============ 文字组件：items → 对应 class 的 HTML ============
def _ds(it):
    return ' data-s="%d"' % int(it.get("step", 1))


def _title_html(it):
    text = it.get("text", "")
    hl = it.get("hl")
    if hl and hl in text:
        text = text.replace(hl, "<em>%s</em>" % P._esc(hl), 1)
    return '<div class="bigtitle"%s>%s</div>' % (_ds(it), text)


def render_item(it):
    typ = it.get("type")
    if typ == "kicker":
        return '<span class="kicker"%s>%s</span>' % (_ds(it), P._esc(it.get("text", "")))
    if typ == "title":
        return _title_html(it)
    if typ == "para":
        return '<p class="txt"%s>%s</p>' % (_ds(it), it.get("text", ""))
    if typ == "pills":
        spans = "".join(
            '<span class="pill %s">%s</span>'
            % (x.get("color", "v"), P._esc(x.get("text", "")))
            for x in it.get("items", []))
        return '<div class="pills"%s>%s</div>' % (_ds(it), spans)
    if typ == "timeline":
        rows = ""
        for x in it.get("items", []):
            rows += ('<div class="tl-item"><div class="tl-dot">%s</div>'
                     '<div class="tl-body"><b>%s</b><br><span>%s</span></div></div>'
                     % (P._esc(x.get("dot", "")), P._esc(x.get("title", "")),
                        P._esc(x.get("desc", ""))))
        return '<div class="tl"%s>%s</div>' % (_ds(it), rows)
    if typ == "sticky":
        return ('<div class="sticky"%s><div class="lab">%s</div><b>%s</b></div>'
                % (_ds(it), P._esc(it.get("label", "")), P._esc(it.get("text", ""))))
    if typ == "card":
        cls = " note-card blue" if it.get("blue") else " note-card"
        return '<div class="%s"%s>%s</div>' % (cls.strip(), _ds(it), it.get("text", ""))
    return ""  # 未识别组件安全跳过，不产生坏标签


def render_page(page, idx):
    left = "".join(render_item(it) for it in page.get("items", []))
    right = render_scene(page.get("scene"))
    active = " page active" if idx == 0 else " page"
    return ('<section class="%s"><div class="grid2">'
            '<div class="comic pad">%s</div>'
            '<div class="comic pad" style="display:flex;align-items:center">%s</div>'
            '</div></section>' % (active.strip(), left, right))


def render(doc, out_path, audio_map=None):
    pages = doc.get("pages", [])
    pages_html = "\n".join(render_page(p, i) for i, p in enumerate(pages))
    meta = [{"t": p.get("t", {}).get("text", p.get("k", "")),
             "s": int(p.get("s", 1))} for p in pages]
    tpl = open(TEMPLATE, encoding="utf-8").read()
    title = doc.get("title", "课件")
    repl = {
        "__TITLE__": title,
        "__MICO__": P._esc(doc.get("mico", title[:1])),
        "__TOPBAR_TT__": P._esc(doc.get("topbar", title)),
        "__PAGES_HTML__": pages_html,
        "/*__PAGES_META__*/": json.dumps(meta, ensure_ascii=False),
        "/*__AUDIO__*/": json.dumps(audio_map or {}, ensure_ascii=False),
    }
    for k, v in repl.items():
        tpl = tpl.replace(k, v)
    open(out_path, "w", encoding="utf-8").write(tpl)
    return out_path


if __name__ == "__main__":
    import sys
    d = json.load(open(sys.argv[1], encoding="utf-8"))
    print("已渲染：%s" % render(d, sys.argv[2]))

