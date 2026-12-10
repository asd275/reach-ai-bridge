# -*- coding: utf-8 -*-
"""V2 无音频结构/几何质量门（草稿档专用，不依赖真实音频）。

针对 V2 卡通 DOM（.sheet/.page/.comic/grid2/[data-s]/.scene），通过本地 uvicorn
用播放端 next() 逐布推进，每一步断言：
  1) [data-s] 元素：data-s<=si 可见、data-s>si 隐藏（display 判定）；
  2) .sheet / .comic 不溢出（横向、纵向），可见元素不越 .sheet 界；
  3) 当前页 .scene 存在且非零宽；
  4) 第一步不空白（标题+场景，文字兜底）；
  5) 无 JS 错误。
桌面 1280x800 与手机 375x812 各跑一遍。不验证音画同步（那是正式档职责）。
命令行：python _verify_structure_v2.py <stem>
模块：  from _verify_structure_v2 import verify_structure_v2; ok, errs = ...
"""
import os, json
from playwright.sync_api import sync_playwright

BASE = os.path.dirname(os.path.abspath(__file__))
from _paths import CHROME  # 自动探测：CHROME_PATH 环境变量 > ms-playwright > 系统 Chrome/Edge
CHECK_JS = r"""()=>{
  const out=[];
  const sheetEl=document.querySelector('.sheet');
  const sr=sheetEl.getBoundingClientRect();
  // 1 分步可见性（只检查当前 active 页，隐藏页元素不参与判定）
  document.querySelectorAll('.page.active [data-s]').forEach(el=>{
    const on=(+el.dataset.s)<=si;
    const shown=getComputedStyle(el).display!=='none';
    if(on!==shown) out.push('可见性不符 s='+el.dataset.s+' '+el.className);
  });
  // 窄屏单列布局允许纵向滚动，纵向只在桌面宽屏（一屏不滚动设计）判定
  const isWide=window.innerWidth>=768;
  // 2 不溢出（横向始终判定；纵向仅桌面）
  if(sheetEl.scrollWidth>sheetEl.clientWidth+1) out.push('sheet 横向溢出');
  if(isWide && sheetEl.scrollHeight>sheetEl.clientHeight+1) out.push('sheet 纵向溢出');
  document.querySelectorAll('.page.active .comic').forEach((c,i)=>{
    if(c.scrollWidth>c.clientWidth+1) out.push('comic['+i+'] 横向溢出');
    if(isWide && c.scrollHeight>c.clientHeight+1) out.push('comic['+i+'] 纵向溢出');
  });
  // 3 可见元素不越 sheet 界（横向始终；越下界仅桌面）
  sheetEl.querySelectorAll('*').forEach(el=>{
    const cs=getComputedStyle(el);
    if(cs.display==='none') return;
    const r=el.getBoundingClientRect();
    if(r.width===0||r.height===0) return;
    if(r.right>sr.right+1) out.push('元素越右界 '+(el.className||el.tagName));
    if(r.left<sr.left-1) out.push('元素越左界 '+(el.className||el.tagName));
    if(isWide && r.bottom>sr.bottom+1) out.push('元素越下界 '+(el.className||el.tagName));
  });
  // 4 场景存在且非零宽
  const svg=document.querySelector('.page.active .scene');
  if(!svg||svg.getBoundingClientRect().width===0) out.push('场景缺失或零宽');
  // 5 第一步空白兜底（仅桌面；手机纵向滚动不做此约束）
  if(si===1 && window.innerWidth>=768){
    const active=document.querySelector('.page.active');
    const txt=active.innerText.replace(/\s/g,'').length;
    if(txt<10) out.push('第一步文字仅 '+txt+' 字（几乎空白）');
  }
  return out;
}"""


def _run_viewport(p, w, h, url, total_steps, errors):
    pg = p.new_page(viewport={"width": w, "height": h})
    js_errs = []
    pg.on("pageerror", lambda e: js_errs.append("pageerror: " + str(e)))
    pg.on("console", lambda m: js_errs.append("console.error: " + m.text)
          if m.type == "error" else None)
    pg.goto(url, wait_until="domcontentloaded", timeout=30000)
    pg.wait_for_timeout(500)
    # 草稿门要求无音频（AUDIO 为空对象）
    if pg.evaluate("()=>Object.keys(AUDIO).length>0"):
        errors.append("草稿门要求无音频，但该产物含 AUDIO（应走正式档）")
        pg.close()
        return
    label = "%dx%d" % (w, h)
    for step_no in range(total_steps):
        bad = pg.evaluate(CHECK_JS)
        if bad:
            for b in bad:
                errors.append("%s 第%d步(pi=%d,si=%d): %s"
                              % (label, step_no + 1,
                                 pg.evaluate("()=>pi"), pg.evaluate("()=>si"), b))
        if step_no < total_steps - 1:
            pg.evaluate("()=>next()")
            pg.wait_for_timeout(240)
            try:  # 等入场动画结束，避免 WAAPI 位移误报
                pg.wait_for_function(
                    """()=>[...document.querySelectorAll('[data-s].show')].every(el=>{
                      const an=el._an; return !an||an.playState==='finished';})""",
                    timeout=900)
            except Exception:
                pg.wait_for_timeout(500)
    if js_errs:
        errors.extend(js_errs)
    pg.close()


def verify_structure_v2(stem, base_url="http://127.0.0.1:8123"):
    """返回 (ok, errors)。不通过时 ok=False、errors 给出原因。"""
    html_path = os.path.join(BASE, "static", "courses", stem + ".html")
    txt = open(html_path, encoding="utf-8").read()
    m = txt.find("const PAGES = ")
    s = txt.find("[", m)
    page_data, _ = json.JSONDecoder().raw_decode(txt, s)
    total_steps = sum(int(p["s"]) for p in page_data)
    errors = []
    try:
        with sync_playwright() as p:
            b = p.chromium.launch(executable_path=CHROME, headless=True,
                                  args=["--no-sandbox"])
            _run_viewport(b, 1280, 800, "%s/courses/%s.html"
                          % (base_url, stem), total_steps, errors)
            _run_viewport(b, 375, 812, "%s/courses/%s.html"
                          % (base_url, stem), total_steps, errors)
            b.close()
    except Exception as e:
        errors.append(repr(e))
    return (not errors, errors)


if __name__ == "__main__":
    import sys
    stem = sys.argv[1]
    ok, errs = verify_structure_v2(stem)
    print("=== V2 结构/几何门：%s ===" % stem)
    if not ok:
        for e in errs:
            print("  [错误] " + e)
        print("结果：不通过")
        sys.exit(1)
    print("桌面+手机：分步可见性、不溢出、不越界、场景正常、无 JS 错误")
    print("结果：通过")
