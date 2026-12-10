# -*- coding: utf-8 -*-
r"""题单生成器：按平台 quiz 草稿契约出题。

用法：
  python gen_quiz.py --topic "矛盾分析法：看问题怎么才不片面" --lineage <quiz模块的moduleVersionId> --out E:\插件\cache\quiz-payload.json

流程：DeepSeek 出题（纯知识点 JSON）→ 转成平台 quiz content 结构
（题干 question=doc、选项 {value,label:doc}、答案 answer=[value]、解析 analysis=doc）→
输出完整 PUT body（含 paper identity 契约与 settings），可直接 POST 给桥 /tool/api。

契约依据：平台前端 chunk 9486（题目工厂 67032.d）、2058（paper identity a7/g 序列化）。
"""
import argparse, json, os, sys, uuid

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from generator import load_config            # noqa: E402
import deepseek_gen as DG                    # noqa: E402


def doc(text=""):
    """平台 doc 结构：单段落纯文本。"""
    p = {"type": "paragraph"}
    if text:
        p["content"] = [{"type": "text", "text": text}]
    return {"type": "doc", "content": [p]}


PROMPT_SYSTEM = (
    "你是高中思想政治教研员，熟悉统编版必修4《哲学与文化》。"
    "出题严谨、紧扣课标与教材表述，不超纲、不使用网络流行语，不编造教材没有的结论。"
    "只输出严格合法的 JSON 对象，不要 markdown 代码块，不要解释。"
)

PROMPT_USER = """为课程《{topic}》出一份 15 题的课后测验（{subject_hint}）。

【知识范围】
唯物辩证法的实质与核心：矛盾的含义与两种基本属性（同一性与斗争性）、
矛盾的普遍性与特殊性及其辩证关系、主要矛盾与次要矛盾、矛盾的主要方面与次要方面、
两点论与重点论的统一、具体问题具体分析、矛盾分析法与形而上学的对立。

【题型与分值】
- 单选 {single} 题，每题 {p_single} 分：4 个选项 A/B/C/D，只有一个正确项
- 多选 {multi} 题，每题 {p_multi} 分：4 个选项，正确项 2 到 3 个，全部选对才得分
- 简答 {short} 题，每题 {p_short} 分：不给选项，考"用什么原理分析什么现象"

【质量要求】
- 题干 25 到 70 字，情境具体（学习、生活、社会现象、成语典故均可），不要"下列说法正确的是"这种空题干连续出现
- 选项长度相当、干扰项要有迷惑性（常见是"把主次矛盾与矛盾主次方面搞混"）
- 每题给解析 analysis，50 到 90 字，必须点明用了哪个原理、为什么其它选项错
- 不要出现"以上都对""以上都不对"
- 15 题覆盖上面知识范围的不同点，不要重复考同一个原理

【输出 JSON】
{{"questions":[
  {{"type":"single_choice","stem":"题干","options":["选项A文字","选项B文字","选项C文字","选项D文字"],
    "answer":["A"],"analysis":"解析","points":{p_single}}},
  {{"type":"multiple_choice","stem":"题干","options":["...","...","...","..."],
    "answer":["A","C"],"analysis":"解析","points":{p_multi}}},
  {{"type":"short_answer","stem":"题干","options":[],
    "answer":["要点一","要点二","要点三"],"analysis":"评分说明","points":{p_short}}}
]}}
注意：single_choice 的 answer 必须是单元素数组；multiple_choice 必须 2 到 3 个元素；short_answer 的 answer 是参考要点数组。"""


def generate(topic, single, multi, short, p_single, p_multi, p_short, subject_hint):
    cfg = load_config()
    msgs = [
        {"role": "system", "content": PROMPT_SYSTEM},
        {"role": "user", "content": PROMPT_USER.format(
            topic=topic, subject_hint=subject_hint, single=single, multi=multi, short=short,
            p_single=p_single, p_multi=p_multi, p_short=p_short)},
    ]
    data = DG._chat_json(msgs, cfg, thinking=True, max_tokens=16000, temperature=0.5, retries=3)
    qs = data.get("questions") or []
    if not isinstance(qs, list) or not qs:
        raise RuntimeError("模型没有返回 questions 数组")
    return qs


