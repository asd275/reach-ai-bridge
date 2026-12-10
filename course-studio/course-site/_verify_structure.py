# -*- coding: utf-8 -*-
"""无音频结构/几何质量门（草稿档专用，不依赖真实音频）。

通过本地 uvicorn 访问，用播放端 next() 逐布推进，每一步断言：
  1) [data-s] 元素：data-s<=si 可见、data-s>si 隐藏（display 判定）；
  2) 横向不溢出：sheet 与每个 .drow 的 scrollWidth<=clientWidth，可见元素不越 sheet 左右界；
  3) .split 内 .dia 与 .side 不相交（不遮挡，相切不算、1px 容差）；
  4) 可见 .dia-slot 不是零宽空壳；.tok 字号不低于 10；
  5) 无 JS 错误。
桌面 1280x800 与手机 375x812 各跑一遍。
注意：纵向 .body 允许滚动，故不做纵向越界断言；本门不验证音画同步（那是正式档双门的职责）。
命令行：python _verify_structure.py <stem>
模块：  from _verify_structure import verify_structure; ok, errs = verify_structure(stem)
"""
import os, sys
from playwright.sync_api import sync_playwright

BASE = os.path.dirname(os.path.abspath(__file__))
from _paths import CHROME  # 自动探测：CHROME_PATH 环境变量 > ms-playwright > 系统 Chrome/Edge
# 单步几何/结构断言，返回错误字符串数组
CHECK_JS = r"""()=>{
  const out=[];
  const sheetEl=document.getElementById('sheet');
  const sr=sheetEl.getBoundingClientRect();
  // 1 分步可见性
  document.querySelectorAll('[data-s]').forEach(el=>{
    const on=(+el.dataset.s)<=si;
    const shown=getComputedStyle(el).display!=='none';
    if(on!==shown) out.push('可见性不符 s='+el.dataset.s+' '+(el.className.split(' ')[0]||'?'));
  });
  // 2 横向不溢出（整页 + 每个 drow）
  if(sheetEl.scrollWidth>sheetEl.clientWidth+1)
    out.push('sheet 横向溢出 scrollW='+sheetEl.scrollWidth+' clientW='+sheetEl.clientWidth);
  document.querySelectorAll('.drow').forEach((row,ri)=>{
    if(getComputedStyle(row).display==='none') return;
    if(row.scrollWidth>row.clientWidth+1)
      out.push('drow['+ri+'] 横向溢出 scrollW='+row.scrollWidth+' clientW='+row.clientWidth);
  });
  // 3 可见元素不越 sheet 左右界（只判横向，纵向 body 可滚动）
  sheetEl.querySelectorAll('*').forEach(el=>{
    const cs=getComputedStyle(el);
    if(cs.display==='none') return;
    const r=el.getBoundingClientRect();
    if(r.width===0||r.height===0) return;
    if(r.right>sr.right+1) out.push('元素越右界 '+(el.className.split(' ')[0]||el.tagName)+' right='+Math.round(r.right));
    if(r.left<sr.left-1)  out.push('元素越左界 '+(el.className.split(' ')[0]||el.tagName));
  });
  // 4 split 内 dia 与 side 不相交（遮挡检测）
  document.querySelectorAll('.split').forEach((sp,spi)=>{
    const d=sp.querySelector('.dia-slot, .dia');
    const side=sp.querySelector('.side');
    if(!d||!side) return;
    if(getComputedStyle(d).display==='none'||getComputedStyle(side).display==='none') return;
    const dr=d.getBoundingClientRect(), sd=side.getBoundingClientRect();
    const overlap=!(dr.right<=sd.left+1||sd.right<=dr.left+1||dr.bottom<=sd.top+1||sd.bottom<=dr.top+1);
    if(overlap) out.push('split['+spi+'] dia 与 side 相交遮挡');
  });
  // 5 可见 dia-slot 不是零宽空壳；tok 字号下限
  document.querySelectorAll('.dia-slot').forEach(slot=>{
    if(getComputedStyle(slot).display==='none') return;
    if(slot.getBoundingClientRect().width===0) out.push('可见 dia-slot 零宽空壳');
  });
  document.querySelectorAll('.tok').forEach(t=>{
    const fs=parseFloat(getComputedStyle(t).fontSize);
    if(fs<10) out.push('tok 字号过小 '+fs);
  });
  // 6 第一步空白兜底（仅桌面；手机纵向滚动不做此约束）。不看几何占比，
  // 只拦"无任何骨架且文字不足一句"的客观空白；有骨架或有实质文字一律放行。
  if(si===1 && window.innerWidth>=768){
    const body=document.querySelector('.body');
    const els=[...body.querySelectorAll('*')].filter(el=>getComputedStyle(el).display!=='none');
    const COMP_RE=/\b(ctable|bars|donut|ladder|matrix|matrix-wrap|conj-grid|venn|nodeflow|mind|timeline|vline|tree|steps|step|formula|tabs|accordion|card|compare|define|stack|dia|dia-slot|dia-auto|drow|rowline|notice|bubble|info|note|term|blockquote|gridlay)\b/;
    const hasComp=els.some(el=>(typeof el.className==='string')&&COMP_RE.test(el.className));
    const textLen=body.innerText.replace(/\s/g,'').length;
    if(!hasComp && textLen<20)
      out.push('第一步无主体骨架、文字仅 '+textLen+' 字（几乎空白），出现大片空白');
  }
  return out;
}"""

