# -*- coding: utf-8 -*-
"""Beta 客观执行门：真实浏览器加载产物，收集机器可判定的硬信号。

这是 Beta 稳定性的唯一客观裁判（不是模型主观评审）。检测：
· JS 未捕获异常 / console 错误
· 僵尸交互：可点元素点击后无任何真实反应
· 溢出/裁切：页面滚动条、元素超出视口
· 外部资源：违规 http/https 外链（SVG xmlns 命名空间豁免）
· 必备标签：viewport / title / favicon
返回结构化报告，passed 为总判定。
"""
import os, re, json
from playwright.sync_api import sync_playwright

from _paths import CHROME  # 自动探测：CHROME_PATH 环境变量 > ms-playwright > 系统 Chrome/Edge
VIEW_W, VIEW_H = 1280, 720
TOL = 3  # 像素容差

_GATE_JS = r"""
(selector => {
  const out = [];
  const seen = new Set();
  const els = Array.from(document.querySelectorAll(
    'button,a,[onclick],[role="button"],[tabindex],input,select,textarea'));
  els.forEach((el,i)=>{
    const cs = getComputedStyle(el);
    const clickable = el.tagName==='BUTTON' || el.getAttribute('role')==='button'
      || el.hasAttribute('onclick') || (el.tagName==='A' && el.getAttribute('href'))
      || (cs.cursor==='pointer');
    if(!clickable || cs.display==='none' || cs.visibility==='hidden') return;
    if(seen.has(el)) return; seen.add(el);
    const txt = (el.innerText||el.getAttribute('aria-label')||el.getAttribute('title')||'').trim().slice(0,30);
    // 内联 handler / 带 href 的锚点：本身就有真实默认行为，不算僵尸
    const hasInline = el.hasAttribute('onclick')
      || (el.tagName==='A' && el.getAttribute('href') && el.getAttribute('href').charAt(0)!=='#');
    out.push({index:i, tag:el.tagName, text:txt, hasInline:hasInline});
  });
  return out;
})
"""

# 注入全局点击/变化探针，判断点击后是否真的有反应
_PROBE_JS = r"""
window.__betaProbe = {events:0, mutations:0};
document.addEventListener('click', ()=>window.__betaProbe.events++, true);
new MutationObserver(()=>window.__betaProbe.mutations++).observe(
  document.documentElement, {subtree:true,childList:true,attributes:true,characterData:true});
"""


def run_beta_gate(file_url, exe=CHROME):
    """file_url 形如 file:///C:/.../beta_xxx.html。返回报告 dict。"""
    report = {"viewport": [VIEW_W, VIEW_H], "js_errors": [], "console_errors": [],
              "zombie_elements": [], "overflow": {}, "external_resources": [],
              "missing": [], "passed": False}
    html_text = open(file_url.replace("file:///", "").replace("/", os.sep),
                     encoding="utf-8", errors="replace").read()

    with sync_playwright() as p:
        b = p.chromium.launch(executable_path=exe)
        pg = b.new_page(viewport={"width": VIEW_W, "height": VIEW_H})
        pg.on("pageerror", lambda e: report["js_errors"].append(str(e)[:300]))
        pg.on("console", lambda m: report["console_errors"].append(m.text[:300])
              if m.type == "error" else None)
        pg.goto(file_url, wait_until="load", timeout=30000)
        pg.wait_for_timeout(800)
        pg.evaluate(_PROBE_JS)

        # 1) 僵尸交互：逐个点击，比较事件/突变/URL 变化
        clickables = pg.evaluate(_GATE_JS)
        for item in clickables:
            before = pg.evaluate("window.__betaProbe")
            url_before = pg.url
            try:
                pg.evaluate(
                    "(i)=>{const els=document.querySelectorAll('button,a,[onclick],[role=\"button\"],[tabindex],input,select,textarea');if(els[i])els[i].click();}",
                    item["index"])
                pg.wait_for_timeout(350)
            except Exception:
                pass
            after = pg.evaluate("window.__betaProbe")
            url_after = pg.url
            # 真实反应判据：本窗口内 DOM 突变、导航，或元素本身带内联 handler/有效 href。
            # 不用全局 click 计数——全局 capture 探针对僵尸点击也会 +1，无法区分。
            reacted = (after["mutations"] > before["mutations"]
                       or url_after != url_before or item.get("hasInline"))
            if not reacted:
                report["zombie_elements"].append(
                    {"tag": item["tag"], "text": item["text"]})

        # 2) 溢出/裁切
        sw = pg.evaluate("document.documentElement.scrollWidth")
        sh = pg.evaluate("document.documentElement.scrollHeight")
        cw = pg.evaluate("document.documentElement.clientWidth")
        ch = pg.evaluate("document.documentElement.clientHeight")
        out_els = pg.evaluate(
            """()=>{const r=[];const vw=window.innerWidth,vh=window.innerHeight;
            document.querySelectorAll('*').forEach(el=>{
              const b=el.getBoundingClientRect();const cs=getComputedStyle(el);
              if(cs.display==='none')return;
              if(b.right>vw+%d||b.bottom>vh+%d||b.left<-%d||b.top<-%d){
                r.push({tag:el.tagName,cls:(el.className||'').toString().slice(0,30),
                  right:Math.round(b.right),bottom:Math.round(b.bottom),
                  left:Math.round(b.left),top:Math.round(b.top)});}
            });return r;}""" % (TOL, TOL, TOL, TOL))
        report["overflow"] = {
            "has_horizontal_scroll": sw > cw + TOL,
            "has_vertical_scroll": sh > ch + TOL,
            "scrollWidth": sw, "clientWidth": cw,
            "scrollHeight": sh, "clientHeight": ch,
            "elements_outside": out_els[:20]}

        # 3) 必备标签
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

    # 4) 外部资源（在源码层面，豁免 SVG xmlns 命名空间）
    for m in re.finditer(r'(?:src|href)\s*=\s*["\'](https?://[^"\']+)["\']', html_text):
        report["external_resources"].append(m.group(1)[:120])
    for m in re.finditer(r'url\(\s*["\']?(https?://[^"\')]+)', html_text):
        report["external_resources"].append(m.group(1)[:120])
    report["external_resources"] = sorted(set(report["external_resources"]))

    report["passed"] = (
        not report["js_errors"] and not report["zombie_elements"]
        and not report["overflow"]["has_horizontal_scroll"]
        and not report["overflow"]["has_vertical_scroll"]
        and not report["overflow"]["elements_outside"]
        and not report["external_resources"] and not report["missing"])
    return report
