# -*- coding: utf-8 -*-
"""自由画布 · 平台版生成器（供点）

照搬 free_v2_gen 的链路形状——大纲 → 逐页生成 → 客观校验 → 失败重试 → 提交，
只换两处：
  1. 提示词从「写 HTML 片段」换成「输出元素坐标指令」；
  2. 画面从 1280×720 的 HTML 换成 1600×900 的平台 native slide。

版式仍然完全由模型决定：想画什么、放哪、多大，全在它的 els 数组里。
这一层不做任何骨架选择，只做结构校验（字段、越界粗查、步数）。
真正的几何门在渲染器 deck-style.js 里（越界/重叠/文字出框/无主卡）。
"""
import json, os, time
import _modes as M
from _modes import TEACH, SCIENCE, MODES
from deepseek_gen import _chat, _parse

ROOT = os.path.dirname(os.path.abspath(__file__))
RENDERER = os.path.join(os.path.expanduser("~"), "AppData", "Local", "Doubao",
                        "User Data", "Default", ".doubao", "agent_mode",
                        "workspace", ".sessions", "PLACEHOLDER")
# 渲染器由调用方传入，避免写死路径
# 渲染器由调用方传入；默认取仓库内 tools/，避免写死某台机器的路径
DEFAULT_RENDERER = os.path.abspath(os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "tools", "deck-style.js"))

# 平台画布与安全区（与 tokens.json 一致）
CANVAS_W, CANVAS_H = 1600, 900
SAFE = {"left": 100, "right": 1500, "top": 27, "bottom": 873}

# 可用零件：模型只能从这里面选
PARTS = {
    "card": "卡片。x,y,w 必填；h 不填就按文字自动撑高（推荐）。tag=胶囊标签，body=正文，title=可选小标题，"
            "color=blue|green|orange|red|yellow|purple|brown，solid=true 表示整卡铺淡色底，fig=插画名（ship/compass/globe/arrow/coin/route/book/crown/balance），pad=内边距",
    "text": "独立文字块。x,y,w,text 必填；size 字号，weight 字重，color 颜色；h 可省（按字数自动撑高）。"
            "text 里用 **两个字** 包住的部分会渲染成荧光笔（黄底红字）。",
    "chip": "胶囊标签。x,y,tag 必填",
    "fig": "单独的插画。name,x,y,w 必填",
    "line": "直线。x,y,to=[x2,y2] 必填，w 线宽",
    "rect": "纯色块/装饰底。x,y,w,h,fill 必填，radius 圆角",
    "round": "圆或椭圆。x,y,w 必填，h 默认等于 w；fill 配色名或十六进制，stroke:false 不描边，sw 线宽",
    "svg": "手绘插画（最重要）。x,y,w 必填，h 可省；viewBox=[宽,高] 是你写路径用的坐标系（默认 [400,400]）；"
           "paths 是路径数组，每条 {d, fill, stroke, sw}。d 用标准 SVG 语法：M 移动 / L 直线 / C 曲线 / "
           "A 或 a 弧线 / Z 闭合。fill 省略=空心只描边，stroke 省略=只填充。想画什么就画什么，不受图元限制。",
}

