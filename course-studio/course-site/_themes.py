# -*- coding: utf-8 -*-
"""视觉主题（画风）单一事实源。

设计原则：
- 固定引擎（播放器外壳 / 分步 data-s / 几何门 / 音频时钟）完全不动，
  主题只覆盖 :root 设计变量 + 注入主题专属 CSS + 给模型的视觉契约（model_brief）。
- 每个主题三部分：
  root_css  : 覆盖模板 :root 的变量声明（配色/描边/字体栈等）
  extra_css : 主题专属质感与装饰（纸张纹理、卡片圆角阴影、覆盖工具类样式）
  model_brief: 给模型的视觉设计契约（配色、字体、描边、SVG 风格、装饰词汇）
- 字体优先用 Windows 自带中文字体（楷体/行楷/隶书/宋体/仿宋），单文件离线自包含；
  正式接入跨设备时再做 webfont 子集化。

与 _modes 的关系：内容模式（教学/科普）与视觉主题（水墨/手账/报纸）是两个正交维度，
可自由组合，互不依赖。
"""

# 所有主题共用的“引擎契约”：画布尺寸、分步、data-card、正常流等硬约束，与画风无关。
ENGINE_CONTRACT = """【引擎硬约束——任何画风都必须遵守，和视觉风格无关】
· 你在固定 1280×720 画布内排版，真正可放内容的 .freecanvas 区域可用高约 592px、宽约 1224px；
  按元素最多的最终态做高度预算，任何元素不得超出该边界。
· 只输出页面内部 HTML 片段（根是 .freecanvas 的内容，不要写 .freecanvas 本身、不要 <body>）。
· 禁止 <script>、<style>、外部链接、外部图片/字体；样式用内联 style 或工具类。
· 容器只用 div/article/header/span/button，禁止 section/main/html/body/head/iframe，且每个标签正确闭合。
· 每个承载独立信息的卡片（含嵌套子卡片）都加 data-card；纯背景/装饰/插画层加 aria-hidden="true"。
· 卡片高度由内容决定（height:auto，不写死 height，需要保底只用 min-height），禁止 overflow:hidden 裁切；
  卡片内文字用正常文档流，长词长句靠换行和 min-width:0 收在边界内。
· 承载文字的信息卡片默认用 flex/grid 正常流（.fwrap/.fcol、flex 比例、gap），不写死 top/left；
  position:absolute 只允许用于不承载文字的背景/装饰/SVG 连线层，且加 aria-hidden="true"。
· 分步：需要逐步揭示的元素加 data-s（从 1 开始，第1步元素也显式标 data-s="1"），
  按认知增量切；第1步必须已有骨架（标题+至少一个主体卡片/图），不能空着；
  解释同一信息点的元素用相同 data-s。
· 布局上下均衡，顶部和底部都不要出现超过 25% 的空白；内容必须准确，不堆砌空洞装饰。"""


