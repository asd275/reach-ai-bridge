# AGENTS.md — 给 AI 的零上下文总控手册

> 你是被授权在这个仓库里工作的代码智能体。用户可能只给你这一份文档 + 本机执行权限，然后说"给我做一节课"或"把这个 bug 修了"。
> 读完这一份就能动手；需要原理和决策细节时再去 `docs/` 里查（第 12 节有指针）。
> 本文件与 `course-site\AGENTS.md` 的关系：后者是**原开发机**的版本，含大量该机专属的绝对路径与已失效的解释器路径；**路径、环境、命令一律以本文件为准**。

---

## 0. 这是什么项目

一条把"知识点"自动加工成"可交互分步课件"的生产线。输入一个主题（或一份教材 PDF + 一句话要求），输出一个单文件 HTML：能上一步/下一步、能自动播放、正式档还带一整条真人语音且音画严格同步。

已经跑通的链路（别重复造轮子）：

| 链路 | 入口 | 产物 |
| --- | --- | --- |
| 标准 V1 / V2 | `course-site/workflow.py` | `static/courses/wf_<时间戳>.html` |
| 自由画布 | `course-site/run_free.py` | `static/courses/free_<时间戳>.html` |
| 杂志拼贴 | `course-site/run_collage.py` | `static/collage/<stem>.html` + `同stem.md` 讲稿 |
| Beta 实验室 | `course-site/beta_orchestrator.py` | `static/beta/` |
| 叙事版（已暂停） | `course-site/story_orchestrator.py` | `static/story/` |
| 白板手绘（未接主站） | `style-preview/_whiteboard_sample/` 里的样张 | 单文件 HTML |

内容分两模式：`teach`（系统讲解，可配语音）/ `science`（客观叙述，不套内置方法论）。非语法主题默认 science。

---

## 1. 铁律（违反即返工）

1. **只用终端和文件，禁止 GUI 自动化**：不要点网页、不要用鼠标键盘脚本。所有验证都用 Playwright 代码驱动。
2. **不加用户系统、不加数据库**：任务态存内存 + 本地 JSON，保持单进程。
3. **密钥只在运行时读，绝不打印、不提交、不写进任何 HTML 产物**：`config.json` / `tts_config.json` / `cos_config.json` / `cf-tunnel/secrets/*.txt` 都在 `.gitignore` 里。回复用户时只说"已读取配置"，不回显值。
4. **改任何既有文件前先备份**：放 `_backup/<用途>-<日期>/`，并在交付说明里写清备份位置。
5. **质量门不过不分发**：门返回 `ok=False` 就继续修，循环到通过。
6. **不重写已验证模块**：有 bug 改根因，不做绕过补丁；能复用 `workflow.py` / `run_free.py` / `_pages_deploy.py` 就不要另起炉灶。
7. **新版本必须用新文件名**：不要覆盖旧产物，也不要靠 `-1`/`-2` 后缀混淆。产物名本身带时间戳，重跑自然不同名。
8. **不提交大文件与产物**：音频、视频、`_backup/`、`_pages_build/`、截图目录都不进仓库（见第 9 节）。
9. **不要照抄原开发机的私有资源**：域名 `raysun.asia`、隧道 ID、Pages 项目名 `awe-course`、COS 桶名全是所有者的私有资产。要在新机器/新账号上部署，一律换成用户自己的，并先问清楚。
10. **不确定就核实**：路径、进程、端口、接口状态先实测再写进结论；不确定的标"待核实"，不臆造。

---

## 2. 环境事实（跨机器通用）

| 项 | 值 |
| --- | --- |
| 仓库根 | 你克隆下来的目录，下称 `<repo>` |
| 工程目录 | `<repo>\course-site`（所有生成命令都在这里执行） |
| Python | `<repo>\.venv\Scripts\python.exe`（Linux/macOS：`.venv/bin/python`） |
| 本地服务 | `http://127.0.0.1:8123` |
| 浏览器内核 | 自动探测，见 `course-site/_paths.py` 的 `CHROME`；可用 `CHROME_PATH` 环境变量覆盖 |
| ffmpeg | 自动探测 `FFMPEG_BIN`；查不到只影响正式档出音 |
| 密钥文件 | `course-site/config.json`（大模型）、`tts_config.json`（火山 TTS）、`cos_config.json`（腾讯云 COS） |

- 探测自检：`..\.venv\Scripts\python.exe -c "import _paths; print(_paths.CHROME, _paths.FFMPEG_BIN)"`
- 网络要点：本机若有代理，跑脚本/调接口前设 `$env:NO_PROXY='*'`；PowerShell 访问本地或线上地址加 `-Proxy $null`。
- PowerShell 是 pwsh 7，`&&`/`||` 可用；但 Bash 工具在 Windows 上不可用，一律用 PowerShell。

