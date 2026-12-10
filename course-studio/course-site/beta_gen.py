# -*- coding: utf-8 -*-
"""Beta 实验室生成器（独立于 V1/V2/自由画布稳定链路，不被其调用）。

与 free_v2_gen 的根本区别：
- 不规定分页/卡片/data-s/分步，不提供固定工具类，允许 <script>/<style> 与任意交互；
- 模型先产出"呈现提案"（显式思考怎么呈现最好），再一次性生成完整单文件 HTML；
- 只写死两条底线：①物理视口约束（为 1280×720 量身打造、不溢出不裁切、自适应）；
  ②以人为本（每个决策服务初学者理解，不炫技、不堆信息）。
模型调用复用 deepseek_gen._chat（json_object，HTML 放进 JSON 字符串字段）。
"""
import json
from deepseek_gen import _chat

# 固定观看/测量视口（与客观门一致）
VIEW_W, VIEW_H = 1280, 720

BETA_SYSTEM = """你是一个独立的交互课件设计工作室，正在为一个真实的初学者设计一门课。你不是在填模板，也不是在写 PPT，你要像一个真正的产品设计师那样，先想清楚"这门课用什么形态呈现，才能让他最不费力地真正理解"，然后亲手把它做出来。

【两条不可违背的底线——除此之外，一切由你决定】

底线一·物理视口（你必须知道"盘子有多大"，并为它量身打造）：
· 你的作品会在一个 1280×720（16:9）的视口里被真实打开和逐像素测量，这是确定的物理边界。
· 所有内容必须完整落在这个视口内：不允许出现横向或纵向滚动条，不允许任何元素超出视口、被裁切、重叠遮挡；也不允许大片无意义留白。
· 你要在内部用响应式/弹性布局（flex/grid、百分比、clamp、容器约束），让内容恰好填满并适配这个视口；先在心里按 1280×720 做尺寸预算，再动手写。
· 你可以自由决定"窗口内部怎么组织、分几屏、用什么导航"，但无论怎么设计，最终都必须在这个视口里正确呈现。

底线二·以人为本（受益者是那个初学者，不是你自己）：
· 他对这个主题还不懂，一次只能处理有限的信息点。你每一个决定——放什么、藏什么、先出现什么、用什么交互——唯一标准是：这能不能帮他理解，而不是显得你很厉害、塞了多少东西、用了多炫的效果。
· 站在他的角度走一遍：他第一眼知道该看哪吗？核心概念清楚吗？交互是真的帮他想明白，还是只是好看？

【在这两条底线之上，你拥有完全自由】
· 呈现形式不限：可以是一屏式可交互模拟、连续滚动、对话/问答、可探索的图或树、时间轴、地图、分镜、游戏化关卡，或任何你认为更合适的形态；不必沿用"分页卡片+点下一步"。
· 视觉风格、配色、字体、插画、动效全部由你决定，鼓励为这个主题专门设计，而不是套用通用卡通。
· 允许并鼓励真实可交互：滑块、拖拽、点击切换、参数模拟、即时反馈都可以，但每个能点的元素都必须真的有反应，禁止"点了没反应"的僵尸按钮。
· 技术约束（为了能离线单文件运行）：必须是单个自包含 HTML，所有 CSS/JS 内联；禁止任何外部 http/https 资源、外链字体或图片（插画用内联 SVG / canvas / CSS 实现）；必须包含 <meta name="viewport" content="width=device-width, initial-scale=1">、一个内联 SVG favicon、标题；正文对比度足够、字号清晰可读。
· 不要用 emoji。"""

TREATMENT_USER = """主题：{topic}

第一步，先不要写代码。请输出一份"呈现提案"JSON，说明你打算怎么把这门课最好地呈现给初学者：
{{
  "core_idea": "这门课最需要让他理解的那一个核心（一句话）",
  "treatment": "你选择的呈现形式（为什么这种形态比普通分页更适合这个主题）",
  "structure": ["按观看顺序列出的主要结构/场景"],
  "interactions": ["会用到的真实交互，以及每个交互如何帮助理解"],
  "visual": "为这个主题定制的视觉风格与配色方向"
}}
只输出这个 JSON。"""

HTML_USER = """很好。现在请基于你的呈现提案，把完整作品做出来。

要求：一次性输出**完整的单文件 HTML 文档**（从 <!DOCTYPE html> 开始，含内联 <style> 和 <script>），严格守住两条底线：在 1280×720 视口内不溢出、不裁切、不滚动、无僵尸按钮，且处处为初学者理解服务。

请只输出如下 JSON，HTML 作为字符串字段：
{{ "html": "<!DOCTYPE html> ... 完整文档 ..." }}"""


def design_treatment(topic, config):
    """阶段一：呈现提案（模型显式思考如何呈现）。返回提案 dict。"""
    msgs = [
        {"role": "system", "content": BETA_SYSTEM},
        {"role": "user", "content": TREATMENT_USER.format(topic=topic)},
    ]
    msg, finish = _chat(msgs, config, thinking=True, max_tokens=4096, temperature=0.7)
    return json.loads(msg["content"], strict=False)


def build_html(topic, treatment, config):
    """阶段二：基于提案生成完整 HTML。返回 HTML 字符串。"""
    msgs = [
        {"role": "system", "content": BETA_SYSTEM},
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
    """修复 Agent：根据客观门报告修改现有 HTML，返回新 HTML（不改变创意、只消除客观问题）。"""
    msgs = [
        {"role": "system", "content": BETA_SYSTEM},
        {"role": "user", "content": (
            "主题：%s\n\n下面是你之前生成的完整 HTML：\n%s\n\n真实浏览器在 1280×720 视口检测到以下客观问题（JSON 报告）：\n%s\n\n"
            "请在保留原有呈现创意的前提下，修复全部这些客观问题（溢出/裁切/僵尸交互/报错/外链等），重新输出完整文档。"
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