FREE_BRIEF_NATIVE = """【平台自由画布 · 你在为一个人设计他理解新知识的路径，不是排版，也不是套模板】

先记住你在为谁做：打开它的是一个真实的初学者，他对这个主题还不懂。他的大脑一次只能处理有限的几个信息点。所以你所有决定只有一个标准——他第一次看这一页，能不能不费力地知道先看哪、抓住核心，再一步步深入。

零、画布与坐标系（先记住再动手）：
 · 固定 1600×900 的绝对坐标画布，没有流式布局，**每个元素都必须写下 x / y / w**。
 · 安全区：x 从 100 到 1500，y 从 27 到 873。所有元素必须完整落在里面，越界会被判失败。
 · 没有自动换行高度，卡片高度你说了算：**不给 h 就按字数自动撑高（推荐）**；给了 h 就等于写死，内容会垂直居中，可能上下留白。
 · 卡片高度要自己算准，估算方法：h ≈ 上下内边距 60 +（有图就加 图高 130+16）+（有 tag 就加 44+16）+（有 title 就加 40+8）+ 正文行数 × 36。
   正文每行约放下 (w-60)/25 个字，超出就换行。**你给的 h 小于实际需要时，卡片会被自动撑高，可能压到下面的卡**——所以宁可多留 20px。
 · **整页内容要铺满画布**：主体的底边通常落在 y=760~870 之间。全部内容堆在上半页、下半页空一大片，是最刺眼的失败。
 · 一页之内元素不能重叠。

零之二、版面比例（照着这个比例排，比记任何模板都管用）：
 · 把 900 高当三层用：抬头带 y 27–150，主体带 y 170–830，底边留到 873。
 · 抬头带只放 1–2 行：主标题 48–60 号，总宽不超过 1100；要副题就 26 号灰字，紧贴标题下 12px。抬头带不要塞卡片。
 · 主体带是主角，必须占满 170–830。任何一页的主体高度都别低于 400，否则这页就空了。
 · 左右分区时，主侧 55%–70%、次侧 30%–40%，中间缝 32–40。**不要 50:50**，等分最没性格。
 · 大图卡里，图要占卡片 60% 以上面积。卡很大图很小，等于用一块白布裱了个邮票。
 · 所有缝隙统一在 24–40 之间，不要一处 12 一处 60。
 · 字号只有三档：标题 48–60、卡片小标题 28–32、正文 22–26。不要出现 18 或 70 这种越界的字号。

一、一页只讲一个核心论点：
 · 先问自己这一页要让他理解的那一个点是什么，所有卡片和图形都为它服务。
 · 先给整体、再给细节；新信息接在他已有的经验上。
 · 不要把话写满：能用一个短语、一个标签、一张图表达的，就不要写成完整句子。

一之五、荧光笔（这是这套画风最有辨识度的一招，不要浪费）：
 · 标题里想强调的那几个字，用 ** 包起来，渲染成"黄底 + 红字"，像被人用荧光笔划过。
 · 例子：「四季，并不等于**离太阳远近**」「**三样凑齐**才出得了海」。
 · 只在**大标题**或**一句关键判断**上用，一页最多一处。
 · 卡片正文里不要加，加多了整页变花，重点反而没了。
 · 强调的应该是"这一页最可能被误解或最该记住的那半句"，不是随便挑几个字加亮。

二、版式自由，每页都要不一样（这是硬要求）：
 · 没有固定版式，也没有"页头"这回事。你想要标题就放一两个 text，不想要就不放。
 · 可以自由组合：上下结构、左右非对称（1:2、2:1，不要永远 1:1）、全宽单栏、网格（2×2、三列）、中心聚焦、一张大图配一个小卡、半边插画半边文字、四角环绕等等。
 · **相邻两页的主结构必须明显不同**。同一节课里不要出现两页长得一样。
 · 不要每一页都做同一件事（比如每页都放标题+三张卡+底部一句话），那是模板，不是设计。
 · 想强调一句话，就把那句话做成一张位置特别的卡片，或者一条独立 text，**不要固定在页面底部同一条线上**。

三、可用零件（只输出这些，不要发明新的）：
""" + "\n".join(" · %s：%s" % (k, v) for k, v in PARTS.items()) + """

四、插画：这一页最该被看见的东西，画出来
 · 先判断这页讲的东西是不是"看得见的"：船、地图、地球、香料、金币、人、航路——是，就必须画，不能只用文字卡讲。
 · **画大图用 svg 零件自己写路径**，不要只用固定图元。用 svg 你能画太阳、地球、倾斜地轴、光线、海面、罗盘刻度、地图轮廓、人物——任何形状。
 · 大图要成体量：讲一个具体事物时，给它一块 500×400 以上的地盘，图本身占满这块。缩成 130 的小图标贴在卡片角上，等于没画。
 · 一个 svg 里可以有多条路径（paths），靠 fill / stroke 区分：圆用两个 a 弧线闭合，线条用 M…L…，弧线用 A。
 · 一整门课里**两到三页**有大图就够，其余页就该是纯结构、纯文字卡。大图铺满每一页反而累人。
 · 判断标准是这一页的核心是什么：核心是一个看得见的关系或场景（航线怎么走、地球怎么被照、天平往哪边倾）——画；核心是一句判断、一组并列的条目——不画，用卡片组织。
 · 固定图元（fig）只在需要现成小图标时用：ship / compass / globe / arrow / coin / route / book / crown / balance。
 · 图不是装饰：删掉它如果他不理解变难了，就留；只是把文字换个样子重复，就删。

五、图上的标注必须咬住图
 · 给图里的东西起名（"太阳""地球""好望角"），标签要贴着那个物体：水平方向以物体中心为准（x ≈ 物体中心 − 标签宽度的一半），垂直方向落在物体下沿外 10~16px。
 · 标签字号 22~26，颜色用灰或本体色，不要用大号、不要加粗。
 · 严禁把标注扔在画面顶端或大片空白里——那会让图和字彻底散开，比不标更糟。
 · 一行标签太多、对不准位置时，宁可不标，让图自己说话。

画一个"太阳照地球"，path 长这样（照着写，不要照抄位置）：
{"k":"svg","x":160,"y":250,"w":620,"h":480,"viewBox":[400,310],"paths":[
  {"d":"M15,120 a55,55 0 1,0 110,0 a55,55 0 1,0 -110,0","fill":"#F6D860","stroke":"#2B2622","sw":5},
  {"d":"M70,40 L70,8 M70,200 L70,232 M5,120 L-20,120 M140,120 L165,120","stroke":"#2B2622","sw":5},
  {"d":"M230,150 a70,70 0 1,0 140,0 a70,70 0 1,0 -140,0","fill":"#7FC8E8","stroke":"#2B2622","sw":5},
  {"d":"M262,60 L340,240","stroke":"#2B2622","sw":5}
]}

六、分步（s）：
 · 每个元素带 "s" 表示第几步出现，从 1 开始；第 1 步必须已经有骨架（至少一个主体卡片或一张图），不能开局空白。
 · 按认知增量切：点一次下一步，只让他多理解一个信息点。
 · 同一信息点的几个元素用相同 s。

七、输出格式（严格，只输出一个 JSON 对象，不要解释）：
{"s": 本页总步数, "els": [ {元素}, {元素}, ... ]}

例子（一页，仅供参考结构，不要照抄版式）：
{"s": 3, "els": [
  {"k": "text", "x": 100, "y": 60, "w": 900, "text": "四季，并不等于离太阳远近", "size": 56, "weight": 800, "s": 1},
  {"k": "card", "x": 100, "y": 170, "w": 700, "h": 520, "solid": true, "color": "blue", "s": 1},
  {"k": "fig", "name": "globe", "x": 300, "y": 300, "w": 300, "s": 1},
  {"k": "card", "x": 840, "y": 170, "w": 600, "tag": "每个人都感觉到的", "body": "夏天热、冬天冷，一年一轮。但这只是感觉，没有解释。", "color": "yellow", "s": 2}
]}

八、硬约束：
 · 所有坐标是数字，不要带单位、不要字符串。
 · 元素必须落在安全区内，彼此不重叠。
 · 每页不超过 12 个元素。
 · 一页的文字总量克制：卡片正文一般 15–40 字，最多两行。
 · 内容必须准确，服务本页核心论点，不要为花哨放空洞装饰。"""


