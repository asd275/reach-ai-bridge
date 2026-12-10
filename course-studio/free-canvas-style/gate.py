# -*- coding: utf-8 -*-
"""自由画布 · 客观几何门（独立版，依赖 playwright）

只查客观事实，不管审美：文字是否越出卡片、元素是否越出画布、卡片是否互相重叠、有无 JS 错误。
逐页逐分步都要过——因为分步会让元素进进出出，最终态没问题不代表中间态没问题。

用法：
  python gate.py demo/demo_output.html
  python gate.py demo/demo_output.html --width 1366 --height 768
  python gate.py demo/demo_output.html --json out.json

退出码 0 = 全过；1 = 有问题（明细打印在 stdout）。

安装：pip install playwright && playwright install chromium
（本机若已有 playwright 的 chromium，直接可用；WSL/服务器需先 playwright install）
"""
import argparse
import glob
import json
import os
import sys

from playwright.sync_api import sync_playwright

TOL = 4      # 字体度量误差容忍（px，画布坐标）
CANVAS = 8   # 越出画布容忍（px）


def find_chromium():
    """找一个能用的 Chromium/Chrome：先本机 playwright 缓存，再系统 Chrome。
    这样装过任意版本 playwright 的机器都能跑，不会因为版本号对不上而卡住。"""
    roots = [os.environ.get("LOCALAPPDATA", ""),
             os.environ.get("PROGRAMFILES", ""),
             os.environ.get("PROGRAMFILES(X86)", "")]
    patterns = [
        r"ms-playwright\chromium-*\chrome-win64\chrome.exe",
        r"ms-playwright\chromium-*\chrome-win\chrome.exe",
        r"Google\Chrome\Application\chrome.exe",
        r"Microsoft\Edge\Application\msedge.exe",
    ]
    for root in roots:
        if not root or not os.path.isdir(root):
            continue
        for pat in patterns:
            hits = sorted(glob.glob(os.path.join(root, pat)))
            if hits:
                return hits[-1]
    return None

MEASURE_JS = r"""(cfg) => {
  const TOL = cfg.tol, CANVAS = cfg.canvas;
  const sheet = document.querySelector('.stage .sheet');
  if (!sheet) return {ok:false, issues:[{type:'no-sheet', detail:'找不到 .sheet，模板未正确渲染'}], fontSize:0};
  const sr = sheet.getBoundingClientRect();
  const sc = sr.width / 1280;              // 屏幕 -> 画布坐标
  const R = el => { const r = el.getBoundingClientRect();
    return {top:(r.top-sr.top)/sc, bottom:(r.bottom-sr.top)/sc,
            left:(r.left-sr.left)/sc, right:(r.right-sr.left)/sc,
            w:r.width/sc, h:r.height/sc}; };
  const label = el => el.tagName.toLowerCase() +
    (typeof el.className === 'string' && el.className.trim()
      ? '.' + el.className.trim().split(/\s+/).slice(0,2).join('.') : '');
  const page = document.querySelector('.page.active');
  if (!page) return {ok:false, issues:[{type:'no-page'}], fontSize:0};
  const issues = [];

  // 1) 卡片内文字越出最近 data-card
  const seen = new Set();
  page.querySelectorAll('[data-card]').forEach(card => {
    card.querySelectorAll('*').forEach(el => {
      if (seen.has(el) || el.closest('svg')) return;
      const st = getComputedStyle(el);
      if (st.display === 'inline' || st.display === 'none' || st.visibility === 'hidden') return;
      if (!(el.innerText || '').trim()) return;
      const r = R(el);
      if (r.w <= 0 || r.h <= 0) return;
      seen.add(el);
      const c = R(el.closest('[data-card]'));
      [['上', c.top - r.top], ['下', r.bottom - c.bottom],
       ['左', c.left - r.left], ['右', r.right - c.right]].forEach(([dir, over]) => {
        if (over > TOL) issues.push({type:'文字越出卡片', el:label(el), dir:dir, px:Math.round(over)});
      });
    });
  });

  // 2) 可见元素越出画布（.freecanvas 内容区）
  const canvas = page.querySelector('.freecanvas') || page;
  const cb = R(canvas);
  page.querySelectorAll('.freecanvas *').forEach(el => {
    if (el.closest('svg') && el.tagName.toLowerCase() !== 'svg') return;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || +st.opacity === 0) return;
    const r = R(el);
    if (r.w <= 0 || r.h <= 0) return;
    [['上', cb.top - r.top], ['下', r.bottom - cb.bottom],
     ['左', cb.left - r.left], ['右', r.right - cb.right]].forEach(([dir, over]) => {
      if (over > CANVAS) issues.push({type:'越出画布', el:label(el), dir:dir, px:Math.round(over)});
    });
  });

  // 3) 可见卡片互相重叠（跳过父子嵌套）
  const cards = [...page.querySelectorAll('[data-card]')].filter(el => {
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || +st.opacity === 0) return false;
    const r = R(el);
    return r.w > 1 && r.h > 1;
  });
  for (let i = 0; i < cards.length; i++) {
    for (let j = i + 1; j < cards.length; j++) {
      const a = cards[i], b = cards[j];
      if (a.contains(b) || b.contains(a)) continue;
      const ra = R(a), rb = R(b);
      const ox = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
      const oy = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
      if (ox > TOL && oy > TOL) {
        issues.push({type:'卡片重叠', el:label(a) + ' / ' + label(b),
                     px:Math.round(Math.min(ox, oy))});
      }
    }
  }

  // 4) 第 1 步不能空（只查骨架：可见卡片/文字数量）
  const visText = [...page.querySelectorAll('.freecanvas *')].filter(el => {
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden') return false;
    return (el.innerText || '').trim().length > 0;
  }).length;
  const visCard = cards.length;
  // 骨架允许"标题 + 图"：有可见卡片，或有足够大的可见 SVG，都算立住了
  const visSvg = [...page.querySelectorAll('.freecanvas svg')].filter(el => {
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden') return false;
    const r = R(el);
    return r.w > 80 && r.h > 80;
  }).length;
  if (visCard === 0 && visSvg === 0) issues.push({type:'本步无骨架', detail:'第 1 步必须有主体卡片或图'});

  return {ok: issues.length === 0, issues: issues.slice(0, 12),
          cards: visCard, textNodes: visText,
          canvas: {w: Math.round(cb.w), h: Math.round(cb.h)},
          scale: +(sc.toFixed(3))};
}"""


