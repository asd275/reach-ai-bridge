# -*- coding: utf-8 -*-
"""V2 自由画布生成器：保留播放器外壳与 data-s 分步引擎，放开每页内部布局。
模型直接写每页 HTML（可用工具类/内联 style/内联 SVG 自由排版），不强制左右两栏。
独立于稳定链路 build_v2/deepseek_gen_v2，用于验证自由模式效果。"""
import json, os
from html.parser import HTMLParser
import deepseek_gen as G
import _modes as M
from _modes import TEACH, SCIENCE, MODES
from deepseek_gen import AccountError, _chat, _parse, plan_outline

ROOT = os.path.dirname(os.path.abspath(__file__))

# 自闭合（void）标签无需 </tag>
VOID_TAGS = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link",
             "meta", "param", "source", "track", "wbr"}
# 骨架/外部级标签：页面内部片段一律禁止，防止未闭合时吞掉后续平级 .page 导致塌缩
FORBIDDEN_TAGS = {"section", "main", "html", "head", "body", "iframe", "frame",
                  "frameset", "object", "script", "style"}


class _FragmentChecker(HTMLParser):
    """校验片段：禁用骨架标签 + 所有标签必须正确闭合。"""
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack, self.errors = [], []

    def handle_starttag(self, tag, attrs):
        if tag in FORBIDDEN_TAGS:
            self.errors.append("禁止使用骨架/外部标签 <%s>，容器请用 <div>/<article>/<header>" % tag)
        if tag not in VOID_TAGS:
            self.stack.append(tag)

    def handle_startendtag(self, tag, attrs):
        if tag in FORBIDDEN_TAGS:
            self.errors.append("禁止使用骨架/外部标签 <%s>" % tag)

    def handle_endtag(self, tag):
        if tag in VOID_TAGS:
            return
        if not self.stack:
            self.errors.append("多余的闭合标签 </%s>" % tag)
            return
        if self.stack[-1] == tag:
            self.stack.pop()
        elif tag in self.stack:   # 错位：中间有标签未闭合
            self.errors.append("标签闭合错位：遇到 </%s> 前 <%s> 未闭合" % (tag, self.stack[-1]))
            while self.stack and self.stack[-1] != tag:
                self.stack.pop()
            self.stack.pop()
        else:
            self.errors.append("找不到对应开标签的 </%s>" % tag)


def check_html_fragment(html):
    """返回片段标签级错误列表（供 validate_free_page 与外部复用）。"""
    c = _FragmentChecker()
    c.feed(html)
    c.close()
    errs = list(c.errors)
    if c.stack:
        errs.append("有标签未闭合：" + "、".join("<%s>" % t for t in c.stack))
    return errs

