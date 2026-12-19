# 平台通道（pipeline）

这里只做一件事：**把内容写进无垠学堂的教师端草稿，再发布**。本仓库不再自带本地出课引擎。

内容从哪来，只有两条路：

| 来源 | 怎么走 |
|---|---|
| 豆包/第三方直接做好的 PPT | 另存为 `.pptx` → `node tools/deck-pptx.js <ids.json> <file.pptx>` 原生导入 |
| 平台自己的生成与编辑 | 平台「一键备课」/ 编辑器里做，本仓库不参与；也可以用 `tools/gen-course.py`（全程走平台接口）或 `tools/deck-decksmith.js`（对话式改造） |

---

## 1. 准备（一次）

```powershell
pwsh .\pipeline\setup.ps1        # 自检：Node / 桥 / 扩展 / 教师端登录 / 课程 ids
```

1. Chrome → 扩展程序 → 开发者模式 → 加载已解压的扩展程序 → 选 `extension\`
2. `bridge\start.cmd` 起本机桥（`http://127.0.0.1:8787`），窗口别关
3. 用教师账号登录 `https://teacher.reachacademy.cn`，并把目标课程打开一次

## 2. 课程坐标（ids.json）

```powershell
node pipeline\discover-ids.js <courseId> --write        # 产出清单
node pipeline\discover-ids.js <courseId> --pick 3 --write   # 直接写成 course-ids.json
```

六个字段：`organizationId`、`courseId`、`courseNodeId`、`moduleId`、`moduleVersionId`、`courseWorkspaceType`（默认 draft）。

## 3. 写课件的几种方式

```powershell
node tools/deck-pptx.js <ids.json> <课件.pptx>                 # PPTX 原生导入（推荐）
node tools/deck-bulk.js  <ids.json> <deck.json>                # 整份 document 一次写入
node pipeline/add-lesson.js <课程id> <父节点id> <标题> <deck.json>  # 建模块 + 全量推
node tools/deck-media.js <ids.json> <文件> [image|audio|video]   # 单独补媒体
```

写完必须复核页数与元素数，再补讲稿：

```powershell
node pipeline/platform-client.js deck-doc <ids.json>
node pipeline/platform-client.js pages    <ids.json>
node pipeline/platform-client.js narration <ids.json> [页码...]
```

## 4. 本地自查

```powershell
node tools/deck-render.js deck <deck.json> out.html   # 渲染成 1600×900 的 HTML，可打印成 PDF
```

`pipeline/preview.js` 也能把 native slide 渲成 SVG 自查布局；它只是结构自检，不是平台渲染器，换行是估算的。

---

## 平台数据契约（踩过的坑，别重犯）

- `slide.notes` 必须是对象且必带 `doc`（富文本），纯字符串直接 500。它只是底稿。
- **真正的讲稿是 `slide.narration`**：`{ contentBaseline, markdown, audioResourceId, segments }`，`segments` 带逐字 `words[start,end]`。
- 平台 `regenerate` 会拿 `notes` 当底稿扩写，底稿写得好，讲稿就好。
- `geometry.kind = "custom"` 可用；`style.fill` 省略=不填充；`style.stroke` 的键名是 `fill` 不是 `color`。
- `textStyle.attrs.backgroundColor` 可用（荧光笔）。
- 会被拒的：`publish-module`（恒 400）、`media.url`、`geometry.cornerRadius`、`style.fill: "none"`、`style.stroke` 带 `dash`。
- 推送前必须先 `GET workspace` 激活会话，否则报 `resource scope does not match`；`push-native.js` 已把这一步做进 `pull()`。
- 推文档带 `expectedDraftRevision` 乐观锁，同一门课并发必冲突——**写入天然串行**。

## 文件清单

| 文件 | 作用 |
|---|---|
| `setup.ps1` | 环境自检 |
| `discover-ids.js` | 取课程六个 id |
| `push-native.js` / `add-lesson.js` | 课件入平台草稿 / 建模块并推送 |
| `gen-narration-platform.js` | 平台写讲稿 + TTS + 时间轴 |
| `pipeline/platform-client.js` | 121 个子命令的统一客户端（课程/测验/班级/轨道…） |
| `pdf_batch.py` / `pdf-quiz-import.js` | PDF 试卷批量入库（细节见 `skills/reach-academy/references/pdf-quiz-import.md`） |
| `tools/deck-pptx.js` | PPTX 原生导入 |
| `tools/deck-decksmith.js` | 平台对话式改造课件 |
| `tools/gen-course.py` | 平台「一键备课」式生成（走平台接口） |
| `tools/deck-render.js` | 课件渲染成 HTML / PDF |
