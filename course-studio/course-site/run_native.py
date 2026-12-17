# -*- coding: utf-8 -*-
"""自由画布 · 平台版端到端（供点入口）

照 run_free.py 的编排：模式分流 → 大纲 → 逐页生成（结构校验闭环）→ 渲染 → 几何门多轮修复。
差别只在最后两层：渲染交给 deck-style.js 出平台 native slide，几何门读它的报警。

命令行：
  python run_native.py "主题" [--mode auto|teach|science] [--pages N]
"""
import json, os, subprocess, sys, time, random
import free_native_gen as N
from deepseek_gen import plan_outline, detect_mode
from _modes import MODES
from generator import load_config

ROOT = os.path.dirname(os.path.abspath(__file__))
OUTDIR = os.path.join(ROOT, "static", "native")


def _find_renderer():
    """渲染器定位：环境变量 → 同仓库 tools/ → 并列的 reach-ai-bridge → 开发机旧默认。"""
    env = os.environ.get("DECK_STYLE")
    if env:
        return env
    for rel in (os.path.join(ROOT, "..", "tools", "deck-style.js"),
                os.path.join(ROOT, "..", "..", "reach-ai-bridge", "tools", "deck-style.js")):
        if os.path.exists(rel):
            return os.path.abspath(rel)
    return r"E:\插件\reach-ai-bridge\tools\deck-style.js"


RENDERER = _find_renderer()
NODE = os.environ.get("NODE_BIN") or "node"


def render(pages, topic, outfile):
    """调渲染器出 native slide，返回几何门报警列表。"""
    doc = {"course": topic, "lesson": topic,
           "pages": [{"head": False, "els": p["els"]} for p in pages]}
    inp = outfile.replace(".json", ".src.json")
    with open(inp, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, indent=1)
    r = subprocess.run([NODE, RENDERER, inp, outfile],
                       capture_output=True, text=True, encoding="utf-8", errors="replace")
    if r.returncode != 0:
        raise RuntimeError("渲染失败：%s" % (r.stderr or r.stdout)[-1500:])
    warns = []
    for line in r.stdout.splitlines():
        s = line.strip()
        if s.startswith("- 第"):
            warns.append(s[2:])
    # 版面均衡：内容整体是否铺满画布（几何门不管这条，但它是最刺眼的观感问题）
    try:
        out = json.load(open(outfile, encoding="utf-8"))
        for i, n in enumerate(out.get("nativeSlides", [])):
            els = [e["transform"] for e in n["slide"]["elements"]
                   if e.get("transform") and e["transform"]["height"] < 800]
            if not els:
                continue
            bottom = max(t["y"] + t["height"] for t in els)
            if bottom < 730:
                warns.append("第 %d 页：内容只铺到 y=%d，下半页空着（主体底边应到 760 以上）"
                             % (i + 1, int(bottom)))
    except Exception as e:
        print("  （均衡检查跳过：%s）" % e)
    return warns, r.stdout


def warn_pages(warns):
    """把 '第 N 页：xxx' 归组成 {页号(1-based): [msg]}。"""
    out = {}
    for w in warns:
        try:
            num = int(w.split("页")[0].replace("第", "").strip())
        except Exception:
            continue
        out.setdefault(num, []).append(w)
    return out


def repair_page(sess, idx, msgs, config):
    """针对单页回灌报警，重新生成该页（不动其余页）。"""
    item = sess["outline"][idx] if idx < len(sess["outline"]) else {}
    others = [p for i, p in enumerate(sess["pages"]) if i != idx]
    prompt = ("第 %d 页没有通过几何校验，问题如下：\n%s\n\n本页大纲项：\n%s\n\n"
              "其余各页已定稿，它们的版式是：\n%s\n\n"
              "请只重出第 %d 页 JSON {s,els}：修掉上面的问题，同时保持本页与其它页版式不同。"
              % (idx + 1, "\n".join("- " + m for m in msgs), json.dumps(item, ensure_ascii=False),
                 N.layout_diversity_context(others) or "（无）", idx + 1))
    msg, finish = N._chat(sess["messages"][:2] + [{"role": "user", "content": prompt}],
                          config, thinking=True, max_tokens=16000, temperature=0.7)
    page = N._parse(msg["content"])
    errs = N.validate_native_page(page)
    if errs:
        # 重出一次仍不合格就再试一次，别因为漏了个 s 字段就整页放弃
        msg, finish = N._chat(sess["messages"][:2] + [{"role": "user", "content":
                              prompt + "\n\n注意：上一次输出有结构错误（%s），这次务必每个元素都带 s。"
                              % "；".join(errs[:3])}],
                              config, thinking=True, max_tokens=16000, temperature=0.6)
        page = N._parse(msg["content"])
        errs = N.validate_native_page(page)
        if errs:
            print("  第 %d 页结构仍不合格：%s" % (idx + 1, "；".join(errs[:3])))
            return False
    sess["pages"][idx] = page
    return True