def validate_native_page(page):
    """只兜底客观结构错误，不评判版面好坏。返回错误列表。"""
    errs = []
    if not isinstance(page, dict):
        return ["页面不是 JSON 对象"]
    s = page.get("s")
    if not isinstance(s, int) or s < 1:
        errs.append("s 必须是不小于 1 的正整数")
    els = page.get("els")
    if not isinstance(els, list) or not els:
        return errs + ["els 必须是非空数组"]
    if len(els) > 14:
        errs.append("元素过多（%d 个），请合并或减少" % len(els))
    has_card = False
    for i, e in enumerate(els):
        if not isinstance(e, dict):
            errs.append("els[%d] 不是对象" % i)
            continue
        k = e.get("k")
        if k not in PARTS:
            errs.append("els[%d] 零件 \"%s\" 不存在，只能用 %s" % (i, k, "/".join(PARTS)))
            continue
        if k == "card":
            has_card = True
        # 坐标必须齐、必须是数字
        need = ["x", "y"]
        if k in ("card", "text", "fig", "rect", "svg", "round"):
            need.append("w")
        if k == "rect":
            need.append("h")
        if k == "line":
            need.append("to")
        for f in need:
            if f not in e:
                errs.append("els[%d](%s) 缺字段 %s" % (i, k, f))
        for f in ("x", "y", "w", "h"):
            v = e.get(f)
            if v is not None and not isinstance(v, (int, float)):
                errs.append("els[%d](%s) 的 %s 必须是数字" % (i, k, f))
        # 越界粗查（留 4px 容差）
        x, y, w, h = e.get("x"), e.get("y"), e.get("w"), e.get("h")
        if all(isinstance(v, (int, float)) for v in (x, y)):
            if x < SAFE["left"] - 4 or x > SAFE["right"] + 4:
                errs.append("els[%d](%s) x=%s 出了安全区（100~1500）" % (i, k, x))
            if y < SAFE["top"] - 4 or y > SAFE["bottom"] + 4:
                errs.append("els[%d](%s) y=%s 出了安全区（27~873）" % (i, k, y))
            if isinstance(w, (int, float)) and x + w > SAFE["right"] + 4:
                errs.append("els[%d](%s) 右边越界（x+w=%s > 1500）" % (i, k, x + w))
            if isinstance(h, (int, float)) and y + h > SAFE["bottom"] + 4:
                errs.append("els[%d](%s) 底边越界（y+h=%s > 873）" % (i, k, y + h))
        # 步数
        es = e.get("s")
        if not isinstance(es, int) or es < 1:
            errs.append("els[%d](%s) 缺少合法的 s" % (i, k))
        elif isinstance(s, int) and es > s:
            errs.append("els[%d] s=%s 超过本页总步数 %s" % (i, k, es, s))
    if not has_card:
        errs.append("整页没有 card，学生第一眼没有落点")
    if isinstance(s, int) and not any(e.get("s") == s for e in els if isinstance(e, dict)):
        errs.append("没有任何元素使用最大步 s=%d" % s)
    return errs


