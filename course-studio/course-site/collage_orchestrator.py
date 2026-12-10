# -*- coding: utf-8 -*-
"""确定性拼贴链路 · 编排器：把「GPT 生成 → 客观门 → 定向数据修复 → 重测」串成有界闭环。

修复边界（关键）：
- 只对"数据可修"的问题（内容残缺 / 画面疑似空白）让 GPT 定向重出该幕，再 normalize、重渲染；
- 引擎/外壳类问题（渲染异常、未就绪、状态不匹配、按钮无效、横向滚动）不是数据能修的，
  交给 GPT 也无意义，故停下并如实报告，不做无效重试；
- 修复最多 max_rounds 轮，防止无限循环；GPT 全程零坐标、零 HTML，只换数据不换引擎。
"""
import os, json, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from generator import load_config
from collage_gen import generate_content, repair_scene
from collage_gate import run_collage_gate
from _render_sample import render


def _collect_fixes(report):
    """聚合数据可修的幕 {idx(0-based):[missing...]}，并收集不可数据修复的问题。"""
    fixes, non_data = {}, []
    for width, v in report["viewports"].items():
        for issue in v["scene_issues"]:
            reason, idx = issue["reason"], issue["scene"] - 1
            if reason == "内容残缺":
                fixes.setdefault(idx, [])
                for m in issue.get("missing", []):
                    if m not in fixes[idx]:
                        fixes[idx].append(m)
            elif reason == "画面疑似空白":
                fixes.setdefault(idx, ["补齐该布局应有的内容，避免空白"])
            else:
                non_data.append({"scene": issue["scene"], "reason": reason})
        for issue in v["nav_issues"]:
            non_data.append(issue)
        # 分步交互问题（状态推进/回退/禁用）属引擎/外壳，数据无法修复
        for issue in v["step_issues"]:
            non_data.append(issue)
    return fixes, non_data


def _scene_title(sc, idx):
    """从该幕首个有文本的元素取幕名，取不到用「第 N 幕」兜底。"""
    for st in sc.get("steps", []):
        t = st.get("text") or st.get("head") or st.get("kicker")
        if t:
            if isinstance(t, list):
                t = " ".join(str(x) for x in t)
            return str(t).strip()[:30]
    return "第%d幕" % (idx + 1)


def build_script_md(data, brief=""):
    """把各幕分步 narr 按幕汇总成一份可导出的完整讲稿（确定性拼接，不再调 GPT）。"""
    title = str(data.get("title") or "拼贴课件").strip()
    lines = ["# %s" % title, ""]
    if brief:
        lines += ["> 编排要求：%s" % str(brief).strip(), ""]
    scenes = data.get("scenes", [])
    for i, sc in enumerate(scenes):
        lines.append("## %s" % _scene_title(sc, i))
        lines.append("")
        n = 0
        for st in sc.get("steps", []):
            narr = str(st.get("narr") or "").strip()
            if not narr:
                continue
            n += 1
            lines.append("%d. %s" % (n, narr))
        if n == 0:
            lines.append("（本幕无分步讲解）")
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def _issue_summary(report):
    out = []
    for width, v in report["viewports"].items():
        for issue in v["scene_issues"]:
            out.append("[%s] 第%d幕 %s %s" % (
                width, issue["scene"], issue["reason"],
                issue.get("missing", issue.get("ratio", ""))))
    return out


def run_collage(topic, html_out, json_out=None, max_rounds=2,
                source_text="", brief="", script_out=""):
    config = load_config()
    print("===== 生成内容 =====")
    data = generate_content(topic, config, source_text=source_text, brief=brief)
    if json_out:
        json.dump(data, open(json_out, "w", encoding="utf-8"),
                  ensure_ascii=False, indent=1)
    render(data, html_out)
    url = "file:///" + html_out.replace("\\", "/")

    def _write_script():
        if not script_out:
            return None
        with open(script_out, "w", encoding="utf-8") as f:
            f.write(build_script_md(data, brief))
        return script_out

    rounds = []
    final_report = None
    for rnd in range(max_rounds + 1):
        print("===== 客观门 · 第 %d 轮 =====" % (rnd + 1))
        final_report = run_collage_gate(url)
        rounds.append({"round": rnd, "passed": final_report["passed"],
                       "issues": _issue_summary(final_report)})
        if final_report["passed"]:
            print("第 %d 轮通过。" % (rnd + 1))
            script_path = _write_script()
            return {"topic": topic, "data": data, "report": final_report,
                    "rounds": rounds, "repair_rounds": rnd,
                    "script_path": script_path}

        fixes, non_data = _collect_fixes(final_report)
        if not fixes:
            rounds[-1]["blocked"] = "仅引擎/外壳类问题，数据无法修复：%s" % non_data
            print(rounds[-1]["blocked"])
            break

        for idx, missing in sorted(fixes.items()):
            layout = data["scenes"][idx]["layout"]
            print("修复第 %d 幕（%s）：%s" % (idx + 1, layout, missing))
            data["scenes"][idx] = repair_scene(
                topic, layout, missing, config,
                source_text=source_text, brief=brief)
        render(data, html_out)

    script_path = _write_script()
    return {"topic": topic, "data": data, "report": final_report,
            "rounds": rounds, "repair_rounds": len(rounds) - 1,
            "script_path": script_path}
