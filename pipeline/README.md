# 平台出课流水线（pipeline）

把"自由画布"那一套搬到无垠学堂 / Reach Deck 的 native slide 上，一条命令出课：

**生成 → 渲染 native slide → 推平台草稿 → 平台写讲稿并配音 → 预览图**

---

## 换台电脑怎么用

### 1. 克隆两个仓库，放同级目录

```
D:\work\
  course-studio\        ← asd275/course-studio（生成器，Python）
  reach-ai-bridge\      ← asd275/reach-ai-bridge（本仓库，渲染/推送/配音，Node）
```

生成器在 `course-studio` 里（`course-site/run_native.py` 等），本仓库只负责"平台通道"。两者用环境变量 `DECK_STYLE` 和 `COURSE_STUDIO` 串起来，`make-course.ps1` 会自动找。

### 2. 备好环境

```powershell
# 生成器侧
cd D:\work\course-studio
python -m venv .venv
.\.venv\Scripts\pip install -r requirements.txt
copy course-site\config.example.json course-site\config.json   # 填 deepseek 的 api_key / base_url / model

# 平台通道侧
cd D:\work\reach-ai-bridge
pwsh .\pipeline\setup.ps1        # 逐项自检，缺什么它会告诉你
```

`setup.ps1` 会检查：Node / Python / venv / 密钥 / 桥 / 扩展文件 / 课程 ids。

### 3. 装扩展、连桥（只需一次）

1. Chrome → 扩展程序 → 打开「开发者模式」→「加载已解压的扩展程序」→ 选 `extension\` 目录
2. 双击 `bridge\start.cmd` 起本机桥（`http://127.0.0.1:8787`）
3. **用教师账号登录 `https://teacher.reachacademy.cn`，并把目标课程打开一次**（见下面「为什么要先打开课程」）

### 4. 填课程坐标

```powershell
copy pipeline\course-ids.example.json pipeline\course-ids.json
```

六个 id 来源：

| 字段 | 从哪拿 |
|---|---|
| `courseId` | `…/teacher/courses/<courseId>/modules/…` |
| `courseNodeId` | `…/modules/<courseNodeId>/reach-deck` |
| `moduleId` / `moduleVersionId` | 课程详情接口里该模块的 `moduleId`、`moduleVersionId`（状态 draft） |
| `organizationId` | 请求里的 `organizationId` |
| `moduleTitle` | 模块标题 |

### 5. 出课

```powershell
pwsh .\pipeline\make-course.ps1 -Topic "全球航路的开辟" -Pages 6
```

只出文件、先不碰平台：

```powershell
pwsh .\pipeline\make-course.ps1 -Topic "为什么会有四季" -Pages 7 -Mode science -SkipPush
```

---

## 一次备多门课

```powershell
pwsh .\pipeline\make-batch.ps1 -Plan courses.json -MaxParallel 3
```

清单 `courses.json`（照 `courses.example.json` 抄）：

```json
[
  { "topic": "全球航路的开辟", "pages": 6, "ids": "ids/geo.json" },
  { "topic": "为什么会有四季", "pages": 7, "mode": "science", "ids": "ids/seasons.json" },
  { "topic": "汉字的来历", "pages": 5 }
]
```

`ids` 是这门课自己的课程坐标，相对清单文件解析；不写就只出文件不推送。

**只有生成阶段真并行，推送和配音是排队的**，这不是没做，是平台不给：

- 推文档前必须先 `GET workspace` 激活"当前这门课"的会话，这个会话是单例。两门课同时推会互相踢掉，报 `resource scope does not match`。
- `push-native.js` 的中间文件（`nn-base/nn-body/nn-after`）是固定名，两个进程同时写会串味。
- 写文档带 `expectedDraftRevision` 乐观锁，同课并发必冲突。

所以时间账是：生成砍到 1/N，推送仍按门数累加。实测两门 2 页课，并发 2 用 111 秒，串行要 171 秒。

