# -*- coding: utf-8 -*-
"""确定性拼贴链路 · GPT 内容生成器（分步版，独立于 V1/V2/自由画布/Beta/叙事版）。

【与旧链路的根本区别】
- GPT 只产出"结构化内容 JSON"，完全不碰 HTML/CSS/JS，也不提供任何像素坐标/尺寸/旋转；
- 每幕内容按 steps（分步）组织：一步揭示一个元素，点一下"贴入"一个，元素坐标由引擎按
  元素 kind 的固定位置自动计算，GPT 只决定"讲什么、先讲后讲"，从机制上杜绝坐标错误；
- Python 侧再做一层确定性校验/修复（normalize），把非法枚举、缺 seed、坏数据挡在引擎之前。

模型调用复用 deepseek_gen._chat（json_object）。
"""
import json
from deepseek_gen import _chat, _parse

# 引擎内置的 5 种布局与 12 个半色调场景（必须与 collage_template.html 严格一致）
LAYOUTS = ["hero", "split", "collage", "chart", "takeaway"]
SCENE_KEYS = ["factory", "steamengine", "train", "spinning", "ship",
              "city", "worker", "gear", "coal", "lamp", "sailboat", "compass"]
SCENE_CN = {
    "factory": "工厂厂房", "steamengine": "蒸汽机", "train": "火车机车",
    "spinning": "纺纱机", "ship": "轮船", "city": "城市天际线", "worker": "工人",
    "gear": "齿轮", "coal": "煤炭", "lamp": "矿灯/电灯",
    "sailboat": "多桅帆船", "compass": "航海罗盘",
}
# 每种布局允许出现的 step.kind（引擎布局函数只认这些）
LAYOUT_KINDS = {
    "hero": ["kicker", "print", "headline", "deck"],
    "split": ["print", "headline", "clipping"],
    "collage": ["headline", "print", "clipping"],
    "chart": ["bigNumber", "chart", "headline", "deck"],
    "takeaway": ["headline", "item", "arrow"],
}

COLLAGE_SYSTEM = """你是一名杂志拼贴课件的内容编辑，正在为一个历史基础薄弱的初学者做"看着就懂"的分步讲解。

【最重要的三条铁律，必须严格遵守】
1. 你只输出结构化的内容 JSON，绝不写任何 HTML、CSS、JavaScript、标签或代码，也不要解释排版思路。
2. 你不提供任何像素坐标、位置、尺寸、旋转——所有像素位置由固定引擎按"元素类型(kind)"自动计算。你只决定：每一步讲什么、用什么元素、先讲哪步后讲哪步。
3. 纸张、半色调黑白照片、剪报、胶带、荧光高亮这些拼贴质感引擎已经内置，你不需要描述它们，只需把内容填进对应字段。

【分步结构（核心，必须按此组织）】
每一幕是一个对象：{"layout": "布局名", "steps": [ ... ]}。
steps 是一个数组，按讲解顺序排列，每"一步"是一个对象，揭示一个元素；学生点一下鼠标，就贴入下一步的元素。
每个 step 必须有两个字段：
· kind：这一步揭示的元素类型（取值见下面各布局）；
· narr：这一步的口语化讲解（25–50 字，像老师在旁边讲，为以后 TTS 预留，现在不发声）。
其余字段按 kind 填写（见下）。

【固定的 5 种布局（layout，五选一，名字原样输出）】
· hero：开场。可用 kind 顺序参考：kicker（小标签）→ print（主照片）→ headline（大标题）→ deck（概述）。
· split：左图右文讲一件具体事物。可用 kind：print（左照片）、headline（标题）、clipping（右侧剪报）。
· collage：多个并列要素错落拼贴。可用 kind：headline（一个标题）、print（照片卡）、clipping（剪报卡），卡片最多 6 张，引擎自动定位。
· chart：用数据图表讲一个趋势。可用 kind：bigNumber（醒目数字）、chart（图表）、headline（标题）、deck（一句话解读）。
· takeaway：总结要点。可用 kind：headline（标题）、item（要点，写 3 步）、arrow（最后一步，引擎画箭头）。

【各 kind 的字段写法】
· kicker：{"kind":"kicker", "text":"一句话小标签", "narr":"..."}
· headline：{"kind":"headline", "text":["标题行1","标题行2"], "hl":"要高亮的词,可选", "narr":"..."}（hero 最多2行，其余1行）
· deck：{"kind":"deck", "text":"概述,可用 \\n 换行", "narr":"..."}
· print：{"kind":"print", "scene":"场景key", "seed":整数, "narr":"..."}
· clipping：{"kind":"clipping", "kicker":"小标签", "head":["标题"], "headPx":26, "deck":"说明,可用 \\n 换行", "deckPx":16, "hl":"高亮词,可选", "narr":"..."}
· bigNumber：{"kind":"bigNumber", "text":["一个醒目的词或数字"], "hl":"可选", "narr":"..."}
· chart：{"kind":"chart", "type":"bar 或 line", "title":"图表标题(含单位)", "data":[数字...], "labels":["与 data 等长"], "max":略大于最大数据的整数, "narr":"..."}
· item：{"kind":"item", "text":"一条要点", "narr":"..."}
· arrow：{"kind":"arrow", "narr":"..."}

【半色调场景（print.scene，只能从下面 12 个英文 key 里选，原样输出，不要自造）】
factory(工厂)、steamengine(蒸汽机)、train(火车)、spinning(纺纱机)、ship(轮船)、city(城市)、worker(工人)、gear(齿轮)、coal(煤炭)、lamp(矿灯)、sailboat(多桅帆船)、compass(航海罗盘)。

【内容质量要求】
· 史实必须准确，拿不准的不要编；为讲解用的非精确数据要在标题里注明"示意"。
· 若提供了教材/文档原文，课件内容只能依据该原文组织；原文没有的史实、年份、人物、制度名称不得编造，拿不准的不写，也不主动扩写原文之外的内容。
· 涉及新中国与领导人的表述严格照原文，不引申、不评价。
· 用户一句话要求只用于确定受众、侧重与口吻，不改变史实。
· 文字简洁，一个句子讲一件事，少用术语，必要时用生活化类比；headline 要短、有冲击力。
· 每一步都要写 narr；选了 print 的步骤要带整数 seed。
· takeaway 的 item（总结要点）每条写成不超过 20 字的短句，不写整句长表述；完整的背景、措施、年份表述放进该步 narr 字幕。
· 不要使用 emoji。输出的 JSON 必须严格合法。"""

