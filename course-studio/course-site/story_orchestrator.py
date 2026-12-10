# -*- coding: utf-8 -*-
"""叙事版多 Agent 编排器（独立入口，不调用稳定链路，也不调用 Beta 实验台）。

角色分工（每个 Agent 是独立 system prompt 的模型调用）：
  生成 Agent：story_gen.design_treatment + build_html，结构锚点之内视觉完全自由；
  诊断 Agent：把客观门硬信号翻译成结构化修复要点（不写代码，只做解读）；
  修复 Agent：story_gen.repair_html，据诊断改，再回执行沙箱重测；
  编排器（本文件，确定性逻辑，非模型）：负责循环与收敛。
终止条件 = 客观门 passed=True（1280 与 375 两视口都过），或达到最大轮次（默认 3 轮）兜底。
"""
import os, json, time, random
from generator import load_config
import story_gen
from story_gate import run_story_gate
from deepseek_gen import _chat

ROOT = os.path.dirname(os.path.abspath(__file__))
STORY_DIR = os.path.join(ROOT, "static", "story")
RUNS_DIR = os.path.join(ROOT, "story_runs")

DIAG_SYSTEM = ("你是叙事版的客观诊断 Agent。你不写代码，只做一件事：把真实浏览器在 1280 和 375 两个视口的"
               "客观检测报告，逐条翻译成可执行的修复要点。只依据报告里的硬信号，不臆测、不评价创意好坏。")


def diagnose(gate_report, config):
    """诊断 Agent：客观报告 → 结构化问题与修复要点。"""
    msgs = [
        {"role": "system", "content": DIAG_SYSTEM},
        {"role": "user", "content": (
            "这是真实浏览器对滚动叙事作品的多视口客观检测报告：\n"
            + json.dumps(gate_report, ensure_ascii=False, indent=1)
            + "\n\n请输出 JSON：{\"issues\":[{\"signal\":\"对应哪条硬信号\","
              "\"target\":\"出问题的幕/元素\",\"fix\":\"具体怎么改\"}]}，只输出 JSON。")},
    ]
    msg, _ = _chat(msgs, config, thinking=False, max_tokens=3000, temperature=0.2)
    try:
        return json.loads(msg["content"], strict=False)
    except Exception:
        return {"issues": [{"signal": "raw", "fix": "按客观报告修复全部问题"}]}


def _print_report(report):
    if report["js_errors"]:
        print("  JS 错误 %d 条：%s" % (len(report["js_errors"]), report["js_errors"][:2]))
    for width in ("1280", "375"):
        v = report["viewports"][width]
        if v["horizontal_scroll"]:
            print("  [%s] 横向滚动 scrollWidth=%s" % (width, v["scrollWidth"]))
        for s in v["scene_issues"]:
            print("  [%s] 第 %s 幕裁切，越界元素 %d 个" % (width, s["scene"], len(s["elements_outside"])))
        if v["nav_issues"]:
            print("  [%s] 导航失效 %d 个：%s" % (width, len(v["nav_issues"]), v["nav_issues"][:2]))
        if v["missing_narration"]:
            print("  [%s] 缺旁白的幕：%s" % (width, v["missing_narration"]))


def run_story(topic, max_rounds=3):
    t0 = time.time()
    config = load_config()
    print("叙事版主题：%s（供应商=%s 模型=%s）" % (topic, config.get("provider"), config.get("model")))
    stem = "story_" + time.strftime("%m%d%H%M%S") + str(random.randint(1000, 9999))
    out = os.path.join(STORY_DIR, stem + ".html")

    print("===== 生成 Agent：叙事提案 =====")
    treatment = story_gen.design_treatment(topic, config)
    print("核心：%s" % treatment.get("core_idea", ""))
    print("形态：%s" % treatment.get("treatment", "")[:160])

    print("===== 生成 Agent：完整 HTML =====")
    html = story_gen.build_html(topic, treatment, config)
    open(out, "w", encoding="utf-8").write(html)
    print("已落盘：%s（%d KB）" % (out, len(html.encode("utf-8")) // 1024))

    history = []
    final_report = None
    for rnd in range(max_rounds + 1):
        file_url = "file:///" + out.replace("\\", "/")
        print("===== 执行沙箱（多视口客观门）第 %d 次测量 =====" % (rnd + 1))
        report = run_story_gate(file_url)
        final_report = report
        history.append({"round": rnd, "report": report})
        if report["passed"]:
            print("客观门通过：1280 与 375 两视口均无横向溢出/裁切/导航失效/缺旁白，无 JS 错误、无外链")
            break
        print("客观门未过，硬信号：")
        _print_report(report)
        if rnd == max_rounds:
            print("已达最大轮次，停止修复（不静默，如实报告）")
            break

        print("===== 诊断 Agent：翻译硬信号 =====")
        diag = diagnose(report, config)
        print("诊断要点 %d 条" % len(diag.get("issues", [])))

        print("===== 修复 Agent：据诊断修改 =====")
        html = story_gen.repair_html(topic, html, report, config)
        open(out, "w", encoding="utf-8").write(html)
        print("已写回，等待重测")

    run_doc = {"stem": stem, "topic": topic, "passed": final_report["passed"],
               "elapsed": round(time.time() - t0, 1),
               "treatment": treatment, "history": history}
    run_path = os.path.join(RUNS_DIR, stem + ".json")
    os.makedirs(RUNS_DIR, exist_ok=True)
    json.dump(run_doc, open(run_path, "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)
    print("总用时 %.1fs，STEM=%s，PASSED=%s" % (time.time() - t0, stem, final_report["passed"]))
    print("RUN_REPORT=" + run_path)
    return {"stem": stem, "out": out, "passed": final_report["passed"],
            "report": final_report, "run_path": run_path}


if __name__ == "__main__":
    import sys
    topic = sys.argv[1] if len(sys.argv) > 1 else "为什么天空是蓝的"
    run_story(topic)
