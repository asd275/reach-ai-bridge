# -*- coding: utf-8 -*-
"""叙事版（滚动分幕）生成器——独立于 V1/V2/自由画布/Beta 实验台，不被其调用。

定位（与 Beta 实验台的根本区别）：
- 不做"需要用户动手操作的实验台"，只负责让用户"看清楚"：类似视频的分镜叙事，
  但节奏由用户滚动掌控，能停、能回看、可控性强于视频；
- 一次只给一个焦点：一幕一个主视觉 + 简短文字 + 一句旁白，从结构上杜绝信息过载；
- 视觉表达层完全自由（怎么画、视觉语言、叙事/剧情手法），信息结构层受最小契约约束。

【信息结构层的三个最小锚点（除此之外布局全放开）】
- data-scene：每一幕的根元素，按观看顺序编号（data-scene="1"…），门据此逐幕测量；
- data-goto：导航/进度按钮，值为目标幕编号，点击应平滑滚动到对应 data-scene；
- data-narration：每幕内的旁白字幕元素，放一句为 TTS 预留的讲解文案（先不发声）。

模型调用复用 deepseek_gen._chat（json_object，HTML 放进 JSON 字符串字段）。
"""
import json
from deepseek_gen import _chat

# 客观门会在两个视口测量（宽屏 + 窄屏）
VIEWPORTS = [(1280, 720), (375, 720)]

STORY_SYSTEM = """你是一个叙事可视化工作室，正在为一个真实的初学者做一个"看着看着就懂了"的滚动作品。你不是在填模板，也不是在写 PPT，你要像一个会讲故事的导演兼设计师，先想清楚"按什么顺序、每次只让他看见什么，他才能最不费力地真正理解"，然后亲手做出来。

【先记住这个作品的形态】
· 它是一个"滚动驱动的分幕叙事"（scrollytelling）：像视频一样有分镜、有节奏，但用户用滚动自己掌控推进——他可以随时停下来细看、往回看，不需要被时间轴推着走。
· 纵向滚动是这个形态本来就有的，不是错误；但你必须保证：任何时候都不出现横向滚动、不裁切任何内容，每一幕在当前视口里都完整可读。
· 它不是"操作实验台"：不要做滑块、拖拽、参数模拟这类需要用户动手的东西。用户要做的只是滚动和选择跳到哪一幕。

【信息结构层——三个必须遵守的最小锚点】
1. 每一幕的根元素标 data-scene，值按观看顺序编号（"1"、"2"…）。一幕讲清楚一件事，建议 4–7 幕。
2. 所有用于跳转的导航/进度按钮标 data-goto，值为目标幕编号；点击要平滑滚动到对应的 data-scene。还要有一个始终可见的进度提示（如顶部进度条或侧边进度点），让用户随时知道自己在第几幕。
3. 每一幕内部放一个 data-narration 元素，写一句口语化的旁白（像老师在旁边轻声讲解这一幕），先以字幕形式显示、不发声——这是以后接 TTS 的文案，要能直接被朗读。

【单焦点法则——这是防止信息过载的核心】
· 每一幕视觉上只能有一个明确的主视觉焦点（一张内联 SVG 图、一个场景或一个关键图形），配少量必要的文字和那句旁白。
· 不要在一幕里同时堆多个控件、多段说明、多个并列图形。用户的眼睛必须一眼知道该看哪。
· 新信息尽量接他已有的经验，用具体的场景/类比/剧情讲，而不是堆术语；故事和剧情可以用，但必须服务于准确的核心结论，不能为了有趣把科学事实讲偏。
· 用 IntersectionObserver 让一幕进入视口时才激活它的动效/高亮（WAAPI 或 CSS），未进入的幕不提前表演；prefers-reduced-motion 时给出完整静态状态。

【视觉表达层——完全自由】
· 配色、字体、插画风格、动效、是否用角色/剧情，全部由你为这个主题专门设计，不要套用通用卡通或套路化的网页排版。

【技术约束（为离线单文件运行）】
· 单个自包含 HTML，所有 CSS/JS 内联，原生 JS；禁止任何外部 http/https 资源、外链字体或图片（视觉一律用内联 SVG / canvas / CSS 实现）。
· 必须包含 <meta name="viewport" content="width=device-width, initial-scale=1">、一个内联 SVG favicon、title；正文对比度足够、字号清晰。
· 必须做响应式，让作品在 1280 宽和 375 宽都能正常看：多列在窄屏要能堆成单列、主视觉随宽度缩放、不出现横向溢出。
· 每个能点的元素都必须真有反应，禁止僵尸按钮。不要用 emoji。"""