# 第一步内容测量（不再测几何占比）。hasComp=第一步是否已含主体可视化骨架，
# textLen=去空白可见字数。版面留白交给 AI 自由发挥，不拿数字阈值卡。
FIRST_STEP_JS = r"""()=>{
  const body=document.querySelector('.body');
  const els=[...body.querySelectorAll('*')].filter(el=>getComputedStyle(el).display!=='none');
  const COMP_RE=/\b(ctable|bars|donut|ladder|matrix|matrix-wrap|conj-grid|venn|nodeflow|mind|timeline|vline|tree|steps|step|formula|tabs|accordion|card|compare|define|stack|dia|dia-slot|dia-auto|drow|rowline|notice|bubble|info|note|term|blockquote|gridlay)\b/;
  const hasComp=els.some(el=>(typeof el.className==='string')&&COMP_RE.test(el.className));
  const textLen=body.innerText.replace(/\s/g,'').length;
  return {hasComp, textLen};
}"""

# 第一步空白兜底：只拦"客观上几乎什么都没有"——既无任何可视化骨架，
# 可见文字又极少（不足一句）。完全不看几何占比，给 AI 留足发挥空间。
MIN_TEXT = 20


def first_step_is_blank(m):
    if m["hasComp"]:
        return False, ""
    if m["textLen"] < MIN_TEXT:
        return True, "第一步无主体组件、可见文字仅 %d 字（几乎空白）" % m["textLen"]
    return False, ""


def _run_viewport(p, w, h, url, total_steps, errors):
    pg = p.new_page(viewport={"width": w, "height": h})
    js_errs = []
    pg.on("pageerror", lambda e: js_errs.append("pageerror: " + str(e)))
    pg.on("console", lambda m: js_errs.append("console.error: " + m.text)
          if m.type == "error" else None)
    pg.goto(url, wait_until="domcontentloaded", timeout=30000)
    pg.wait_for_timeout(500)
    if pg.evaluate("()=>HAS_FULL"):
        errors.append("草稿门要求 HAS_FULL=false，但该产物含真实音频（应走正式档双门）")
        pg.close()
        return

    label = "%dx%d" % (w, h)
    for step_no in range(total_steps):
        bad = pg.evaluate(CHECK_JS)
        if bad:
            for b in bad:
                errors.append("%s 第%d步(pi=%d,si=%d): %s"
                              % (label, step_no + 1, pg.evaluate("()=>pi"),
                                 pg.evaluate("()=>si"), b))
        if step_no < total_steps - 1:
            pg.evaluate("()=>next()")
            pg.wait_for_timeout(220)  # 先等双 rAF + fitDia 启动
            # 再等本步入场动画结束（[data-s].show 最终 transform 必为 none），避免动画位移误报
            try:
                pg.wait_for_function(
                    """()=>[...document.querySelectorAll('[data-s].show')].every(el=>{
                      const t=getComputedStyle(el).transform;
                      return t==='none'||t==='matrix(1, 0, 0, 1, 0, 0)';})""",
                    timeout=750)
            except Exception:
                pg.wait_for_timeout(500)
    if js_errs:
        errors.extend(js_errs)
    pg.close()


def measure_page_first_step(page_doc, browser, tmp_path=None, w=1280, h=800):
    """渲染单页 doc 到临时 HTML，返回桌面端第一步复合测量 {ratio,hasComp,textLen}。"""
    from build import render
    if tmp_path is None:
        tmp_path = os.path.join(BASE, "_tmp_measure.html")
    render({"pages": [page_doc]}, tmp_path)
    ctx = browser.new_context(viewport={"width": w, "height": h})
    pg = ctx.new_page()
    pg.goto("file:///" + tmp_path.replace("\\", "/"),
            wait_until="domcontentloaded", timeout=30000)
    pg.wait_for_timeout(600)
    m = pg.evaluate(FIRST_STEP_JS)
    ctx.close()
    return m


def verify_structure(stem, base_url="http://127.0.0.1:8123"):
    """返回 (ok, errors)。不通过时 ok=False、errors 给出原因。"""
    url = "%s/courses/%s.html" % (base_url, stem)
    # 总步数从已渲染 HTML 的 PAGES 提取（不依赖音频目录）
    import json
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
            _run_viewport(b, 1280, 800, url, total_steps, errors)
            _run_viewport(b, 375, 812, url, total_steps, errors)
            b.close()
    except Exception as e:
        errors.append(repr(e))
    return (not errors, errors)


if __name__ == "__main__":
    stem = sys.argv[1]
    ok, errs = verify_structure(stem)
    print("=== 无音频结构/几何门：%s ===" % stem)
    if not ok:
        for e in errs:
            print("  [错误] " + e)
        print("结果：不通过")
        sys.exit(1)
    print("桌面+手机：分步可见性、横向不溢出、不遮挡、无空壳、字号正常、无 JS 错误")
    print("结果：通过")