def new_native_session(outline_doc, config, mode=TEACH):
    if mode not in MODES:
        mode = TEACH
    page_sys = M.TEACH_PAGE_SYSTEM if mode == TEACH else M.SCIENCE_PAGE_SYSTEM
    methodology = M.TEACH_METHODOLOGY if mode == TEACH else M.SCIENCE_METHODOLOGY
    contract = M.TEACH_CONTENT_CONTRACT if mode == TEACH else M.SCIENCE_CONTENT_CONTRACT
    system = (page_sys + "\n\n" + FREE_BRIEF_NATIVE + "\n\n" + methodology + "\n\n" + contract)
    first_user = ("以下是本课件大纲：\n"
                  + json.dumps(outline_doc, ensure_ascii=False)
                  + "\n\n请只输出第 1 页的 JSON：{\"s\": 本页步数, \"els\": [...]}，"
                    "严格遵守平台自由画布规则。第 1 页为整节课定调，版式要立得住。")
    return {
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": first_user},
        ],
        "outline": outline_doc.get("outline", []),
        "total": len(outline_doc.get("outline", [])),
        "cur": 0,
        "pages": [],
        "mode": mode,
    }


def gen_native_page(session, config, feedback=None, context=None, max_attempts=3):
    """逐页生成。返回空内容时不要直接抛——多半是输出超长被截断（finish_reason=length），
    压缩提示后重来通常就过了。并发备多门课时这类偶发失败会拖垮整门课，必须自愈。"""
    base = session["messages"]
    extra = []
    if context:
        extra.append({"role": "user", "content": context})
    if feedback:
        extra.append({"role": "user", "content": feedback})
    msgs = base + extra if extra else base
    last_finish = None
    for attempt in range(max_attempts):
        msg, finish = _chat(msgs, config, thinking=True, max_tokens=16000, temperature=0.75)
        last_finish = finish
        content = msg.get("content") or ""
        if content.strip():
            try:
                return _parse(content), finish, content
            except Exception as e:
                # JSON 语法坏掉不该中断整节课，交回主循环当一次校验失败重试
                return {"_badjson": str(e)[:120]}, finish, content
        if attempt < max_attempts - 1:
            print("  第%d页返回为空（finish_reason=%s），压缩后重试 %d/%d"
                  % (session["cur"] + 1, finish, attempt + 1, max_attempts - 1))
            msgs = msgs + [{
                "role": "user",
                "content": ("上一条没有产出任何内容（finish_reason=%s）。请只输出一个紧凑、完整、合法的 JSON 对象："
                            "元素总数不超过 8 个，每个元素正文不超过 60 字，短句、不解释、不加 markdown。"
                            "内容放不下就砍掉次要元素，不要拉长输出。" % finish)
            }]
            time.sleep(2)
    raise RuntimeError("模型连续 %d 次未返回页面内容（最后 finish_reason=%s）" % (max_attempts, last_finish))


def commit_native_page(session, page, content):
    session["messages"].append({"role": "assistant", "content": content})
    session["cur"] += 1
    session["pages"].append(page)
    nxt = session["cur"] + 1
    if nxt <= session["total"]:
        ol = session["outline"]
        item = ol[nxt - 1] if nxt - 1 < len(ol) else {}
        uc = ("现在设计第 %d 页。本页大纲项：\n" % nxt
              + json.dumps(item, ensure_ascii=False)
              + "\n\n只输出第 %d 页 JSON {s,els}。重要：本页整体版式必须和前面各页明显不同，"
                "不要重复前面用过的结构，也不要每页都套「标题+几张卡」这一种。" % nxt)
        session["messages"].append({"role": "user", "content": uc})


def layout_diversity_context(pages):
    """把已用过的版式特征回灌，逼它换结构。"""
    if not pages:
        return None
    sigs = []
    for p in pages:
        els = p.get("els", [])
        cards = [e for e in els if e.get("k") == "card"]
        figs = [e for e in els if e.get("k") == "fig"]
        ys = sorted(set(int(e["y"]) // 100 for e in cards if isinstance(e.get("y"), (int, float))))
        xs = sorted(set(int(e["x"]) // 100 for e in cards if isinstance(e.get("x"), (int, float))))
        sigs.append("卡%d图%d 行带%s 列带%s" % (len(cards), len(figs), ys, xs))
    return ("【版式多样性】已完成的 %d 页结构分别是：\n%s\n下一页必须换一种主结构，"
            "不要沿用上面任何一种排法。" % (len(pages), "\n".join(sigs)))