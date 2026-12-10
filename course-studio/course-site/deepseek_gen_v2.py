# -*- coding: utf-8 -*-
"""V2 数据生成器：复用 deepseek_gen 的底层调用与大纲/澄清，产出 V2 结构化页数据。
V2 模型只填组件数据（items + scene 参数），不写任何 HTML/SVG 标签；
渲染由 build_v2 + primitives_v2 完成，保证换主题不画崩、质量门可复现。"""
import json, os
import deepseek_gen as G
from deepseek_gen import (AccountError, _chat, _parse, _chat_json,
                          plan_intake, plan_outline)

ROOT = os.path.dirname(os.path.abspath(__file__))

ITEM_TYPES = ["kicker", "title", "para", "pills", "timeline", "sticky", "card"]
SCENE_TYPES = ["portrait", "meeting", "building", "flow", "compare"]
COLOR_KEYS = ["v", "g", "o", "b", "r", "y", "n", "k", "blue"]

V2_SCHEMA_RULES = """【V2 单页输出 JSON 结构】（只填数据，禁止写任何 HTML/SVG 标签、<style>、<script>、外链）
{
  "k": "小节标签（如 第一节 · 人物名片）",
  "t": {"text": "结论式页标题", "hl": "标题里要高亮的那个词，没有就省略 hl"},
  "s": 本页步数（正整数，按内容复杂度定，各页不同，简单页 1-2 步、复杂页 4-5 步）,
  "items": [ 文字组件数组，每个组件带 "step" 表示它在第几步出现，第 1 步的组件默认可见 ],
  "scene": {"type": "场景类型", "params": { 场景参数 }}
}

【step 与分步】
- 每个组件用 "step"（正整数，1 到 s）标明它在第几步出现；不写 step 时按第 1 步处理。
- 步数 s 按认知增量切：每一步只让读者多获得一个信息点，禁止所有页机械用同一个步数。
- 第 1 步必须已经出现标题和场景/主体框架，不能让第一步空着。

【文字组件 items 的写法（type 决定字段）】
1 kicker：{"type":"kicker","step":1,"text":"小节标签"}
2 title： {"type":"title","step":1,"text":"结论式标题","hl":"高亮词"}
3 para：  {"type":"para","step":2,"text":"正文，完整讲清一个意思"}
4 pills： {"type":"pills","step":3,"items":[{"text":"标签","color":"颜色key"}]}
5 timeline：{"type":"timeline","step":4,"items":[{"dot":"圆点文字","title":"标题","desc":"一句话说明"}]}
6 sticky：{"type":"sticky","step":5,"label":"便签标签","text":"便签内容"}
7 card：  {"type":"card","step":3,"blue":false,"text":"结论内容（可含 <b> 加粗）"}
   blue 为 true 时是蓝色重点卡，省略则普通卡。

【单页版面硬约束（必须满足，否则视为不合格）】
- 每页 items 文字组件最多 5 个；一页讲不完、想放更多内容时，必须拆成相邻的多页，而不是堆在一页。
- 单个 para / card 的正文控制在 60 字以内，sticky 不超过 30 字，bubble 不超过 40 字；解释不完就拆步或拆页。
- timeline、pills 这类高组件，同一页不要再叠加多张 card；保证所有组件在一屏内排得下、不溢出。
- 组件要承载真实信息，禁止为凑版面放内容空洞或重复的卡片。

【颜色 key（只能用这些）】v=紫 g=绿 o=橙 b=浅蓝 r=红 y=黄 n=棕 k=灰 blue=深蓝"""

V2_SCENE_RULES = """【场景 scene：只选类型 + 填参数，渲染器用固定卡通原语拼，模型不写裸 path】
共 5 种 type，按本页内容选最合适的：

1 portrait（单个人物说话）：
 {"type":"portrait","params":{"shirt":"颜色key","hat":"帽子颜色key或省略","hair":"发色key或省略",
  "mood":"smile 或 neutral","label":"人物名","bubble":"他说的话（可省略）"}}

2 meeting（两人或多人对话/关系）：
 {"type":"meeting","params":{"arrow":true,"people":[
   {"shirt":"g","hair":"n","mood":"smile","label":"甲"},
   {"shirt":"o","mood":"neutral","label":"乙"}]}}
 arrow 为 true 时在人物间画箭头；people 给 2 个或 3 个，每人字段同 portrait。

3 building（地基决定上层，比喻底层/上层结构）：
 {"type":"building","params":{"arrow":true,"base":"基础层名字","floors":["文化","制度","政治"]}}
 楼层自下而上排列，最多 4 层。

4 flow（有先后顺序的流程）：
 {"type":"flow","params":{"steps":["开始","进行","结束"]}}

5 compare（多个方案/概念对比）：
 {"type":"compare","params":{"columns":[
   {"title":"方案A","items":["快","省"]},
   {"title":"方案B","items":["稳","好"]}]}}

【怎么选】讲一个人物/名片 → portrait；讲对话、双方关系 → meeting；讲谁决定谁、底层上层 →
building；讲步骤先后 → flow；讲并列对比 → compare。场景必须承载本页真实信息，不要为了配图硬凑。"""


