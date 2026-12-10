"DeepSeek 分步生成器：澄清 → 大纲 → 逐页会话（OpenAI 兼容接口，urllib）"
import json, os, re, time, urllib.request, urllib.error
import _modes as M
from _modes import TEACH, SCIENCE, MODES, keyword_guess

ROOT = os.path.dirname(os.path.abspath(__file__))


class AccountError(RuntimeError):
    """不可恢复的账户/鉴权错误（401 鉴权失败、402 余额不足、403 禁止访问）。

    这类错误重试不会成功，调用方应立即终止并提示用户处理，而不是闭环重试。
    """
    def __init__(self, code, detail):
        super().__init__("DeepSeek 账户/鉴权错误 %d：%s" % (code, detail[:300]))
        self.code = code
        self.detail = detail

# 方法论已按模式拆分到 _modes；保留 METHODOLOGY 别名供 V1 稳定链路与旧 import 使用
METHODOLOGY = M.TEACH_METHODOLOGY

SCHEMA_RULES = """【单页输出 JSON 的完整结构】
字段：k、t、sub、tip、s、body、dia、vo、marks
- k：左上角小标（英文大写短语）
- t：页标题，一句结论式的话
- sub：副标题，一到两句讲清这页解决什么
- tip：底部字幕条，一句话总结，不要复述 sub
- s：正整数，本页画面步数，按本页内容复杂度决定：简单页 1-2 步、内容多的页 5 步甚至更多；禁止不看内容、所有页都用同一个步数
- body：页面 HTML，按这页内容从下面组件库里选最合适的组件。所有组件都自带样式、动效和手机自适应，直接套用骨架即可；禁止自己写 <style>、<script>、内联事件或外部链接。
- marks：可选，本页"重点圈画"标记数组，规则见下方【重点圈画 marks 规则】；没有重点就省略或给空数组。

【先决策：什么内容用什么组件】
· 并列概念对照、正误/规则对比 → compare、ctable、matrix
· 有先后顺序、推导过程、演化阶段 → steps、timeline、vline、nodeflow
· 占比、数量、统计、掌握度 → donut、bars、ladder
· 分类、包含、交集关系 → venn、tree、mind
· 一个术语的严谨定义 → define、blockquote
· 同页信息量大、需要收纳 → tabs、accordion
· 逐词分析句子结构 → dia（可选，不是每页都要）
· 纯文字讲解 → prose、notice、nrow、bubble

【布局骨架】
· split 左右：<div class="split"><div class="dia-slot"></div><div class="side">…</div></div>
· stack 上下：<div class="stack">…</div>
· focus 聚焦：<div class="focus">…</div>
· gridlay 卡片网格：<div class="gridlay">…</div>
· cols 多列：<div class="cols two|three|four">…</div>
· compare 双栏：<div class="compare"><div class="col">…</div><div class="col">…</div></div>

【可视化组件骨架（直接复制、替换文字即可）】
· 表格：<table class="ctable"><thead><tr><th>项</th></tr></thead><tbody><tr><td>..</td></tr></tbody></table>
· 条形图：<div class="bars"><div class="barcol"><div class="bar-fill" style="height:80%"></div><span class="blab">时态</span></div><div class="barcol"><div class="bar-fill alt" style="height:55%"></div><span class="blab">冠词</span></div></div>
· 环形图：<div class="donut" style="background:conic-gradient(#6D4AE0 0 78%,#ECECF1 78% 100%)"><div class="hole"><b>78%</b><span>已掌握</span></div></div>
· 阶梯图：<div class="ladder"><div class="step-l" style="height:30%">单词</div><div class="step-l" style="height:66%">从句</div><div class="step-l" style="height:100%">篇章</div></div>
· 矩阵（列数用 style="--mc:N" 声明，N=行标签列+数据列总数；首行首格放空 mhead 占位，每行第一个是 mrowh 行标签；cell 总数必须正好等于 N×行数）：<div class="matrix-wrap"><div class="matrix" style="--mc:3"><div class="mcell mhead"></div><div class="mcell mhead">缺主语</div><div class="mcell mhead">缺宾语</div><div class="mcell mrowh">指人</div><div class="mcell">who/that</div><div class="mcell">who/whom/that</div><div class="mcell mrowh">指物</div><div class="mcell">which/that</div><div class="mcell">which/that</div></div></div>
· 词形三形：<div class="conj-grid"><div class="vform"><div class="vf-lab">原形</div><div class="vf-word">go</div></div><div class="vform mid"><div class="vf-lab">过去式</div><div class="vf-word">went</div></div><div class="vform"><div class="vf-lab">过去分词</div><div class="vf-word">gone</div></div></div>
· 韦恩图：<div class="venn"><div class="vc a"></div><div class="vc b"></div><span class="vlab" style="left:18px;top:70px">many</span><span class="vlab" style="left:50%;top:70px;transform:translateX(-50%)">some</span></div>
· 节点流：<div class="nodeflow"><span class="nd main">谓语</span><span class="arr">→</span><span class="nd">连词</span><span class="arr">→</span><span class="nd">从句</span></div>
· 思维导图：<div class="mind"><div class="mcenter">非谓语</div><div class="mbranches"><div class="mbr"><span>→</span><span class="mnode">doing</span></div><div class="mbr"><span>→</span><span class="mnode">done</span></div></div></div>
· 时间轴（第1个 tl-item 是锚点不标 data-s，后续 tl-item 必须各自标 data-s，不能第一步全显示）：<div class="timeline"><div class="tl-item"><div class="dot"></div><div class="when">Now</div><div class="what">现在进行时</div></div><div class="tl-item" data-s="2"><div class="dot"></div><div class="when">Future</div><div class="what">将来时</div></div></div>
· 纵向事件轴：<div class="vline"><div class="vi"><h4>先发生</h4><p>过去完成</p></div><div class="vi"><h4>后发生</h4><p>一般过去</p></div></div>
· 成分树：<div class="tree"><div class="tree-node root"><span class="tn-label">主句</span><div class="tree-children"><div class="tree-node"><span class="tn-label">宾语从句</span></div></div></div></div>
· 解题流程：<div class="steps"><div class="step"><h4>数谓语</h4><p>圈出有时态的动词</p></div><div class="step"><h4>判关系</h4><p>看两条句子的逻辑</p></div></div>
· 算式：<div class="formula"><div class="eq">谓语数 <span class="hlmark">− 1</span> = 连词数</div><div class="note">两个谓语之间必须有接缝</div></div>
· 定义：<div class="define"><b><span class="term">Predicate 谓语</span></b><p>带时态、说明主语做什么的动词。</p></div>
· 标签页：<div class="tabs"><div class="tab-head"><button class="tabbt on" data-tab="0">doing</button><button class="tabbt" data-tab="1">done</button></div><div class="tab-body">表主动进行</div></div>
· 折叠：<div class="accordion"><div class="acc"><div class="acc-head">何时用？<span class="ar">+</span></div><div class="acc-body">影响延续到现在</div></div></div>

【文字与容器】
· 纯文字 <div class="prose">..</div>；引用 <div class="blockquote">..</div>；气泡 <div class="bubble">..</div>
· 通知 <div class="notice info|success|warn|danger"><span class="ni">..</span><span>..</span></div>
· 判断链 <div class="nrow"><span class="dot v"></span><span class="txt">..</span></div>
· 高亮 <span class="hlmark">..</span>；按键 <span class="keycap">..</span>
· 卡片 <div class="card dark|grad|topbar|leftbar|hoverlift|metric">..</div>

【分步揭示规则（核心，决定 data-s 怎么标）】
分步不是按元素个数切，而是按“认知增量”切：每点一次下一步，学生只多理解一个新的点。标 data-s 前先问：这一步要让学生多明白哪件事？
1. 第 1 步 = 锚点：放让学生知道“在分析什么”的完整句子 / 完整图 / 场景（这些不标 data-s，默认可见）。第一步禁止把整页内容一次性铺开。
   · 锚点不能只是孤零零一行 prose：本页的主体可视化组件（vline、compare、ctable、matrix、卡片组、nodeflow 等）的“框架 + 第一项”必须在第一步就出现，让版面有骨架、不出现大片垂直空白；后续步只往框架里追加内部条目，而不是把整个组件留到第 2 步才整个冒出来。
   · 具体：vline 第一步显示第一个 vi、后续步再加第二个 vi；compare 第一步先出一个对比列、后续步再加另一列；ctable/matrix 第一步给表头和第一行、后续逐行；卡片组第一步出首张卡；nodeflow 第一步出起点节点；timeline 第一步出第一个 tl-item、后续每个 tl-item 各标一个 data-s 逐步揭示。
   · 只有当整页就是纯文字讲解、且文字足够成段（不是一两句）时，第一步才允许只放 prose。
2. 组件内部“后续出现的条目”按理解的因果顺序加 data-s，每步揭示一个新信息点；解释同一个点的文字、标签、词卡，用相同的 data-s 在同一步一起出现。注意：加 data-s 的是组件内部后续才出现的条目，不是整个组件外壳。
3. 元素数 ≠ 步数：
   · 复杂组件内部要拆开走——决策树从根节点起每步展开一个分支（给内部 tree-node 标 data-s）；steps / nodeflow 每步推进一格；ctable / matrix 先给表头框架、再逐行、最后给结论。
   · 共同表达同一点的几个元素合并在同一 步，不要一个元素硬拆一步。
4. 简单页不要拆碎：“给例句 → 得规则”这类 2 步就够；禁止为凑步数把每个单元格、每个并列项都各占一步。
5. 不标 data-s 的元素第一步就显示；所有 data-s 步号必须落在 1..s 内。
· 决策树逐步展开示例（第 1 步只见根，第 2 步出“指人”，第 3 步出“指物”）：
<div class="tree"><div class="tree-node root"><span class="tn-label">看先行词</span><div class="tree-children">
<div class="tree-node" data-s="2"><span class="tn-label">指人 → who/that</span></div>
<div class="tree-node" data-s="3"><span class="tn-label">指物 → which/that</span></div>
</div></div></div>
· 节点流逐步推进示例（每步推进一格）：
<div class="nodeflow"><span class="nd main">谓语</span><span class="arr" data-s="2">→</span><span class="nd" data-s="2">连词</span><span class="arr" data-s="3">→</span><span class="nd" data-s="3">从句</span></div>
· 时间轴逐步揭示示例（第1步只见第一个 tl-item，第2步出第二个，第3步出第三个）：
<div class="timeline"><div class="tl-item"><div class="dot"></div><div class="when">过去</div><div class="what">动作起步</div></div><div class="tl-item" data-s="2"><div class="dot"></div><div class="when">期间</div><div class="what">一直没停</div></div><div class="tl-item" data-s="3"><div class="dot"></div><div class="when">现在</div><div class="what">仍在继续</div></div></div>

【重点圈画 marks 规则（决定 marks 怎么写）】
作用：老师读到重点时，画面上像真人老师拿笔一样给这个重点加荧光笔高亮或手绘圈/下划线；不是每步都标，只在真正的重点处稀疏出现，整页通常 0-3 个。标记随朗读推进，同一时刻只显示当前重点，到下一个重点自动取消前一个（持久的 hlmark、strike 划掉等不受影响）。
1. 每个标记是一个对象：{"si","text","kind","cue?","scope?","occ?"}
   · si：本页第几步，必须是"老师在这一步念到这个词"的那一步（1..s 正整数）。关键：第 1 步锚点（不标 data-s、一开始就完整显示的句子/图）里出现的词，老师在第 1 步就会念，必须标 si=1，不能标到后面步骤；只有标了 data-s="N"、第 N 步才出现的元素里的词，才标 si=N。同一步有多个重点就给多个对象、text 各不相同。
   · text：画面里真实存在的那个重点词，必须能在 body 或 dia 里逐字找到。英文优先按单个单词标（如 "she"、"lost"、"have"），中文按词组（如 "引导词"）；不要把 "have lost" 这种多词短语整体当一个标记，也不要给含 "/"、缩写（can't、've）的文本做 cue——画面是缩写时用 cue 写还原后的完整词。
   · kind：三种——"hl" 荧光笔暖色底高亮；"circle" 手绘椭圆圈；"under" 手绘下划线。需要强调的关键结论用 hl，需要圈出的词用 circle，需要着重划线的用 under。
   · cue：可选，仅当老师讲稿里念的词和画面 text 不完全一样时才写（如 text 是带括号的 "(that)"、cue 写 "that"）；一般情况省略，默认用 text 在音频里定位。
   · scope：可选，当同一个词在画面里出现多次、只想标某个区域时，给该区域的 CSS 选择器（如 ".ctable"、".card"）。
   · occ：可选，配合 scope 或重复词，指定标第几个匹配（正整数，从 1 开始）。
2. 稀疏原则：只标"不标就会错过"的核心重点（关键引导词、决定成分位置的词、易错点），过渡、铺垫、一看就懂的内容不标；禁止把每一步、每个词都写进 marks。
3. 标完自检：每个 text 都在本页 HTML/dia 里真实存在；si 都在 1..s 内且与该词实际出现/被念到的步骤一致（锚点词=1）；同一 si 内不要给 text 完全相同的重复标记。

【句子解剖 dia（可选）】
需要逐词分析时才用：{"cap","rows":[{"top","ground","toks":[...]}]}
rows 的 top 直接写这一行的名称（如“从句”“主句”），渲染器按自然流纵向排列、绝不重叠；不需要给任何 CSS 位置。
token：{"t","r","s","lab","labat","down","strike","off","swap","anim"}
r：subj 主 / pred 谓 / obj 宾 / conn 连 / plain 普通 / ghost 空格 / bad 错 / good 对
形态可加 ot-outline/ot-solid/ot-underline/ot-mark/ot-pill/ot-square；词性角标用 .pos
结构标注用 frame/link/brace/arrowhead/lvline；anim 选 mv-up/left/right/pop/flip
down/strike/off/swap 等特技按步触发；dia-slot 留空由渲染器填。

【多样性硬约束（必须满足）】
1. 整份课件必须使用至少 4 种不同的数据可视化/结构组件（从 ctable/bars/donut/ladder/matrix/conj-grid/venn/nodeflow/mind/timeline/vline/tree/steps/formula/tabs/accordion 中选），禁止全部页面只用 card/prose/notice
2. 相邻两页避免使用完全相同的组件组合与布局
3. 但不为变化而变化，每个组件都要承载真实信息，不写无作用装饰

【密度规则（必须满足）】
1. 每个卡片必须内容充实，禁止一个大卡片只放一两句；只有一句话的内容并入 prose 或用紧凑 notice/bubble，不要单独占大卡片
2. 卡片数量匹配内容，少量内容用少卡片，不为填满网格拆碎；宁可少而饱满，不要多而空

【其他硬约束（安全与清楚度底线）】
1. vo 长度必须等于 s；data-s 步号必须落在 1..s 内（只有第 1 步的锚点不标，其余按上面的分步揭示规则标注）
2. body 标签严格平衡，禁止 <script>、内联事件（on*=）、javascript:、外部链接（http/https、外部 src）
3. dia 里所有步号（s/labat/swap.at/down/strike/off）不能超过 s
4. 旁白每段不超过 45 字
5. 例句和练习题按内容需要安排，不要求每页都有；需要练习时答案用 swap 原位填出"""

