# -*- coding: utf-8 -*-
"""V1 经典风格 → 平台 native slide（1600×900）导出器。

这是 V1 课件的**第二个出口**。第一个出口是 render() 生成的播放器 HTML；
本模块把同一份 PAGES 数据渲染出的画面量成平台 native slide，供无垠学堂等
基于 reach-deck 的课件平台直接播放。

为什么必须"渲染后再量"，而不是直接解析 PAGES JSON：
    PAGES 里的 body 是一段 HTML 字符串，p.dia 是词块图的数据。把这些拼成
    DOM 之后再算几何（grid 列宽、flex 换行、table-layout:fixed 等分列、
    自适应字号 fitDia），是浏览器的工作。在 Python 里复刻这一套，误差会累积，
    最终 HTML 与 slide 长得不一样——那正是最难排查的一类问题。
    所以这里让 Chromium 排一次版，然后照抄它的结果。数据源依旧是 PAGES，
    没有引入第二份真值。

映射：
    stage 在 1280×800 视口下实测约 1170×695。平台画布 1600×900。
    以**高度**为准等比 K = 900/695，横向得 1514，左右各留 43 —— 不变形。
    不要用 1600/1280，两者宽高比不同（1.683 vs 1.778），会拉伸。

用法（命令行）：
    python slide_emit.py <课件.html> <out.slide.json> [--debug dom.json]

用法（作为模块，供 workflow.py 调用）：
    from slide_emit import emit
    stat = emit(course_path, slide_path)
"""
import asyncio
import json
import os
import re
import sys

PLAY_W, PLAY_H = 1600, 900
VIEW_W, VIEW_H = 1280, 800     # V1 播放器的设计视口，别改

# 播放器 UI（页码、进度点、按钮、侧边目录、字幕条），不属于课件内容
GRAB_JS = r"""() => {
  const stage = document.querySelector('.stage');
  if (!stage) return {err: '.stage not found'};
  const sr = stage.getBoundingClientRect();

  const skip = (el) => {
    const c = (el.className || '').toString();
    return /(^|\s)(pagebar|dots|progress|dbtn|sidenav|drawer|stepper|btn|toolbar|hint|toast)(\s|$)/.test(c)
        || el.tagName === 'SCRIPT' || el.tagName === 'STYLE';
  };
  const opaque = (c) => c && c !== 'transparent' && c !== 'rgba(0, 0, 0, 0)';
  // 渐变底（.mcenter / .hlmark 用 background:linear-gradient）的 backgroundColor 是透明，
  // 只看 backgroundColor 会整块丢底，取渐变里第一个颜色当填充。
  const gradColor = (img) => {
    if (!img || img === 'none') return null;
    const m = img.match(/rgba?\([^)]+\)/);
    return m ? m[0] : null;
  };

  const out = [];
  const walk = (el, depth) => {
    if (skip(el)) return;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) < 0.05) return;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return;

    const bgOn = opaque(st.backgroundColor) || !!gradColor(st.backgroundImage);
    const bgVal = opaque(st.backgroundColor) ? st.backgroundColor : gradColor(st.backgroundImage);
    const bw = parseFloat(st.borderTopWidth) || 0;
    const borderOn = bw > 0 && opaque(st.borderTopColor);
    const ownText = [...el.childNodes]
      .filter(n => n.nodeType === 3)
      .map(n => n.textContent.replace(/\s+/g, ' ').trim())
      .filter(Boolean).join(' ');
    const fullText = (el.innerText || '').replace(/\s+/g, ' ').trim();

    const childBlocks = [...el.querySelectorAll('*')].filter(c => {
      const cs = getComputedStyle(c);
      return opaque(cs.backgroundColor) || (parseFloat(cs.borderTopWidth) || 0) > 0;
    });
    const hasPaintedChild = childBlocks.length > 0;
    // 有块级子元素时不能整段吃下，否则卡片里的 h4 + 多段 p 会被揉成一坨
    const blockKids = [...el.children].filter(c => {
      const cd = getComputedStyle(c).display;
      return /^(block|flow-root|flex|grid|list-item|table)/.test(cd);
    });

    const isBlock = /^(block|flow-root|flex|grid|list-item|table|table-row|table-cell)$/.test(st.display);
    const rec = {
      tag: el.tagName, cls: (el.className || '').toString(),
      x: r.left - sr.left, y: r.top - sr.top, w: r.width, h: r.height,
      fs: parseFloat(st.fontSize),
      lh: st.lineHeight === 'normal' ? parseFloat(st.fontSize) * 1.5 : parseFloat(st.lineHeight),
      fw: parseInt(st.fontWeight) || 400,
      color: st.color, bg: bgOn ? bgVal : null,
      rad: parseFloat(st.borderTopLeftRadius) || 0,
      border: borderOn ? { w: bw, color: st.borderTopColor } : null,
      text: '', depth: depth
    };

    if (isBlock && fullText && !hasPaintedChild && blockKids.length === 0) {
      rec.text = fullText;
      rec.upper = st.textTransform === 'uppercase';
      out.push(rec);
      return;                       // 整段已吃下，不再下钻
    }
    if (ownText) {
      rec.text = ownText;
      rec.upper = st.textTransform === 'uppercase';
    }
    if (rec.text || bgOn || borderOn) out.push(rec);
    [...el.children].forEach(c => walk(c, depth + 1));
  };

  walk(stage, 0);
  return {sw: sr.width, sh: sr.height, items: out};
}"""

