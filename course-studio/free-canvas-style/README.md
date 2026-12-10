# 自由画布风格包（free-canvas-style）

一句话定位：**这不是一套 CSS 皮肤，而是一条"把内容塞进 1280×720 固定画布"的小生产线。**
拷皮肤只能得到配色和描边；拷这一包，才能在新项目里稳定产出"横屏缩放不散、竖屏自动回流、分步点着走"的页面。

抽出自 `course-site` 的自由画布（V2/Beta 那套），于 2026-11-19 独立成包，模板与源文件逐字一致。

---

## 一、为什么不能只拷 CSS

这套东西真正起作用的是**四件互相咬合的资产**，缺任何一件都会以不同方式崩：

| # | 资产 | 管什么 | 缺了会怎样 |
|---|------|--------|-----------|
| 1 | 固定坐标系 | `.sheet` 写死 1280×720、`transform-origin:0 0`，`fitCanvas` 用 contain 缩放并居中 | 换分辨率就错位，卡片被裁、文字挤压 |
| 2 | 版式契约 | `.fcard` 必须 `height:auto; overflow:visible`，文字走正常流，禁止绝对定位信息卡，`data-card` 标语义边界 | 文字溢出卡片外、卡片互相压住 |
| 3 | 视觉皮肤 | 米纸底 + 网点、粗黑描边 3px、硬投影 5px 5px 0、限制色板、手写感字体栈 | 只剩"像"，没有那套硬边纸片质感 |
| 4 | 分步引擎 | `[data-s]:not(.show){display:none}`，`playIn` 只加 `.show`、绝不写内联 display，WAAPI 位移淡入 | 分步元素全部不显示，或显示后被改成 block 弄坏 grid/flex |

所以本包四件齐备，并且自带**渲染器 + 客观门 + 预览器**，让你在新项目里能自证"没散"。

---

## 二、目录

```
free-canvas-style/
├─ free_canvas_template.html   # 外壳模板（坐标/皮肤/引擎/壳件都在这里），占位符 3 个
├─ FREE_BRIEF.md               # 写给"内容生成方"的契约：什么能写、什么不能写
├─ render.py                   # 渲染器：pages.json -> 成品 HTML，并做结构校验
├─ gate.py                     # 客观门：playwright 逐页逐分步量几何，出 0/1 退出码
├─ preview.py                  # 截图：每页首步 + 末步各一张
└─ demo/
   ├─ pages.json               # 3 页示例（冰浮在水上，三种不同骨架）
   ├─ demo_output.html         # 渲染成品，双击即可看
   └─ shots/                   # 预览截图
```

**要改的只有 `pages.json`（你的内容）和模板顶部那几行 token（换肤）。** 其余当工具用。

---

## 三、三步接入

### 1. 把整个目录拷进目标项目

不要只拷 `free_canvas_template.html`。渲染器、门、契约都依赖它同一套规则，拆开就失去"可自证"。

### 2. 写 `pages.json`

```json
{
  "title": "页面标题（进 <title>）",
  "pages": [
    { "t": "第一页页名", "s": 3, "html": "<div class=\"fkicker\" data-s=\"1\">…</div>" },
    { "t": "第二页页名", "s": 2, "html": "…" }
  ]
}
```

- `t`：页名，进右侧 rail 和顶部徽章；
- `s`：这一页总共几步，必须等于页面里最大的 `data-s`；
- `html`：**片段**，不是整页。禁止 `<section>/<main>/<html>/<head>/<body>/<iframe>/<script>/<style>`，这些由模板提供；
- 每页第 1 步必须已经有骨架（标题 + 至少一个主体卡片或一张图），不能开局空白；
- 允许内联 `style`（模型自由排版就靠它），但不允许外链、外图、外字体——整包离线可用；
- 所有"信息卡片"必须带 `data-card`，插画容器不要带。

`FREE_BRIEF.md` 是同一份规则的详版，直接喂给任何内容生成模型即可。

### 3. 渲染 + 过门

```bash
python render.py demo/pages.json -o out/course.html
python gate.py out/course.html --width 1440 --height 810
```

`render.py` 先校验结构（标签闭合、禁用标签、外链、步数一致性、`data-card`），不过就拒绝出片；
`gate.py` 再用真实浏览器逐页逐分步量几何，退出码 0 才算过。

---

## 四、目标项目不是 Python 怎么办

这套东西的**唯一硬约束是"最终产出一段 section 片段 + 一段 meta 数组"**，语言无关。四种常见接法：

**A. 有后端（任意语言）**
读模板，做三次字符串替换即可，规则只有三条：

```text
__TITLE__           -> 页面标题
__PAGES_HTML__      -> 所有 <section class="page …"><div class="freecanvas">…</div></section> 拼接
/*__PAGES_META__*/  -> [{"t":"页名","s":3}, …]   （注意：这是 JS 注释位，注入纯 JSON 数组）
```

section 包装格式固定，**只有第 1 页带 `active`**：