VOICE_RULES = """【旁白 vo 写法】
- 每段 30-55 字，一段只讲一件事，且指到画面上正在动的那个元素
- 讲判定过程，先问“这个位置缺什么”，再定形式，不要直接报答案
- 禁止使用“固定搭配”“固定句型”这类说法，一律用“一个谓语管一个句子”“位置决定成分”的口径
- 不念标题、不念小标，直接开讲"""

INTAKE_RULES = """【任务】判断用户给出的英语语法主题，信息是否足够直接生成一份高质量分步课件。
若主题里已能看出受众、水平、学习目标，则 need_clarification=false，questions 留空。
若信息不足，最多提 3 个问题，每个问题给 3-4 个可点选选项；问题必须紧扣这个具体语法点（例如讲冠词就问“是 a/an 分不清还是 the 用法模糊”），不要问“你想学什么”这类废话。
可澄清的维度：① 受众（初中/高中/成人）② 当前水平（刚接触/常错/想拔高）③ 最卡在哪（概念/做题/写作）④ 讲到什么程度（核心/系统/考试）。
【只输出 JSON，不要 markdown】
{"need_clarification": true 或 false, "questions":[{"q":"问题","options":["选项","选项","选项"]}]}"""

# 大纲规则已按模式拆分到 _modes；保留 OUTLINE_RULES 别名供旧调用使用（教学模式）
OUTLINE_RULES = M.TEACH_OUTLINE_RULES


