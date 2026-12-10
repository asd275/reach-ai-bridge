# 模块上手手册

这份文档是给 AI 用的**干活手册**：每个模块单独一节，写清"它是干什么的、从哪进、跑什么命令、产出落在哪、怎么判断做对了、常见故障怎么认"。

读法：

1. 先读根 `AGENTS.md` 的铁律与环境事实（五分钟）。
2. 从下面的**任务路由表**找到你这一趟要动的模块，只读那一节 + 它列出的 2–4 个文件。
3. 不要从 `docs/项目开发手册.md` 的决策流水（D1–D66）开始读。那是历史，用来解释"为什么这么设计"和"某个坑是怎么踩过的"，读完也做不出一节课，而且很多条已经不适用于当前代码。

## 任务路由表

| 我要做的事 | 去读 | 第一步命令 |
| --- | --- | --- |
| 起服务、看网页工作台 | §1 服务层 | `python -m uvicorn server:app --port 8123` |
| 换模型 / 加供应商 / 找不到浏览器 | §2 配置与模型接入 | `python -c "import generator;print(generator.provider_options())"` |
| 出一节标准白紫课（带语音） | §3 标准 V1 | `python workflow.py "主题" --draft --auto` |
| 出卡通版课 | §4 标准 V2 | `python workflow.py "主题" --style v2 --draft --auto` |
| 出自由画布课（无语音、版式自由） | §5 自由画布 | `python run_free.py "主题" --mode auto` |
| 出杂志拼贴课（可上传教材） | §6 杂志拼贴 | `python run_collage.py --brief "..." --source 书.pdf` |
| 跑实验链路 / 看已暂停的叙事版 | §7 实验链路 | `python beta_orchestrator.py "主题"` |
| 改播放模板、改分步、改画风皮肤 | §8 模板与画布契约 | 先读 `template.html` 的 `applyStep` |
| 判断产物能不能交付 | §9 质量门 | `python _verify_structure.py <stem>` |
| 部署上线、清缓存、隧道挂了 | §10 分发与部署 | `python _build_pages.py` |
| 碰到白板/剧情样张/废弃模块 | §11 存档与已停用 | 只读参考，别接主线 |

## 0. 所有模块共用的前提

工作目录固定在 `course-site/`，解释器用工程自带的 venv，不要用系统 python（系统里没有 fastapi）：

```powershell
cd course-site
$py = "..\.venv\Scripts\python.exe"
```

四个不能违反的公共约束：

- **画布固定 1280×720 + 整体等比缩放。** 不许引入 `cqw/cqh`、`container-type`，会让坐标随视口漂。
- **质量门是唯一裁判。** 门返回 `ok=False` 就继续修，不许"看着差不多"就交付。
- **验收用 Playwright，不是人点鼠标。** 判据要能写成数字（越界几像素、JS 错误几条）。
- **产物落 `static/courses/`。** 列表接口每次扫描自动登记，不需要重启服务。
- **验收脚本默认连 `http://127.0.0.1:8123`。** 跑任何门（`_verify_structure`、`_e2e_generic`、`_geometry_gate`、`collage_gate`）之前，先按 §1 起服务，否则报的是连接失败，不是课件问题。

## 1. 服务层（`server.py` · `index.html` · 任务态 JSON）

**职责**：FastAPI 入口，把网页上的操作翻译成子进程，并维护任务状态；前端工作台在 `index.html`。

| 项 | 内容 |
| --- | --- |
| 入口 | `server.py`（1124 行），`uvicorn server:app` |
| 输入 | 网页表单 / HTTP 请求 |
| 输出 | 启动 `workflow.py`、`run_free.py` 等子进程；任务态写 `wf_tasks.json`、`beta_tasks.json`、`story_tasks.json`、`collage_tasks.json`、`jobs.json` |
| 路由 | 22 条：`/api/jobs`（增查 + intake/outline/approve）、`/api/workflow`、`/api/beta`、`/api/story`、`/api/collage/*`、`/api/config`、`/api/provider`、`/api/courses`、`/` |
| 关键点 | `POST /api/workflow` 用 `Popen` 跑 `workflow.py --auto`，日志落 `_wf_logs/<id>.log`；启动时按 pid 认领孤儿任务；`/courses/*.html` 加 no-cache |