OUTLINE_USER = """主题：{topic}

第一步先不要填详细内容，先做"分幕规划"，想清楚按什么顺序、每一幕用什么布局、讲哪一个焦点。按教材主干拆成 10–12 幕：一次改革、一个朝代阶段或一个主题单独成幕，不要把多个事件压进同一幕；内容少可取下限，内容密取上限。布局随内容变化（不要几幕都用同一个布局），开场用 hero、结尾用 takeaway。

只输出如下 JSON：
{{
  "title": "课件标题",
  "plan": [
    {{"layout": "五种布局之一", "focus": "这一幕要讲清楚的那一个焦点(一句话)", "scene": "打算用的场景key,不用照片就留空字符串"}}
  ]
}}"""

CONTENT_USER = """很好。现在按你的分幕规划，把每一幕的完整内容填出来。

要求：
· 每一幕的 layout 与规划一致，幕数与规划保持一致，不要自行把多幕合并；内容严格按 steps 数组组织，每一步一个元素、带 kind 和 narr，不要输出坐标、HTML 或代码。
· 元素的 kind 必须是该布局允许的类型；选了 print 的步骤要带整数 seed。
· collage 的卡片（print/clipping 步骤）最多 6 张；chart 的 data 与 labels 必须等长；takeaway 写 3 个 item 步骤、再加 1 个 arrow 步骤。

只输出如下 JSON（这是引擎能直接读取的最终结构）：
{{
  "title": "课件标题",
  "scenes": [
    {{"layout": "布局名", "steps": [{{"kind":"元素类型", "narr":"这一步讲解", "...该 kind 的字段":"..."}}]}}
  ]
}}"""


def _context_block(source_text="", brief=""):
    """拼出"教材原文 + 一句话要求"上下文段；两者皆空时返回空串（纯主题模式向后兼容）。"""
    parts = []
    if brief and str(brief).strip():
        parts.append("【用户一句话要求】" + str(brief).strip())
    if source_text and str(source_text).strip():
        parts.append("【教材/文档原文】\n" + str(source_text).strip())
    return "\n\n".join(parts)