_PAGE_RE = r"""() => {
  const all=[...document.querySelectorAll('*')];
  const n=all.filter(e=>e.children.length===0 &&
    /^\s*\d+\s*\/\s*\d+\s*$/.test(e.textContent||''));
  return n.length ? n[0].textContent.trim() : '';
}"""


# ---------- 抓取 ----------
async def grab(html_path, out_debug=None, verbose=True):
    """打开课件，逐页推进到末步，把 .stage 的真实 DOM 盒子全部量下来。"""
    try:
        from playwright.async_api import async_playwright
    except ImportError:
        raise SystemExit(
            "缺少 playwright。装一次就行：\n"
            "  <项目>/.venv/Scripts/python.exe -m pip install playwright\n"
            "  <项目>/.venv/Scripts/python.exe -m playwright install chromium")

    html_path = os.path.abspath(html_path)
    if not os.path.exists(html_path):
        raise SystemExit("找不到课件：%s" % html_path)

    pages = []
    async with async_playwright() as p:
        b = await p.chromium.launch()
        pg = await b.new_page(viewport={"width": VIEW_W, "height": VIEW_H})
        await pg.goto("file:///" + html_path.replace("\\", "/"))
        await pg.wait_for_timeout(1400)

        async def cur():
            return await pg.evaluate(_PAGE_RE)

        total = await pg.evaluate("""() => {
            const all=[...document.querySelectorAll('*')];
            const n=all.filter(e=>e.children.length===0 &&
              /^\\s*\\d+\\s*\\/\\s*\\d+\\s*$/.test(e.textContent||''));
            return n.length ? parseInt(n[0].textContent.split('/')[1]) : 0;
        }""")
        if not total:
            raise SystemExit("读不到页码（形如 03 / 11），这个 HTML 不是 V1 播放器？")
        if verbose:
            print("总页数", total)

        for want in range(1, total + 1):
            w = f"{want:02d}"
            for _ in range(12):
                if (await cur()).split("/")[0].strip().zfill(2) == w:
                    break
                await pg.keyboard.press("ArrowRight")
                await pg.wait_for_timeout(300)
            # 推进到本页末步：按到页码变了再退回来，此时画面最完整
            for _ in range(10):
                await pg.keyboard.press("ArrowRight")
                await pg.wait_for_timeout(300)
                if (await cur()).split("/")[0].strip().zfill(2) != w:
                    await pg.keyboard.press("ArrowLeft")
                    await pg.wait_for_timeout(300)
                    break
            data = await pg.evaluate(GRAB_JS)
            if data.get("err"):
                raise SystemExit(f"P{want} 抓取失败: {data['err']}")
            pages.append(data)
            if verbose:
                print(f"  P{want:02d} 元素 {len(data['items'])}  "
                      f"stage {data['sw']:.0f}x{data['sh']:.0f}")
        await b.close()

    if out_debug:
        os.makedirs(os.path.dirname(os.path.abspath(out_debug)) or ".", exist_ok=True)
        json.dump(pages, open(out_debug, "w", encoding="utf-8"),
                  ensure_ascii=False, indent=1)
    return pages


