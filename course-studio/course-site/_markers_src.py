# -*- coding: utf-8 -*-
"""金标准 c43ff9 的重点标记定义（手工，按讲课顺序）。

每条：
  key   所属步骤（pXX_s）
  cue   讲稿里的触发词（顺序游标对齐，找该 step 内上一标记之后的第一个匹配）
  text  画面目标文本（在当前页按文本定位最小元素）
  scope 可选，缩小画面定位范围（CSS 选择器）
  occ   可选，画面里第几个匹配（默认 1）
  kind  hl=荧光笔高亮 / circle=手绘圈 / under=手绘下划线
  color 可选，覆盖默认颜色
说明：纯过渡/开场步骤不设标记（稀疏）。
"""

MARKS = [
  # ===== P1 Lead-in =====
  dict(key="p01_2", cue="think", text="think", scope=".dia", kind="hl"),
  dict(key="p01_2", cue="he",    text="(that) he is right", scope=".dia", kind="circle"),
  dict(key="p01_3", cue="that",  text="(that)", scope=".dia", kind="circle"),
  dict(key="p01_3", cue="he",    text="he", scope=".dia", kind="hl"),
  dict(key="p01_3", cue="is",    text="is", scope=".dia", kind="under"),

  # ===== P2 Three Guides（表格，目标用 .hlmark 关键词）=====
  dict(key="p02_2", cue="that",  text="that",  scope=".ctable", kind="circle"),
  dict(key="p02_3", cue="if",    text="if",    scope=".ctable", kind="hl"),
  dict(key="p02_4", cue="where", text="where", scope=".ctable", kind="under"),
  dict(key="p02_5", cue="where", text="三类引导词后面，从句都回到陈述语序：主语在前，谓语在后", scope=".nrow", kind="hl"),

  # ===== P3 That Clause =====
  dict(key="p03_1", cue="told", text="told", scope=".dia", kind="hl"),
  dict(key="p03_1", cue="she",  text="(that) she would come", scope=".dia", kind="circle"),
  dict(key="p03_2", cue="she",  text="she", scope=".dia", kind="hl"),
  dict(key="p03_2", cue="would", text="would come", scope=".dia", kind="under"),
  dict(key="p03_2", cue="that", text="(that)", scope=".dia", kind="circle"),
  dict(key="p03_3", cue="that", text="从句主语前插进插入语时，that 一般不省：He said that, in his opinion, the plan would work.", scope=".notice", kind="hl"),

  # ===== P4 That Practice（表格逐行 + DIA）=====
  dict(key="p04_2", cue="it",  text="I think (that) it will rain.", scope=".ctable", kind="hl"),
  dict(key="p04_3", cue="he",  text="He said (that) he was tired.", scope=".ctable", kind="hl"),
  dict(key="p04_4", cue="she", text="We know (that) she studies hard.", scope=".ctable", kind="hl"),
  dict(key="p04_5", cue="that", text="(that) you can join us", scope=".dia", kind="circle"),

  # ===== P5 If / Whether =====
  dict(key="p05_1", cue="if", text="if / whether 意为“是否”，本身不作主语或宾语", scope=".nrow", kind="hl"),
  dict(key="p05_2", cue="are", text="if", scope=".dia", kind="circle"),
  dict(key="p05_2", cue="you", text="you", scope=".dia", occ=2, kind="hl"),
  dict(key="p05_2", cue="are", text="are", scope=".dia", occ=2, kind="under"),
  dict(key="p05_3", cue="if", text="误：I wonder if are you free. —— 把疑问语序直接搬进了从句", scope=".notice", kind="hl"),

  # ===== P6 Whether Only（表格四行，形式交替）=====
  dict(key="p06_2", cue="whether", text="whether", scope=".ctable", kind="circle"),
  dict(key="p06_3", cue="whether", text="whether", scope=".ctable", occ=2, kind="hl"),
  dict(key="p06_4", cue="whether", text="Whether", scope=".ctable", occ=3, kind="under"),
  dict(key="p06_5", cue="whether", text="whether", scope=".ctable", occ=4, kind="circle"),

  # ===== P7 Whether Practice（四张卡片）=====
  dict(key="p07_2", cue="whether", text="whether", scope=".card", kind="hl"),
  dict(key="p07_2", cue="whether", text="whether", scope=".card", occ=2, kind="hl"),
  dict(key="p07_3", cue="if",      text="if / whether", scope=".card", kind="hl"),
  dict(key="p07_3", cue="whether", text="Whether", scope=".card", occ=3, kind="circle"),

  # ===== P8 Word Order =====
  dict(key="p08_1", cue="从句", text="引导词 + 主语 + 谓语", scope=".formula", kind="hl"),
  dict(key="p08_2", cue="is",   text="is", scope=".dia", kind="circle", color="#C93B2C"),
  dict(key="p08_2", cue="he", cue_occ=4, text="he", scope=".dia", occ=2, kind="hl"),
  dict(key="p08_2", cue="is", cue_occ=4, text="is", scope=".dia", occ=2, kind="under"),
  dict(key="p08_3", cue="who",  text="who broke the window", scope=".compare", kind="circle"),

  # ===== P9 Tense（tree）=====
  dict(key="p09_1", cue="is",      text="is",  scope=".notice", kind="circle"),
  dict(key="p09_2", cue="is",      text="主句现在时 → 从句时态按实际需要", scope=".tree-node", kind="hl"),
  dict(key="p09_3", cue="was",     text="主句过去时 → 从句用相应过去类时态", scope=".tree-node", kind="hl"),
  dict(key="p09_4", cue="moves",   text="客观真理 → 永远用一般现在时", scope=".tree-node", kind="circle"),

  # ===== P10 Tense Practice =====
  dict(key="p10_2", cue="liked", text="二 摆语序", scope=".step", kind="hl"),
  dict(key="p10_3", cue="liked", text="三 退时态", scope=".step", kind="hl"),
  dict(key="p10_4", cue="moves", text="that the earth moves around the sun", scope=".card", kind="circle"),

  # ===== P11 Summary =====
  dict(key="p11_2", cue="that",  text="that",  scope=".ctable", kind="circle"),
  dict(key="p11_3", cue="if",    text="if",    scope=".ctable", kind="hl"),
  dict(key="p11_4", cue="where", text="where", scope=".ctable", kind="under"),
  dict(key="p11_5", cue="whether", text="碰上四种位置就换成 whether：介词后、to do 前、句首主语从句、与 or not 直接连用。", scope=".notice", kind="hl"),
]