def to_platform(qs, lineage_id):
    """转成平台 content。qid 用稳定短 id，便于后续按题定位。"""
    out = []
    for i, q in enumerate(qs):
        t = q.get("type") or "single_choice"
        if t not in ("single_choice", "multiple_choice", "short_answer"):
            t = "single_choice"
        stem = (q.get("stem") or "").strip()
        analysis = (q.get("analysis") or "").strip()
        opts = q.get("options") or []
        ans = q.get("answer") or []
        item = {
            "id": "p%d-%s" % (i + 1, uuid.uuid4().hex[:8]),
            "unscored": False,
            "answer_area_enabled": False,
            "analysis": doc(analysis),
            "analysis_attachments": [],
            "cognitive_schema": doc(),
            "has_answer": True,
            "points": int(q.get("points") or 5),
            "question": doc(stem),
            "question_attachments": [],
            "question_index": i + 1,
            "question_type": t,
            "sub_problems": [],
        }
        if t in ("single_choice", "multiple_choice"):
            keys = "ABCD"
            item["options"] = [
                {"value": keys[k], "label": doc(str(s).strip())}
                for k, s in enumerate(opts[:4])
            ]
            if len(item["options"]) < 2:
                raise RuntimeError("第 %d 题选项不足：%r" % (i + 1, opts))
            vals = [str(a).strip().upper()[:1] for a in ans]
            item["answer"] = [v for v in vals if v in keys]
        else:
            item["answer"] = doc("；".join(str(a).strip() for a in ans))
        out.append(item)
    return {
        "schema_version": 1,
        "paper_id": str(uuid.uuid4()),
        "paper_identity_contract": "quiz-paper-identity/v1",
        "paper_identity_lineage_id": lineage_id,
        "questions": out,
        "settings": {
            "feedforward_enabled": True,
            "review_required": False,
            "scoring_enabled": True,
            "subject_code": "",
            "feedback_requirement_attachments": [],
            "feedback_requirements": doc(),
            "mastery_enabled": False,
            "mastery_passing_score": 60,
            "mastery_threshold_percent": 60,
            "mastery_unlock_delay_minutes": 1440,
            "mastery_variants": [],
            "switch_detection_enabled": False,
            "switch_force_submit_enabled": False,
            "switch_limit": 3,
            "time_limit_enabled": False,
            "time_limit_minutes": 45,
        },
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--topic", required=True)
    ap.add_argument("--lineage", required=True, help="quiz 模块的 moduleVersionId")
    ap.add_argument("--single", type=int, default=12)
    ap.add_argument("--multi", type=int, default=2)
    ap.add_argument("--short", type=int, default=1)
    ap.add_argument("--p-single", type=int, default=5)
    ap.add_argument("--p-multi", type=int, default=5)
    ap.add_argument("--p-short", type=int, default=10)
    ap.add_argument("--subject-hint", default="高二政治必修4 唯物辩证法")
    ap.add_argument("--out", required=True, help="输出 PUT body（{content:...}）的路径")
    ap.add_argument("--raw", default="", help="可选：原始出题 JSON 落盘路径")
    a = ap.parse_args()

    print("出题中：%s（%d+%d+%d）" % (a.topic, a.single, a.multi, a.short), flush=True)
    qs = generate(a.topic, a.single, a.multi, a.short, a.p_single, a.p_multi, a.p_short, a.subject_hint)
    if a.raw:
        json.dump({"questions": qs}, open(a.raw, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    if len(qs) != a.single + a.multi + a.short:
        print("注意：模型给了 %d 题，期望 %d 题" % (len(qs), a.single + a.multi + a.short), flush=True)
    content = to_platform(qs, a.lineage)
    json.dump({"content": content}, open(a.out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    total = sum(q["points"] for q in content["questions"])
    print("已写出 %s：%d 题，总分 %d" % (a.out, len(content["questions"]), total), flush=True)


if __name__ == "__main__":
    main()