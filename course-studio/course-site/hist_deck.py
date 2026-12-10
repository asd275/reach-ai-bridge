# -*- coding: utf-8 -*-
"""历史课骨架布局引擎

分工：模型说「讲什么」，这里决定「怎么摆」。坐标全部由本文件算。

不重叠的三道保险：
  1. 每块先按内容算所需高度，再分给它高度；
  2. card() 在「给了 h 但装不下」时先自动降字号（22→21→20→19）；
  3. 字号压到底还不行才截字，且此时才允许。
渲染器对卡片也是 h = max(给定 h, 内容所需 h)，所以只要上面算准，它就不会
自己撑高、把下面的卡顶开。
"""
import math

W, H = 1600, 900
L, R, TOP, BOT = 100, 1500, 27, 873
PAD, GAP, TAG_GAP = 30, 24, 14
TY = {"kicker": 28, "title": 68, "sub": 33, "cardTitle": 30, "body": 25, "tag": 23, "note": 22}
LH = {"kicker": 1.3, "title": 1.2, "sub": 1.45, "cardTitle": 1.35, "body": 1.62, "tag": 1.3, "note": 1.5}
COLORS = ("blue", "green", "orange", "red", "yellow", "purple", "brown")
TINT = {"blue": "#E4F3FA", "green": "#E8F2DF", "orange": "#FDEDE0", "red": "#FBE5E1",
        "yellow": "#FDF6D8", "purple": "#EFE9FB", "brown": "#F0E4DA", "grey": "#ECEEF1"}
INK, MUTED = "#2B2622", "#5B6470"


def est_h(text, w, size, lhf):
    if not text:
        return 0
    per = max(1, int(w / (size * 1.02)))
    lines = max(1, math.ceil(len(str(text)) / per))
    return int(math.ceil(lines * size * lhf))


def card_h(w, tag="", title="", body="", fig="", body_size=None, title_size=None, tag_size=None):
    inner = w - PAD * 2
    bs, ts, tg = body_size or TY["body"], title_size or TY["cardTitle"], tag_size or TY["tag"]
    fig_h = min(int(inner * 0.44), 130) if fig else 0
    need = PAD + (fig_h + TAG_GAP if fig else 0) + (tg * 1.3 + 12 if tag else 0) \
        + (est_h(title, inner, ts, LH["cardTitle"]) + 8 if title else 0) \
        + (TAG_GAP if tag else 0) + est_h(body, inner, bs, LH["body"]) + PAD + 10
    return int(math.ceil(need))


def shrink(b, w, max_h):
    """把一块内容压进 max_h：先缩字号，实在不行才截字。"""
    b = dict(b or {})
    for bs, ts, tg in ((None, None, None), (23, 28, 21), (22, 27, 20), (21, 26, 19), (20, 25, 18)):
        if bs:
            b["bodySize"], b["titleSize"], b["tagSize"] = bs, ts, tg
        if card_h(w, b.get("tag") or "", b.get("head") or "", b.get("body") or "", b.get("fig") or "",
                  b.get("bodySize"), b.get("titleSize"), b.get("tagSize")) <= max_h:
            return b
    return b


def alloc(bs, w, avail, gap=GAP):
    """按每块所需高度分配，剩余空间平均加回去。返回 [(block, y偏移, 高度)]。"""
    n = max(1, len(bs))
    cap = int((avail - gap * (n - 1)) / n) if n else avail
    needs = [min(card_h(w, b.get("tag") or "", b.get("head") or "", b.get("body") or ""), cap) for b in bs]
    extra = max(0, avail - sum(needs) - gap * (n - 1))
    per = extra // n if n else 0
    out, off = [], 0
    for i, b in enumerate(bs):
        h = needs[i] + per + (extra - per * n if i == n - 1 else 0)
        out.append((shrink(b, w, h), off, h))
        off += h + gap
    return out