---

## 3. 仓库地图（先看这里再找文件）

```
course-site/
  server.py                 FastAPI 入口、任务状态机、API（/api/config /api/courses /api/provider /api/collage/* ...）
  index.html                网页工作台（主题、风格、内容模式、分发开关）
  workflow.py               标准 V1/V2 九阶段编排（--draft/--final/--auto/--style/--deploy/--fresh）
  run_free.py               自由画布编排（--mode auto/teach/science/--deploy）
  run_collage.py            拼贴编排（--brief 必填，--source 文档 或 --topic）
  beta_orchestrator.py      Beta 实验链路（客观门唯一裁判，3 轮兜底）
  story_orchestrator.py     叙事版（已暂停，勿主动铺开）
  deepseek_gen.py           V1 三阶段生成（METHODOLOGY/SCHEMA_RULES/大纲/逐页闭环）
  deepseek_gen_v2.py        V2 卡通生成
  free_v2_gen.py            自由画布生成器（FREE_BRIEF 契约 + validate_free_page）
  collage_gen.py            拼贴内容生成（模型零坐标零 HTML）
  beta_gen.py / story_gen.py
  lecture_gen.py            讲稿生成（与 TTS 解耦，段数=步数）
  tts_volc.py               火山 TTS：合成、词时间戳、marks 对齐、ffmpeg 拼接、manifest
  build.py / build_v2.py    渲染器：课程 JSON + 模板 → 单文件 HTML
  generator.py              模型配置薄封装（load_config/provider_options/set_active_provider）
  _modes.py                 教学内容模式单一事实源（TEACH/SCIENCE）
  _themes.py                画风皮肤单一事实源（ink/journal/news）
  _paths.py                 Chromium/ffmpeg 跨机器探测
  template.html / template_v2.html / free_v2_template.html / collage_template.html   四个固定 1280×720 播放模板
  validate_course.py        V1 逻辑硬校验
  _geometry_gate.py         自由画布几何门（TOL=4 卡片内、CB=8 越画布）
  _repair_free.py           自由画布定向修复（fixed/improved/failed）
  collage_gate.py           拼贴双视口客观门（1280/375）
  beta_gate.py / story_gate.py
  _verify_structure.py / _verify_structure_v2.py / _e2e_generic.py / _verify_caption.py / _verify_karaoke.py
  _pages_deploy.py          Pages 部署单一事实源（workflow/run_free 共用）
  _build_pages.py           生成 _pages_build（index.html + collage + 根 _worker.js）
  cf_purge.py               清 Cloudflare 边缘缓存（需 CF_API_TOKEN）
  doc_extract.py            教材 PDF/TXT/DOCX 文本提取（pypdf）
  static/courses/           运行时生成的课件落这里，不入库（仓库里为空目录；示例见 examples/）
  static/courses_meta.json  生成时间登记；static/featured.json 精选名单
docs/                       开发手册 / 生成操作手册 / 修改记录 / 设计方案 / 部署手册
cf-tunnel/                  隧道守护、origin 子域、DNS、Pages 域名脚本（token 走 secrets 文件/环境变量）
free-canvas-style/          可移植自由画布风格包（README 里有接入说明）
style-preview/_whiteboard_sample/  白板手绘样张（当前视觉范式，未接主站 CLI）
examples/                   6 个精选示例课件（3 份英语带音频 + 3 份自由画布），回归基准，见 examples/README.md
```

---

## 4. 怎么生成一节课

```powershell
cd <repo>\course-site
$py = "..\.venv\Scripts\python.exe"

& $py workflow.py "主题" --auto --draft              # 草稿：无音频，必出讲稿
& $py workflow.py "主题" --auto --final --deploy     # 正式：TTS + 双门 + COS/Pages
& $py workflow.py "主题" --style v2 --auto --draft   # 卡通版
& $py run_free.py "主题" --mode science --deploy     # 自由画布
& $py run_collage.py --brief "一句话要求" --source "教材.pdf"

# 要平台 native slide（额外产出一份 .slide.json，见 docs/V1输出平台SLIDE.md）
& $py workflow.py "主题" --auto --draft --style v1 --emit-slide
```

- `--auto` 跳过人工确认，是自动化前提；不给 `--auto` 会在终端等输入。
- 断点续跑：每完成一页落盘 `_wf_checkpoint/<主题slug>/`，同主题重跑自动续；`--fresh` 强制从头。
- 产物无需重启服务即可见：`/api/courses` 每次请求实时扫描 `static/courses`。
- 页面/步数概念：一节课 = 多页，每页 = 多个 `data-s` 分步；分步按"认知增量"划分，不是按元素个数。