def main(topic, content_mode="auto", max_rounds=3, page_limit=None):
    t0 = time.time()
    config = load_config()
    print("主题：%s（供应商=%s 模型=%s）" % (topic, config.get("provider"), config.get("model")))

    if content_mode in MODES:
        mode = content_mode
        print("用户指定内容模式：%s" % mode)
    else:
        mode = detect_mode(topic, config)
        print("内容模式自动识别为：%s" % mode)

    print("========== 1 大纲 ==========")
    outline_doc = plan_outline(topic, config, mode=mode)
    if page_limit:
        outline_doc["outline"] = outline_doc.get("outline", [])[:page_limit]
    print("大纲页数：%d  用时 %.1fs" % (len(outline_doc.get("outline", [])), time.time() - t0))

    print("========== 2 逐页自由生成 ==========")
    sess = N.new_native_session(outline_doc, config, mode=mode)
    total = sess["total"]
    for i in range(total):
        feedback, context = None, N.layout_diversity_context(sess["pages"])
        page = None
        for attempt in range(3):
            cand, _fin, content = N.gen_native_page(sess, config, feedback=feedback, context=context)
            if isinstance(cand, dict) and cand.get("_badjson"):
                feedback = ("上一次输出不是合法 JSON（%s）。请只输出一个纯 JSON 对象，"
                            "字符串里不要出现英文双引号，需要引号时用中文引号。" % cand["_badjson"])
                print("  第%d页第%d次：JSON 不合法" % (i + 1, attempt + 1))
                continue
            errs = N.validate_native_page(cand)
            if not errs:
                page = cand
                N.commit_native_page(sess, cand, content)
                break
            feedback = ("上一页未通过结构校验（%s）。请修正后重新输出本页 JSON。"
                        % "；".join(errs[:6]))
            print("  第%d页第%d次校验失败：%s" % (i + 1, attempt + 1, "；".join(errs[:3])))
        if page is None:
            raise RuntimeError("第 %d 页连续 3 次校验失败" % (i + 1))
        print("第 %d/%d 页完成（s=%d，元素%d）"
              % (i + 1, total, page["s"], len(page["els"])))

    print("========== 3 渲染 native slide ==========")
    os.makedirs(OUTDIR, exist_ok=True)
    # 并发备多门课时靠时间戳区分不够（同一秒会撞名覆盖），后三位改用 pid
    stem = "native_" + time.strftime("%m%d%H%M%S") + "%03d" % (os.getpid() % 1000)
    outfile = os.path.join(OUTDIR, stem + ".json")
    warns, stdout = render(sess["pages"], topic, outfile)
    print(stdout.strip())

    print("========== 4 几何门 + 多轮修复 ==========")
    for rnd in range(max_rounds):
        if not warns:
            print("几何门通过（无越界、无重叠、无文字出框）")
            break
        by_page = warn_pages(warns)
        print("第 %d 轮：%d 个问题页 %s" % (rnd + 1, len(by_page), sorted(by_page)))
        fixed = 0
        for num, msgs in by_page.items():
            idx = num - 1
            if 0 <= idx < len(sess["pages"]):
                if repair_page(sess, idx, msgs, config):
                    fixed += 1
        print("  已重出 %d/%d 页" % (fixed, len(by_page)))
        if not fixed:
            break
        warns, stdout = render(sess["pages"], topic, outfile)
        print(stdout.strip())

    with open(outfile.replace(".json", ".pages.json"), "w", encoding="utf-8") as f:
        json.dump({"topic": topic, "mode": mode, "pages": sess["pages"]},
                  f, ensure_ascii=False, indent=1)

    print("总用时 %.1fs，页数=%d，步数=%s，模式=%s"
          % (time.time() - t0, len(sess["pages"]), [p["s"] for p in sess["pages"]], mode))
    print("OUT=" + outfile)
    print("剩余报警：%d" % len(warns))
    for w in warns[:10]:
        print("  " + w)


if __name__ == "__main__":
    args = sys.argv[1:]
    topic, content_mode, page_limit = "为什么会有四季", "auto", None
    i = 0
    while i < len(args):
        if args[i] == "--mode" and i + 1 < len(args):
            content_mode = args[i + 1].strip().lower(); i += 2
        elif args[i] == "--pages" and i + 1 < len(args):
            page_limit = int(args[i + 1]); i += 2
        else:
            topic = args[i].strip(); i += 1
    main(topic, content_mode=content_mode, page_limit=page_limit)