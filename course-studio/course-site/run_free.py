# -*- coding: utf-8 -*-
"""自由画布端到端：模式分流 → 大纲 → 逐页自由生成（校验闭环）→ 渲染 free 模板
→ 几何门多轮自动修复（单页失败不中断）→ 讲稿（与 TTS 解耦）。

命令行：
  python run_free.py "主题" [--mode auto|teach|science]
"""
import json, os, time, random
import free_v2_gen as F
from free_v2_gen import (new_free_session, gen_free_page, commit_free_page,
                         validate_free_page, layout_diversity_context)
from deepseek_gen import plan_outline, detect_mode, AccountError
from _modes import TEACH, SCIENCE, MODES
from generator import load_config

ROOT = os.path.dirname(os.path.abspath(__file__))
DEFAULT_TOPIC = "唯心主义和唯物主义"
TEMPLATE = os.path.join(ROOT, "free_v2_template.html")


def resolve_mode(topic, config, content_mode):
    if content_mode in MODES:
        print("用户指定内容模式：%s" % content_mode)
        return content_mode
    mode = detect_mode(topic, config)
    print("内容模式自动识别为：%s" % mode)
    return mode


def main(topic=DEFAULT_TOPIC, content_mode="auto", max_rounds=3, deploy=False):
    t0 = time.time()
    config = load_config()
    print("主题：%s（供应商=%s 模型=%s）"
          % (topic, config.get("provider"), config.get("model")))

    mode = resolve_mode(topic, config, content_mode)

    print("========== 1 大纲 ==========")
    outline_doc = plan_outline(topic, config, mode=mode)
    pages_outline = outline_doc.get("outline", [])
    print("大纲页数：%d  用时 %.1fs" % (len(pages_outline), time.time() - t0))

    print("========== 2 逐页自由生成 ==========")
    sess = new_free_session(outline_doc, config, mode=mode)
    total = sess["total"]
    for i in range(total):
        feedback, context = None, layout_diversity_context(sess["pages"])
        page = None
        for attempt in range(3):
            cand, _finish, content = gen_free_page(sess, config,
                                                   feedback=feedback, context=context)
            errs = validate_free_page(cand)
            if not errs:
                page = cand
                commit_free_page(sess, cand, content)
                break
            feedback = ("上一页未通过客观校验（%s）。请修正后重新输出本页 JSON，"
                        "保持布局创意但消除这些结构问题。" % "；".join(errs))
            print("  第%d页第%d次校验失败：%s" % (i + 1, attempt + 1, "；".join(errs)))
        if page is None:
            raise RuntimeError("第 %d 页连续 3 次校验失败" % (i + 1))
        print("第 %d/%d 页完成（s=%d）" % (i + 1, total, page["s"]))

    print("========== 3 渲染 ==========")
    sections, meta = [], []
    for idx, p in enumerate(sess["pages"]):
        active = " page active" if idx == 0 else " page"
        sections.append('<section class="%s"><div class="freecanvas">%s</div></section>'
                        % (active.strip(), p["html"]))
        ol_item = pages_outline[idx] if idx < len(pages_outline) else {}
        meta.append({"t": ol_item.get("t", "第%d页" % (idx + 1)), "s": int(p["s"])})
    # 时间戳后加 4 位随机数仍为纯数字，避免并发任务同秒渲染撞名覆盖（下游 \d+ 正则不变）
    stem = "free_" + time.strftime("%m%d%H%M%S") + str(random.randint(1000, 9999))
    tpl = open(TEMPLATE, encoding="utf-8").read()
    title = topic
    repl = {
        "__TITLE__": title,
        "__PAGES_HTML__": "\n".join(sections),
        "/*__PAGES_META__*/": json.dumps(meta, ensure_ascii=False),
    }
    for k, v in repl.items():
        tpl = tpl.replace(k, v)
    out = os.path.join(ROOT, "static", "courses", stem + ".html")
    open(out, "w", encoding="utf-8").write(tpl)
    print("已渲染：%s" % out)

    print("========== 4 几何门 + 多轮自动修复（单页失败不中断）==========")
    from _geometry_gate import run_course_gate
    from _repair_free import repair_page
    file_url = "file:///" + out.replace("\\", "/")
    for rnd in range(max_rounds):
        ok, problems, jse = run_course_gate(file_url)
        if ok:
            print("几何门通过（无重叠、留白均衡、无溢出、无 JS 错误）")
            break
        print("第 %d 轮：几何门发现 %d 个问题页，逐页修复（不中断）"
              % (rnd + 1, len(problems)))
        for pb in problems:
            if pb["page"] == 0:
                # 多视口画布裁切（全局），记录后由下一轮整体复测
                print("  多视口裁切反馈：%s" % pb["detail"].get("clipped"))
                continue
            res = repair_page(out, pb["page"] - 1, pb["detail"], config)
            print("  第 %d 页：%s（剩余 %d）"
                  % (pb["page"], res["status"], res["count"]))
    else:
        ok, problems, jse = run_course_gate(file_url)

    # 最终客观复测：所有页都已尝试，仍不过则显式报告具体页，不静默交付
    if not ok:
        bad_pages = sorted(set(pb["page"] for pb in problems if pb["page"] != 0))
        raise RuntimeError("多轮修复后仍未通过，问题页=%s（课件与各页已落盘，可针对性重跑），JS=%s"
                           % (bad_pages or "多视口裁切", jse))

    # 讲稿是固定产物，与 TTS 解耦：不管是否合成音频，都先生成连贯讲稿，这才是一份完整的内容
    from lecture_gen import generate_free_lecture
    try:
        lec_path, lec = generate_free_lecture(out, config, mode=mode)
        print("讲稿已生成：%s（%d 段，与各页步数对齐，口吻=%s）"
              % (lec_path, len(lec["steps"]), mode))
    except Exception as e:
        # 课件已生成，但讲稿是必需产物：显式报错，不静默交付不完整的课；可单独重跑 lecture_gen
        raise RuntimeError("讲稿生成失败（课件已生成，可单独重跑 lecture_gen）：%s" % e)

    # 可选：部署到 Cloudflare Pages（自由课件无音频，不涉及 COS，直接部署 HTML）
    page_url = None
    if deploy:
        print("========== 5 部署 Cloudflare Pages ==========")
        from _pages_deploy import deploy_html_to_pages
        page_url = deploy_html_to_pages(out)

    print("总用时 %.1fs，页数=%d，步数=%s，模式=%s"
          % (time.time() - t0, len(meta), [m["s"] for m in meta], mode))
    print("STEM=" + stem)
    if page_url:
        print("PAGES_URL=" + page_url)


if __name__ == "__main__":
    import sys
    args = sys.argv[1:]
    topic = DEFAULT_TOPIC
    content_mode = "auto"
    deploy = False
    i = 0
    while i < len(args):
        if args[i] == "--mode" and i + 1 < len(args):
            content_mode = args[i + 1].strip().lower()
            i += 2
        elif args[i] == "--deploy":
            deploy = True
            i += 1
        else:
            topic = args[i].strip()
            i += 1
    main(topic, content_mode=content_mode, deploy=deploy)