# ---------- 颜色与文本 ----------
def rgb_ok(c):
    """CSS 颜色 → rgb(r, g, b)；rgba 丢掉 alpha"""
    if not c:
        return None
    m = re.match(r"rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)", c)
    if not m:
        return None
    r, g, b = (int(float(x)) for x in m.groups())
    return f"rgb({r}, {g}, {b})"


def hex_of(c):
    v = rgb_ok(c)
    if not v:
        return "#FFFFFF"
    r, g, b = re.findall(r"\d+", v)
    return "#{:02X}{:02X}{:02X}".format(int(r), int(g), int(b))


def text_units(s):
    """宽度估算：全角 1.0，半角 0.52"""
    u = 0.0
    for ch in s:
        u += 1.0 if ord(ch) > 0x2E80 else 0.52
    return max(0.5, u)


def est_lines(text, width_px, size):
    per = max(1.0, width_px / float(size))
    return max(1, int(-(-text_units(text) // per)))


# ---------- 组装 native 元素 ----------
def make_tf(eid, x, y, w, h, text, size, color, weight, lh, z=5):
    paras = []
    for line in (text or "").split("\n"):
        line = line.strip()
        if not line:
            continue
        paras.append({
            "type": "paragraph",
            "attrs": {"fontSize": int(size), "lineHeightPx": int(lh)},
            "content": [{"type": "text", "text": line, "marks": [{"type": "textStyle", "attrs": {
                "color": color, "fontFamily": "Source Han Sans VF",
                "fontSize": f"{int(size)}px", "fontWeight": weight,
                "lineHeightPx": int(lh), "letterSpacing": 0}}]}],
        })
    if not paras:
        return None
    return {
        "id": eid, "type": "textFrame",
        "transform": {"x": int(round(x)), "y": int(round(y)),
                      "width": max(8, int(round(w))), "height": max(10, int(round(h)))},
        "zIndex": z, "ariaLabel": (text or "")[:40],
        "text": {"margins": {"left": 0, "right": 0, "top": 0, "bottom": 0},
                 "verticalAlignment": "top", "wrap": True, "autofit": {"mode": "none"},
                 "doc": {"type": "doc", "content": paras}, "fontSubstitutions": []},
    }


_pc = {}


def make_shape(eid, x, y, w, h, rad, fill, stroke=None, sw=2, z=1):
    w, h = max(1, int(round(w))), max(1, int(round(h)))
    rad = max(0, int(min(rad, w / 2, h / 2)))
    key = (w, h, rad)
    path = _pc.get(key)
    if path is None:
        if rad == 0:
            path = f"M0,0 H{w} V{h} H0 Z"
        else:
            path = (f"M{rad},0 H{w-rad} A{rad},{rad} 0 0 1 {w},{rad} V{h-rad} "
                    f"A{rad},{rad} 0 0 1 {w-rad},{h} H{rad} A{rad},{rad} 0 0 1 0,{h-rad} "
                    f"V{rad} A{rad},{rad} 0 0 1 {rad},0 Z")
        _pc[key] = path
    style = {"fill": {"kind": "solid", "color": {"kind": "srgb", "value": fill}}}
    if stroke:
        style["stroke"] = {"width": sw, "fill": {"kind": "srgb", "value": stroke}}
    return {"id": eid, "type": "shape",
            "transform": {"x": int(round(x)), "y": int(round(y)), "width": w, "height": h},
            "zIndex": z,
            "geometry": {"kind": "custom", "viewBox": {"width": w, "height": h}, "path": path},
            "style": style}


def build(page, idx, warn=None):
    K = PLAY_H / page["sh"]
    off = (PLAY_W - page["sw"] * K) / 2.0
    els = []
    n_text = n_shape = 0

    for i, it in enumerate(page["items"]):
        x, y = off + it["x"] * K, it["y"] * K
        w, h = it["w"] * K, it["h"] * K
        bg = rgb_ok(it["bg"])
        bd = it["border"]
        if bg or bd:
            els.append(make_shape(f"p{idx}-s{i}", x, y, w, h, it["rad"] * K,
                                  hex_of(it["bg"]) if bg else "#FFFFFF",
                                  hex_of(bd["color"]) if bd else None,
                                  max(1, round(bd["w"] * K)) if bd else 2,
                                  z=2))
            n_shape += 1
        txt = it.get("text") or ""
        if txt:
            if it.get("upper"):
                txt = txt.upper()
            size = max(9, round(it["fs"] * K))
            lh = max(11, round(it["lh"] * K))
            # 平台字体度量与浏览器不完全一致，换行后原 rect 常常不够高 → 会裁字。
            # 只向下补高度，绝不改 y：上移会把标题压到上一段正文上。
            need = est_lines(txt, max(8, w), size) * lh + 6
            if need > h:
                h = need
            e = make_tf(f"p{idx}-t{i}", x, y, w, h, txt, size,
                        hex_of(it["color"]), it["fw"], lh, z=6)
            if e:
                els.append(e)
                n_text += 1

    over = [e for e in els if e["transform"]["y"] + e["transform"]["height"] > PLAY_H + 2]
    if over and warn is not None:
        warn.append(f"P{idx} 有 {len(over)} 个元素超出画布下沿")

    return {"slide": {"title": f"第{idx}页", "elements": els, "animations": []}}, n_text, n_shape


def emit(html_path, out_path, debug=None, verbose=True):
    """把一份 V1 课件 HTML 导出成平台 native slide JSON。

    返回 {"pages": 页数, "texts": 文字块数, "shapes": 图形块数,
          "warnings": [...], "out": 输出路径}
    """
    pages = asyncio.run(grab(html_path, debug, verbose=verbose))
    slides, warns = [], []
    tt = ts = 0
    for i, pg in enumerate(pages, 1):
        s, nt, ns = build(pg, i, warn=warns)
        slides.append(s)
        tt += nt
        ts += ns
        if verbose:
            print(f"  P{i:02d} 文字 {nt}  图形 {ns}")

    out_path = os.path.abspath(out_path)
    d = os.path.dirname(out_path)
    if d:
        os.makedirs(d, exist_ok=True)
    json.dump({"nativeSlides": slides}, open(out_path, "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)
    for w in warns:
        print("  ! " + w, file=sys.stderr)
    if verbose:
        print(f"完成：{len(slides)} 页 / 文字 {tt} / 图形 {ts} → {out_path}")
    return {"pages": len(slides), "texts": tt, "shapes": ts,
            "warnings": warns, "out": out_path}


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if len(args) < 2:
        print("用法：python slide_emit.py <课件.html> <out.slide.json> [--debug dom.json]")
        raise SystemExit(2)
    dbg = None
    if "--debug" in sys.argv:
        dbg = sys.argv[sys.argv.index("--debug") + 1]
    emit(args[0], args[1], debug=dbg)


if __name__ == "__main__":
    main()