FREE_BRIEF = """【自由画布设计规则——你在为一个具体的人设计他理解新知识的路径，而不是排版或套模板】

先记住你在为谁做：打开它的是一个真实的初学者，他对这个主题还不懂。他的大脑一次只能处理有限的几个信息点，信息同时涌来会让他迷失、走神、放弃。所以你所有决定的唯一标准是——他第一次看这一页，能不能不费力地知道先看哪、抓住这一页的核心，再一步步深入，而不是被一屏文字淹没。判断一页好不好，用"一个初学者的眼睛"去看，而不是看你塞了多少内容。

零、画布尺寸（确定坐标系，先记住再排版）：
 · 你在一个**固定 1280×720（宽×高，16:9）的设计画布**里排版，所有内联 px 都基于这个确定坐标系。
 · 引擎会把整个 1280×720 画布等比缩放到用户的实际窗口（内部相对关系不变），所以你**完全不用管用户屏幕多大**，只要保证 1280×720 内布局正确，就不会因窗口尺寸而重叠或被裁切。
 · 没有顶部标题栏，内容区 .freecanvas **可用高度约 676px（布局坐标 top≈22 到 bottom≈698）、可用宽约 1224px**。
 · 右上角有一个小页码徽章（约占右上角 84×34），不要把重要内容贴到最右上角，避免被它盖住。
 · 你必须按"元素最多的最终态"做尺寸预算：本页所有分步元素（含 padding、gap）都要落在 freecanvas 的 676px 高、1224px 宽内；任何元素（含绝对定位元素）都不得超出边界（bottom≤676、right≤1224），不要用负偏移、过大坐标或写死高度把内容推到画布外。

一、一页只讲一个核心论点（这是降低阅读负担的关键，不是字数限制）：
 · 先问自己这一页要让他理解的那一个点是什么，所有卡片和图形都为它服务；这个点讲清楚了，新的论点就放到下一页，而不是把多个论点堆在同一页。
 · 先给整体、再给细节：先让他看到全貌（一个结论、一张结构图、一个熟悉的情境），再逐层展开支撑细节，不要一上来就铺满细碎解释。
 · 新信息接到他已有的经验上：用一个日常情境、一个类比或一个他已经懂的概念把抽象内容带出来，再引入术语；类比要让他看得出是在打比方。
 · 不要把话写满：能用一个短语、一个标签、一张图表达的，就不要写成完整句子，把"读大段文字"换成"看结构、看关系"。
 · 保留必要的思考：合适的地方先抛一个问题或让他做个判断，再给答案，而不是把结论直接喂给他——这种"先想一想"是学习的一部分。

关于把抽象变具体——这不是要求你多画图，而是给你一个与主题无关的判断方法：
 · 先记住文字和图的差别：文字是一个词一个词线性读的，图能让多个元素同时被看见。所以要不要可视化，不取决于它属于哪个学科，而取决于这一页要他理解的是"一个能直接记住的点"，还是"多个元素之间怎么组织的关系"。
 · 如果是名称、定义、属性、结论这类单个点，用一个短语或标签讲清楚即可，再配图只是把同一句话重复一遍。
 · 如果要他同时把握多个元素的关系，再问自己：不用图，他是不是得来回读、在脑子里自己把这些元素摆出来？是，就用图让这个关系直接被看见。需要可视化的关系通常是这几类（具体内容随主题判断，这里只给类型，不预设学科）：结构（部分与整体、包含、相邻、位置）、过程（先后步骤、循环、反馈、随时间变化）、对比（多少、强弱、大小、前后差异）、机制（看不见的作用路径、一个如何引起另一个）。
 · 最后用一个自检决定每张图留不留：把这张图删掉，他对这个关系的理解会不会变费力？会就留；图只是把文字换个样子重复，就删。遇到完全看不见的抽象概念，用他生活里熟悉的事物做类比，再画出对应的示意——图要替他完成"在脑子里建模"这件费力的事，而不是替页面增加热闹。

二、版式自由，每页都要不一样：
 · 没有固定版式，你要为每一页设计不同的骨架，让整门课看起来像多种版面，而不是同一个模子换文字。
 · 你可以自由选择并组合（每页都要和别页不一样）：
 · 上下结构（顶部大标题，下方横向并排多块）
 · 左右非对称（一侧窄、一侧宽，比例可以 1:2、2:1，不要永远 1:1）
 · 全宽单栏（一条主线贯穿，或大块结论居中）
 · 网格（2×2、三列等）
 · 自由定位（用 position:absolute 把元素放在画布不同位置，配合内联 SVG）
 · 中心聚焦（一个核心概念居中，周围环绕标签/箭头）
相邻两页的整体骨架必须明显不同。

三、可用的工具类（在自由画布 .freecanvas 内使用，也允许用内联 style 自由发挥）：
 · 容器：.freecanvas（根，已存在，不要重复写）；.fwrap（横向弹性，flex:1）；
   .fcol（纵向弹性，flex:1）；.fcenter（居中）；.fgrow（占满剩余空间）
 · 卡片：.fcard（默认米白），可加 .g 绿/.b 蓝/.o 橙/.v 紫/.y 黄
 · 文字：.fkicker（小标签）、.ftitle（大标题，可用 <em> 高亮关键词）、.ftext（正文）
 · 标签：.ftag（圆角小标签）
 · 比例/对齐/间距用内联 style 控制，例如 style="flex:2"、
   style="gap:12px"、style="align-self:flex-start"、style="position:relative;height:100%"
四、卡通插画：直接写内联 <svg>（viewBox 用 0 0 400 480 竖向，或按版面自选），
用粗黑描边 stroke="#2b2622" stroke-width="3"、圆角、扁平配色，风格统一。
配色只能用：紫#9B7EDE 绿#7CB342 橙#F4A259 蓝#7FC8E8 红#E8604C 黄#F6D860 棕#A9744F 灰#5b6470 米#FFFDF7。
人物画简单的圆头+身体+两点眼睛+微笑，比例协调即可；不要画复杂五官导致错位。

五、分步（data-s，引擎写死必须遵守）：
 · 本页每一个需要"逐步揭示"的元素，加 data-s="步数"（从 1 开始）；第 1 步出现的元素也显式标 data-s="1"。
 · 按认知增量切：每点一次下一步只让他多理解一个信息点，而不是一次跳出一大堆；简单页 2 步，信息多的页相应增加，由内容推进决定，而不是凑固定数字。
 · 第 1 步必须已经有骨架（标题+至少一个主体卡片/图），不能让第一步空着或只剩一个标题。
 · 解释同一个信息点的几个元素用相同 data-s 一起出现。
 · 分步只改变元素显隐、不改变画布尺寸；新元素进入时，已显示元素的位置和尺寸不应被挤动，所以弹性空间要在最终态预算里预留够。

六、硬约束（客观边界，必须遵守）：
 · 只输出页面内部 HTML 片段（根就是 .freecanvas 的内容，不要写 .freecanvas 本身、不要写 <body>）。
 · 禁止 <script>、<style>、外部链接、外部图片/字体；所有样式用内联 style 或上面的工具类。
 · 容器一律用 <div>、<article>、<header>、<span>、<button>；禁止 <section>、<main>、<html>、<body>、<head>、<iframe> 等骨架/外部标签，且每个标签都必须正确闭合（漏写闭合标签会让整课结构塌缩）。
 · 卡片语义标记（不影响任何视觉）：每一个承载一块独立信息的卡片容器都加属性 data-card，包括嵌套在大卡片内部的子卡片（阶梯图、流程图里的每个小卡片都要标），不要只标最外层。data-card 是质量门判断"文字是否绑定在该卡片内"的依据；卡片内部的标题、正文、色块等非卡片子元素不要标；纯背景层、装饰层、插画容器不要标。
 · 信息卡片布局契约（文字与卡片绑定，杜绝被挤出/裁切）：
   - 卡片高度由内容决定：不要给卡片写死 height，用 height:auto（需要保底时只用 min-height，min-height 不会裁切），卡片随文字多少自动撑开。
   - 禁止用 overflow:hidden 裁切文字：引擎已对 .fcard 强制 overflow:visible，你即使写了内联 overflow:hidden 也会被覆盖，文字一旦超出就会显示到卡片外，立刻被质量门判失败。
   - 卡片内文字用正常文档流（padding 内的块级元素）排版，不要用 position:absolute 让文字脱离卡片飘到外面；长词、长句靠换行（overflow-wrap:break-word）和 min-width:0 收在边界内，不要横向撑破。
   - 任何承载文字的子元素都必须完整落在卡片边界内，质量门对卡片内文字越界零容差（仅留几像素字体度量误差）。
   - 文字确实放不下时，正确做法是精简文字、拆成更多卡片或拆到下一页，而不是缩字号、截断或裁切。
   - 不承载文字的背景、装饰、插画层请加 aria-hidden="true"。
 · 定位方式（关键，决定会不会溢出）：承载文字的信息卡片，**默认必须用 flex/grid 正常流排列**（用 .fwrap/.fcol、flex 比例、align、gap 组织），不要写死 top/left 坐标。
 · position:absolute 只允许用于纯背景、装饰、内联 SVG 连线这类不承载文字的层，且必须加 aria-hidden="true"。正常流足以表达上下、左右、网格、中心聚焦等多样版式，不要图省事用绝对定位摆信息卡片。
 · 仅当某个特殊版式正常流确实无法表达时，才允许用 position:absolute 定位信息卡片本身；此时卡片仍要 height:auto、不裁切，并且你必须自己核算：在 freecanvas 坐标系内，卡片的 left/top 加上它自身的宽高，right 不得超过 1224、bottom 不得超过 676，也不得与相邻卡片重叠——写死坐标超出边界是失败的根因，务必避免。
 · 布局上下均衡：内容在画布中垂直居中或均匀分布，不要出现大块无内容留白，禁止把所有块锚在同一侧。
 · 内容必须准确，服务于本页核心论点，不要为花哨放空洞装饰。"""


