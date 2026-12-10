# -*- coding: utf-8 -*-
"""确定性拼贴链路 · 客观门（分步版，真实浏览器收集机器可判定的硬信号）。

拼贴内容画在单个 Canvas 上，DOM 测不出"画了什么"，故采用两层：
  1. 引擎暴露 window.__collageStats（cur/curStep 两级状态 + sceneHealth 内容完整性）、
     __collageError（渲染异常不静默）、__collageReady；
  2. 本门用 Playwright 收集：
     A. 每幕满版（dot 跳转）：JS/console 错误、内容完整性、Canvas 像素非空白；
     B. 幕内分步交互（点 next/prev）：cur/curStep 正确推进、步末换幕、按钮真实切换（防僵尸）；
     以及画布边界/16:9、无横向滚动；在 1280 与 375 双视口测量。
"""
import os, re
from playwright.sync_api import sync_playwright

from _paths import CHROME  # 自动探测：CHROME_PATH 环境变量 > ms-playwright > 系统 Chrome/Edge
VIEWPORTS = [(1280, 720), (375, 720)]
TOL = 3
MIN_INK_RATIO = 0.35

_PIXEL_JS = r"""
()=>{
  const cv=document.getElementById("cv"), c=cv.getContext("2d");
  const w=cv.width,h=cv.height,d=c.getImageData(0,0,w,h).data;
  const step=Math.max(4,Math.floor(Math.min(w,h)/160));
  let nonBg=0,total=0;
  for(let y=0;y<h;y+=step)for(let x=0;x<w;x+=step){
    const i=(y*w+x)*4;total++;
    const diff=Math.abs(d[i]-240)+Math.abs(d[i+1]-233)+Math.abs(d[i+2]-217);
    if(diff>45)nonBg++;
  }
  return {nonBg,total,ratio:total?nonBg/total:0,w,h};
}"""

_STATS_JS = "()=>({stats:window.__collageStats||null,err:window.__collageError||null,ready:!!window.__collageReady})"


def _goto_first_step(pg):
    """重置到第一幕第一步：点第一个 dot 回第一幕满版，再连续 prev 回到第一步。"""
    pg.click(".dot >> nth=0")
    pg.wait_for_timeout(300)
    steps = pg.evaluate("window.__collageStats.steps")
    for _ in range(max(0, steps - 1)):
        pg.click("#prevBtn")
        pg.wait_for_timeout(80)