def _parse(text):
    t = text.strip()
    t = re.sub(r"^```(?:json)?\s*|\s*```$", "", t, flags=re.M).strip()
    a, b = t.find("{"), t.rfind("}")
    if a >= 0 and b > a:
        t = t[a:b + 1]
    # strict=False：容忍模型在 JSON 字符串里输出未转义的字面控制字符（如 HTML 片段内的裸换行）。
    # 这类字符在 HTML 中只作空白，无害；严格模式会抛 Invalid control character（DeepSeek 修复轮实测触发）。
    return json.loads(t, strict=False)


def _chat(messages, config, thinking=False, max_tokens=8192, temperature=0.4, net_retries=3):
    """底层调用：返回 (message dict, finish_reason)。thinking 控制思考模式开关。"""
    url = config["base_url"].rstrip("/") + "/chat/completions"
    payload = {
        "model": config["model"],
        "messages": messages,
        "temperature": temperature,
        "max_tokens": max_tokens,
        "response_format": {"type": "json_object"},
        "thinking": {"type": "enabled" if thinking else "disabled"},
    }
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url, data=data,
        headers={"Authorization": "Bearer " + config["api_key"], "Content-Type": "application/json"},
        method="POST",
    )
    # 显式绕过系统代理直连，避免本地代理偶发挂起导致任务长时间停在 queued
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    wait_budget = 0.0
    for attempt in range(net_retries + 1):
        try:
            with opener.open(req, timeout=240) as resp:
                body = json.loads(resp.read().decode("utf-8"))
            break
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")
            if e.code in (401, 402, 403):
                raise AccountError(e.code, detail)  # 欠费/鉴权类，立即终止不重试
            # 429 限流、5xx 服务端抖动：并发跑多门课时最容易撞上，退避重试而不是整门课崩掉
            if e.code in (429, 500, 502, 503, 504) and attempt < net_retries:
                wait = min(30.0, 3.0 * (2 ** attempt))
                ra = (e.headers.get("Retry-After") if e.headers else None) or ""
                if ra.strip().isdigit():
                    wait = min(60.0, float(ra.strip()))
                wait_budget += wait
                print("  [重试] HTTP %d，%.1fs 后再试（第 %d/%d 次，累计等 %.0fs）"
                      % (e.code, wait, attempt + 1, net_retries, wait_budget))
                time.sleep(wait)
                continue
            raise RuntimeError("DeepSeek 返回 %d：%s" % (e.code, detail[:500]))
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            if attempt < net_retries:
                wait = min(20.0, 3.0 * (2 ** attempt))
                wait_budget += wait
                print("  [重试] 网络异常 %s，%.1fs 后再试（第 %d/%d 次）"
                      % (type(e).__name__, wait, attempt + 1, net_retries))
                time.sleep(wait)
                continue
            raise
    choice = body["choices"][0]
    return choice["message"], choice.get("finish_reason")