INK = {
    "name": "水墨风",
    "root_css": """
  /* —— 水墨风 token：宣纸、墨色、印章 —— */
  --paper:#EFE9DA; --card:#F7F3E9; --ink:#28231B;
  --green:#6E7F5C; --orange:#B07D4A; --blue:#5E7689; --red:#A83A2C;
  --violet:#6E6270; --yellow:#C9A86A; --brown:#7A5C42; --steel:#56514A;
  --line:1px solid rgba(40,35,27,.55);
  --font-ink:"STXingkai","华文行楷","KaiTi","楷体","STKaiti","SimSun","宋体",serif;""",
    "extra_css": """
/* ===== 水墨风专属质感 ===== */
body{font-family:var(--font-ink);
  background-image:
    radial-gradient(rgba(60,52,40,.07) 1px,transparent 1.4px),
    radial-gradient(rgba(40,35,27,.05) 2px,transparent 2.6px);
  background-size:7px 7px,17px 17px;}
.stage{border:1px solid rgba(40,35,27,.25);box-shadow:0 14px 34px rgba(30,26,18,.18)}
.topbar2{background:linear-gradient(135deg,#2B2620,#3A332A);border:1px solid #1c1812;
  border-radius:6px;box-shadow:none;}
.topbar2 .mico{border:1px solid #1c1812;border-radius:4px;color:#A83A2C;background:#F3EDDF}
.topbar2 .pg{background:#A83A2C;border-radius:3px}
.freecanvas .fcard{border:1px solid rgba(40,35,27,.4);border-radius:6px;box-shadow:none;
  background:linear-gradient(180deg,rgba(255,255,255,.35),rgba(255,255,255,0)),var(--card);}
.freecanvas .fcard.g{background:#e6ecdd}.freecanvas .fcard.b{background:#e1e8ee}
.freecanvas .fcard.o{background:#f0e2d2}.freecanvas .fcard.v{background:#e7e3ea}
.freecanvas .fcard.y{background:#f2e8d2}
.freecanvas .ftag{border-radius:4px;box-shadow:none;border:1px solid rgba(40,35,27,.5)}
.freecanvas .fkicker{color:#A83A2C;border-bottom:1px solid rgba(168,58,44,.5)}
.freecanvas .ftitle em{color:#A83A2C;background:linear-gradient(transparent 64%,rgba(168,58,44,.22) 64%)}
.freecanvas .ftext{color:#3a342a}
/* 印章：红方块白字，可作标签 */
.seal{display:inline-flex;align-items:center;justify-content:center;background:#A83A2C;color:#f5efe2;
  border-radius:3px;padding:4px 9px;font-family:"KaiTi","楷体",serif;letter-spacing:.12em;
  box-shadow:0 0 0 1px rgba(168,58,44,.4);}
/* 水墨晕染装饰 */
.inkwash{position:absolute;border-radius:50%;pointer-events:none;
  background:radial-gradient(circle,rgba(40,35,27,.16),rgba(40,35,27,.05) 55%,transparent 72%);}""",
    "model_brief": """【水墨风视觉契约——东方宣纸、墨分五色、留白意境】
· 底色是宣纸米黄（#EFE9DA），文字用墨色近黑（#28231B）；整体靠大面积留白和浓淡层次，不要塞满。
· 配色克制：以墨色浓淡为主，唯一鲜明色是印章红 #A83A2C（少量、点睛），辅以赭石 #B07D4A、
  青灰 #5E7689；禁止出现高饱和卡通色。
· 字体气质：标题用毛笔行楷/楷体感（可内联 font-family:"STXingkai","华文行楷","KaiTi","楷体",serif），
  正文可用楷体/宋体；不要用圆体或 Comic 风。
· 卡片：去掉粗黑描边和硬阴影，用 1px 淡墨细线、小圆角（4–6px）或直角，质感像宣纸卡片；
  可用 .seal 做红色印章标签。
· 装饰：用 .inkwash（水墨晕染圆斑）、淡墨山水/云纹的内联 SVG、竖排文字（writing-mode:vertical-rl）、
  印章红；装饰层加 aria-hidden。
· 内联 SVG：不用粗黑描边，改用细淡墨线（stroke 用 rgba(40,35,27,.55)、stroke-width 1–1.5），
  或水墨晕染填充，气质写意、不卡通。
· 构图可借鉴中国画：虚实相生、主体偏一侧、留白题款，避免对称堆砌。""",
}


