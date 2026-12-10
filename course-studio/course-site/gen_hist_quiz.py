# -*- coding: utf-8 -*-
"""为历史课 6 个课时各生成 15 道测验题，组装成平台 quiz 草稿 content。

用法：
  python gen_hist_quiz.py h1 [h2 ...]     生成并写出 cache/quiz_<id>.json
  python gen_hist_quiz.py --all

题目结构照政治课已落库的 quiz-payload.json：
  questions[i] = {id, question_index, question_type, points, question(doc), options[{value,label(doc)}],
                  answer:["A"], analysis(doc), has_answer, unscored, ...}
"""
import json, os, sys, uuid

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import hist_gen

hist_gen.CFG = hist_gen.load_config()

LESSONS = json.load(open(os.path.join(HERE, "hist_lessons.json"), encoding="utf-8"))["lessons"]
OUTDIR = r"E:\插件\cache"

SETTINGS = {
    "feedforward_enabled": True, "review_required": False, "scoring_enabled": True,
    "subject_code": "历史", "feedback_requirement_attachments": [],
    "feedback_requirements": {"type": "doc", "content": [{"type": "paragraph"}]},
    "mastery_enabled": False, "mastery_passing_score": 60, "mastery_threshold_percent": 60,
    "mastery_unlock_delay_minutes": 1440, "mastery_variants": [],
    "switch_detection_enabled": False, "switch_force_submit_enabled": False, "switch_limit": 3,
    "time_limit_enabled": True, "time_limit_minutes": 30,
}

SYS = """你是高中历史命题教师，负责为人教版《中外历史纲要（上）》命制课后测验。
要求：
· 共 15 题：第 1–12 题为单选（四选一），第 13–15 题为多选（四个选项，正确项 2–3 个）。
· 只考本课材料覆盖的内容，不超纲；不得出现材料里没有的人名、年代、地名。
· 单选题干扰项要像真的错，不能一眼排除；多选题的错误项要"只对一半"这类典型误区。
· 题干 40–90 字，可以引用一句史料或一个数据；选项 8–30 字。
· 解析 40–90 字，必须点出为什么正确、以及最容易误选的那一项错在哪。
只输出 JSON：{"questions":[{"type":"single","stem":"","options":["","","",""],"answer":"A","analysis":""}, ...]}
type 取 single 或 multiple；single 的 answer 是 "A" 这样的单字母，multiple 的 answer 是 ["A","C"] 这样的数组。"""


def doc(text):
    return {"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": text}]}]}


def to_question(raw, idx):
    single = raw.get("type") != "multiple"
    opts = [str(o).strip() for o in raw.get("options", [])][:4]
    if len(opts) < 4:
        raise ValueError("题目选项不足 4 个：%s" % raw.get("stem", "")[:30])
    ans = raw.get("answer")
    ans = [ans] if isinstance(ans, str) else list(ans or [])
    ans = [a.strip().upper() for a in ans if str(a).strip()]
    if single:
        ans = ans[:1]
    if not ans:
        raise ValueError("缺答案：%s" % raw.get("stem", "")[:30])
    return {
        "id": "q%d-%s" % (idx, uuid.uuid4().hex[:8]),
        "unscored": False,
        "answer_area_enabled": False,
        "analysis": doc(str(raw.get("analysis", "")).strip()),
        "analysis_attachments": [],
        "cognitive_schema": {"type": "doc", "content": [{"type": "paragraph"}]},
        "has_answer": True,
        "points": 5 if single else 10,
        "question": doc(str(raw.get("stem", "")).strip()),
        "question_attachments": [],
        "question_index": idx,
        "question_type": "single_choice" if single else "multiple_choice",
        "sub_problems": [],
        "options": [{"value": "ABCD"[i], "label": doc(o)} for i, o in enumerate(opts)],
        "answer": ans,
    }