# ===== 阶段 1：澄清问答 =====
def _chat_json(messages, config, thinking, max_tokens, temperature, retries=3):
    """调用模型并解析 JSON；模型偶发返回非法 JSON（缺逗号/截断/多余符号）时，
    把解析错误反馈给模型闭环重试，而不是让 JSONDecodeError 直接中断整个流程。"""
    fb = None
    last_err = None
    for _ in range(retries):
        msgs = messages + [{"role": "user", "content": fb}] if fb else messages
        msg, _finish = _chat(msgs, config, thinking=thinking,
                             max_tokens=max_tokens, temperature=temperature)
        try:
            return _parse(msg["content"])
        except Exception as e:
            last_err = repr(e)
            fb = ("上一次返回的不是合法 JSON（解析错误：%s）。请只输出一个严格合法、完整的 JSON 对象，"
                  "不要 markdown 代码块或任何解释。" % last_err)
    raise RuntimeError("连续 %d 次返回非法 JSON：%s" % (retries, last_err))


def plan_intake(topic, config):
    messages = [
        {"role": "system", "content": "你是英语课件需求分析助手，只输出 JSON。"},
        {"role": "user", "content": INTAKE_RULES + "\n\n用户主题：" + topic + "\n\n请按格式输出。"},
    ]
    data = _chat_json(messages, config, thinking=False, max_tokens=2048, temperature=0.2)
    data.setdefault("need_clarification", False)
    data.setdefault("questions", [])
    return data


