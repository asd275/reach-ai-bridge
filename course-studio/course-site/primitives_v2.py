# -*- coding: utf-8 -*-
"""V2 乐高原语库：经过验证、可自由组合的卡通 SVG 原语。
模型不写裸 path，只选 scene 模板 + 填参数；本模块保证人物/几何不画崩。
所有原语返回 SVG 片段字符串；坐标以 viewBox 内像素为单位，s 为缩放。"""

INK = "#2b2622"
SKIN = "#efcfab"
SW = 3.0  # 通用描边宽度

# V2 设计 token（与模板 CSS 一致）
COLORS = {
    "v": "#9B7EDE", "g": "#7CB342", "o": "#F4A259", "b": "#7FC8E8",
    "r": "#E8604C", "y": "#F6D860", "n": "#A9744F", "k": "#5b6470",
    "blue": "#5B8BD4", "brown": "#7a4a4a", "white": "#ffffff",
}


def _esc(t):
    return (str(t).replace("&", "&amp;").replace("<", "&lt;")
            .replace(">", "&gt;").replace('"', "&#34;"))


def _char_width(ch, fs):
    """单字渲染宽度估算：全角字符≈字号，窄 ASCII 更窄。"""
    o = ord(ch)
    if o > 0x2E79 or ch in "，。：；！？、（）【】“”‘’":
        return fs * 1.0
    if ch in "il.,;:'|!` ":
        return fs * 0.32
    return fs * 0.56


def _text_width(s, fs):
    return sum(_char_width(ch, fs) for ch in str(s))


def _wrap_lines(text, max_w, fs):
    """按显式换行与可用宽度贪心折行，保证每行不超 max_w（长串也强制断开）。"""
    out = []
    for para in str(text).split("\n"):
        cur, cw = "", 0.0
        for ch in para:
            chw = _char_width(ch, fs)
            if cw + chw > max_w and cur:
                out.append(cur)
                cur, cw = ch, chw
            else:
                cur += ch
                cw += chw
        out.append(cur)
    return out or [""]


def person(cx, base_y, s=1.0, shirt="blue", hat=None, hair=None,
           skin=SKIN, mood="smile", label=None):
    """参数化卡通人物（验证过不画崩）。
    cx=水平中心，base_y=身体底部；shirt=衣服色key；hat/hair 可选；label=底部名字。"""
    sh = COLORS.get(shirt, COLORS["blue"])
    bx, bw, bh = cx - 22 * s, 44 * s, 70 * s
    by = base_y - bh
    head_cy = by - 14 * s
    r = 20 * s
    out = ['<g class="pr-person">']
    # 身体
    out.append('<rect x="%.1f" y="%.1f" width="%.1f" height="%.1f" rx="%.1f" '
               'fill="%s" stroke="%s" stroke-width="%.1f"/>'
               % (bx, by, bw, bh, 12 * s, sh, INK, SW * s))
    # 发型（在头下层先画）：有厚度的锅盖形，覆盖头顶、两侧略收，不画到脸外
    if hair:
        hc = COLORS.get(hair, "#56504b")
        lx, ly = cx - r, head_cy + 3 * s          # 左端点（头左缘略下）
        rx0, ry0 = cx + r, head_cy + 3 * s        # 右端点
        top = head_cy - r - 9 * s                 # 外弧顶部
        mid = head_cy - 0.45 * r                  # 内弧下缘
        out.append('<path d="M%.1f %.1f Q%.1f %.1f %.1f %.1f '
                   'Q%.1f %.1f %.1f %.1f Q%.1f %.1f %.1f %.1f Z" '
                   'fill="%s" stroke="%s" stroke-width="%.1f" stroke-linejoin="round"/>'
                   % (lx, ly, cx, top, rx0, ry0,
                      cx + 0.75 * r, head_cy - 0.5 * r, cx, mid,
                      cx - 0.75 * r, head_cy - 0.5 * r, lx, ly,
                      hc, INK, 2.2 * s))
    # 头
    out.append('<circle cx="%.1f" cy="%.1f" r="%.1f" fill="%s" stroke="%s" '
               'stroke-width="%.1f"/>' % (cx, head_cy, r, skin, INK, SW * s))
    # 眼睛
    ey = head_cy - 2 * s
    out.append('<circle cx="%.1f" cy="%.1f" r="%.1f" fill="%s"/>'
               % (cx - 7 * s, ey, 2.8 * s, INK))
    out.append('<circle cx="%.1f" cy="%.1f" r="%.1f" fill="%s"/>'
               % (cx + 7 * s, ey, 2.8 * s, INK))
    # 嘴
    my = head_cy + 7 * s
    if mood == "neutral":
        out.append('<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" stroke="%s" '
                   'stroke-width="%.1f" stroke-linecap="round"/>'
                   % (cx - 7 * s, my, cx + 7 * s, my, INK, 2.6 * s))
    else:
        out.append('<path d="M%.1f %.1f q%.1f %.1f %.1f 0" fill="none" stroke="%s" '
                   'stroke-width="%.1f" stroke-linecap="round"/>'
                   % (cx - 8 * s, my, 8 * s, 6 * s, 16 * s, INK, 2.6 * s))
    # 帽子（在头上层）
    if hat:
        hc = COLORS.get(hat, COLORS["k"])
        out.append('<rect x="%.1f" y="%.1f" width="%.1f" height="%.1f" fill="%s" '
                   'stroke="%s" stroke-width="%.1f"/>'
                   % (cx - 19 * s, head_cy - r - 4 * s, 38 * s, 7 * s, hc, INK, 2.2 * s))
        out.append('<rect x="%.1f" y="%.1f" width="%.1f" height="%.1f" rx="%.1f" '
                   'fill="%s" stroke="%s" stroke-width="%.1f"/>'
                   % (cx - 11 * s, head_cy - r - 22 * s, 22 * s, 20 * s, 4 * s,
                      hc, INK, 2.2 * s))
    if label:
        out.append('<text x="%.1f" y="%.1f" text-anchor="middle" font-size="%.1f" '
                   'font-weight="bold" fill="#fff">%s</text>'
                   % (cx, by + bh * 0.55, 13 * s, _esc(label)))
    out.append("</g>")
    return "".join(out)