def title_lines(t, w, base=68, min_size=40, max_lines=2):
    """把标题切成 1–2 行并给出字号。

    两个坑都踩过：
    - 按带 ** 的原串数字数，会把「**黄河**种粟…」数成 21 字，硬切后掉出一个
      孤字；必须先按可见文字计数，切点再映射回原串，荧光笔才不会错位。
    - 按「每行最多 per 个字」硬切，长度略超就切出 20+1 的畸形行；应均分。
    """
    t = (t or "").strip()
    if not t:
        return [("", base)]
    vis, imap, i = [], [], 0
    while i < len(t):
        if t[i:i + 2] == "**":
            i += 2
            continue
        vis.append(t[i])
        imap.append(i)
        i += 1
    n = len(vis)
    if not n:
        return [("", base)]

    def fix(s):
        # 切点落在荧光笔中间时，** 会变成落单的奇数个，直接去掉，宁可整行不亮
        return s if s.count("**") % 2 == 0 else s.replace("**", "")

    for size in range(base, min_size - 1, -2):
        per = max(1, int(w / (size * 1.05)))
        rows = -(-n // per)
        if rows > max_lines:
            continue
        if rows == 1:
            return [(t, size)]
        avg = -(-n // rows)
        cut = imap[avg - 1] + 1
        while cut < len(t) and t[cut - 2:cut] == "**":
            cut += 1
        a, b = fix(t[:cut]), fix(t[cut:])
        if a.strip() and b.strip():
            return [(a.strip(), size), (b.strip(), size)]
    return [(t, min_size)]


# ── 元素构造 ─────────────────────────────────────────────
def card(x, y, w, block=None, color="blue", s=1, solid=False, h=None):
    """画一张卡。block 是 {"tag","head","body","color","fig","bodySize"...}。

    给了 h 而内容装不下：先自动降字号，压到底才截字——绝不交给渲染器撑高。
    """
    b = dict(block or {})
    tag = b.get("tag") or ""
    title = b.get("head") or ""
    body = b.get("body") or ""
    fig = b.get("fig") or ""
    color = b.get("color") or color
    o = {"k": "card", "x": int(x), "y": int(y), "w": int(w), "s": s, "color": color}
    for k in ("tag", "title", "body", "fig", "bodySize", "titleSize", "tagSize"):
        v = b.get("tag" if k == "tag" else "head" if k == "title" else k)
        if v:
            o[k] = v
    if solid:
        o["solid"] = True

    def need_of():
        return card_h(w, tag, title, body, fig, o.get("bodySize"), o.get("titleSize"), o.get("tagSize"))

    if h is None:
        o["h"] = need_of()
        return o
    if need_of() <= h:
        o["h"] = h
        return o
    for bs, ts, tg in ((23, 28, 21), (22, 27, 20), (21, 26, 19), (20, 25, 18)):
        o["bodySize"], o["titleSize"], o["tagSize"] = bs, ts, tg
        if need_of() <= h:
            o["h"] = h
            return o
    guard = 0
    while need_of() > h and guard < 20:
        guard += 1
        if o.get("tag"):
            o.pop("tag", None)
            tag = ""
        elif len(body) > 16:
            body = body.rstrip("，。；、")[:-4].rstrip("，。；、") + "…"
            o["body"] = body
        elif len(title) > 10:
            title = title[:10] + "…"
            o["title"] = title
        else:
            break
    o["h"] = h
    return o


def text(x, y, w, t, size=TY["body"], weight=400, color=INK, s=1, spacing=0):
    o = {"k": "text", "x": int(x), "y": int(y), "w": int(w), "text": t, "size": size,
         "weight": weight, "color": color, "s": s}
    if spacing:
        o["spacing"] = spacing
    return o


def rect(x, y, w, h, fill, s=1, radius=26):
    return {"k": "rect", "x": int(x), "y": int(y), "w": int(w), "h": int(h),
            "fill": fill, "radius": radius, "s": s}


def line(x, y, x2, y2, color=INK, sw=3, s=1):
    return {"k": "line", "x": int(x), "y": int(y), "to": [int(x2), int(y2)], "w": sw, "color": color, "s": s}


def chip(x, y, tag, color=INK, s=1):
    return {"k": "chip", "x": int(x), "y": int(y), "tag": tag, "color": color, "s": s}


def svg(x, y, w, h, name, s=1):
    vb, paths = FIGURES.get(name, FIGURES["scroll"])
    return {"k": "svg", "x": int(x), "y": int(y), "w": int(w), "h": int(h),
            "viewBox": vb, "paths": paths, "s": s}


# ── 图元库 ───────────────────────────────────────────────
def _p(d, fill=None, stroke=INK, sw=5):
    o = {"d": d, "stroke": stroke, "sw": sw}
    if fill:
        o["fill"] = fill
    return o


FIGURES = {
    "map_cn": ([440, 340], [
        # 轮廓按「上宽下收、东北有角、右下有半岛」示意，不求地理精确，求一眼认出
        _p("M42,100 L74,62 L146,42 L226,46 L292,66 L330,44 L362,70 L356,110 "
           "L330,142 L344,168 L322,196 L306,224 L288,252 L262,272 L228,288 "
           "L196,302 L168,278 L140,252 L106,238 L72,208 L46,162 Z", "#FFFDF7"),
        _p("M120,148 C170,132 210,140 250,126 C290,112 318,120 336,132", None, "#C8A24A", 8),
        _p("M112,206 C160,196 200,204 240,196 C282,188 314,200 336,206", None, "#6FBEDC", 8),
    ]),
    "oracle": ([300, 340], [
        _p("M150,26 C210,26 258,80 258,170 C258,262 210,314 150,314 "
           "C90,314 42,262 42,170 C42,80 90,26 150,26 Z", "#F6ECD9"),
        _p("M150,26 L150,314", None, INK, 4),
        _p("M96,110 L124,110 M96,150 L124,150 M96,190 L124,190", None, INK, 4),
        _p("M176,110 L204,110 M176,150 L204,150 M176,190 L204,190", None, INK, 4),
        _p("M120,240 L180,240", None, "#E8604C", 5),
    ]),
    "ding": ([320, 320], [
        _p("M58,96 L96,96 L96,200 C96,224 120,236 160,236 C200,236 224,224 224,200 L224,96 L262,96",
           "#F4A259"),
        _p("M96,200 L96,268 M224,200 L224,268", None, INK, 8),
        _p("M74,96 L74,56 M136,96 L136,50 M184,96 L184,50 M246,96 L246,56", None, INK, 7),
        _p("M40,124 L16,96 M280,124 L304,96", None, INK, 7),
        _p("M110,140 L210,140 M110,172 L210,172", None, "#8A5A32", 4),
    ]),
    "bamboo": ([340, 320], [
        _p("M40,40 L76,40 L76,290 L40,290 Z M92,40 L128,40 L128,290 L92,290 Z "
           "M144,40 L180,40 L180,290 L144,290 Z M196,40 L232,40 L232,290 L196,290 Z "
           "M248,40 L284,40 L284,290 L248,290 Z", "#F6ECD9"),
        _p("M52,96 L64,96 M104,110 L116,110 M156,88 L168,88 M208,120 L220,120 M260,100 L272,100",
           None, INK, 4),
        _p("M30,180 L294,180", None, "#A9744F", 5),
    ]),
    "coin": ([300, 300], [
        _p("M120,20 L180,20 L180,96 L216,96 L216,240 C216,266 190,280 150,280 "
           "C110,280 84,266 84,240 L84,96 L120,96 Z", "#E4D7B8"),
        _p("M132,50 L168,50 M132,80 L168,80", None, INK, 4),
        _p("M150,140 L150,236 M112,186 L188,186", None, "#A9744F", 5),
    ]),
    "person": ([260, 340], [
        _p("M130,40 C166,40 190,70 190,112 C190,150 168,176 130,176 C92,176 70,150 70,112 "
           "C70,70 94,40 130,40 Z", "#F0E4DA"),
        _p("M62,196 C62,168 96,156 130,156 C164,156 198,168 198,196 L198,300 L62,300 Z", "#DCE9F7"),
        _p("M130,196 L130,300", None, INK, 3),
    ]),
    "scroll": ([340, 300], [
        _p("M56,44 L284,44 L284,256 L56,256 Z", "#F6ECD9"),
        _p("M40,44 L56,44 L56,256 L40,256 C30,256 24,240 24,150 C24,60 30,44 40,44 Z", "#A9744F"),
        _p("M284,44 L300,44 C310,44 316,60 316,150 C316,240 310,256 300,256 L284,256 Z", "#A9744F"),
        _p("M76,96 L264,96 M76,136 L264,136 M76,176 L204,176", None, INK, 4),
    ]),
    "wall": ([360, 280], [
        _p("M24,240 L336,240 L336,110 L24,110 Z", "#EDE3D4"),
        _p("M24,110 L24,74 L60,74 L60,110 L96,110 L96,74 L132,74 L132,110 L168,110 L168,74 "
           "L204,74 L204,110 L240,110 L240,74 L276,74 L276,110 L312,110", None, INK, 5),
        _p("M150,240 L150,150 C150,132 210,132 210,150 L210,240", "#8A5A32"),
    ]),
    "river": ([380, 240], [
        _p("M10,60 C90,20 150,110 230,70 C300,34 340,96 372,66", None, "#7FC8E8", 12),
        _p("M10,140 C100,110 160,190 240,150 C310,116 350,176 372,146", None, "#7FC8E8", 9),
        _p("M10,204 C100,180 160,240 240,206 C310,178 350,224 372,198", None, "#7FC8E8", 7),
    ]),
}


# ── 页头页脚 ─────────────────────────────────────────────
def header(sp):
    els, y = [], 54
    kick = sp.get("kicker") or ""
    if kick:
        els.append(text(L, y, 900, kick, TY["kicker"], 700, MUTED, 1, spacing=2))
        y += 46
    for ln, size in title_lines(sp.get("title") or "", R - L, base=68, min_size=40, max_lines=2):
        els.append(text(L, y, R - L, ln, size, 700, INK, 1))
        y += int(size * 1.24)
    y += 4
    sub = sp.get("sub") or ""
    if sub:
        els.append(text(L, y, R - L, sub, TY["sub"], 400, MUTED, 1))
        y += est_h(sub, R - L, TY["sub"], LH["sub"]) + 6
    return els, y


def footer(sp, els):
    tip = sp.get("tip") or ""
    if not tip:
        return
    h = 48
    y = BOT - h
    els.append(rect(L, y, R - L, h, TINT["yellow"], 1, radius=14))
    els.append(text(L + 22, y + 11, R - L - 44, tip, TY["note"], 400, INK, 1))


# ── 12 种骨架 ────────────────────────────────────────────
def lay_hero(sp, sl):
    """导入：左标题 + 右侧大图 + 底部两张横排要点。"""
    els, y = [], 70
    kick = sp.get("kicker") or ""
    if kick:
        els.append(text(L, y, 720, kick, TY["kicker"], 700, MUTED, 1, spacing=2))
        y += 46
    for ln, size in title_lines(sp.get("title") or "", 800, base=64, min_size=40, max_lines=3):
        els.append(text(L, y, 800, ln, size, 700, INK, 1))
        y += int(size * 1.26)
    y += 2
    sub = sp.get("sub") or ""
    if sub:
        els.append(text(L, y + 4, 720, sub, 29, 400, MUTED, 1))
        y += est_h(sub, 720, 29, 1.45) + 12

    els.append(svg(960, 118, 470, 372, sp.get("fig") or "scroll", 1))
    els.append(line(1010, 528, 1420, 528, MUTED, 3, 1))

    bs = (sp.get("blocks") or [])[:2]
    by = max(y + 20, 596)
    bw = 672
    avail = max(130, (BOT - (62 if sp.get("tip") else 16)) - by)
    for i, b in enumerate(bs):
        els.append(card(L + i * (bw + 30), by, bw, b, s=2 + i, h=avail))
    footer(sp, els)
    return els


def lay_single(sp, sl):
    els, y = header(sp)
    top = max(y + 18, 232)
    bottom = BOT - (66 if sp.get("tip") else 0)
    bs = (sp.get("blocks") or [])[:2]
    bw = R - L - 40
    for b, off, h in alloc(bs, bw, bottom - top):
        els.append(card(L + 20, top + off, bw, b, s=2, h=h))
    footer(sp, els)
    return els


def lay_two_col(sp, sl):
    """左窄右宽：左边一张材料图，右边两到三张解释。"""
    els, y = header(sp)
    top = max(y + 16, 228)
    bottom = BOT - (66 if sp.get("tip") else 0)
    avail = bottom - top
    lw = 496
    rx = L + lw + 32
    rw = R - rx
    els.append(card(L, top, lw, {}, color="yellow", s=1, solid=True, h=avail))
    els.append(chip(L + 26, top + 24, "先看材料", INK, 1))
    fig_h = max(110, avail - 190)
    els.append(svg(L + 46, top + 82, lw - 92, fig_h, sp.get("fig") or "oracle", 1))
    bs = [dict(b) for b in (sp.get("blocks") or [])[:3]]
    cap = ""
    if bs:
        cap = bs[0].get("tag") or ""
        bs[0].pop("tag", None)
    if cap:
        els.append(text(L + 34, min(bottom - 44, top + 88 + fig_h), lw - 68, cap, 22, 400, MUTED, 1))
    for b, off, h in alloc(bs, rw, avail):
        els.append(card(rx, top + off, rw, b, s=2, h=h))
    footer(sp, els)
    return els


def lay_three_col(sp, sl):
    els, y = header(sp)
    top = max(y + 16, 236)
    bottom = BOT - (66 if sp.get("tip") else 0)
    h = bottom - top
    bs = (sp.get("blocks") or [])[:3]
    while len(bs) < 3:
        bs.append({"head": "", "body": ""})
    gap = 28
    cw = int((R - L - gap * 2) / 3)
    for i, b in enumerate(bs):
        x = L + i * (cw + gap)
        els.append(card(x, top, cw, b, s=1, h=h))
        if i < 2:
            els.append(line(x + cw + gap // 2, top + 40, x + cw + gap // 2, top + h - 40, MUTED, 2, 1))
    footer(sp, els)
    return els


def lay_grid2(sp, sl):
    els, y = header(sp)
    top = max(y + 14, 232)
    bottom = BOT - (66 if sp.get("tip") else 0)
    bs = (sp.get("blocks") or [])[:4]
    while len(bs) < 4:
        bs.append({"head": "", "body": ""})
    gap = 24
    cw = int((R - L - gap) / 2)
    ch = int((bottom - top - gap) / 2)
    for i, b in enumerate(bs):
        x = L + (i % 2) * (cw + gap)
        yy = top + (i // 2) * (ch + gap)
        els.append(card(x, yy, cw, b, s=1 + i // 2, h=ch))
    footer(sp, els)
    return els


def lay_compare(sp, sl):
    els, y = header(sp)
    top = max(y + 16, 234)
    bottom = BOT - (66 if sp.get("tip") else 0)
    bs = (sp.get("blocks") or [])[:2]
    while len(bs) < 2:
        bs.append({"head": "", "body": ""})
    mid = (L + R) // 2
    cw = int((R - L - 80) / 2)
    # 卡框按内容收高、整块居中：撑满整页只装三行字，下半页就是一片空
    need = 0
    for b in bs:
        items = [it for it in (b.get("items") or []) if it] or ([b.get("body")] if b.get("body") else [])
        h = 26 + est_h(b.get("head") or "", cw - PAD * 2, 30, 1.45) + 20
        for it in items[:3]:
            h += est_h(it, cw - PAD * 2 - 50, 25, 1.45) + 14
        need = max(need, h + 30)
    hh = min(bottom - top, max(240, need, int((bottom - top) * 0.66)))
    y0 = top
    for i, b in enumerate(bs):
        x = L if i == 0 else mid + 40
        color = b.get("color") or ("blue" if i == 0 else "orange")
        head = b.get("head") or ""
        els.append(card(x, y0, cw, {}, color=color, s=1, solid=True, h=hh))
        eh = est_h(head, cw - PAD * 2, 30, 1.45)
        els.append(text(x + PAD + 4, y0 + 26, cw - PAD * 2, head, 30, 700, INK, 1))
        items = [it for it in (b.get("items") or []) if it][:3]
        if not items and b.get("body"):
            items = [b["body"]]
        hs = [est_h(it, cw - PAD * 2 - 50, 25, 1.45) for it in items] or [0]
        start = y0 + 26 + eh + 20
        room = (y0 + hh - 28) - start - sum(hs)
        gap = 14 if len(items) < 2 else max(14, int(room / (len(items) - 1)))
        yy = start
        for it, ih in zip(items, hs):
            els.append(text(x + PAD + 4, yy, 26, "·", 30, 700, INK, 2))
            els.append(text(x + PAD + 38, yy, cw - PAD * 2 - 50, it, 25, 400, INK, 2))
            yy += ih + gap
    els.append(line(mid, y0 + 30, mid, y0 + hh - 30, MUTED, 3, 1))
    footer(sp, els)
    return els


def lay_timeline(sp, sl):
    """横向时间轴：一条轴 + 等宽卡片。裸文字会把下半页撂空，卡片能自己铺满。"""
    els, y = header(sp)
    top = max(y + 12, 232)
    bottom = BOT - (66 if sp.get("tip") else 0)
    bs = (sp.get("blocks") or [])[:5] or [{"tag": "", "head": "", "body": ""}]
    n = len(bs)
    axis_y = top + 26
    gap = 18
    cw = int((R - L - gap * (n - 1)) / n)
    card_top = axis_y + 42
    h = bottom - card_top
    els.append(line(L, axis_y, R, axis_y, INK, 5, 1))
    for i, b in enumerate(bs):
        x = L + i * (cw + gap)
        cx = x + cw // 2
        els.append({"k": "round", "x": cx - 14, "y": axis_y - 14, "w": 28,
                    "fill": COLORS[i % 7], "s": 1 + i // 2})
        els.append(card(x, card_top, cw, b, s=1 + i // 2, h=h))
    footer(sp, els)
    return els


def lay_flow(sp, sl):
    els, y = header(sp)
    top = max(y + 26, 286)
    bottom = BOT - (66 if sp.get("tip") else 0)
    bs = (sp.get("blocks") or [])[:4]
    while len(bs) < 2:
        bs.append({"head": "", "body": ""})
    n = len(bs)
    arrow = 54
    cw = int((R - L - arrow * (n - 1)) / n)
    need = max([card_h(cw, b.get("tag") or "", b.get("head") or "", b.get("body") or "")
                for b in bs] + [240])
    h = min(bottom - top, need + 10)
    for i, b in enumerate(bs):
        x = L + i * (cw + arrow)
        els.append(card(x, top, cw, b, s=1 + i, solid=True, h=h))
        if i < n - 1:
            ax = x + cw + 8
            els.append(line(ax, top + h // 2, ax + arrow - 20, top + h // 2, INK, 4, 1))
            els.append({"k": "svg", "x": ax + arrow - 24, "y": top + h // 2 - 13, "w": 26, "h": 26,
                        "viewBox": [40, 40],
                        "paths": [{"d": "M4,8 L30,20 L4,32", "stroke": INK, "sw": 4}], "s": 1})
    footer(sp, els)
    return els


def lay_quote(sp, sl):
    els, y = header(sp)
    top = max(y + 16, 240)
    bottom = BOT - (66 if sp.get("tip") else 0)
    blocks = sp.get("blocks") or []
    b0 = blocks[0] if blocks else {}
    b1 = blocks[1] if len(blocks) > 1 else {}
    lw = 770
    rx = L + lw + 34
    rw = R - rx
    bb = {"head": b1.get("head") or "读这段材料", "body": b1.get("body") or "",
          "color": b1.get("color") or "blue"}
    q = b0.get("body") or ""
    src = b0.get("tag") or ""
    qsize = 36 if len(q) <= 30 else (32 if len(q) <= 44 else 28)
    qh = est_h(q, lw - 96, qsize, 1.45)
    sh = est_h("—— " + src, lw - 96, 23, 1.45) if src else 0
    # 左右等高、靠上排：居中会让标题和正文之间裂出一道大空白
    rh = max(220, card_h(rw, "", bb["head"], bb["body"]))
    bh = min(bottom - top, max(rh, qh + sh + 110, int((bottom - top) * 0.6)))
    y0 = top
    els.append(rect(L, y0, lw, bh, "#FFFDF7", 1, radius=24))
    els.append(line(L + 6, y0 + 26, L + 6, y0 + bh - 26, "#E8604C", 8, 1))
    qy = y0 + (bh - qh - sh - 14) // 2
    els.append(text(L + 48, qy, lw - 92, q, qsize, 400, INK, 1))
    if src:
        els.append(text(L + 48, qy + qh + 14, lw - 92, "—— " + src, 23, 700, MUTED, 1))
    els.append(card(rx, y0 + (bh - rh) // 2, rw, bb, s=2, h=rh))
    footer(sp, els)
    return els


def lay_map(sp, sl):
    """地图 + 右侧条目。

    右侧只有 500px 宽，硬塞三张卡框时正文只能被截成「…」。这里不做卡框，
    改成「色点 + 标题 + 正文」的条目，把框线占掉的高度还给文字。
    """
    els, y = header(sp)
    top = max(y + 14, 230)
    bottom = BOT - (66 if sp.get("tip") else 0)
    mw = 800
    els.append(rect(L, top, mw, bottom - top, "#E4F3FA", 1, radius=24))
    # 等比放大：图元 viewBox 是 440×340，直接按宽高分别拉伸会把中国画扁
    avail_w, avail_h = mw - 56, bottom - top - 56
    ratio = 440 / 340
    fw = min(avail_w, int(avail_h * ratio))
    fh = int(fw / ratio)
    els.append(svg(L + (mw - fw) // 2, top + (bottom - top - fh) // 2, fw, fh,
                   sp.get("fig") or "map_cn", 1))
    rx = L + mw + 36
    rw = R - rx
    bs = (sp.get("blocks") or [])[:3]
    yy = top + 4
    for i, b in enumerate(bs):
        tag = b.get("tag") or ""
        head = b.get("head") or ""
        body = b.get("body") or ""
        color = b.get("color") or COLORS[i % 7]
        title = "%s · %s" % (tag, head) if tag else head
        th = est_h(title, rw - 34, 28, 1.45)
        bh = est_h(body, rw - 34, 22, 1.45)
        if yy + th + 8 + bh > bottom:
            break
        els.append({"k": "round", "x": rx, "y": yy + 9, "w": 14, "fill": color, "s": 1, "stroke": False})
        els.append(text(rx + 30, yy, rw - 34, title, 28, 700, INK, 1))
        yy += th + 8
        els.append(text(rx + 30, yy, rw - 34, body, 22, 400, MUTED, 2))
        yy += bh + 26
        if i < len(bs) - 1:
            els.append(line(rx, yy - 13, R - 10, yy - 13, "#D9D2C4", 2, 1))
    footer(sp, els)
    return els


def lay_quiz(sp, sl):
    """练习页：题干 + 选项 + 答案条（答案压在最后一步）。

    整页不放背景卡：背景卡会被几何门判成「与选项重叠」，那种嵌套是故意的。
    选项用 chip + text，天然不进重叠检测。
    """
    els, y = header(sp)
    top = max(y + 14, 232)
    bottom = BOT - (66 if sp.get("tip") else 0)
    b0 = (sp.get("blocks") or [{}])[0]
    stem = b0.get("body") or ""
    els.append(chip(L, top, b0.get("tag") or "练一练", "#E8604C", 1))
    sh = est_h(stem, R - L - 20, 31, 1.45)
    els.append(text(L, top + 62, R - L, stem, 31, 400, INK, 1))
    yy = top + 66 + sh + 22
    els.append(line(L, yy - 8, R, yy - 8, MUTED, 2, 1))
    yy += 10
    ans = (sp.get("answer") or "").strip()
    ah = max(54, est_h("答案" + ans, R - L - 190, 24, 1.45) + 26) if ans else 0
    limit = bottom - (ah + 16 if ans else 0)
    opts = [o for o in (b0.get("items") or []) if o][:4]
    omark = ["A", "B", "C", "D"]
    for i, o in enumerate(opts):
        oh = est_h(o, R - L - 140, 25, 1.45) + 20
        if yy + oh > limit:
            break
        els.append(chip(L + 4, yy + 2, omark[i], "#E8604C", 2))
        els.append(text(L + 74, yy, R - L - 120, o, 25, 400, INK, 2))
        yy += oh + 8
    if ans:
        ay = bottom - ah - 14
        els.append(rect(L, ay, R - L, ah, TINT["green"], 9, radius=14))
        els.append(text(L + 16, ay + 13, 90, "答案", 24, 700, "#2B2622", 9))
        els.append(text(L + 106, ay + 13, R - L - 130, ans, 24, 700, INK, 9))
    footer(sp, els)
    return els


def lay_bignumber(sp, sl):
    els, y = header(sp)
    top = max(y + 16, 236)
    bottom = BOT - (66 if sp.get("tip") else 0)
    blocks = sp.get("blocks") or [{}]
    b0 = blocks[0]
    num = b0.get("tag") or ""
    els.append(rect(L, top, 600, bottom - top, TINT["yellow"], 1, radius=26))
    # 字号按「整串放得下」来选，不然「约170万年」会被卡宽裁成「约170万」
    nsize = 56
    for cand in (96, 88, 80, 72, 64, 56, 50):
        if len(num) * cand * 1.05 <= 500:
            nsize = cand
            break
    els.append(text(L + 40, top + 56, 520, num, nsize, 700, "#E8604C", 1))
    ny = top + 56 + int(nsize * 1.45) + 24
    if b0.get("head"):
        hh = est_h(b0["head"], 500, 30, 1.45)
        els.append(text(L + 44, ny, 500, b0["head"], 30, 700, INK, 2))
        ny += hh + 16
    if b0.get("body") and ny < bottom - 60:
        els.append(text(L + 44, ny, 500, b0["body"], 24, 400, MUTED, 2))
    rx = L + 636
    rw = R - rx
    for i, (b, off, h) in enumerate(alloc(blocks[1:3], rw, bottom - top)):
        els.append(card(rx, top + off, rw, b, s=2 + i, h=h))
    footer(sp, els)
    return els


LAYOUTS = {
    "hero": lay_hero, "single": lay_single, "two-col": lay_two_col, "three-col": lay_three_col,
    "grid2": lay_grid2, "compare": lay_compare, "timeline": lay_timeline, "flow": lay_flow,
    "quote": lay_quote, "map": lay_map, "quiz": lay_quiz, "bignumber": lay_bignumber,
}
LAYOUT_NAMES = list(LAYOUTS)


def build_page(sp, idx):
    name = sp.get("layout") if sp.get("layout") in LAYOUTS else "single"
    els = LAYOUTS[name](sp, idx)
    s = sp.get("s") if isinstance(sp.get("s"), int) else 3
    s = min(5, max(2, s))
    for e in els:
        if not isinstance(e.get("s"), int) or e["s"] < 1:
            e["s"] = 1
        if e["s"] > s:
            e["s"] = s
    if not any(e["s"] == s for e in els):
        els[-1]["s"] = s
    over = [e for e in els if isinstance(e.get("y"), int) and e["y"] > BOT - 20]
    return {"s": s, "els": els, "layout": name, "overflow": len(over)}