def validate_free_page(page):
    """只兜底客观结构错误，不评判版面好坏。返回错误列表。"""
    errs = []
    if not isinstance(page, dict):
        return ["页面不是 JSON 对象"]
    s = page.get("s")
    if not isinstance(s, int) or s < 1:
        errs.append("s 必须是不小于 1 的正整数")
    html = page.get("html", "")
    if not isinstance(html, str) or not html.strip():
        errs.append("html 不能为空")
        return errs
    low = html.lower()
    if "http://" in low or "https://" in low:
        errs.append("禁止外部链接")
    if 'data-s="' not in html:
        errs.append("需要分步的元素必须带 data-s")
    if s and html.count('data-s="%d"' % s) == 0:
        errs.append("没有任何元素使用最大步 data-s=%d" % s)
    if "data-card" not in html:
        errs.append("信息卡片（含嵌套子卡片）必须带 data-card 标记（纯语义、不带样式）")
    # 标签级客观门：禁用骨架标签 + 所有标签必须正确闭合（防止未闭合吞掉后续平级页）
    errs.extend(check_html_fragment(html))
    return errs


def new_free_session(outline_doc, config, mode=TEACH):
    if mode not in MODES:
        mode = TEACH
    page_sys = M.TEACH_PAGE_SYSTEM if mode == TEACH else M.SCIENCE_PAGE_SYSTEM
    methodology = M.TEACH_METHODOLOGY if mode == TEACH else M.SCIENCE_METHODOLOGY
    contract = M.TEACH_CONTENT_CONTRACT if mode == TEACH else M.SCIENCE_CONTENT_CONTRACT
    system = (page_sys + "\n\n" + FREE_BRIEF + "\n\n" + methodology + "\n\n" + contract)
    first_user = ("以下是本课件大纲：\n"
                  + json.dumps(outline_doc, ensure_ascii=False)
                  + "\n\n请只输出第 1 页的 JSON：{\"s\": 本页步数, \"html\": 页面内部HTML片段}，"
                    "严格遵守自由画布规则与内容形态约束，第 1 页布局要为整节课定调。")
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