def design_outline(topic, config, source_text="", brief=""):
    """阶段一：分幕规划（模型先想清楚叙事结构与每幕布局）。"""
    user = OUTLINE_USER.format(topic=topic)
    ctx = _context_block(source_text, brief)
    if ctx:
        user += "\n\n" + ctx
    msgs = [
        {"role": "system", "content": COLLAGE_SYSTEM},
        {"role": "user", "content": user},
    ]
    msg, finish = _chat(msgs, config, thinking=True, max_tokens=4096, temperature=0.6)
    return _parse(msg["content"])


def build_content(topic, outline, config, source_text="", brief=""):
    """阶段二：基于规划输出完整内容 JSON（未做确定性校验）。"""
    ctx = _context_block(source_text, brief)
    second_user = CONTENT_USER + ("\n\n" + ctx if ctx else "")
    msgs = [
        {"role": "system", "content": COLLAGE_SYSTEM},
        {"role": "user", "content": OUTLINE_USER.format(topic=topic)},
        {"role": "assistant", "content": json.dumps(outline, ensure_ascii=False)},
        {"role": "user", "content": second_user},
    ]
    msg, finish = _chat(msgs, config, thinking=True, max_tokens=12000, temperature=0.5)
    return _parse(msg["content"])


# ===================== 确定性校验/修复（最后一道防线，不抛异常） =====================
def _as_int(v, fallback):
    try:
        return int(v)
    except (TypeError, ValueError):
        return fallback


def _valid_scene(v, fallback):
    return v if v in SCENE_KEYS else fallback


def _fix_print_step(st, seed_counter, fallback_scene):
    """校验 print 步：合法场景 + 整数 seed。"""
    scene = _valid_scene(st.get("scene"), fallback_scene)
    seed = _as_int(st.get("seed"), seed_counter)
    return {"kind": "print", "scene": scene, "seed": seed,
            "narr": str(st.get("narr") or "")}


def _fix_clipping_step(st, seed_counter):
    """校验 clipping 步：字段类型正确，缺省补全。"""
    head = st.get("head") or []
    if not isinstance(head, list):
        head = [str(head)]
    out = {
        "kind": "clipping",
        "kicker": str(st.get("kicker") or ""),
        "head": [str(x) for x in head][:3],
        "headPx": _as_int(st.get("headPx"), 26),
        "deck": str(st.get("deck") or ""),
        "deckPx": _as_int(st.get("deckPx"), 16),
        "narr": str(st.get("narr") or ""),
    }
    if st.get("hl"):
        out["hl"] = str(st["hl"])
    return out


def _fix_chart_step(st):
    """校验 chart 步：类型合法、data 为数字、labels 等长、max 合理。"""
    ctype = st.get("type") if st.get("type") in ("bar", "line") else "bar"
    data = []
    for x in (st.get("data") or []):
        try:
            data.append(float(x))
        except (TypeError, ValueError):
            data.append(0.0)
    labels = [str(x) for x in (st.get("labels") or [])]
    if len(labels) < len(data):
        labels += [""] * (len(data) - len(labels))
    labels = labels[:len(data)]
    top = max(data) if data else 1
    mx = _as_int(st.get("max"), 0)
    if mx <= top:
        mx = int(top * 1.15) + 1
    return {"kind": "chart", "type": ctype, "title": str(st.get("title") or ""),
            "data": data, "labels": labels, "max": mx,
            "narr": str(st.get("narr") or "")}


def _text_lines(v, limit):
    if isinstance(v, list):
        lines = [str(x) for x in v]
    elif v:
        lines = [str(v)]
    else:
        return None
    return lines[:limit] or None