JOURNAL = {
    "name": "蜡笔手账风",
    "root_css": """
  /* —— 蜡笔手账 token：奶油纸、低饱和蜡笔色、手写 —— */
  --paper:#FAF4E8; --card:#FFFDF6; --ink:#40362C;
  --green:#9CC48F; --orange:#EFB27C; --blue:#8FB3D9; --red:#E89A9A;
  --violet:#B7A6D4; --yellow:#F0D58C; --brown:#B79372; --steel:#7C7468;
  --line:1.6px dashed rgba(64,54,44,.55);
  --font-journal:"Comic Sans MS","KaiTi","楷体","STKaiti","YouYuan","幼圆","Microsoft YaHei",sans-serif;""",
    "extra_css": """
/* ===== 蜡笔手账专属质感 ===== */
body{font-family:var(--font-journal);
  background-image:radial-gradient(rgba(90,78,60,.16) 1.2px,transparent 1.5px);
  background-size:20px 20px;}
.stage{border:1.5px solid rgba(64,54,44,.3);box-shadow:0 10px 26px rgba(60,50,38,.14)}
.topbar2{background:#FFFDF6;border:1.6px solid rgba(64,54,44,.55);border-radius:14px;
  box-shadow:3px 3px 0 rgba(64,54,44,.25);}
.topbar2 .tt{color:#40362C}
.topbar2 .mico{border:1.6px solid rgba(64,54,44,.5);background:#F0D58C;color:#40362C}
.topbar2 .pg{background:#8FB3D9;color:#fff;border-radius:999px}
.freecanvas .fcard{border:1.6px solid rgba(64,54,44,.5);border-radius:14px;
  box-shadow:3px 3px 0 rgba(64,54,44,.18);}
.freecanvas .fcard.g{background:#eef6e8}.freecanvas .fcard.b{background:#e9f1f8}
.freecanvas .fcard.o{background:#fbeedd}.freecanvas .fcard.v{background:#f1ecf8}
.freecanvas .fcard.y{background:#faf2d8}
.freecanvas .ftag{border-radius:999px;box-shadow:2px 2px 0 rgba(64,54,44,.18)}
.freecanvas .fkicker{color:#c07a54;border-bottom:2px dotted rgba(192,122,84,.6)}
.freecanvas .ftitle em{color:#d97a72;background:linear-gradient(transparent 62%,rgba(232,154,154,.4) 62%)}
.freecanvas .ftext{color:#4d4439}
/* 胶带：半透明斜色块，贴在卡片角 */
.tape{position:absolute;width:84px;height:26px;top:-13px;left:24px;pointer-events:none;
  background:rgba(240,213,140,.72);border-left:1px dashed rgba(0,0,0,.08);
  transform:rotate(-4deg);box-shadow:0 1px 2px rgba(0,0,0,.1);}
/* 手写下划线 */
.underline{background:linear-gradient(transparent 60%,rgba(232,154,154,.55) 60%)}""",
    "model_brief": """【蜡笔手账风视觉契约——手作笔记、蜡笔颗粒、温暖亲切】
· 底色是奶油手账纸（#FAF4E8），文字暖棕灰（#40362C）；整体像一本亲手做的纸质笔记，不要冰冷规整。
· 配色用低饱和蜡笔色：蜡笔粉 #E89A9A、蜡笔蓝 #8FB3D9、蜡笔绿 #9CC48F、蜡笔黄 #F0D58C、
  蜡笔橙 #EFB27C；颜色柔和、像蜡笔涂的，禁止荧光高饱和。
· 字体气质：手写感（可内联 font-family:"Comic Sans MS","KaiTi","楷体","幼圆",sans-serif），
  标题可略活泼；不要用严肃宋体或黑体。
· 卡片：手绘感细描边（可用虚线）、中等圆角、柔和小阴影（不要硬黑重阴影）；
  可用 .tape 在卡片角贴半透明胶带，用 .underline 做手写高亮下划线。
· 装饰：胶带、便签、方格/点阵纸、涂鸦式小图标（内联 SVG，如星星/爱心/对勾/小箭头）、
  波浪线、便利贴；装饰层加 aria-hidden。
· 内联 SVG：蜡笔质感、描边可轻微不规则（stroke 用暖棕灰、stroke-width 1.6–2、圆角线帽），
  填充低饱和，像手绘涂鸦，不要机械精确。
· 构图可略错落、有手作的随意感，但信息仍清晰、不重叠。""",
}


