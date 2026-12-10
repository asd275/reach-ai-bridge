# -*- coding: utf-8 -*-
"""自由画布几何客观门：检测卡片重叠、上下留白失衡、滚动溢出，只兜底客观错误。
可作为模块导入 run_course_gate()，也可 CLI：python _geometry_gate.py <stem|url>。"""
import os, sys
from playwright.sync_api import sync_playwright

from _paths import CHROME  # 自动探测：CHROME_PATH 环境变量 > ms-playwright > 系统 Chrome/Edge
BASE = "http://127.0.0.1:8123/courses/"

# 单页检测 JS：在固定 1280×720 布局坐标系测量（自动还原 transform 缩放，结果与窗口无关）
PAGE_JS = """() => {
  const sheet=document.querySelector('.stage .sheet');
  const sr=sheet.getBoundingClientRect();
  const sc=sr.width/1280;  // 画布实际缩放比
  // 把屏幕坐标还原到 1280×720 布局坐标
  function R(el){const r=el.getBoundingClientRect();
    return {top:(r.top-sr.top)/sc,bottom:(r.bottom-sr.top)/sc,
            left:(r.left-sr.left)/sc,right:(r.right-sr.left)/sc,
            w:r.width/sc,h:r.height/sc};}
  const lab=el=>el.tagName.toLowerCase()+((typeof el.className==='string'&&el.className.trim())?'.'+el.className.trim().split(/\\s+/).join('.'):'');
  const page=document.querySelector('.page.active');
  const dcs=[...page.querySelectorAll('[data-card]')];
  const vset=new Set();
  const seenEls=new Set();
  const TOL=4;
  dcs.forEach(card=>{
    card.querySelectorAll('*').forEach(el=>{
      if(seenEls.has(el))return;  // 嵌套卡片：每个元素只在最近 card 检测一次
      if(el.closest('svg'))return;
      const st=getComputedStyle(el);
      if(st.display==='inline'||st.display==='none')return;
      if(!(el.innerText||'').trim())return;
      const r=R(el);
      if(r.w<=0||r.h<=0)return;  // 零尺寸盒子（父级 display:none 的子元素）不参与判断
      const nearest=el.closest('[data-card]');  // 文字应绑定的最近卡片
      if(!nearest)return;
      seenEls.add(el);
      const cr=R(nearest);
      const u=cr.top-r.top,d=r.bottom-cr.bottom,l=cr.left-r.left,rr=r.right-cr.right;
      const bad=[];
      if(u>TOL)bad.push('上溢'+Math.round(u));
      if(d>TOL)bad.push('下溢'+Math.round(d));
      if(l>TOL)bad.push('左溢'+Math.round(l));
      if(rr>TOL)bad.push('右溢'+Math.round(rr));
      if(bad.length)vset.add(lab(el)+'@'+Math.round(r.left)+','+Math.round(r.top)+' '+bad.join(' '));
    });
  });
  // 画布整体边界：大块元素不得超出 1280×720（容差 8px）
  const CB=8;
  page.querySelectorAll('*').forEach(el=>{
    if(el.closest('svg'))return;
    if(el.closest('[aria-hidden="true"]'))return;  // 装饰层出血是设计，跳过
    if(getComputedStyle(el).display==='none')return;
    const r=R(el);
    if(r.w<60||r.h<24)return;
    const bad=[];
    if(r.top<-CB)bad.push('越画布上'+Math.round(-r.top));
    if(r.bottom>720+CB)bad.push('越画布下'+Math.round(r.bottom-720));
    if(r.left<-CB)bad.push('越画布左'+Math.round(-r.left));
    if(r.right>1280+CB)bad.push('越画布右'+Math.round(r.right-1280));
    if(bad.length)vset.add(lab(el)+' '+bad.join(' '));
  });
  const violations=[...vset];
  const pc=R(document.querySelector('.pcontent'));
  let top=1e9,bottom=-1e9,found=false;
  page.querySelectorAll('*').forEach(el=>{
    const st=getComputedStyle(el);
    if(st.display==='inline'||st.display==='none')return;
    const cn=(typeof el.className==='string')?el.className:'';
    if(/freecanvas|fcol|fwrap/.test(cn))return;
    const r=R(el);
    if(r.w>100&&r.h>30){top=Math.min(top,r.top);bottom=Math.max(bottom,r.bottom);found=true;}
  });
  return {violations, empty:!found,
    topPct:found?Math.round((top-pc.top)/pc.h*100):null,
    bottomPct:found?Math.round((pc.bottom-bottom)/pc.h*100):null};
}"""