并发度建议 3 到 4。更高不是不行，但模型接口会开始返 429；脚本里已有退避重试（429/5xx/超时最多 3 次），再往上加只会让重试变多、总时长反而拉长。

每门课的完整日志落在 `cache/logs/<课题>-<时间>.log`，重试、几何门修了几轮、模型自愈都记在里面，出问题先看它。

---

## 一条命令里发生了什么

1. **大纲**：生成器按 `--mode auto` 先判定教学 / 科普，再出页级大纲。
2. **逐页生成**：每页让模型给出元素坐标指令（`card / text / chip / fig / line / rect / round / svg`），结构校验不过就带错误重试。
3. **渲染 + 几何门**：`tools/deck-style.js` 把指令渲成平台 native slide，同时量越界、重叠、文字出框；有报警就把那几页退回重生成，最多 3 轮。另有一条我加的"版面均衡"检查，专门抓"内容只铺了半页"。
4. **推送**：`pipeline/push-native.js` 读平台当前 `materialized-document`，替换 `pages` / `nativeSlides`，附上逐页讲稿 `notes`，再 `rematerialize`，最后回读校验页数和元素数。
5. **平台配音**：`pipeline/gen-narration-platform.js` 逐页调 `pages/{pageId}/narration/regenerate`，平台自己完成三件事——写讲稿、合成 MP3、生成逐字时间轴并按音长补入场动画和 `duration`。
6. **预览**：`pipeline/preview.js` 吐一份本地 HTML，浏览器打开就能看六页。

产物落在 `course-studio/course-site/static/native/`：

- `native_<时间戳>.json` —— 平台格式（`nativeSlides`），推送用
- `.pages.json` —— 每页元素源数据，改版式不用重跑模型
- `.lecture.json` —— 逐页逐步讲稿

---

## 为什么要先打开课程

平台不给"直接按 id 读文档"的口子。每个课要先 `GET /api/reach-deck/workspace?...` 把会话激活，之后 `materialized-document` 才认，否则一律报：

```
Reach Deck resource scope does not match the authorized course
```

`push-native.js` 已经把这个前置调用做进 `pull()` 了，所以脚本层面不用管；但**课程必须是你账号下真实存在、且有草稿版本的课**。

## 平台数据契约（踩过的坑，别重犯）

- `slide.notes` 必须是对象且必带 `doc`（富文本），纯字符串直接 500。它只是"我写的底稿"，前端讲稿栏读的是下面这个。
- **真正的讲稿是 `slide.narration`**：`{ contentBaseline, markdown, audioResourceId, segments }`，`segments` 带逐字 `words[start,end]`，`duration` 跟着音长走。前端讲稿面板只认它。
- 平台 `regenerate` 会拿 `notes` 当底稿扩写，所以底稿写得好，平台产出的讲稿就好。
- `geometry.kind = "custom"` 可用（自由曲线全靠它）；`style.fill` 省略=不填充；`style.stroke` 的键名是 `fill` 不是 `color`。
- `textStyle.attrs.backgroundColor` 可用 —— 荧光笔靠它。
- 会被拒且难以绕开的：`publish-module`（恒 400）、`media.url`、`geometry.cornerRadius`、`style.fill: "none"`、`style.stroke` 带 `dash`。
- 模型侧：deepseek 系列不吃图，`image_url` 会被静默忽略，所以"参考图"要翻译成比例尺写进提示词，而不是喂图。

## 文件清单

| 文件 | 作用 |
|---|---|
| `make-course.ps1` | 一键出课（单门） |
| `make-batch.ps1` | 批量出课（生成并行、推送串行） |
| `courses.example.json` | 批量清单模板 |
| `setup.ps1` | 环境自检 |
| `push-native.js` | 课件入平台草稿（含讲稿底稿） |
| `gen-narration-platform.js` | 平台写讲稿 + TTS + 时间轴 |
| `preview.js` | 本地预览 HTML |
| `course-ids.example.json` | 课程坐标模板 |

渲染与几何门在 `tools/`：`deck-style.js`（指令→native slide + 几何门）、`deck-render.js`（平台文档→HTML）。