# ===== 阶段 2：大纲 =====
def detect_mode(topic, config):
    """自动识别主题该用教学还是科普。LLM 不可用时回退本地关键词，再失败默认科普。
    科普是学科无关的通用形态，且用户痛点是非英语主题被误当语法，故兜底取 science。"""
    try:
        messages = [
            {"role": "system", "content": "你是内容分类助手，只输出 JSON。"},
            {"role": "user", "content": M.DETECT_PROMPT + topic},
        ]
        data = _chat_json(messages, config, thinking=False, max_tokens=1024, temperature=0.1)
        mode = str(data.get("mode", "")).strip().lower()
        if mode in MODES:
            return mode
    except Exception as e:
        print("  模式自动识别失败，回退关键词判断：%s" % repr(e)[:160])
    return keyword_guess(topic)


def plan_outline(topic, config, intake_answers=None, method="", feedback=None, mode=TEACH):
    if mode not in MODES:
        mode = TEACH
    rules = M.TEACH_OUTLINE_RULES if mode == TEACH else M.SCIENCE_OUTLINE_RULES
    sys_role = M.TEACH_OUTLINE_SYSTEM if mode == TEACH else M.SCIENCE_OUTLINE_SYSTEM
    user = rules
    if intake_answers:
        user += "\n\n【用户对澄清问题的回答，作为需求依据】\n" + json.dumps(intake_answers, ensure_ascii=False)
    if method and method.strip():
        user += "\n\n【用户额外提供的方法论补充，也要遵守】\n" + method.strip()
    if feedback:
        user += ("\n\n【上一版大纲未通过校验，请修正后重新输出，不要重复同样问题】\n" + feedback)
    user += "\n\n主题：" + topic + "\n\n只输出大纲 JSON。"
    messages = [
        {"role": "system", "content": sys_role},
        {"role": "user", "content": user},
    ]
    return _chat_json(messages, config, thinking=False, max_tokens=8000, temperature=0.4)