生成内部阶段（了解即可，排障时用）：大纲 → 逐页闭环生成（单页校验失败回传重试，≤3 次）→ 整份硬校验 → 渲染无音频 HTML → **（可选）导出平台 slide** → 讲稿 →（正式档）TTS + marks 对齐 → 重渲染 → 质量门 →（可选）分发。

---

## 5. 质量门（唯一裁判）

| 场景 | 命令 | 断言重点 |
| --- | --- | --- |
| V1 草稿 | `_verify_structure.py <stem>` | 分步可见性、无横向溢出、不遮挡、无空壳、第一步占比 ≥34% |
| V2 草稿 | `_verify_structure_v2.py <stem>` | 双视口、.page.active 内分步、场景非零宽、无 JS 错误 |
| 自由画布 | `_geometry_gate.py <stem>` | 文字相对最近 `data-card` 越界 ≤4px、越画布 ≤8px、上下留白、JS 错误 |
| 自由画布窄屏 | `_scan_narrow_generic.py <文件名> <标签>` | 375 宽单列、无横向滚动 |
| 拼贴 | `collage_gate.py`（由编排器调用） | 每幕内容完整 + 像素非空白 + 幕内 curStep 递增 + 末步禁用 |
| 正式档 | `_e2e_generic.py <stem>` | 逐 cut 音画同步、标记唯一、字幕、ended 停最后一步 |
| 字幕遮挡 | `_verify_caption.py <stem>` | 字幕与内容可见矩形不相交（1px 容差） |

- 模块调用统一 `verify_xxx(stem, base_url="http://127.0.0.1:8123") -> (ok, errors)`；跑门之前服务必须活着。
- 断言前先等入场动画结束（transform 回 none），否则会把瞬时态误判成越界。

---

## 6. 怎么"模拟用户"验收（不是点鼠标）

用 Playwright 代码化扮演用户：打开课件 → 逐布推进 → 量几何 → 抓 `pageerror`/`console.error`。

- `goto` 用 `wait_until="domcontentloaded"`（不要 `networkidle`）。
- launch 加 `--autoplay-policy=no-user-gesture-required`。
- 桌面 1280 与手机 375 两个视口各跑一遍；窄屏只查横向溢出，不强制改 `position`/`writing-mode`（会破坏主题刻意的竖排/定位）。
- 真实点击验收：`_user_accept.py <stem>`，验证每个按钮/分步可操作、无僵尸按钮。

---

## 7. 不满意怎么改（开发者式闭环）

1. **先定位根因**：用几何门 + Playwright 实测 + 读代码，不靠猜。
2. **内容/某一页不满意**：带具体反馈让模型重生成该页，或直接改该页 JSON 数据后 `build.render` 重渲染。
3. **系统级 bug**（词卡大小、圈画错位、留白、字幕遮挡、音画漂移）：改对应模块（模板/`tts_volc.py`/生成器/门脚本），再 `rerender_all.py` 批量重渲染全部产物。
4. **回归**：重跑对应门 → 不过就按新报错继续改 → 循环到全过。
5. 交付说明里写清：根因、改了哪个文件、为什么这样改、备份在哪。

---

## 8. 产物与列表（为什么不用重启）

- 产物落 `static/courses/`；音频在 `static/courses/audio/<stem>/`（不在仓库）。
- `/api/courses` 实时扫描目录；`courses_meta.json` 记生成时间（重渲染不改 created，最新的排最前）。
- 首页两区：精选与成品 / 草稿箱。`static/featured.json` 是有序文件名数组，调精选只改它，实时生效。
- 判"有完整音频"：`audio/<stem>/manifest.json` 存在且 `full` 非空。
- 链接：本地 `http://127.0.0.1:8123/courses/<stem>.html`。

---

## 9. 提交规则（这个仓库是私有代码库）

提交前必须自查：

```powershell
git status
git diff --cached --stat
```

- **绝不能出现**：`config.json`（含 key）、`tts_config.json`、`cos_config.json`、`cf-tunnel/secrets/*.txt`、任何 `sk-`/`eyJ`/`cfut_` 开头的串。
- 也别提交：`static/courses/audio/`、`*.mp3/*.mp4`、`_backup/`、`_pages_build/`、`_wf_logs/`、`test_records/`、`__pycache__/`、`.venv/`。
  - **唯一例外**：`examples/english-with-audio/audio/**/*.mp3`。示例必须自包含，音频指向本地相对路径，不许改回任何云存储地址。
- 提交信息写清"做了什么 + 为什么"，一次提交一件事。
- 新增依赖要同步 `requirements.txt`；改架构/决策要同步 `docs/项目开发手册.md` 与 `docs/项目修改记录.md`。
- 密钥在脚本里只能这样取：`os.environ.get("CF_API_TOKEN")`、`_paths`、或配置文件；不要写回明文。

---