跑一次：

```powershell
$py -m uvicorn server:app --host 127.0.0.1 --port 8123
```

验收（三条都要过）：

- `GET /api/config` 返回 200，`providers` 非空。
- `GET /api/courses` 返回数组，条数与 `static/courses/*.html` 对得上。
- `GET /` 返回 200。

常见故障：

- 8123 无监听但进程在：守护脚本的解释器路径失效（历史上踩过，见 D64）。直接看 `cf-tunnel/守护课件服务.ps1` 的 `$pythonExe` 是否指向一个被清空的沙箱目录。
- `POST /api/provider` 返回 `ok:false`：目标供应商不在 `config.json` 的 `ui_providers` 白名单里。
- 工作流停在"等待 intake 确认"：`--auto` 没带，或前端没调 approve。

## 2. 配置与模型接入（`generator.py` · `_paths.py` · 三份配置）

**职责**：把所有模型调用收口成"读配置 → 扁平参数"，让下游生成器零改动；同时解决跨机器的可执行文件路径。

| 项 | 内容 |
| --- | --- |
| 入口 | `generator.py`：`load_config()` / `provider_options()` / `set_active_provider()` / `_ui_whitelist()` |
| 配置 | `config.json`（providers 字典 + `active_provider` + `ui_providers`）、`tts_config.json`、`cos_config.json`；仓库里只有 `*.example.json` |
| 路径探测 | `_paths.py`：`CHROME`、`FFMPEG_BIN`（顺序：环境变量 → ms-playwright → 系统 Chrome/Edge；找不到返回 `None`） |
| 白名单语义 | `ui_providers` 里的名字才会出现在前端选择器里，也只能被 `POST /api/provider` 切过去 |

跑一次：

```powershell
$py -c "import generator, json; print(json.dumps(generator.provider_options(), ensure_ascii=False))"
$py -c "import _paths; print(_paths.CHROME); print(_paths.FFMPEG_BIN)"
```

验收：`provider_options()` 返回 1 项（deepseek）；`_paths` 两个值打到真实路径。刚克隆仓库、还没复制 `config.json` 时 `provider_options()` 返回 `[]` 属正常。

常见故障：

- DeepSeek 402 / 火山 TTS 403、45000030：账号欠费或未授权，改代码无效。
- Playwright 报 `Executable doesn't exist`：先 `playwright install chromium`，或设 `CHROME_PATH` 指系统 Chrome。
- 改了 `config.json` 但界面没变：`ui_providers` 没同步，或服务没重启（config 在启动时读一次）。

## 3. 标准 V1（白紫经典，带完整语音）

**职责**：九阶段把主题加工成"可交互、分步、音画同步"的单文件 HTML。

| 项 | 内容 |
| --- | --- |
| 入口 | `workflow.py`（627 行，`run_workflow()`） |
| 组成 | `deepseek_gen.py`（大纲 + 逐页闭环）、`_modes.py`（教学/科普两套提示词）、`validate_course.py`（逻辑硬校验）、`build.py`（渲染）、`lecture_gen.py`（讲稿）、`tts_volc.py`（TTS + marks 对齐） |
| 输入 | 主题字符串（或 `--outline 大纲.json`） |
| 输出 | `static/courses/<stem>.html`、`static/courses/audio/<stem>/lecture.json`；正式档还多一条 `full.mp3` + `manifest.json` |
| 阶段 | 0 需求澄清 → 1 大纲 → 2 逐页闭环（单页失败回传重试 ≤3）→ 3 整份校验 → 4 渲染无音频 → 5 讲稿 → 6 门（草稿）/ TTS（正式）→ 7 重渲染注入音频 → 8 双门验收 → 9 分发 |

跑一次：

```powershell
$py workflow.py "非谓语动词 句子解剖" --draft --auto
$py workflow.py "非谓语动词 句子解剖" --final --auto          # 要 TTS 账号可用
$py workflow.py "主题" --draft --auto --deploy                # 顺带部署 Pages
```

验收：

