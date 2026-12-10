# -*- coding: utf-8 -*-
"""视口内（非 full_page）截图 + 精确判断真实文字是否被静默裁切。"""
import os
from playwright.sync_api import sync_playwright
from _geometry_gate import CHROME

ROOT = os.path.dirname(os.path.abspath(__file__))
DIR = os.path.join(ROOT, "theme-samples")
SHOT = os.path.join(ROOT, "_accept_shots")

with sync_playwright() as p:
    b = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox"])
    pg = b.new_page(viewport={"width": 480, "height": 900})
    for f in ["水墨风-deepseek.html", "水墨风-gpt56.html"]:
        pg.goto("file:///" + os.path.join(DIR, f).replace("\\", "/"), wait_until="domcontentloaded")
        pg.wait_for_timeout(400)
        pg.evaluate("goPage(0);si=PAGES[0].s;applyStep(true)")
        pg.wait_for_timeout(300)
        # 只统计承载真实文字、非 aria-hidden、且超出视口右缘的元素（真被裁切）
        clipped = pg.evaluate("""() => {
          const W=document.documentElement.clientWidth;
          return [...document.querySelectorAll('.freecanvas *')].filter(el=>{
            if(el.getAttribute('aria-hidden')==='true')return false;
            if(!(el.innerText||'').trim())return false;
            const r=el.getBoundingClientRect();
            return r.right>W+2;
          }).map(el=>({tag:el.tagName,cls:(typeof el.className==='string'?el.className:''),
            over:Math.round(el.getBoundingClientRect().right-W),
            txt:el.innerText.trim().slice(0,12)}));
        }""")
        out = os.path.join(SHOT, f.replace(".html", "-vp.png"))
        pg.screenshot(path=out)  # 视口内，不 full_page
        print("====", f, "真实文字裁切：", clipped if clipped else "无")
    b.close()