# ===== 阶段 3：逐页会话（开思考） =====
# 可视化/结构组件清单（与 validate_course.VIZ 保持一致，改动需同步）
VIZ_KINDS = ["ctable", "bars", "donut", "ladder", "matrix", "conj-grid", "venn", "nodeflow",
             "mind", "timeline", "vline", "tree", "steps", "formula", "tabs", "accordion"]


def used_viz_kinds(pages):
    """返回已生成页面里实际出现过的可视化/结构组件类名。"""
    allcls = set()
    for p in pages:
        for c in re.findall(r'class="([^"]+)"', p.get("body", "")):
            allcls.update(c.split())
    return sorted(v for v in VIZ_KINDS if v in allcls)


def diversity_context(pages):
    """生成"整份组件多样性进度"提示，让模型在过程中（而非事后）满足全局至少 4 种的硬约束。"""
    used = used_viz_kinds(pages)
    return ("【整份多样性进度（硬约束，必须满足）】前面页面已用到的可视化/结构组件：%s（共 %d 种）。"
            "整份课件至少要用 4 种不同组件，可选：%s。"
            "若当前不足 4 种，请在本页或后续合适内容处主动选用尚未使用的组件来承载真实信息，"
            "不要全程只用卡片/段落；但每个组件都要承载真实信息，不为凑数硬加。"
            % ("、".join(used) if used else "无", len(used), "、".join(VIZ_KINDS)))