```powershell
$py _verify_structure.py <stem>     # 结构/几何：分步可见性、横向溢出、遮挡、空壳
$py _e2e_generic.py <stem>          # 通用验收：需要 audio/<stem>/manifest.json
```

常见故障：

- 生成阶段 JSON 解析失败：模型在字符串里输出裸换行，解析用 `json.loads(strict=False)`，别改回严格模式。
- 整份校验不过：多为 div 不平衡或分步首步不可见，看 `validate_course.py` 的具体报错，别绕过门。
- 正式档没音频：TTS 账号受限时整条链路停在阶段 6，草稿档（`--draft`）零 TTS，可先交付草稿。

## 4. 标准 V2（卡通版）

**职责**：同一套九阶段，换 V2 模板与卡通渲染（内联 SVG，人物/场景由模板函数拼，模型不写裸 `<path>`）。

| 项 | 内容 |
| --- | --- |
| 入口 | `workflow.py --style v2` → `deepseek_gen_v2.py` + `build_v2.py` + `template_v2.html` |
| 输出 | 同 V1，`<stem>.html` 内联 SVG 场景 |
| 注意 | `build_v2.py` 里的 `scene_portrait / scene_meeting / scene_building / scene_flow / scene_compare` 是场景原语，改视觉从这里改 |

跑一次：

```powershell
$py workflow.py "马克思思想入门" --style v2 --draft --auto
```

验收：同 V1（`_verify_structure.py`）。另外抽一页看人物是否被裁切、比例是否失真。

## 5. 自由画布（无语音，版式自由）

**职责**：模型直接写 HTML/CSS/JS，每页版式必须不同；几何门兜底"文字不越卡片、不出画布"，不过就定向修复重试。

| 项 | 内容 |
| --- | --- |
| 入口 | `run_free.py`（156 行，`main(topic, content_mode, deploy)`） |
| 组成 | `free_v2_gen.py`（FREE_BRIEF 契约 + `validate_free_page`）、`free_v2_template.html`、`_geometry_gate.py`、`_repair_free.py`、`lecture_gen._FreeStepParser` |
| 输入 | 主题 + `--mode auto|teach|science` |
| 输出 | `static/courses/free_<时间戳>.html` + `audio/<stem>/lecture.json`（无 mp3） |

跑一次：

```powershell
$py run_free.py "为什么天空是蓝色的" --mode science --deploy
```

验收（几何门需要 8123 在跑，它按 URL 抓页面）：

```powershell
$py _geometry_gate.py <stem>
```

判据：文字相对最近 `data-card` 越界 ≤4px、越画布 ≤8px、上下留白合理、JS 错误 0。

常见故障：

- 门报"文字越卡片"：让模型改版式（缩小字号/改布局），不要用 CSS 裁切糊过去。
- 页面同质：`layout_diversity_context` 会把已用版式作为负面清单传给模型，若仍重复，说明提示词里版式自由度被收得太紧。
- 窄屏崩：`free_v2_template.html` 有通用窄屏规则，别用 absolute 硬摆去"修"窄屏，会造新留白。

## 6. 杂志拼贴（可上传教材文档）

**职责**：确定性拼贴引擎 + 模型只填语义 JSON，幕内"点一下贴入一个元素"。

| 项 | 内容 |
| --- | --- |
| 入口 | `run_collage.py`（`main()`，参数 `--topic --brief --source --out-html --out-json --out-script --max-rounds`） |
| 组成 | `collage_gen.py`（两阶段：大纲 → 分步内容，零坐标零 HTML）、`collage_template.html`（12 场景 + 5 布局，`cur/curStep` 两级状态机）、`collage_gate.py`、`collage_orchestrator.py`、`doc_extract.py` |
| 输入 | `--brief`（一句话要求，必填）+ `--source`（PDF/TXT/DOCX 教材） |
| 输出 | `static/collage/*.html` + 讲稿 |

跑一次：

```powershell
$py run_collage.py --topic "工业革命" --brief "给高一学生讲工业革命的三个层面" --source "教材.pdf"
```

验收：

```powershell
$py -c "import collage_gate; collage_gate.run_collage_gate(r'file:///<绝对路径>.html')"
```

