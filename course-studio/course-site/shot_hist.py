# -*- coding: utf-8 -*-
"""把 hist_*.json 的每一页用本地预览器渲成 PNG，供人眼检查版面。

用法：
  python shot_hist.py hist_h1.json            # 全部页
  python shot_hist.py hist_h1.json 1 3 5      # 只出指定页
"""
import os, sys, json, subprocess

ROOT = os.path.dirname(os.path.abspath(__file__))
def _find_preview():
    """预览器定位：环境变量 → 同仓库 tools/ → 并列的 reach-ai-bridge（旧布局）。"""
    env = os.environ.get("DECK_PREVIEW")
    if env:
        return env
    for rel in (os.path.join(ROOT, "..", "tools", "preview.js"),
                os.path.join(ROOT, "..", "..", "reach-ai-bridge", "pipeline", "preview.js")):
        if os.path.exists(rel):
            return os.path.abspath(rel)
    return os.path.abspath(os.path.join(ROOT, "..", "tools", "preview.js"))


PREVIEW = _find_preview()
SHOT = os.path.join(ROOT, "static", "native", "shots")
sys.path.insert(0, ROOT)
from _paths import CHROME
from playwright.sync_api import sync_playwright


def shot(src, pages=None, prefix=None):
    src = os.path.join(ROOT, "static", "native", src) if not os.path.isabs(src) else src
    doc = json.load(open(src, encoding="utf-8"))
    n = len(doc.get("nativeSlides") or [])
    os.makedirs(SHOT, exist_ok=True)
    prefix = prefix or os.path.splitext(os.path.basename(src))[0]
    want = pages or list(range(1, n + 1))
    outs = []
    with sync_playwright() as p:
        b = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox"])
        pg = b.new_page(viewport={"width": 1600, "height": 900})
        for i in want:
            html = os.path.join(SHOT, "_tmp_%s_p%d.html" % (prefix, i))
            env = dict(os.environ, IN=src, OUT=html, PAGE=str(i), W="1600", H="900")
            r = subprocess.run(["node", PREVIEW], env=env, capture_output=True, text=True,
                               encoding="utf-8", errors="replace")
            if r.returncode != 0:
                print("  第 %d 页预览失败：%s" % (i, (r.stderr or r.stdout)[-300:]))
                continue
            pg.goto("file:///" + html.replace("\\", "/"), wait_until="domcontentloaded")
            pg.wait_for_timeout(260)
            png = os.path.join(SHOT, "%s-p%d.png" % (prefix, i))
            pg.screenshot(path=png)
            outs.append(png)
            os.remove(html)
        b.close()
    print("出图 %d 张 → %s" % (len(outs), SHOT))
    for o in outs:
        print(o)
    return outs


if __name__ == "__main__":
    a = sys.argv[1:]
    shot(a[0], [int(x) for x in a[1:]] or None)