def _measure(pg, width, height, report):
    pg.set_viewport_size({"width": width, "height": height})
    pg.wait_for_timeout(400)
    _goto_first_step(pg)
    n = report["scene_count"]
    vp = {"viewport": [width, height], "scene_issues": [], "step_issues": [],
          "pixel": [], "horizontal_scroll": False, "dots_ok": False,
          "nav_issues": [], "canvas_box": None}

    sw = pg.evaluate("document.documentElement.scrollWidth")
    cw = pg.evaluate("document.documentElement.clientWidth")
    vp["horizontal_scroll"] = sw > cw + TOL

    box = pg.evaluate("""()=>{const b=document.getElementById('cv').getBoundingClientRect();
      return {left:Math.round(b.left),right:Math.round(b.right),top:Math.round(b.top),
      bottom:Math.round(b.bottom),ratio:Math.round(b.width/b.height*100)/100};}""")
    vp["canvas_box"] = box
    if not (box["left"] >= -TOL and box["right"] <= cw + TOL and abs(box["ratio"] - 1.78) <= 0.05):
        vp["nav_issues"].append({"reason": "画布越界或比例非16:9", "box": box})

    total_dots = pg.evaluate("document.querySelectorAll('.dot').length")
    vp["dots_ok"] = total_dots == n

    # ---- A. 每幕满版：dot 跳幕，验内容完整性 + 像素非空白 ----
    for i in range(n):
        pg.click(".dot >> nth=%d" % i)
        pg.wait_for_timeout(700)
        info = pg.evaluate(_STATS_JS)
        if info["err"]:
            vp["scene_issues"].append({"scene": i + 1, "reason": "渲染异常", "detail": info["err"][:200]})
        if not info["ready"]:
            vp["scene_issues"].append({"scene": i + 1, "reason": "引擎未就绪"})
        st = info["stats"]
        if not st or st["cur"] != i:
            vp["scene_issues"].append({"scene": i + 1, "reason": "幕状态不匹配", "stats": st})
            continue
        if st["curStep"] != st["steps"] - 1:
            vp["scene_issues"].append({"scene": i + 1, "reason": "dot 跳转未给满版",
                                       "curStep": st["curStep"], "steps": st["steps"]})
        if not st["health"]["ok"]:
            vp["scene_issues"].append({"scene": i + 1, "reason": "内容残缺",
                                       "missing": st["health"]["missing"]})
        px = pg.evaluate(_PIXEL_JS)
        vp["pixel"].append({"scene": i + 1, "ratio": round(px["ratio"], 4)})
        if px["ratio"] < MIN_INK_RATIO:
            vp["scene_issues"].append({"scene": i + 1, "reason": "画面疑似空白",
                                       "ratio": round(px["ratio"], 4)})

    # ---- B. 幕内分步交互：从第一幕第一步逐步点 next，验证两级状态推进 ----
    _goto_first_step(pg)
    g = 0
    prev_checked = False
    while True:
        pg.wait_for_timeout(250)
        st = pg.evaluate("window.__collageStats")
        if not st:
            vp["step_issues"].append({"g": g, "reason": "无自检状态"})
            break
        at_end = (st["cur"] == n - 1 and st["curStep"] == st["steps"] - 1)
        if at_end:
            # 终态 nextBtn 应禁用（防僵尸的另一面）
            disabled = pg.evaluate("document.getElementById('nextBtn').disabled")
            if not disabled:
                vp["step_issues"].append({"g": g, "reason": "末步下一步未禁用"})
            break
        before = (st["cur"], st["curStep"])
        pg.click("#nextBtn")
        pg.wait_for_timeout(200)
        nxt = pg.evaluate("window.__collageStats")
        bi, bk = before
        if nxt["cur"] == bi and nxt["curStep"] == bk + 1:
            pass  # 幕内推进一步，正确
        elif nxt["cur"] == bi + 1 and nxt["curStep"] == 0:
            pass  # 步末换幕，正确
        else:
            vp["step_issues"].append({"g": g, "reason": "下一步状态异常",
                                      "before": list(before),
                                      "after": [nxt["cur"], nxt["curStep"]]})
        # 抽测一次 prev：应回退到上一状态
        if not prev_checked and g >= 2:
            pg.click("#prevBtn")
            pg.wait_for_timeout(200)
            back = pg.evaluate("window.__collageStats")
            if (back["cur"], back["curStep"]) != before:
                vp["step_issues"].append({"g": g, "reason": "上一步未正确回退",
                                          "expect": list(before),
                                          "got": [back["cur"], back["curStep"]]})
            pg.click("#nextBtn")   # 再前进，回到原节奏
            pg.wait_for_timeout(200)
            prev_checked = True
        g += 1
    return vp


def run_collage_gate(file_url, exe=CHROME):
    local_path = file_url.replace("file:///", "").replace("/", os.sep)
    html_text = open(local_path, encoding="utf-8", errors="replace").read()
    report = {"viewports": {}, "js_errors": [], "console_errors": [],
              "external_resources": [], "scene_count": 0, "global_steps": 0,
              "passed": False}

    with sync_playwright() as p:
        b = p.chromium.launch(executable_path=exe)
        pg = b.new_page(viewport={"width": VIEWPORTS[0][0], "height": VIEWPORTS[0][1]})
        pg.on("pageerror", lambda e: report["js_errors"].append(str(e)[:300]))
        pg.on("console", lambda m: report["console_errors"].append(m.text[:300])
              if m.type == "error" else None)
        pg.goto(file_url, wait_until="load", timeout=30000)
        pg.wait_for_timeout(900)
        report["scene_count"] = pg.evaluate("window.__collageStats.total")
        report["global_steps"] = pg.evaluate("window.__collageStats.totalSteps")
        for width, height in VIEWPORTS:
            report["viewports"][str(width)] = _measure(pg, width, height, report)
        b.close()

    for m in re.finditer(r'(?:src|href)\s*=\s*["\'](https?://[^"\']+)["\']', html_text):
        report["external_resources"].append(m.group(1)[:120])
    report["external_resources"] = sorted(set(report["external_resources"]))

    vp_ok = True
    for width, _ in VIEWPORTS:
        v = report["viewports"][str(width)]
        if (v["scene_issues"] or v["step_issues"] or v["nav_issues"]
                or v["horizontal_scroll"] or not v["dots_ok"]):
            vp_ok = False
    report["passed"] = (not report["js_errors"] and not report["external_resources"]
                        and report["scene_count"] >= 2 and vp_ok)
    return report