判据：内容完整 + 像素非空白（`MIN_INK_RATIO=0.35`）+ 幕内 `curStep` 递增 + 末步禁用 + prev 可回退。

常见故障：

- `step_issues` 类报错属引擎/外壳问题，编排器会直接停下不重试——这时修引擎，别反复重跑模型。
- 模型输出坐标或 HTML：`collage_gen` 的 normalize 会拒绝，让它只填语义。
- 上传文档提取为空：扫描件 PDF 没有文本层，`pypdf` 抽不出字，需要先 OCR（当前没有这条链路）。

## 7. 实验链路（Beta · 叙事版）

**职责**：Beta 是完全放开的重实验链路，客观门是唯一裁判，最多 3 轮修复；叙事版是滚动分幕 scrollytelling，**已暂停**。

| 项 | 内容 |
| --- | --- |
| 入口 | `beta_orchestrator.py`（`run_beta(topic, max_rounds=3)`）、`story_orchestrator.py`（`run_story()`） |
| 组成 | `beta_gen.py / beta_gate.py / story_gen.py / story_gate.py`，产物在 `static/beta/`、`static/story/` |
| 状态 | Beta 可用（实验）；叙事版只存档，不要主动铺开 |

跑一次：

```powershell
$py beta_orchestrator.py "天空为什么是蓝的"
```

验收：`beta_gate` 返回 `ok=True`；不通过时看它给的 `diagnose()` 结论，按结论改，别凭感觉重跑。

## 8. 模板与画布契约（四个播放模板共用）

**职责**：所有课件最终都是"一个 HTML + 固定画布 + 分步状态机"。这节是它们共用的契约，改模板前必读。

| 项 | 内容 |
| --- | --- |
| 四个模板 | `template.html`（V1）、`template_v2.html`（V2 卡通）、`free_v2_template.html`（自由画布）、`collage_template.html`（拼贴 Canvas） |
| 画布 | `.stage` 不做容器查询，`.sheet` 固定 `width:1280px;height:720px;transform-origin:0 0`，结尾 `fitCanvas` 用 `contain` 缩放居中 |
| 分步 | 纯 class 切换（`:not(.show)`）+ `applyStep(si)`；不许用 `display:none` 直接藏再靠 JS 猜状态 |
| 数据契约 | 内联 `const PAGES`（页/步/组件）、`const AUDIO = {full, cuts, steps}`（`cuts` 是秒级切点，`steps` 是每句对应的页/步）、`audio/<stem>/lecture.json`（`steps[]` 文本） |
| 画风皮肤 | `_themes.py` 的 `THEMES={ink,journal,news}` + `ENGINE_CONTRACT`，换皮肤只改这里，不改模板结构 |

改模板的验收姿势：多视口（1920 / 1366 / 900 方形 / 414 竖屏）下内部元素 offset 坐标必须 100% 一致，零横向溢出、零 JS 错误；分步与翻页照常。

禁区：不要把 `cqw/cqh`、`container-type` 引回来；不要为窄屏重排加 `@media` 单列（会把课堂投影版式改掉）。

## 9. 质量门体系

**职责**：把"看起来还行"换成数字判据。每个链路至少一门，门不过不许交付。

| 门 | 命令 | 判据 |
| --- | --- | --- |
| 逻辑硬校验 | `validate_course.py`（被 workflow 调用） | div/inline 平衡、安全扫描、组件范围、分步首步可见 |
| 标准结构/几何 | `$py _verify_structure.py <stem>` | 桌面+手机：分步可见性、横向不溢出、不遮挡、无空壳、字号正常、JS 错误 0 |
| 通用验收（带音频） | `$py _e2e_generic.py <stem>` | 同上 + `manifest.json` 的 cuts/markers 对齐 |
| 自由画布几何 | `$py _geometry_gate.py <stem>` | `TOL=4` 卡片内越界、`CB=8` 越画布、`gap_limit=25` 上下留白、JS 错误 0 |
| 拼贴双视口 | `collage_gate.run_collage_gate(url)` | 1280 与 375 两档：内容完整、像素非空白（0.35）、分步推进、末步禁用 |
| 叙事双视口 | `story_gate.py` | 同上思路，叙事版已暂停 |
| Beta 客观门 | `beta_gate.py` | 由 `beta_orchestrator.diagnose()` 解读 |