def run(path, width, height, timeout_ms):
    url = path if path.startswith(("http://", "https://", "file://")) \
        else "file:///" + os.path.abspath(path).replace("\\", "/")
    console_errors = []
    rows = []
    with sync_playwright() as p:
        exe = find_chromium()
        browser = p.chromium.launch(executable_path=exe) if exe else p.chromium.launch()
        page = browser.new_page(viewport={"width": width, "height": height})
        page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: console_errors.append(str(e)))
        page.goto(url, wait_until="load", timeout=timeout_ms)
        page.wait_for_timeout(600)

        n_pages = page.locator(".rail i").count()
        if n_pages == 0:  # 竖屏/无 rail 布局
            n_pages = page.evaluate("() => (typeof PAGES !== 'undefined' ? PAGES.length : 0)")
        for pi in range(n_pages):
            if page.locator(".rail i").count():
                page.locator(".rail i").nth(pi).click()
            page.wait_for_timeout(280)
            steps = page.evaluate("() => document.querySelectorAll('.dots s').length")
            for si in range(steps or 1):
                if si > 0:
                    page.click("#next")
                    page.wait_for_timeout(300)
                res = page.evaluate(MEASURE_JS, {"tol": TOL, "canvas": CANVAS})
                rows.append({"page": pi + 1, "step": si + 1,
                             "ok": bool(res["ok"]), "issues": res["issues"],
                             "scale": res.get("scale")})
        browser.close()
    return rows, console_errors


def main():
    ap = argparse.ArgumentParser(description="自由画布客观几何门")
    ap.add_argument("file", help="HTML 路径或 http(s) 地址")
    ap.add_argument("--width", type=int, default=1440)
    ap.add_argument("--height", type=int, default=810)
    ap.add_argument("--timeout", type=int, default=20000)
    ap.add_argument("--json", default=None, help="把结果写成 JSON")
    a = ap.parse_args()

    rows, console_errors = run(a.file, a.width, a.height, a.timeout)
    bad = [r for r in rows if not r["ok"]]
    for r in rows:
        head = "P%d S%d" % (r["page"], r["step"])
        if r["ok"]:
            print("  %s 通过（scale=%.2f）" % (head, r["scale"] or 0))
        else:
            print("  %s 失败：" % head)
            for i in r["issues"]:
                print("      - %s %s%s" % (
                    i.get("type"),
                    i.get("el", ""),
                    ("（%s %spx）" % (i.get("dir"), i.get("px"))) if i.get("px") else ""))
    if console_errors:
        print("JS 错误 %d 条：" % len(console_errors))
        for e in console_errors[:6]:
            print("  - " + e[:160])

    summary = {"file": a.file, "viewport": [a.width, a.height],
               "states": len(rows), "failed": len(bad),
               "consoleErrors": len(console_errors), "rows": rows}
    print("\n结论：%d 个状态，%d 个失败，%d 条 JS 错误"
          % (len(rows), len(bad), len(console_errors)))
    if a.json:
        with open(a.json, "w", encoding="utf-8") as f:
            json.dump(summary, f, ensure_ascii=False, indent=2)
        print("已写：%s" % a.json)
    sys.exit(0 if (not bad and not console_errors) else 1)


if __name__ == "__main__":
    main()