NEWS = {
    "name": "报纸风",
    "root_css": """
  /* —— 报纸风 token：新闻纸、油墨黑、衬线、红蓝信号 —— */
  --paper:#E9E6DC; --card:#FCFBF7; --ink:#1C1C1C;
  --green:#5C7A5E; --orange:#C47E3A; --blue:#2C5F8A; --red:#B03A2E;
  --violet:#5A5A6E; --yellow:#D8C47A; --brown:#7A5C42; --steel:#4A4A4A;
  --line:1px solid rgba(28,28,28,.75);
  --font-news:"SimSun","宋体","STSong","FangSong","仿宋",serif;
  --font-head:"SimHei","黑体","Microsoft YaHei","STHeiti",sans-serif;""",
    "extra_css": """
/* ===== 报纸专属质感 ===== */
body{font-family:var(--font-news);
  background-image:radial-gradient(rgba(40,40,40,.06) 1px,transparent 1.4px);
  background-size:6px 6px;}
.stage{border:1px solid rgba(28,28,28,.4);box-shadow:0 12px 28px rgba(30,30,30,.16)}
.topbar2{background:#1C1C1C;border:1px solid #000;border-radius:0;box-shadow:none;}
.topbar2 .mico{border:1px solid #000;border-radius:0;background:#fff;color:#1C1C1C}
.topbar2 .tt{font-family:var(--font-head);letter-spacing:.06em}
.topbar2 .pg{background:#fff;color:#1C1C1C;border-radius:0;font-family:var(--font-news)}
.freecanvas .fcard{border:1px solid rgba(28,28,28,.7);border-radius:0;box-shadow:none;}
.freecanvas .fcard.g{background:#eef2ec}.freecanvas .fcard.b{background:#e8eff5}
.freecanvas .fcard.o{background:#f6ede2}.freecanvas .fcard.v{background:#ececf0}
.freecanvas .fcard.y{background:#f4ecd6}
.freecanvas .ftag{border-radius:0;box-shadow:none;border:1px solid rgba(28,28,28,.7)}
.freecanvas .fkicker{font-family:var(--font-head);color:#B03A2E;
  border-bottom:1px solid rgba(28,28,28,.7)}
.freecanvas .ftitle{font-family:var(--font-head)}
.freecanvas .ftitle em{color:#B03A2E;background:linear-gradient(transparent 64%,rgba(176,58,46,.2) 64%)}
.freecanvas .ftext{color:#262626}
/* 刊头：大字黑体报头 */
.masthead{font-family:var(--font-head);font-weight:900;letter-spacing:.08em;border-bottom:3px double #1C1C1C;
  padding-bottom:6px;display:flex;align-items:flex-end;justify-content:space-between;gap:12px}
/* 期号/日期小标签 */
.dateline{font-family:var(--font-head);font-size:12px;letter-spacing:.1em;color:#555;text-transform:uppercase}
/* 分栏竖线 */
.colrule{border-left:1px solid rgba(28,28,28,.4)}""",
    "model_brief": """【报纸风视觉契约——新闻纸、油墨、衬线分栏、严谨编辑】
· 底色是新闻纸灰米（#E9E6DC），文字油墨黑（#1C1C1C）；整体像一份严肃报纸/杂志版面，不要圆角卡通。
· 配色克制：以黑白为主，仅用信号红 #B03A2E 和信号蓝 #2C5F8A 做小标签/重点，禁止多彩。
· 字体气质：标题用黑体（可内联 font-family:"SimHei","黑体","Microsoft YaHei",sans-serif），
  正文用宋体衬线（"SimSun","宋体","FangSong","仿宋",serif）；靠字号字重建立层级，不要手写圆体。
· 卡片：直角、细黑分割线、无圆角无阴影；用 .masthead 做报头（含 .dateline 期号/日期），
  用 .colrule 做栏间竖线，可做多栏排版。
· 装饰：刊头、导语、分栏、引文块、分割线、编号小节、图表（线性柱状/折线）；装饰层加 aria-hidden。
· 内联 SVG：线性图标和图表，细黑直线（stroke:#1C1C1C、stroke-width 1–1.5、直角），
  风格严谨编辑感，不要圆润卡通。
· 构图借鉴报纸编辑栅格：对齐严格、分栏清晰、报头醒目，信息密度可略高但层次分明。""",
}


THEMES = {
    "ink": INK,
    "journal": JOURNAL,
    "news": NEWS,
}


def get_theme(theme_id):
    """按 id 取主题；未知 id 抛 KeyError，调用方负责校验。"""
    return THEMES[theme_id]


def list_themes():
    """返回 (id, 中文名) 列表。"""
    return [(tid, t["name"]) for tid, t in THEMES.items()]