def normalize_step(st, layout, counters):
    """校验单个 step：按 kind 修正字段；kind 非法或不属于该布局则返回 None。"""
    if not isinstance(st, dict):
        return None
    kind = st.get("kind")
    if kind not in LAYOUT_KINDS[layout]:
        return None
    narr = str(st.get("narr") or "")
    counters["seed"] += 1

    if kind == "kicker":
        return {"kind": "kicker", "text": str(st.get("text") or ""), "narr": narr}
    if kind == "headline":
        limit = 2 if layout == "hero" else 1
        lines = _text_lines(st.get("text"), limit)
        if not lines:
            return None
        out = {"kind": "headline", "text": lines, "narr": narr}
        if st.get("hl"):
            out["hl"] = str(st["hl"])
        return out
    if kind == "deck":
        return {"kind": "deck", "text": str(st.get("text") or ""), "narr": narr}
    if kind == "bigNumber":
        lines = _text_lines(st.get("text"), 1)
        if not lines:
            return None
        out = {"kind": "bigNumber", "text": lines, "narr": narr}
        if st.get("hl"):
            out["hl"] = str(st["hl"])
        return out
    if kind == "item":
        txt = str(st.get("text") or "")
        if not txt:
            return None
        return {"kind": "item", "text": txt, "narr": narr}
    if kind == "arrow":
        return {"kind": "arrow", "narr": narr}
    if kind == "print":
        return _fix_print_step(st, counters["seed"], "sailboat")
    if kind == "clipping":
        return _fix_clipping_step(st, counters["seed"])
    if kind == "chart":
        return _fix_chart_step(st)
    return None


def normalize(data, topic):
    """确定性校验/修复：返回引擎可安全渲染、GPT 零坐标的分步内容 dict。"""
    if not isinstance(data, dict):
        data = {}
    title = str(data.get("title") or topic)
    raw_scenes = data.get("scenes") if isinstance(data.get("scenes"), list) else []
    if not raw_scenes:
        raise RuntimeError("GPT 未返回任何 scenes，无法渲染")

    n = len(raw_scenes)
    fixed = []
    counters = {"seed": 100}
    for idx, sc in enumerate(raw_scenes):
        if not isinstance(sc, dict):
            sc = {}
        layout = sc.get("layout")
        if layout not in LAYOUTS:
            if idx == 0:
                layout = "hero"
            elif idx == n - 1:
                layout = "takeaway"
            else:
                layout = ["split", "collage", "chart"][(idx - 1) % 3]

        steps = []
        for st in (sc.get("steps") or []):
            fixed_step = normalize_step(st, layout, counters)
            if fixed_step:
                steps.append(fixed_step)
        # 该幕一步都没保住：塞一个最小合法标题步，保证引擎不渲染空幕
        if not steps:
            steps = [{"kind": "headline", "text": [str(sc.get("focus") or topic)], "narr": ""}]
        fixed.append({"layout": layout, "steps": steps})

    return {"title": title, "scenes": fixed}


def generate_content(topic, config, source_text="", brief=""):
    """两阶段生成 + 确定性校验，返回引擎可直接渲染的分步内容 dict。"""
    outline = design_outline(topic, config, source_text, brief)
    print("分幕规划 %d 幕：%s" % (
        len(outline.get("plan", [])),
        " / ".join(p.get("layout", "?") for p in outline.get("plan", []))))
    content = build_content(topic, outline, config, source_text, brief)
    return normalize(content, topic)


# ===================== 自动修复：定向重出某一幕（数据级，不碰引擎/外壳） =====================
REPAIR_USER = """主题：{topic}

这一幕的布局是 {layout}，但客观门检测到内容残缺，缺失：{missing}。

请只重新生成这一幕的完整结构化内容：严格按 steps 数组组织，每一步一个元素、带 kind 和 narr，
补齐上面缺失的部分；元素 kind 必须是该布局允许的类型，不要输出坐标、HTML、代码，也不要输出其他幕或标题。

只输出一个幕对象 JSON：
{{"layout": "{layout}", "steps": [{{"kind":"元素类型", "narr":"这一步讲解", "...该 kind 字段":"..."}}]}}"""


def repair_scene(topic, layout, missing, config, source_text="", brief=""):
    """让 GPT 针对门报告的缺失，定向重出这一幕；再走 normalize 确定性校验。"""
    user = REPAIR_USER.format(
        topic=topic, layout=layout, missing="、".join(missing))
    ctx = _context_block(source_text, brief)
    if ctx:
        user += "\n\n" + ctx
    msgs = [
        {"role": "system", "content": COLLAGE_SYSTEM},
        {"role": "user", "content": user},
    ]
    msg, finish = _chat(msgs, config, thinking=True, max_tokens=4096, temperature=0.4)
    scene = _parse(msg["content"])
    if isinstance(scene, dict):
        scene["layout"] = layout
    normalized = normalize({"title": topic, "scenes": [scene]}, topic)
    return normalized["scenes"][0]