```html
<section class="page active"><div class="freecanvas">…该页 html…</div></section>
<section class="page"><div class="freecanvas">…</div></section>
```

**B. 纯前端（React / Vue / 原生 JS）**
把模板当"壳"，只做两件事：把 `__PAGES_HTML__` 换成运行时拼接的 section 节点，把 meta 塞进 `/*__PAGES_META__*/` 位置（或改成 `window.__PAGES_META__ = [...]` 并在模板里改引用）。模板里的 `fitCanvas`、分步引擎、rail/dots 都不用改。

**C. 手工写页面**
直接照 `demo/demo_output.html` 的结构手写 section；写完必须过 `gate.py`。人眼很难发现"某一步文字压出卡片 20px"，门能。

**D. 接回本站 `course-site`**
注意一处差异：本站生产校验器（`free_v2_gen.py`）用**双引号**字面匹配 `data-s="N"`，本包的 `render.py` 单双引号都认。要回流本站，请统一写双引号。

---

## 五、换肤改哪里

只改 `free_canvas_template.html` 顶部的 token 区，**别动结构**：

```css
--paper:#F3EFE7;   /* 米纸底 */
--card:#FFFDF7;    /* 卡片纸色 */
--ink:#2b2622;     /* 墨色：描边、投影、正文 */
```

色板（卡片浅底 + 强调色）：紫 `#9B7EDE` / 绿 `#7CB342` / 橙 `#F4A259` / 蓝 `#7FC8E8` / 红 `#E8604C` / 黄 `#F6D860` / 棕 `#A9744F` / 灰 `#5b6470`。
卡片底色类：`.fcard` 默认纸白，`.g` 绿、`.b` 蓝、`.o` 橙、`.v` 紫、`.y` 黄。

**三条硬线不要破**（破了就不是这个风格了）：
1. 描边 3px 纯墨色 + 硬投影 `5px 5px 0`（无模糊）；
2. 圆角 16px（卡片）/ 999px（标签）；
3. 字体栈手写感（Comic Sans / 华文琥珀 / 幼圆 + 系统兜底），正文 15px、标题 22–26px。

**改肤时最容易踩的两处**：
- 想加"更淡的投影" → 一旦有 blur，纸片感立刻消失；
- 想给卡片加 `overflow:hidden` 做切割 → 文字会被裁，且违反契约。要裁只能裁插画，不裁文字。

---

## 六、客观门在查什么

`gate.py` 只查客观事实，不评价美丑：

1. **文字越出卡片**：卡片内每个可见文字节点，四边相对最近 `data-card` 是否有溢出（容差 4px，画布坐标）；
2. **元素越出画布**：`.freecanvas` 内容区四边（容差 8px）；
3. **卡片重叠**：可见 `data-card` 两两求交，跳过父子嵌套；
4. **本步无骨架**：整页没有任何可见卡片、也没有足够大的 SVG 时报警；
5. **JS 错误**：console error / pageerror 全收。

**为什么必须逐分步**：分步会让元素进进出出。第 3 步不溢出，不代表第 1 步那张半透明卡不压在标题上。只测最终态是最常见的自欺。

实测（`demo/demo_output.html`，8 个状态：3+3+2）：

| 视口 | scale | 结论 |
|------|-------|------|
| 1440×810 | 0.99 | 8/8 通过，0 JS 错误 |
| 1920×1080 | 1.10 | 8/8 通过，0 JS 错误 |
| 1366×768 | 0.94 | 8/8 通过，0 JS 错误 |

`scale` 是屏幕到画布的换算比——它变了，页面内部坐标不变，这正是"固定画布"的意义。

可选参数：`--json out.json` 落盘明细；`--width/--height` 指定视口；`--timeout` 管加载。

---

## 七、已知边界

- **只对横屏保证效果**。模板在 `max-aspect-ratio:1/1` 把整块切成文档流（分步全展开、卡片单列），这是刻意设计，不是 bug；竖屏截图只能用来检查"有没有被裁掉"。
- **画布是 1280×720**。若目标项目要别的 16:9 尺寸，改 `.sheet` 的 `width/height` 与 `fitCanvas` 里的 `DW/DH` 常量（两处必须同时改），并重算内边距预算（现为 `22px 28px`，内容区约 1224×676）。
- **不接受绝对定位的信息卡**。插画可以绝对定位，文字不行——这是"文字永不越卡"的根本原因。
- **`gate.py` 需要 playwright + 一个 Chromium**。没有 playwright 的机器上，`find_chromium()` 会自动去找本机 Chrome 或 Edge；都没有才需要 `playwright install`。
- **门是下限，不是上限**。它保证"不散"，不保证"好看"；版式是否好看还得靠 `FREE_BRIEF.md` 的骨架规则和肉眼验收。

---

## 八、一条命令复现全部结论

```bash
cd free-canvas-style
python render.py demo/pages.json -o demo/demo_output.html   # 校验 + 渲染
python gate.py demo/demo_output.html --width 1440 --height 810  # 8 个状态全过
python preview.py demo/demo_output.html --out demo/shots    # 出截图
```
