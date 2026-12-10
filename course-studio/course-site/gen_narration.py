# -*- coding: utf-8 -*-
r"""讲稿生成器：给每一页课件写一段口播讲稿（供平台 TTS 朗读）。

用法：
  python gen_narration.py --deck <native_xxx.json> --out E:\插件\cache\narration.json

为什么要这个脚本：
  平台讲稿面板允许"用自己的讲稿 + 平台的 TTS"。所以讲稿文本由本地 DeepSeek 生成
  （不用 assistant 代写），再逐页填进平台、点"保存讲稿并生成音频与动画"由平台配音。

输出：{"items":[{"page":1,"title":"...","script":"..."}], "count":15}
"""
import argparse
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from generator import load_config  # noqa: E402
import deepseek_gen as DG          # noqa: E402


SYSTEM = (
    "你是高中思想政治课教师，正在为学生录一节微课的旁白。"
    "说话自然、口语化、有停顿感，像在教室里讲课，不像在念稿。"
    "只输出严格合法的 JSON，不要 markdown 代码块，不要解释。"
)

USER_TMPL = """下面是一门高二政治（必修4 唯物辩证法·矛盾分析法）课件中第 {a} 到第 {b} 页的页面文字。

【讲稿要求】
- 每页写一段 90 到 140 字的口播讲稿，会被 TTS 直接朗读，所以要能"读出来就通顺"
- 用短句，一句话一个意思，避免长定语从句
- 全部口语，不用项目符号、不用括号、不用书名号、不用英文、不用数字序号
- 开头承接上一页，结尾自然过渡到下一页该讲什么
- 不要复述页面上所有文字，要讲出"这页想让学生明白什么"
- 讲解顺序按"条件推导：这页给的条件是什么 → 所以推出什么结论"来走
- 讲清易错点，比如把主次矛盾和矛盾的主次方面搞混

【页面内容】
{pages}

【输出 JSON】
{{"items":[{{"page":{a},"script":"..."}},...]}}  共 {n} 条，page 从 {a} 连续到 {b}，不要漏。
"""


def collect_texts(node, out):
    """递归收集 slide 里所有 text 字段。"""
    if isinstance(node, dict):
        for k, v in node.items():
            if k == "text" and isinstance(v, str):
                out.append(v)
            else:
                collect_texts(v, out)
    elif isinstance(node, list):
        for v in node:
            collect_texts(v, out)


def page_text(slide):
    buf = []
    collect_texts(slide.get("elements", []), buf)
    seen, uniq = set(), []
    for t in buf:
        t = re.sub(r"\s+", " ", t).strip()
        if t and t not in seen:
            seen.add(t)
            uniq.append(t)
    return " / ".join(uniq)[:600]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--deck", required=True)
    ap.add_argument("--out", default=os.path.join(HERE, "..", "..", "cache", "narration.json"))
    ap.add_argument("--batch", type=int, default=5)
    args = ap.parse_args()

    cfg = load_config()
    deck = json.load(open(args.deck, encoding="utf-8"))
    slides = deck["nativeSlides"]
    n = len(slides)

    items = []
    for start in range(0, n, args.batch):
        a, b = start + 1, min(start + args.batch, n)
        block = []
        for i in range(start, b):
            block.append("第 %d 页：%s" % (i + 1, page_text(slides[i]["slide"])))
        user = USER_TMPL.format(a=a, b=b, n=b - a + 1, pages="\n".join(block))
        msgs = [
            {"role": "system", "content": SYSTEM},
            {"role": "user", "content": user},
        ]
        obj = DG._chat_json(msgs, cfg, thinking=True, max_tokens=8000,
                            temperature=0.7, retries=3)
        got = obj.get("items") or []
        for it in got:
            p = int(it.get("page") or 0)
            s = (it.get("script") or "").strip()
            if 1 <= p <= n and s:
                items.append({"page": p, "title": slides[p - 1]["slide"].get("title", ""), "script": s})
        print("  批次 %d-%d -> 累计 %d 条" % (a, b, len(items)), flush=True)

    items.sort(key=lambda x: x["page"])
    seen, final = set(), []
    for it in items:
        if it["page"] not in seen:
            seen.add(it["page"])
            final.append(it)
    missing = [p for p in range(1, n + 1) if p not in seen]

    out = {"count": len(final), "total": n, "missing": missing, "items": final}
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)
    print("写出 %s：%d/%d 条，缺 %s" % (args.out, len(final), n, missing or "无"))


if __name__ == "__main__":
    main()