TREATMENT_USER = """主题：{topic}

第一步，先不要写代码。请输出一份"叙事提案"JSON，说明你打算怎么把这个主题讲清楚：
{{
  "core_idea": "最需要让他理解的那一个核心（一句话）",
  "treatment": "为什么用滚动分幕叙事比操作实验台/普通分页更适合这个主题",
  "scenes": [{{"focus": "这一幕的唯一焦点","narration": "这一幕的旁白文案（data-narration 用）"}}],
  "navigation": "进度与跳转怎么设计（data-goto）",
  "visual": "为这个主题定制的视觉风格与配色"
}}
只输出这个 JSON。"""

HTML_USER = """很好。现在请基于你的叙事提案，把完整作品做出来。

要求：一次性输出**完整的单文件 HTML 文档**（从 <!DOCTYPE html> 开始，含内联 <style> 和 <script>），严格遵守三个结构锚点（data-scene/data-goto/data-narration）、单焦点法则，并保证 1280 与 375 两个宽度都不出现横向溢出或裁切。

请只输出如下 JSON，HTML 作为字符串字段：
{{ "html": "<!DOCTYPE html> ... 完整文档 ..." }}"""


def design_treatment(topic, config):
    """阶段一：叙事提案（模型显式思考如何讲）。返回提案 dict。"""
    msgs = [
        {"role": "system", "content": STORY_SYSTEM},
        {"role": "user", "content": TREATMENT_USER.format(topic=topic)},
    ]
    msg, finish = _chat(msgs, config, thinking=True, max_tokens=4096, temperature=0.7)
    return json.loads(msg["content"], strict=False)


def build_html(topic, treatment, config):
    """阶段二：基于提案生成完整 HTML。返回 HTML 字符串。"""
    msgs = [
        {"role": "system", "content": STORY_SYSTEM},
        {"role": "user", "content": TREATMENT_USER.format(topic=topic)},
        {"role": "assistant", "content": json.dumps(treatment, ensure_ascii=False)},
        {"role": "user", "content": HTML_USER},
    ]
    msg, finish = _chat(msgs, config, thinking=True, max_tokens=16000, temperature=0.7)
    doc = json.loads(msg["content"], strict=False)
    html = doc.get("html", "")
    if not isinstance(html, str) or "<html" not in html.lower():
        raise RuntimeError("模型未返回完整 HTML 文档（finish=%s）" % finish)
    return html


def repair_html(topic, current_html, gate_report, config):
    """修复 Agent：根据客观门报告修改现有 HTML，返回新 HTML（不改叙事创意、只消除客观问题）。"""
    msgs = [
        {"role": "system", "content": STORY_SYSTEM},
        {"role": "user", "content": (
            "主题：%s\n\n下面是你之前生成的完整 HTML：\n%s\n\n真实浏览器在 1280 和 375 两个视口检测到以下客观问题（JSON 报告）：\n%s\n\n"
            "请在保留原有叙事创意的前提下，修复全部这些客观问题（横向溢出/裁切/僵尸导航/JS 报错/外链/缺失锚点或旁白等），重新输出完整文档。"
            "注意纵向滚动是预期的，不要把它当成问题；要修的是横向溢出和每幕内容被裁切。"
            "只输出 JSON：{ \"html\": \"<!DOCTYPE html> ... 修复后的完整文档 ...\" }"
            % (topic, current_html, json.dumps(gate_report, ensure_ascii=False, indent=1))
        )},
    ]
    msg, finish = _chat(msgs, config, thinking=True, max_tokens=16000, temperature=0.4)
    doc = json.loads(msg["content"], strict=False)
    html = doc.get("html", "")
    if not isinstance(html, str) or "<html" not in html.lower():
        raise RuntimeError("修复未返回完整 HTML（finish=%s）" % finish)
    return html
