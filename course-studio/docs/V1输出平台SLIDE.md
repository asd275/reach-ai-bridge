# V1 课件直接输出平台 SLIDE

给任何接手的人（或 AI）：**照着这篇做完，你就能把一门 V1 风格的课变成平台能播的 slide，不需要看别的文档。**

---

## 0. 这条链路解决什么

V1 风格的课件原本只有一个出口：一个自带播放器的 HTML。

现在有两个出口，由**同一份 PAGES 数据**渲染：

| 出口 | 产物 | 给谁 |
|---|---|---|
| `render()` | `static/courses/wf_xxx.html` | 人看、学生浏览器直接打开、投屏 |
| `slide_emit.emit()` | `static/slides/wf_xxx.slide.json` | 平台（无垠学堂等 reach-deck 平台）当课件播 |

`--emit-slide` 一次生成两个，成对出现。

### 为什么不是"让模型直接吐坐标"

这是最容易走错的地方，先说清楚：

V1 的版式**不是模型算出来的**，是 `course-site/template.html` 里的 CSS 算出来的。grid 列宽、flex 换行、`table-layout:fixed` 等分列、`fitDia()` 自适应字号，这些只有浏览器能算准。

如果让模型直接输出 `x/y/w/h`，它得自己算这些——它算不准，结果就是重叠、超框、留白失衡，而且 V1 那套模板、组件、质量门全部作废，退化成一个更差的自由画布。

**所以正确做法是：让 V1 生成完 HTML 后，用同一个 Chromium 把画面量一遍。** 数据源仍然只有 PAGES 一份，没有引入第二份真值，也不会出现"HTML 和 slide 长得不一样"。

用户看到的是"V1 直接输出 slide"，工程上是"内建导出器"，而不是"外部转换脚本 + 人工调字号"——后者才是真正要扔掉的东西。

---

## 1. 前置（只需一次）

```powershell
cd <项目>\course-site
<项目>\.venv\Scripts\python.exe -m pip install playwright
<项目>\.venv\Scripts\python.exe -m playwright install chromium
```

已有的 `requirements.txt` 不一定含 playwright，缺了会直接报错并提示这两行。

---

## 2. 生成（一条命令）

```powershell
cd <项目>\course-site
<项目>\.venv\Scripts\python.exe workflow.py "非谓语动词作状语" --auto --draft --style v1 --fresh --emit-slide
```

- `--style v1` 必须：`--emit-slide` 目前只支持 V1（V2 是另一套模板，没有 `.stage`）。
- `--draft` 可省（省的是 TTS 费用，不影响 slide）。
- 结束时终端会多打一行：

```
平台 slide：...\static\slides\wf_1210xxxx.slide.json
```

### 只对已有 HTML 做导出（不重新生成课程）

```powershell
cd <项目>\course-site
<项目>\.venv\Scripts\python.exe slide_emit.py "某个课件.html" "输出.slide.json"
```

加 `--debug dom.json` 会把量到的原始盒子落盘，改版式时用它排查。

---

## 2.5 新机器部署，先用示例冒烟（不花钱、不用密钥）

仓库自带 `examples/` 里 6 份成品课件（3 门英语 V1 + 3 门自由画布），不需要 API 密钥。克隆完先跑这一条，链路通不通当场就知道：

```powershell
cd <项目>\course-site
<项目>\.venv\Scripts\python.exe slide_emit.py "..\examples\english-with-audio\english-object-clause.html" "..\_smoke.slide.json"
```

正常输出形如 `完成：11 页 / 文字 239 / 图形 162`。跑通了再去配密钥生成新课。

- 报 `Executable doesn't exist` → 没装 chromium，回第 1 节。
- 报 `找不到课件` → 当前目录不对，必须在 `course-site` 下执行。
- 报 `读不到页码` → 传进去的不是 V1 播放器 HTML（自由画布那几份不行，换英语那 3 份）。

---

## 3. 怎么验（三条，够用）

1. **页数对**：输出 `完成：N 页`，N 要等于课件页数。
2. **元素数不要塌**：正常一页 20–40 个元素。某页只有 10 个出头，说明整块被合并吃掉了（通常是没下钻）。
3. **抽页看文字**：拿一页输出里的所有 `textFrame` 文字拼起来，和播放器那一页比，**不能少句子**。少了就是数据丢了。

有 `preview_native.py` 之类的本地预览器时，直接把它渲染成图片肉眼比最快。

---

## 4. 四个必须知道的坑

1. **`stage` 尺寸不是 1280×800**。实测 1170×695。映射必须**以高度为准** `K = 900/695`，横向得 1514、左右各留 43。用 `1600/1280` 会拉伸变形（宽高比 1.683 vs 1.778）。
2. **渐变底的 `backgroundColor` 是 transparent**。`.mcenter`、`.hlmark` 用 `linear-gradient`，只看 `backgroundColor` 会整块丢底。要取 `backgroundImage` 里第一个颜色。
3. **文本框照搬高度会裁字**。平台字体度量与浏览器不一致，长句换行后第二行被切。按 `est_lines()` 估行数补高——**只向下补，绝不改 y**。上移会把小标题压到上一段正文上。
4. **播放器 UI 不是内容**。`.pagebar`（页码）、`.dots`（进度点）、`.toast`（"全部讲完了"）、侧边目录、底部按钮都要排除。但**别把 `.cap` 加进排除表**——`.dia .cap` 是词块图的说明文字，是正经内容，加进去会静默丢字。

---

## 5. 产物怎么送平台

`*.slide.json` 是 `{"nativeSlides":[{"slide":{title,elements,animations}}]}`。每一页 `elements` 里只有两类：

- `shape`：有底色/边框的块（卡片、表头、notice、圆角底）。`geometry.kind` 恒为 `custom`，圆角靠 SVG path 表达。
- `textFrame`：文字。每个独立文字块一个。

平台侧接口、发布、排进班级轨道的完整流程在 `reach-ai-bridge/docs/平台接口全图.md`，本篇不重复。

---

## 6. 已知边界

- **分步（`data-s`）没有移植**。V1 按步点亮，slide 每页是一整张画面；平台侧的入场动画由平台按讲稿生成。
- **`marks`（圈词、划线高亮）没有移植**。V1 的 `.hlmark` 黄色下划线是 CSS 渐变，量 DOM 时只会当成底块。
- **元素偏碎**：一个词块一个文本框，位置准，但在平台上手工改不如语义化 slide 方便。
- 只用一门 11 页的课（非谓语动词作状语）验证过。换主题后先按第 3 节验一遍再发布。