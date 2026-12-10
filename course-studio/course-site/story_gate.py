# -*- coding: utf-8 -*-
"""叙事版（滚动分幕）客观执行门——真实浏览器在两个视口收集机器可判定的硬信号。

与 Beta 实验台门的区别：
- 纵向滚动是叙事形态的预期行为，不判失败；只严格检查横向溢出与每幕内容裁切；
- 同时在 1280×720 和 375×720 两个视口测量（修 Beta 第一版"只测宽屏、窄屏裁切漏网"的问题）；
- 逐 data-scene 滚动到位测量，逐 data-goto 验证跳转，检查 data-narration 是否齐全。

检测项：JS 未捕获异常 / console 错误、横向溢出、逐幕元素裁切、导航僵尸/失效、
缺失结构锚点或旁白、外部资源、必备标签。passed 为总判定。
"""
import os, re, json
from playwright.sync_api import sync_playwright

from _paths import CHROME  # 自动探测：CHROME_PATH 环境变量 > ms-playwright > 系统 Chrome/Edge
VIEWPORTS = [(1280, 720), (375, 720)]
TOL = 3

# 收集结构锚点：幕、导航、旁白
_COLLECT_JS = r"""
()=>{
  const scenes=Array.from(document.querySelectorAll('[data-scene]'))
    .map((el,i)=>({i, scene:el.getAttribute('data-scene'),
      hasNarration: !!el.querySelector('[data-narration]'),
      narrationLen: (el.querySelector('[data-narration]')||{innerText:''}).innerText.trim().length}));
  const gotos=Array.from(document.querySelectorAll('[data-goto]'))
    .map((el,i)=>({i, target:el.getAttribute('data-goto'),
      tag:el.tagName, text:(el.innerText||'').trim().slice(0,20)}));
  return {scenes, gotos};
}
"""

# 某一幕内部横向越界元素
_OUTSIDE_JS = r"""
(idx)=>{
  const root=document.querySelectorAll('[data-scene]')[idx]; if(!root) return [];
  const vw=window.innerWidth, r=[];
  root.querySelectorAll('*').forEach(el=>{
    const cs=getComputedStyle(el); if(cs.display==='none')return;
    const b=el.getBoundingClientRect();
    if(b.right>vw+%d||b.left<-%d){
      r.push({tag:el.tagName,cls:(el.className||'').toString().slice(0,24),
        right:Math.round(b.right),left:Math.round(b.left)});
    }
  });
  return r.slice(0,15);
}
""" % (TOL, TOL)


def _measure_viewport(pg, width, height, report):
    pg.set_viewport_size({"width": width, "height": height})
    pg.wait_for_timeout(300)
    vp = {"viewport": [width, height], "scene_count": 0, "horizontal_scroll": False,
          "scrollWidth": 0, "clientWidth": 0, "scene_issues": [],
          "nav_issues": [], "missing_narration": []}

    sw = pg.evaluate("document.documentElement.scrollWidth")
    cw = pg.evaluate("document.documentElement.clientWidth")
    vp["scrollWidth"], vp["clientWidth"] = sw, cw
    vp["horizontal_scroll"] = sw > cw + TOL

    anchors = pg.evaluate(_COLLECT_JS)
    scenes, gotos = anchors["scenes"], anchors["gotos"]
    vp["scene_count"] = len(scenes)

    for sc in scenes:
        if not sc["hasNarration"] or sc["narrationLen"] == 0:
            vp["missing_narration"].append(sc["scene"])
        # 逐幕滚动到位，测量该幕内部横向裁切
        pg.evaluate(
            "(i)=>{const el=document.querySelectorAll('[data-scene]')[i];"
            "el.scrollIntoView({behavior:'instant',block:'start'});}", sc["i"])
        pg.wait_for_timeout(450)
        outside = pg.evaluate(_OUTSIDE_JS, sc["i"])
        if outside:
            vp["scene_issues"].append({"scene": sc["scene"], "elements_outside": outside})

    # 导航测试：点击 data-goto，验证目标幕进入视口
    scene_nums = [s["scene"] for s in scenes]
    for g in gotos:
        target = g["target"]
        try:
            pg.evaluate(
                "(i)=>{const el=document.querySelectorAll('[data-goto]')[i];"
                "el.click();}", g["i"])
            pg.wait_for_timeout(700)
        except Exception:
            pass
        ok = pg.evaluate(
            """(t)=>{const el=document.querySelector('[data-scene="'+t+'"]');
              if(!el) return false; const b=el.getBoundingClientRect();
              return b.top<=%d && b.bottom>0;}""" % (TOL + 80), target)
        if not ok or target not in scene_nums:
            vp["nav_issues"].append({"goto": target, "text": g["text"],
                                     "reason": "点击后未跳到对应幕"})
    return vp


def run_story_gate(file_url, exe=CHROME):
    """file_url 形如 file:///C:/.../story_xxx.html。返回报告 dict。"""
    local_path = file_url.replace("file:///", "").replace("/", os.sep)
    html_text = open(local_path, encoding="utf-8", errors="replace").read()
    report = {"viewports": {}, "js_errors": [], "console_errors": [],
              "external_resources": [], "missing": [], "passed": False}

    with sync_playwright() as p:
        b = p.chromium.launch(executable_path=exe)
        pg = b.new_page(viewport={"width": VIEWPORTS[0][0], "height": VIEWPORTS[0][1]})
        pg.on("pageerror", lambda e: report["js_errors"].append(str(e)[:300]))
        pg.on("console", lambda m: report["console_errors"].append(m.text[:300])
              if m.type == "error" else None)
        pg.goto(file_url, wait_until="load", timeout=30000)
        pg.wait_for_timeout(800)

        for width, height in VIEWPORTS:
            key = str(width)
            report["viewports"][key] = _measure_viewport(pg, width, height, report)

        has_vp = pg.evaluate("()=>!!document.querySelector('meta[name=viewport]')")
        title = pg.evaluate("document.title")
        has_icon = pg.evaluate(
            "()=>!!document.querySelector('link[rel*=icon]')||!!document.querySelector('svg')")
        if not has_vp:
            report["missing"].append("meta viewport")
        if not title:
            report["missing"].append("title")
        if not has_icon:
            report["missing"].append("favicon")
        b.close()

    # 外部资源（源码层面，豁免 SVG xmlns）
    for m in re.finditer(r'(?:src|href)\s*=\s*["\'](https?://[^"\']+)["\']', html_text):
        report["external_resources"].append(m.group(1)[:120])
    for m in re.finditer(r'url\(\s*["\']?(https?://[^"\')]+)', html_text):
        report["external_resources"].append(m.group(1)[:120])
    report["external_resources"] = sorted(set(report["external_resources"]))

    # 总判定：两个视口都要干净
    vp_ok = True
    for width, _ in VIEWPORTS:
        v = report["viewports"][str(width)]
        if (v["horizontal_scroll"] or v["scene_issues"] or v["nav_issues"]
                or v["missing_narration"] or v["scene_count"] < 2):
            vp_ok = False
    report["passed"] = (
        not report["js_errors"] and not report["external_resources"]
        and not report["missing"] and vp_ok)
    return report