def gen_free_page(session, config, feedback=None, context=None):
    msgs = session["messages"]
    extra = []
    if context:
        extra.append({"role": "user", "content": context})
    if feedback:
        extra.append({"role": "user", "content": feedback})
    if extra:
        msgs = msgs + extra
    msg, finish = _chat(msgs, config, thinking=True, max_tokens=16000,
                        temperature=0.6)   # 自由创作略提高温度
    content = msg["content"]
    if not content or not content.strip():
        raise RuntimeError("模型未返回页面内容（finish_reason=%s）" % finish)
    return _parse(content), finish, content


def commit_free_page(session, page, content):
    session["messages"].append({"role": "assistant", "content": content})
    session["cur"] += 1
    session["pages"].append(page)
    nxt = session["cur"] + 1
    if nxt <= session["total"]:
        ol = session["outline"]
        item = ol[nxt - 1] if nxt - 1 < len(ol) else {}
        uc = ("现在设计第 %d 页。本页大纲项：\n" % nxt
              + json.dumps(item, ensure_ascii=False)
              + "\n\n只输出第 %d 页 JSON {s,html}。重要：本页整体布局必须和前面各页明显不同，"
                "不要重复前面用过的骨架；内容准确落在本页大纲上。" % nxt)
        session["messages"].append({"role": "user", "content": uc})


def layout_diversity_context(pages):
    """提示已生成的页面布局特征，倒逼新页换骨架。"""
    return ("【版式多样性】已完成 %d 页。请确保下一页的主结构（上下/左右/单栏/网格/自由定位/中心聚焦）"
            "与这些页都不同，避免连续两页骨架雷同。" % len(pages))