def arrow(x1, y1, x2, y2, color="r", width=4.0):
    """带箭头的直线，方向由两端决定。"""
    c = COLORS.get(color, COLORS["r"])
    import math
    ang = math.atan2(y2 - y1, x2 - x1)
    size = 11
    ax = x2 - size * math.cos(ang - math.pi / 6)
    ay = y2 - size * math.sin(ang - math.pi / 6)
    bx = x2 - size * math.cos(ang + math.pi / 6)
    by = y2 - size * math.sin(ang + math.pi / 6)
    return ('<g class="pr-arrow"><line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" '
            'stroke="%s" stroke-width="%.1f" stroke-linecap="round"/>'
            '<path d="M%.1f %.1f L%.1f %.1f L%.1f %.1f z" fill="%s" stroke="%s" '
            'stroke-width="1.5"/></g>'
            % (x1, y1, x2, y2, c, width, ax, ay, x2, y2, bx, by, c, INK))


def bubble(x, y, w, h, text, fill="white", fs=15, tail="bl"):
    """对话气泡：圆角矩形 + 小三角；长文本自动折行、垂直居中、超高自动缩字号，
    保证文字永不横向溢出气泡。tail: bl 左下 / br 右下 / bm 底部居中。"""
    fc = COLORS.get(fill, COLORS["white"])
    max_w = w - 24
    lines = _wrap_lines(text, max_w, fs)
    lh = fs * 1.28
    while len(lines) * lh > h - 14 and fs > 10:   # 行数太多则缩小字号重排
        fs -= 1
        lh = fs * 1.28
        lines = _wrap_lines(text, max_w, fs)
    out = ['<g class="pr-bubble">']
    if tail == "bl":
        out.append('<path d="M%.1f %.1f l-12 14 l18 -6 z" fill="%s" stroke="%s" '
                   'stroke-width="2"/>' % (x + 18, y + h, fc, INK))
    elif tail == "br":
        out.append('<path d="M%.1f %.1f l12 14 l-18 -6 z" fill="%s" stroke="%s" '
                   'stroke-width="2"/>' % (x + w - 18, y + h, fc, INK))
    elif tail == "bm":
        cxm = x + w / 2
        out.append('<path d="M%.1f %.1f l15 14 l15 -14 z" fill="%s" stroke="%s" '
                   'stroke-width="2"/>' % (cxm - 15, y + h, fc, INK))
    out.append('<rect x="%.1f" y="%.1f" width="%.1f" height="%.1f" rx="12" fill="%s" '
               'stroke="%s" stroke-width="%.1f"/>' % (x, y, w, h, fc, INK, SW))
    total = len(lines) * lh
    base_y = y + (h - total) / 2 + fs * 0.35
    for i, ln in enumerate(lines):
        out.append('<text x="%.1f" y="%.1f" font-size="%.1f" fill="%s">%s</text>'
                   % (x + 12, base_y + i * lh, fs, INK, _esc(ln)))
    out.append("</g>")
    return "".join(out)


def label(x, y, text, size=16, color=INK, anchor="start", bold=True):
    fw = "bold" if bold else "normal"
    return ('<text x="%.1f" y="%.1f" font-size="%.1f" fill="%s" text-anchor="%s" '
            'font-weight="%s">%s</text>' % (x, y, size, COLORS.get(color, color),
                                            anchor, fw, _esc(text)))


def box(x, y, w, h, fill="white", rx=10, sw=SW):
    fc = COLORS.get(fill, fill)
    return ('<rect x="%.1f" y="%.1f" width="%.1f" height="%.1f" rx="%.1f" fill="%s" '
            'stroke="%s" stroke-width="%.1f"/>' % (x, y, w, h, rx, fc, INK, sw))


def ground(x, y, w, h, fill="g"):
    out = [box(x, y, w, h, fill=fill, rx=0, sw=SW)]
    out.append('<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" stroke="%s" '
               'stroke-width="%.1f"/>' % (x, y, x + w, y, INK, SW))
    return "".join(out)


def sun(cx, cy, r=40, color="y"):
    c = COLORS.get(color, COLORS["y"])
    out = ['<g class="pr-sun">']
    for i in range(8):
        import math
        a = i * math.pi / 4
        x1, y1 = cx + (r + 10) * math.cos(a), cy + (r + 10) * math.sin(a)
        x2, y2 = cx + (r + 26) * math.cos(a), cy + (r + 26) * math.sin(a)
        out.append('<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" stroke="%s" '
                   'stroke-width="5" stroke-linecap="round"/>' % (x1, y1, x2, y2, c))
    out.append('<circle cx="%.1f" cy="%.1f" r="%.1f" fill="%s" stroke="%s" '
               'stroke-width="%.1f"/>' % (cx, cy, r, c, INK, SW))
    out.append("</g>")
    return "".join(out)


def svg_wrap(viewbox, body, cls="scene"):
    return ('<svg class="%s" viewBox="%s" role="img" xmlns="http://www.w3.org/2000/svg">'
            '%s</svg>' % (cls, viewbox, body))
