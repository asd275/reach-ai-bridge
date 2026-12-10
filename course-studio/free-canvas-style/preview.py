# -*- coding: utf-8 -*-
"""自由画布 · 截图预览（依赖 playwright）

给每一页截"首步"和"末步"两张，用来快速看版式和分步效果。
  python preview.py demo/demo_output.html --out demo/shots
  python preview.py demo/demo_output.html --width 390 --height 844   # 手机竖屏

注意：竖屏下模板会切成文档流（分步全部展开），截图只用于检查"有没有被裁掉"，
不代表横屏固定画布效果。
"""
import argparse
import os
import sys

from playwright.sync_api import sync_playwright

from gate import find_chromium


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("file")
    ap.add_argument("--out", default="shots")
    ap.add_argument("--width", type=int, default=1440)
    ap.add_argument("--height", type=int, default=810)
    a = ap.parse_args()

    url = a.file if a.file.startswith(("http://", "https://", "file://")) \
        else "file:///" + os.path.abspath(a.file).replace("\\", "/")
    os.makedirs(a.out, exist_ok=True)

    with sync_playwright() as p:
        exe = find_chromium()
        browser = p.chromium.launch(executable_path=exe) if exe else p.chromium.launch()
        page = browser.new_page(viewport={"width": a.width, "height": a.height})
        page.goto(url, wait_until="load")
        page.wait_for_timeout(600)
        n = page.locator(".rail i").count() or 1
        for pi in range(n):
            if page.locator(".rail i").count():
                page.locator(".rail i").nth(pi).click()
            page.wait_for_timeout(300)
            steps = page.evaluate("() => document.querySelectorAll('.dots s').length") or 1
            page.screenshot(path=os.path.join(a.out, "p%02d_s1.png" % (pi + 1)))
            for si in range(1, steps):
                page.click("#next")
                page.wait_for_timeout(300)
            page.screenshot(path=os.path.join(a.out, "p%02d_s%d.png" % (pi + 1, steps)))
        browser.close()
    print("已输出到 %s" % os.path.abspath(a.out))


if __name__ == "__main__":
    sys.exit(main())