def new_page_session(outline_doc, config):
    system = ("你是资深英语语法教研，按用户已确认的大纲逐页生成课件，只输出 JSON。\n\n"
              + METHODOLOGY + "\n\n" + SCHEMA_RULES + "\n\n" + VOICE_RULES)
    first_user = ("以下是用户已确认的大纲：\n" + json.dumps(outline_doc, ensure_ascii=False)
                  + "\n\n请只输出第 1 页的完整 JSON 对象（字段 k/t/sub/tip/s/body/dia/vo），严格符合上面的结构与硬约束。")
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


def gen_page(session, config, feedback=None, context=None):
    """只生成当前页候选并返回 (page, finish, content)，不修改 session。
    校验失败时可安全重试：会话状态未被推进，不会错位或产生重复页。
    feedback：上一次校验/解析的错误说明，作为临时 user 消息追加（不写回 session），
    让模型知道错在哪、闭环修正，而不是拿相同上下文盲目重发。
    context：整份层面的进度提示（如组件多样性），每次生成都带上，不写回 session。"""
    msgs = session["messages"]
    extra = []
    if context:
        extra.append({"role": "user", "content": context})
    if feedback:
        extra.append({"role": "user", "content": feedback})
    if extra:
        msgs = msgs + extra
    msg, finish = _chat(msgs, config, thinking=True, max_tokens=16000, temperature=0.4)
    content = msg["content"]
    if not content or not content.strip():
        raise RuntimeError("模型未返回页面内容（finish_reason=%s，reasoning 可能占满预算）" % finish)
    page = _parse(content)
    return page, finish, content


def commit_page(session, page, content):
    """单页校验通过后才调用：把该页写入会话并推进到下一页。"""
    session["messages"].append({"role": "assistant", "content": content})
    session["cur"] += 1
    session["pages"].append(page)
    nxt = session["cur"] + 1
    if nxt <= session["total"]:
        ol = session.get("outline", [])
        item = ol[nxt - 1] if nxt - 1 < len(ol) else {}
        uc = ("现在生成第 %d 页。本页大纲项如下，画面必须严格围绕它、对应它的目标/例句/要点：\n"
              % nxt + json.dumps(item, ensure_ascii=False)
              + ("\n\n只输出第 %d 页的完整 JSON 对象，术语、口径与前面保持一致；但内容、例句、讲解角度必须"
                 "落在本页大纲上，禁止复制或照搬前面任何一页，也不要与其他页重复。" % nxt))
        session["messages"].append({"role": "user", "content": uc})