## 10. 已知坑 / 证伪清单（别重试）

- **账号侧问题改代码无效**：DeepSeek 402、火山 TTS 403/45000030 = 欠费或未授权。
- **别用 `goto networkidle`**；别用 `edge-tts` 调 pitch（变音被否）；别在应用里自建 RBAC（隧道层 Access 已解决）。
- **Direct Upload 的 Pages 不编译 `/functions`**：必须用根 `_worker.js`（advanced mode）。`_worker.js` 只让纯静态走 ASSETS，`/api /courses /beta /story /collage` 回源。
- **该 zone 的 Cloudflare 边缘会无视源站 no-store 强缓存 HTML**：改完必须 `cf_purge.py`，看 `cf-cache-status`。
- **四个播放模板已统一固定 1280×720 + 整体 scale**：不要再引入 `cqw/cqh` 或 `container-type`，会让坐标随视口漂。
- **自由画布不要强制 absolute/writing-mode 修窄屏**：会破坏刻意排版并造新留白。
- **DeepSeek 会在 JSON 字符串里输出未转义裸换行**：`deepseek_gen._parse` 用 `json.loads(strict=False)`，别改回严格模式。
- **白板范式**：模型只填语义 JSON、零坐标，坐标/换行/时间由引擎算；纯文字拉行距是"假满"。
- **Playwright 内核版本**：脚本不写死版本号（`_paths` 自动找），`Executable doesn't exist` 就先 `playwright install chromium`。

---

## 11. 与"原开发机"的差异（读旧文档时必须知道）

`docs/` 与 `course-site\AGENTS.md` 里的这些描述已过时，**以本文件为准**：

| 旧文档写的 | 现在的实际情况 |
| --- | --- |
| 解释器 `...\sandbox_runtime\bases\772984...\python.exe` | 那个目录已被清空，任何调用都崩；用仓库 `.venv` |
| 项目根 `C:\Users\Administrator\Doubao\chats\2026-11-09\new-chat` | 你克隆到哪就是哪，命令用相对路径 |
| Chromium `...\ms-playwright\chromium-1243\chrome-win64\chrome.exe` | 由 `_paths.CHROME` 自动探测，可用 `CHROME_PATH` 覆盖 |
| ffmpeg `C:\ffmpeg\ffmpeg-9.0.2-essentials_build\bin` | 由 `_paths.FFMPEG_BIN` 自动探测，可用 `FFMPEG_BIN` 覆盖 |
| 网页右上角可切两个供应商 | D65 起 `config.json` 的 `ui_providers` 只暴露白名单内的；名单外既不下发也不允许切换 |
| 守护计划任务 / 隧道 PID 等 | 全是那台机器的一次性状态，换机器要重新建，不要照搬 |

---

## 12. 文档指针

按上手顺序排。前两份读完就能干活，后面是追溯用，别先读。

- `docs/MODULES.md`：**模块上手手册**。10 个模块逐个写职责/入口/命令/产出/验收/故障，开头有"任务路由表"，按你要做的事跳读。
- `docs/DEPLOY.md`：人读部署手册（装环境、填密钥、验收、排障表 T1–T11）。
- `docs/项目开发手册.md`：架构原理与模块内部机制。其中 D1–D66 决策流水是**历史记录**，只在追问"为什么这么设计"时查，不要当上手指南读。
- `docs/课件生成操作手册.md`：生成/修/分发课件的操作细节与历史课件清单。
- `docs/项目修改记录.md`：逐次改动流水（最新在最下面），排障时从尾部倒着查。
- `docs/拼贴课件上传生成框架契约_D56.md`：上传文档 → 拼贴成片的接口契约与验收门。
- `docs/V1输出平台SLIDE.md`：V1 课件导出成平台 native slide（`--emit-slide` / `slide_emit.py`）。要送课件到 reach-deck 类平台时只读这一份。
- `docs/新机部署探针.md`：把项目装到**另一台电脑**后远程确认它能否正常干活。`tools/probe_up.ps1`（新机一键起探针+隧道+上报地址）、`tools/probe_where.ps1`（这边取地址）、`tools/deploy_probe.py`（探针本体）、`tools/probe_watch.ps1`（体检看板）。探针必须跑在被监视的机器上；地址经 ntfy 中继自动传递，免手抄。
- `free-canvas-style/README.md`：把这套自由画布风格搬到别的项目时怎么接。
- `course-site/README.md`：工程自身的简要说明（比本文件更早，部分路径按第 11 节替换理解）。

---

## 13. 超出范围时先问人

以下动作影响所有人的账号或不可逆，**先确认再动手**：改生产域名/DNS、删 COS 桶或 Pages 项目、重新签发隧道 token、把仓库转公开、批量删除既有课件、改动计费相关的 TTS 开关。