def gen(lesson_id):
    les = [x for x in LESSONS if x["id"] == lesson_id][0]
    user = "课时：%s\n\n教材材料：\n%s\n\n按系统要求出 15 道题。" % (
        les.get("lesson") or lesson_id, les.get("material", ""))
    raw, usage = hist_gen.chat(
        [{"role": "system", "content": SYS}, {"role": "user", "content": user}],
        max_tokens=6000, temperature=0.8)
    data = hist_gen._parse(raw)
    qs = data.get("questions") or []
    if len(qs) != 15:
        raise RuntimeError("%s 出题数 %d ≠ 15" % (lesson_id, len(qs)))
    content = {
        "schema_version": 1,
        "paper_id": str(uuid.uuid4()),
        "paper_identity_contract": "quiz-paper-identity/v1",
        "paper_identity_lineage_id": str(uuid.uuid4()),
        "questions": [to_question(q, i + 1) for i, q in enumerate(qs)],
        "settings": SETTINGS,
    }
    out = os.path.join(OUTDIR, "quiz_%s.json" % lesson_id)
    json.dump({"content": content}, open(out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    n_single = sum(1 for q in content["questions"] if q["question_type"] == "single_choice")
    print("%s 完成：%d 题（单选 %d / 多选 %d），总分 %d，in=%s out=%s → %s" % (
        lesson_id, len(content["questions"]), n_single, 15 - n_single,
        sum(q["points"] for q in content["questions"]),
        usage.get("prompt_tokens"), usage.get("completion_tokens"), out))


AUDIT_SYS = """你是资深命题审校。逐题检查下面这份高中历史测验，重点抓四类硬伤：
1. 单选题里存在第二个也能成立的选项（最常见：某个干扰项其实是事实，只是不是"最"符合材料）。
2. 多选题的正确答案集合不完整，或有错误项其实成立。
3. 解析里出现"某选项也正确/也属于"这类自我承认，与"只有一个正确答案"矛盾。
4. 题干材料与正确选项之间的推理链断裂，或题干出现材料没给的信息。
凡命中，必须改写该题的干扰项或题干，使其恢复到"唯一正确答案、其余确定错误"。
不改的题原样返回。只输出 JSON，结构完全一致：{"questions":[{"type":"single|multiple","stem":"","options":["","","",""],"answer":"A","analysis":""}]}"""


def audit(lesson_id):
    src = os.path.join(OUTDIR, "quiz_%s.json" % lesson_id)
    content = json.load(open(src, encoding="utf-8"))["content"]
    brief = []
    for q in content["questions"]:
        g = lambda d: "\n".join("".join(t.get("text", "") for t in p.get("content", []))
                               for p in d.get("content", []))
        brief.append({
            "type": "single" if q["question_type"] == "single_choice" else "multiple",
            "stem": g(q["question"]),
            "options": [g(o["label"]) for o in q["options"]],
            "answer": q["answer"][0] if len(q["answer"]) == 1 else q["answer"],
            "analysis": g(q["analysis"]),
        })
    raw, usage = hist_gen.chat(
        [{"role": "system", "content": AUDIT_SYS},
         {"role": "user", "content": json.dumps({"questions": brief}, ensure_ascii=False)}],
        max_tokens=7000, temperature=0.3)
    fixed = hist_gen._parse(raw).get("questions") or []
    if len(fixed) != len(brief):
        raise RuntimeError("%s 审校返回 %d 题 ≠ %d" % (lesson_id, len(fixed), len(brief)))
    changed = sum(1 for a, b in zip(brief, fixed)
                  if a["stem"] != b.get("stem") or a["options"] != b.get("options")
                  or a["answer"] != b.get("answer"))
    content["questions"] = [to_question(q, i + 1) for i, q in enumerate(fixed)]
    json.dump({"content": content}, open(src, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print("%s 审校完成：改动 %d/%d 题，in=%s out=%s" % (
        lesson_id, changed, len(fixed), usage.get("prompt_tokens"), usage.get("completion_tokens")))


if __name__ == "__main__":
    args = sys.argv[1:]
    do_audit = "--audit" in args
    args = [a for a in args if a != "--audit"]
    if not args or args[0] == "--all":
        args = [x["id"] for x in LESSONS]
    for a in args:
        audit(a) if do_audit else gen(a)