def run_course_gate(url, gap_limit=25, viewport=(1280, 900), check_viewports=None):
    """返回 (ok, problems[{page,detail,steps}], js_errors)。
    布局在固定 1280×720 坐标系测量（自动还原缩放，与窗口无关），逐页逐分步态检测；
    多视口兜底：验证缩放后画布不被舞台裁切。"""
    if check_viewports is None:
        check_viewports = [(1280, 900), (1366, 768), (1536, 864)]
    problems, js_errors = [], []
    with sync_playwright() as p:
        br = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox"])
        pg = br.new_page(viewport={"width": viewport[0], "height": viewport[1]})
        pg.on("pageerror", lambda e: js_errors.append(str(e)))
        pg.goto(url, wait_until="domcontentloaded")
        pg.wait_for_timeout(500)
        n = pg.evaluate("PAGES.length")
        # 1) 逐页逐分步态布局测量（坐标还原后与视口无关，单视口即可覆盖布局问题）
        for i in range(n):
            s_total = pg.evaluate("PAGES[%d].s" % i)
            all_v, bad_steps, merge = set(), [], {}
            for k in range(1, s_total + 1):
                pg.evaluate("goPage(%d);si=%d;applyStep(true)" % (i, k))
                pg.wait_for_timeout(110)
                r = pg.evaluate(PAGE_JS)
                for v in r["violations"]:
                    all_v.add(v)
                detail = {}
                if r.get("empty"):
                    detail["empty"] = True
                if r["topPct"] is not None and r["topPct"] > gap_limit:
                    detail["topPct"] = r["topPct"]
                if r["bottomPct"] is not None and r["bottomPct"] > gap_limit:
                    detail["bottomPct"] = r["bottomPct"]
                if r["violations"] or detail:
                    bad_steps.append(k)
                    merge.update(detail)
            detail = dict(merge)
            if all_v:
                detail["violations"] = sorted(all_v)
            if detail:
                problems.append({"page": i + 1, "detail": detail, "steps": bad_steps})
        # 2) 多视口兜底：最终态画布的屏幕矩形必须完全落在舞台内（不被裁切）
        clip_bad = []
        for vp in check_viewports:
            pg.set_viewport_size({"width": vp[0], "height": vp[1]})
            pg.wait_for_timeout(200)
            for i in range(n):
                pg.evaluate("goPage(%d);si=PAGES[%d].s;applyStep(true)" % (i, i))
                pg.wait_for_timeout(110)
                clipped = pg.evaluate("""()=>{
                  const st=document.querySelector('.stage').getBoundingClientRect();
                  const sh=document.querySelector('.stage .sheet').getBoundingClientRect();
                  return sh.top<st.top-1||sh.left<st.left-1||sh.bottom>st.bottom+1||sh.right>st.right+1;}""")
                if clipped:
                    clip_bad.append([vp, i + 1])
        if clip_bad:
            problems.append({"page": 0, "detail": {"clipped": clip_bad}, "steps": []})
        br.close()
    return (not problems and not js_errors), problems, js_errors


if __name__ == "__main__":
    arg = sys.argv[1]
    target = arg if arg.startswith("http") else BASE + arg + ".html"
    ok, problems, js = run_course_gate(target)
    print("几何门：%s" % ("通过" if ok else "未通过"))
    for x in problems:
        print(" 第%d页 %s" % (x["page"], x["detail"]))
    if js:
        print("JS错误：%s" % js)
    sys.exit(0 if ok else 1)