def validate_v2_page(page):
    """返回错误列表（空列表=通过）。只兜底客观结构错误，不评判版面好坏。"""
    errs = []
    if not isinstance(page, dict):
        return ["页面不是 JSON 对象"]
    s = page.get("s")
    if not isinstance(s, int) or s < 1:
        errs.append("s 必须是不小于 1 的正整数")
        s = 1
    t = page.get("t")
    if not isinstance(t, dict) or not t.get("text"):
        errs.append("t 必须是含 text 的对象")
    items = page.get("items")
    if not isinstance(items, list) or not items:
        errs.append("items 必须是非空数组")
    else:
        if len(items) > 6:   # 客观硬上限：组件过多会纵向溢出，触发重生成/拆页
            errs.append("items 数量 %d 超过上限 6（请精简到 5 个以内或拆成多页）"
                        % len(items))
        for i, it in enumerate(items):
            if not isinstance(it, dict):
                errs.append("items[%d] 不是对象" % i)
                continue
            typ = it.get("type")
            if typ not in ITEM_TYPES:
                errs.append("items[%d] 的 type 不合法：%s" % (i, typ))
            st = it.get("step", 1)
            if not isinstance(st, int) or st < 1 or st > s:
                errs.append("items[%d] 的 step 必须在 1 到 s 之间" % i)
            if typ == "pills" and not it.get("items"):
                errs.append("pills 组件必须带 items")
            if typ == "timeline" and not it.get("items"):
                errs.append("timeline 组件必须带 items")
            if typ in ("kicker", "title", "para", "sticky") and not it.get("text"):
                errs.append("%s 组件必须带 text" % typ)
    sc = page.get("scene")
    if sc is not None:
        if not isinstance(sc, dict) or sc.get("type") not in SCENE_TYPES:
            errs.append("scene.type 必须是 5 种之一")
        else:
            ss = sc.get("step", 1)
            if not isinstance(ss, int) or ss < 1 or ss > s:
                errs.append("scene.step 必须在 1 到 s 之间")
    return errs


# ===== 逐页会话（开思考），结构对齐 V1，仅 system/规则不同 =====
def new_v2_page_session(outline_doc, config):
    system = ("你是资深课件设计师，按用户已确认的大纲逐页生成 V2 卡通课件，只输出 JSON。\n\n"
              + V2_SCHEMA_RULES + "\n\n" + V2_SCENE_RULES)
    first_user = ("以下是用户已确认的大纲：\n"
                  + json.dumps(outline_doc, ensure_ascii=False)
                  + "\n\n请只输出第 1 页的完整 V2 JSON 对象（字段 k/t/s/items/scene），"
                    "严格符合上面的结构与硬约束。")
    return {
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": first_user},
        ],
        "outline": outline_doc.get("outline", []),
        "total": len(outline_doc.get("outline", [])),
        "cur": 0,
        "pages": [],
    }


def gen_v2_page(session, config, feedback=None, context=None):
    """生成当前页候选并返回 (page, finish, content)，不推进 session；校验失败可安全重试。"""
    msgs = session["messages"]
    extra = []
    if context:
        extra.append({"role": "user", "content": context})
    if feedback:
        extra.append({"role": "user", "content": feedback})
    if extra:
        msgs = msgs + extra
    msg, finish = _chat(msgs, config, thinking=True, max_tokens=16000,
                        temperature=0.4)
    content = msg["content"]
    if not content or not content.strip():
        raise RuntimeError("模型未返回页面内容（finish_reason=%s）" % finish)
    return _parse(content), finish, content


def commit_v2_page(session, page, content):
    """单页校验通过后才调用：写会话并推进到下一页。"""
    session["messages"].append({"role": "assistant", "content": content})
    session["cur"] += 1
    session["pages"].append(page)
    nxt = session["cur"] + 1
    if nxt <= session["total"]:
        ol = session.get("outline", [])
        item = ol[nxt - 1] if nxt - 1 < len(ol) else {}
        uc = ("现在生成第 %d 页。本页大纲项如下，画面必须严格围绕它、对应它的目标/要点：\n"
              % nxt + json.dumps(item, ensure_ascii=False)
              + ("\n\n只输出第 %d 页的完整 V2 JSON；术语口径与前面保持一致，但内容、角度必须"
                 "落在本页大纲上，禁止复制前面任何一页。" % nxt))
        session["messages"].append({"role": "user", "content": uc})


def v2_diversity_context(pages):
    """提示模型在 scene 类型上保持多样，避免每页都用同一种场景。"""
    used = sorted({p.get("scene", {}).get("type") for p in pages
                   if isinstance(p, dict) and p.get("scene")})
    return ("【场景多样性提示】前面已用到的场景类型：%s。请按本页内容选择最贴切的场景，"
            "不要连续多页套用同一种类型；但前提是场景确实能表达本页信息，不硬凑。"
            % ("、".join(x for x in used if x) or "无"))