共同约定：

- 门报错就进修复循环（定向修复 → 重测），最多 3 轮；3 轮后仍不过，停下报告，不许硬交付。
- 门只兜客观错误（越界、空白、JS 错误、状态机不推进），不评判"好不好看"。审美取舍交给人。
- 加新门要先能给出**可复现的数字**，否则不算门。

## 10. 分发与部署

**职责**：把课件搬到公网。当前是"静态 Pages + 动态回源"的分离架构。

| 项 | 内容 |
| --- | --- |
| 单文件部署 | `_pages_deploy.py`：`deploy_html_to_pages(html_path, project_name="awe-course")`，把 HTML 拷成临时 `index.html` 后 `npx wrangler pages deploy` |
| 整站构建 | `$py _build_pages.py`：生成 `_pages_build/`（index.html + collage + 根 `_worker.js`） |
| Worker 契约 | 回源前缀 `/api /courses /beta /story /collage` 走 `https://origin.raysun.asia`；其余纯静态走 `env.ASSETS`；`/api` 响应 `no-store`，产物 `max-age=300` |
| 边缘缓存 | `$py cf_purge.py --all`（整 zone）或 `--home`；该 zone 会无视源站 no-store 强缓存 HTML，改完必须清 |
| 音频托管 | `upload_cos` + `cos_config.json`，音频进腾讯云 COS，manifest 的 `full` 换 COS URL 后重渲染 |
| 隧道 | `cf-tunnel/` 下的守护脚本 + `secrets/cloudflared-token.txt`（不进仓库） |

整站上线：

```powershell
$py _build_pages.py
npx wrangler pages deploy _pages_build --project-name awe-course --branch main
$py cf_purge.py --all
```

验收：

- 外网首页 200。
- 外网随便点一个 `/courses/<stem>.html`，返回的是**真实课件内容**（不是首页 HTML）。这是历史上最贵的坑：worker 只回源 `/api` 时，ASSETS 找不到课件就回退返回首页，表现成"点课件闪退回首页"。
- `cf-cache-status` 不是 HIT（清缓存后）。

常见故障：

- `npx wrangler` 卡在依赖确认几分钟无输出：用系统 `npx.cmd --yes` 并设 `CI=1`。
- 部署成功但外网还是旧版：边缘强缓存，跑 `cf_purge.py --all`，别反复重部署。
- Python `urllib` 访问源站被 CF 403：默认 UA 被拦，请求要带 Mozilla UA。

## 11. 存档与已停用（只读参考）

| 位置 | 是什么 | 状态 |
| --- | --- | --- |
| `style-preview/_whiteboard_sample/` | 白板手绘"长出来"范式：逐笔书写、笔尖跟随、满版排版引擎 | 当前视觉主线，**未接入主站 CLI** |
| `free-canvas-style/` | 可移植的自由画布风格包（模板 + 渲染器 + 独立几何门） | 可搬去其他项目，已打 zip |
| `course-site/drama-samples/电车难题-v1.html` | 剧情互动样张（单连续场景 + 分支） | 样张，未接链路 |
| `_gen_theme_samples.py` | 早期画风样张生成 | 画风方向已弃，文件留存 |
| `story_*` | 滚动分幕叙事版 | **已暂停**，只存档 |
| 各种 `_verify_*` / `_check_*` / `_diag_*` | 一次性验收与诊断脚本 | 按需复用，别当主链路入口 |

接这些之前先确认：它是不是已经被更晚的决策取代。判断依据见 `docs/项目修改记录.md` 尾部（最新在最下面）。

## 12. 一句话原则

改任何模块之前，先问三个问题：

1. 这个行为有没有对应的质量门？没有就先补判据，再改代码。
2. 改完换一台机器还跑得起来吗？（路径、密钥、编码，一律走探测或环境变量）
3. 这次改动要不要同步到 `docs/项目修改记录.md` 和《项目开发手册》？架构级才进手册，运维级进修改记录。
