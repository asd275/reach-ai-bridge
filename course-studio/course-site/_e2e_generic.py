# -*- coding: utf-8 -*-
"""通用课件端到端自动验收（质量门，可对任意 stem 使用，也可作为模块导入）。
通过本地 uvicorn 访问，逐 cut 点 seek 音频，断言：
  1) 当前 pi/si 与 manifest.steps 一致；
  2) 所有 [data-s] 元素：data-s<=si 可见、data-s>si 隐藏（display 判定）；
  3) 重点标记同时刻唯一、目标正确、推进即取消前一个；
  4) 字幕正确、一条 Audio、cuts 单调、ended 后停在最后一步、无 JS 错误。
桌面 1280x800 与手机 375x812 各跑一遍。
命令行：python _e2e_generic.py <stem>
模块：  from _e2e_generic import verify_generic; ok, errs = verify_generic(stem)
"""
import json, os, sys
from playwright.sync_api import sync_playwright

BASE = os.path.dirname(os.path.abspath(__file__))
from _paths import CHROME  # 自动探测：CHROME_PATH 环境变量 > ms-playwright > 系统 Chrome/Edge
def _run_viewport(p, w, h, url, data, errors):
    cuts, steps, markers, texts, n, full_name = data
    pg = p.new_page(viewport={"width": w, "height": h})
    js_errs = []
    pg.on("pageerror", lambda e: js_errs.append("pageerror: " + str(e)))
    pg.on("console", lambda m: js_errs.append("console.error: " + m.text)
          if m.type == "error" else None)
    pg.goto(url, wait_until="domcontentloaded", timeout=30000)
    pg.wait_for_function("()=>HAS_FULL", timeout=10000)

    link = pg.evaluate("""()=>({
      isAudio: (lecture instanceof HTMLAudioElement),
      src: lecture.src ? decodeURIComponent(lecture.src) : null,
      cutsOk: CUTS.every((v,i)=> i===0 || v>CUTS[i-1]),
      n: CUTS.length, ns: AUDIO.steps.length
    })""")
    assert link["isAudio"], "lecture 不是 Audio 实例"
    assert link["src"].endswith(full_name), "音轨 src 异常"
    assert link["cutsOk"], "cuts 非单调"
    assert link["n"] == link["ns"] == n
    pg.wait_for_function("()=>lecture.readyState>=1", timeout=15000)
    pg.evaluate("()=>startTick()")

    for i in range(n):
        t = cuts[i] + 0.08
        pg.evaluate("(t)=>{ lecture.currentTime=t; }", t)
        want_pi, want_si = steps[i]["pi"], steps[i]["si"]
        st = None
        for _ in range(40):
            st = pg.evaluate("()=>({pi,si})")
            if st["pi"] == want_pi and st["si"] == want_si:
                break
            pg.wait_for_timeout(60)
        assert st["pi"] == want_pi and st["si"] == want_si, \
            "cut%d 画面=%s 期望(%d,%d)" % (i, st, want_pi, want_si)
        bad = pg.evaluate("""()=>{
          const out=[];
          document.querySelectorAll('[data-s]').forEach(el=>{
            const on=(+el.dataset.s)<=si;
            const shown=getComputedStyle(el).display!=='none';
            if(on!==shown) out.push(el.dataset.s+':'+el.className.split(' ')[0]);
          });
          return out;
        }""")
        assert not bad, "cut%d 元素可见性不符：%s" % (i, bad[:5])
        want_text = texts[steps[i]["key"]].strip()
        cap = ""
        for _ in range(20):
            cap = pg.evaluate("()=>captionEl.textContent.trim()")
            if cap == want_text:
                break
            pg.wait_for_timeout(40)
        assert cap == want_text, "cut%d 字幕不符：%s" % (i, cap[:16])

    for mi, mk in enumerate(markers):
        # 取窗口内安全点：常规 +0.12；极短词（窗口<0.24）取窗口中点，避免越过 te
        t = mk["t"] + min(0.12, (mk["te"] - mk["t"]) * 0.5)
        pg.evaluate("(t)=>{ lecture.currentTime=t; }", t)
        for _ in range(40):
            if pg.evaluate("()=>mkIndex") == mi:
                break
            pg.wait_for_timeout(60)
        assert pg.evaluate("()=>mkIndex") == mi, "marker%d 未触发 t=%s" % (mi, mk["t"])
        state = pg.evaluate("""()=>{
          const hl=document.querySelectorAll('.mk-hl').length;
          const draws=mkLayer?mkLayer.querySelectorAll('path').length:0;
          const tgtOk=mkEl?normText(mkEl.textContent).includes(normText(MARKERS[mkIndex].text)):false;
          return {hl,draws,total:hl+draws,tgtOk};
        }""")
        assert state["total"] == 1, "marker%d 同时刻标记数=%d（应唯一）" % (mi, state["total"])
        assert state["tgtOk"], "marker%d 标记目标文本不符" % mi
        if mk["kind"] == "hl":
            assert state["hl"] == 1 and state["draws"] == 0
        else:
            assert state["draws"] == 1 and state["hl"] == 0

    pg.evaluate("()=>{ autoPlay=true; lecture.dispatchEvent(new Event('ended')); }")
    pg.wait_for_timeout(100)
    last_pi, last_si = steps[-1]["pi"], steps[-1]["si"]
    fin = pg.evaluate("()=>({autoPlay, pi, si})")
    assert fin["autoPlay"] is False and fin["pi"] == last_pi and fin["si"] == last_si, \
        "结束态异常 %s" % fin
    pg.close()
    if js_errs:
        errors.extend(js_errs)


def verify_generic(stem, base_url="http://127.0.0.1:8123"):
    """返回 (ok, errors)。不通过时 ok=False、errors 给出原因。"""
    adir = os.path.join(BASE, "static", "courses", "audio", stem)
    mf = json.load(open(os.path.join(adir, "manifest.json"), encoding="utf-8"))
    lec = json.load(open(os.path.join(adir, "lecture.json"), encoding="utf-8"))
    cuts, steps, markers = mf["cuts"], mf["steps"], mf["markers"]
    texts = {x["key"]: x["text"] for x in lec["steps"]}
    n = len(cuts)
    data = (cuts, steps, markers, texts, n, os.path.basename(mf["full"]))
    url = "%s/courses/%s.html" % (base_url, stem)
    errors = []
    try:
        with sync_playwright() as p:
            b = p.chromium.launch(executable_path=CHROME, headless=True, args=[
                "--no-sandbox", "--autoplay-policy=no-user-gesture-required"])
            _run_viewport(b, 1280, 800, url, data, errors)
            _run_viewport(b, 375, 812, url, data, errors)
            b.close()
    except Exception as e:
        errors.append(repr(e))
    return (not errors, errors)


if __name__ == "__main__":
    stem = sys.argv[1]
    ok, errs = verify_generic(stem)
    mf = json.load(open(os.path.join(BASE, "static", "courses", "audio",
                                     stem, "manifest.json"), encoding="utf-8"))
    print("=== 通用验收：%s（%d cut、%d marker）==="
          % (stem, len(mf["cuts"]), len(mf["markers"])))
    if not ok:
        for e in errs:
            print("  [错误] " + e)
        print("结果：不通过")
        sys.exit(1)
    print("桌面+手机：单音轨、cuts 单调、%d 点可见性、%d 标记唯一且推进即取消、字幕、播完停、无 JS 错误"
          % (len(mf["cuts"]), len(mf["markers"])))
    print("结果：通过")
