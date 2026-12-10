# AGENTS.md — 给任意代码智能体（Codex / DeepSeek harness / 豆包等）的交接总控文档

> **【移植版提示 · 先读这段】本文件保留的是原开发机的历史版本，里面的绝对路径、解释器位置、PID、隧道/域名都是那台机器的一次性状态，在本仓库里不成立。**
> - 仓库跨机器版的执行手册在**仓库根**的 `AGENTS.md`，环境、命令、路径换算以它为准。
> - 需要替换的对应关系：解释器 → `<repo>\.venv\Scripts\python.exe`；Chromium → `course-site/_paths.py` 的 `CHROME`；ffmpeg → 同文件的 `FFMPEG_BIN`；项目根 → 你克隆的位置。
> - 安全边界同样适用：配置文件里的密钥只读不显，不提交。

> **怎么用这份文档**：你是一个被授权在本机工作的代码智能体。用户只会给你这份文档 + 本地执行权限，然后要求你"用我那套流程生成高质量分步课件"。请先完整读完本文件，再动手。
> 本文件假设你对项目**零上下文**：所有路径、命令、规则、质量标准、返工方法都写在这里，不要依赖"你应该懂的"。
> 配套深度参考（需要原理/决策细节时再读）：`docs/项目开发手册.md`、`docs/课件生成操作手册.md`。

---

## 0. 你的目标与身份

- 目标：用**已固化的生产流程**（标准 V1/V2 走 `workflow.py`，自由画布走 `run_free.py`，杂志拼贴走 `run_collage.py`），产出"可交互分步、画面不溢出不裁切"的课件，自动放进网站、保留记录，并把可访问链接交给用户。白板手绘是当前视觉主线（D57-D59），在 `style-preview/_whiteboard_sample/` 打磨、尚未接入本站 CLI。
- 内容分两种模式：**教学模式**（teach，系统讲解、可带 TTS 真人语音、音画严格同步）与**科普模式**（science，客观叙述、不讲课、不套内置方法论）；非语法主题默认科普。分步交互在两种模式下都保留。
- 你的角色是**开发人员**，不是操作员：你在仓库里读写代码/数据、用终端跑脚本、调模块，像写程序和调试一样迭代。
- 支持任意学科（已验证英语语法、语文修辞、生物、思政、哲学等）；非英语/非语法主题禁用内置英语方法论。

---

## 1. 铁律（违反即返工）

1. **只用终端 + 文件，禁止模拟鼠标键盘 / GUI 自动化**：不要去点界面、不要用 computer use 操控鼠标。所有操作都通过命令行执行脚本、直接编辑代码或数据文件完成。理由：GUI 操作依赖坐标、怕弹窗、不可复现；代码/终端操作确定、可复现、可版本管理。
2. **不引入用户系统、不引入数据库**：任务状态存内存或本地 JSON 文件，保持单进程、零/极低服务器成本。
3. **凭证只在本机读取，绝不打印、不外传、不写进任何前端或公开产物**。需要时从配置文件读取，回复中只描述"已读取配置"，不要回显 key/secret。
4. **改任何文件前先备份**：备份放 `_backup/`，命名说明用途。
5. **质量门不过的产物不分发**：必须按第 6、7 节闭环到通过，再交付。
6. **不要重写已验证模块**：优先复用 `workflow.py` 及现有脚本；有 bug 改根因，不做绕过补丁。

---

## 2. 环境事实（本机实测，路径直接照用）

| 项 | 值 |
| --- | --- |
| 项目根 | `C:\Users\Administrator\Doubao\chats\2026-11-09\new-chat` |
| 网站工程（你的工作目录） | `C:\Users\Administrator\Doubao\chats\2026-11-09\new-chat\course-site` |
| Python 解释器（完整路径） | `C:\Users\Administrator\AppData\Local\Doubao\User Data\sandbox_runtime\bases\772984f6fd3a8ae0ae7d2422cd7c2bfa\python\python.exe`（Python 3.13） |
| 本地服务 | `http://127.0.0.1:8123` |
| 外网入口地址 | `https://awe.raysun.asia`（Pages 边缘 worker 接管，动态路径回源） |
| 自动化浏览器 Chromium | `C:\Users\Administrator\AppData\Local\ms-playwright\chromium-1243\chrome-win64\chrome.exe` |
| ffmpeg / ffprobe | `C:\ffmpeg\ffmpeg-9.0.2-essentials_build\bin` |

- 凭证文件（都在 `course-site` 目录，只读取、不回显）：
  - `config.json` — DeepSeek 内容模型（api_key / base_url / model）
  - `tts_config.json` — 火山豆包 TTS（api_key、resource_id=seed-tts-2.0、speaker=Tina 老师）
  - `cos_config.json` — 腾讯云 COS（小写键 secret_id / secret_key / region / bucket）
- 关键目录：
  - 产物 HTML：`static\courses\`；课件音频：`static\courses\audio\<stem>\`
  - 持久化登记：`static\courses_meta.json`；精选名单：`static\featured.json`；工作流日志：`_wf_logs\`
  - 工作流运行态持久化：`wf_tasks.json`（D46，重启按 pid 认领）；剧情样张：`drama-samples\电车难题-v1.html`
  - 多任务并发（D47）：多任务横幅、产物随机后缀、checkpoint 按 run id 隔离、_pid_alive 走 tasklist、orphan 标志
  - 以人为本（D48）：FREE_BRIEF 改一页一核心论点、不设硬字符红线；顶部 topbar2 改浮动页码徽章、freecanvas 高度 676；窄屏 CSS 自动放开 height/flex、重置 grid 列行、收窄大 padding；新产物 free_11141756457508（11 页 45 步）
  - DeepSeek 对比（D49）：monkey-patch load_config 强制 deepseek 跑同主题，出 free_11142000407036（9 页 26 步）；`deepseek_gen._parse` 改 `json.loads(strict=False)` 容忍未转义控制字符；窄屏再补 svg 按比例自适应、图片容器防塌缩两规则（已进模板）；单页平均字数两模型几乎相同（285 vs 288），差异在 GPT 拆 58 小卡片、DS 用 31 大容器
  - 杂志拼贴（D53-D56）：成片 `static/collage/`、上传源文件留档 `static/collage/source/`、拼贴任务态 `collage_tasks.json`；分离部署目录 `_pages_build/`（含根 `_worker.js`）
  - 白板手绘（D57-D59，在 style-preview 下）：样张三目录 `..\style-preview\_whiteboard_sample\`；PDF 精确素材 `..\style-preview\_pdf_clips\`（12 张+manifest，pypdfium2 提取）、整页高清渲染 `..\style-preview\_pdf_render\`
- 网络要点：本机命令行直连外部服务时设 `$env:NO_PROXY='*'`（系统默认走 mihomo 代理，调用 DeepSeek/火山需绕过）；Playwright 用 `wait_until="domcontentloaded"`（不要用 networkidle），启动参数加 `--autoplay-policy=no-user-gesture-required`。

---

## 2.5 模块速查表（历史速查，含已停用条目）

> **现状以 `docs/MODULES.md` 为准**（十个模块的职责/命令/产出/验收/故障）。本节保留的是按成果条目排的定位表，里面混有已停用或只作存档的东西（`drama-samples`、`_gen_theme_samples`、`story_*`），读的时候注意状态列。要动手改哪个模块，走 MODULES 的任务路由表。

| 模块 | 职责 | 关键输入 → 输出 / 何时用 |
| --- | --- | --- |
| `server.py` | FastAPI 入口、状态机、API 路由 | 网页请求 → 启动 workflow/run_free 子进程；含 content_mode 校验、--deploy 透传 |
| `index.html` | 生成器前端 | 主题/风格/内容模式/分发开关 → POST /api/workflow；V1/V2 下内容模式置灰 |
| `generator.py` | 模型薄封装 | 读 config.json → 扁平 api_key/base_url/model，下游零改动 |
| `deepseek_gen.py` | 标准 V1 三阶段生成 | 主题 → 大纲/逐页；`detect_mode` 分类教学/科普，按 mode 取 _modes 常量 |
| `_modes.py` | **内容模式单一事实源** | TEACH/SCIENCE 两套 system/rules/methodology/contract；keyword_guess 兜底 |
| `_themes.py` | **画风皮肤单一事实源** | THEMES={ink,journal,news} 三套 root_css/extra_css/model_brief + 共用 ENGINE_CONTRACT；换皮肤只改这里 |
| `_gen_theme_samples.py` | 画风样张生成 | 固定知识点/内容任务，两模型各生成单页；JSON 闭环重试、主题 CSS 注入（画风方向已弃，文件保留） |
| `drama-samples\电车难题-v1.html` | **剧情互动样张（D46）** | 单文件内联 SVG 单连续场景+JS 状态机，camera 运镜、火车沿 path、两分支、哲学层，无旁白 |
| `wf_tasks.json` | **工作流运行态持久化（D46）** | 任务可序列化字段含 pid，server 启动认领孤儿；Popen/文件对象不写 |
| `_verify_drama.py`/`_verify_resume.py`/`_seed_wf_state.py` | D46 验证与衔接 | 剧情多视口全分支 / 恢复横幅接回 / 升级前任务手工补盘 |
| `_verify_multi_resume.py`/`_test_multi_recover.py` | D47 多任务验证 | 多任务横幅逐条接回（Playwright）/ 后端 running/failed 隔离测试 |
| `free_v2_gen.py` | 自由画布生成器 | 大纲 → 逐页自由 HTML；FREE_BRIEF 以人为本、676/1224 边界、正常流、标签闭合校验 |
| `free_v2_template.html` | 自由画布播放模板 | 固定 1280×720 画布+等比缩放；`:not(.show)` 纯 class 分步；窄屏通用规则（max-width/width:auto/flex-column/svg 按比例/图片容器防塌缩） |
| `lecture_gen.py` | 讲稿生成（与 TTS 解耦） | 课件 HTML → lecture.json，段数=步数；free 用 _FreeStepParser，口吻随 mode |
| `build.py` / `build_v2.py` | 标准 V1/V2 渲染器 | 课程 JSON+模板 → 单文件 HTML，可注入音频/讲稿 |
| `template.html` | 标准 V1 播放模板 | render/applyStep/音频主时钟/圈画/导航 |
| `validate_course.py` | 标准 V1 逻辑硬校验 | div 平衡、安全扫描、组件范围、分步首步可见 |
| `tts_volc.py` | 火山 TTS 完整音轨 | 讲稿 → full.mp3+词时间戳+marks 对齐（当前账号阻塞，待恢复） |
| `_geometry_gate.py` | 自由画布几何门 | 逐 si+多视口，TOL=4 卡片内越界、CB=8 越画布；横屏，窄屏另跑 |
| `_repair_free.py` | 自由画布自动修复 | repair_page 三态、改善即写回，遍历所有 si |
| `_pages_deploy.py` | **Pages 部署单一事实源** | HTML → wrangler pages deploy → pages.dev 地址；workflow/run_free 共用 |
| `cf_purge.py` | Cloudflare 边缘缓存清除 | 内容更新后 purge；`--home` 清首页，无视 no-store 强缓存的兜底 |
| `run_free.py` | 自由画布端到端编排 | resolve_mode→大纲→逐页→几何门修复→讲稿→可选 --deploy |
| `workflow.py` | 标准 V1/V2 九阶段编排 | 草稿/正式，--deploy 走 COS+Pages；deploy_pages 收口到 _pages_deploy |
| `_narrow.py` / `_user_accept.py` | 窄屏复测 / 真实点击验收 | 480 宽溢出检测 / 全链路真实点击（保留工具） |
| `_rerender.py` / `_resume_fix.py` | 模板重组 / 断点续修 | 最新外壳重组 section / 已落盘产物续跑修复+讲稿 |
| `collage_template.html` | **确定性拼贴引擎（D53/D54，幕内分步）** | 固定 1280×720 纯 Canvas；12 场景（含 sailboat/compass）+5 布局；cur/curStep 两级状态机、元素按 steps 逐个贴入、字幕安全带；占位符 __TITLE__/__DATA__ |
| `collage_gen.py` | 拼贴 GPT 生成器（GPT 零坐标零 HTML） | 主题 → 两阶段分步 JSON；normalize_step/normalize 逐幕逐 step 校验、repair_scene 定向重出 |
| `collage_gate.py` | 拼贴双视口客观门（1280/375） | A 满版内容完整性+像素非空白，B 分步交互（curStep 递增/步末换幕/prev 回退/末步禁用）；MIN_INK_RATIO=0.35 |
| `collage_orchestrator.py` | 拼贴闭环编排（max_rounds=2） | 生成→门→数据级定向修复→重测；step_issues 等引擎/外壳问题停下不无效重试 |
| `_build_pages.py` | **构建 Pages 分离部署目录（D55 起，D62 改路由）** | 生成 `_pages_build`（index.html + collage + 根 `_worker.js` advanced mode）；内嵌 worker 决定回源前缀，纯文件复制不改源文件 |
| `_build_collage_index.py` | 拼贴索引生成器 | 扫描 static/collage 生成 index.html（title 正则、标注分步/幕级、文件大小） |
| `_verify_collage_section.py` | 主列表分区验证 | Playwright 渲染确认"杂志拼贴"分区、零 JS 错误 |
| `cf-tunnel/_setup_origin.py` | **D55 建 origin 子域 + 更新隧道 ingress** | origin.raysun.asia CNAME 到隧道、ingress 升 version 1 |
| `cf-tunnel/_diag_routing.py` | 路由只读诊断 | DNS 冲突/Worker/页面规则/规则集/ingress（规则集 token 权限不足） |
| `cf-tunnel/_pages_domain2.py`、`_switch_dns.py` | Pages 自定义域名绑定 | 用 wrangler OAuth（pages:write）加域名、把 CNAME 改指 awe-course.pages.dev |
| `拼贴课件上传生成框架契约_D56.md` | **D56 上传文档生成链路框架（已落地）** | 用户上传文档+一句话 → 后端提取 → 现有 GPT(reachllm/gpt-5.6-sol) 编排 → 拼贴成片；含接口契约、动效/音效规格、缺口清单、验收门 |
| `..\style-preview\_whiteboard_sample\满版白板_商鞅变法.html` | **D59 白板手绘满版引擎（样张三目录，未接入本站）** | 语义数据 SCENE_DATA 零坐标 + 三布局求解器（columns/portrait/banner）自动分栏/换行/算坐标/分配时间；逐笔书写、笔尖跟随、常驻/临时笔记、圈画、纸色擦除 |

> **分离架构铁律（D55 起，D62 修正回源范围）**：Direct Upload 下 `/functions` 不被编译（"No Functions. Shimming"），必须用根 `_worker.js`。worker 仅让首页等纯静态走 `env.ASSETS.fetch`，动态产物前缀 `/api /courses /beta /story /collage` 全部回源 origin.raysun.asia（D62 前只回源 /api，导致外网点课件被 ASSETS 回退成首页"闪退"）；Python urllib 默认 UA 被 CF 403，须设 Mozilla UA。
> **D57-D59 白板范式铁律**：模型只填语义 JSON、零坐标，坐标/换行/时间由引擎算；纯文字在不编造前提下填不满，拉行距是假满，真正写满需图文结合（已暂停）。

---

## 3. 授权门（权限）

- 网站的"执行/写"入口在**隧道层由 Cloudflare Access 保护**：请求在到达 uvicorn 之前就被拦截，只有用户亲自授权的身份才能放行触发任务。
- **公网看成品（GET、打开课件、`/api/courses`）保持开放**；写/执行（`/api/workflow`、`/api/jobs` 等）必须经过授权。
- 你在本机通过回环 `127.0.0.1` 工作，不受 Access 影响；但不要把任何写入口改成无鉴权公开，也不要在应用内自建一套登录/RBAC 系统（重且易漏，Access 已在更外层解决）。
- 动手前先确认：本地服务可访问、自己具备文件与命令执行权限。若 Access 尚未配置或状态不明，在交付说明里如实标注，不要假装已生效。

---

## 4. 核心动作 A — 怎么生成课

在 `course-site` 目录用终端执行（**不点鼠标、不打开网页点按钮**）：

```powershell
# 草稿档：不做语音（零 TTS 成本），跑结构/几何门，用于反复打磨
python workflow.py "你的主题" --auto --draft

# 正式档：含连贯 TTS + 双质量门，出成品
python workflow.py "你的主题" --auto --final

# 正式档并分发（音频上北京 COS + 部署 Cloudflare Pages）
python workflow.py "你的主题" --auto --final --deploy

# V1 额外产出一份平台 native slide（1600×900），产物 static/slides/<stem>.slide.json
python workflow.py "你的主题" --auto --draft --style v1 --emit-slide

# 只对已有 HTML 导出 slide，不重新生成课程
python slide_emit.py "某个课件.html" "输出.slide.json"
```

- `--emit-slide` 只支持 `--style v1`；原理（为什么量浏览器而不是解析 JSON）、四个坑、验收方法见 `docs/V1输出平台SLIDE.md`。

- `--auto` 让流程跳过人工 `input` 确认，是被自动触发的前提。
- `workflow.py` 内部 9 阶段（自动完成，了解即可）：
  1. 大纲（`deepseek_gen.plan_outline`）
  2. 逐页闭环生成：每页 `gen_page` → 单页校验不过就把错误回传重试（最多 3 次，第 3 次干净上下文）→ 逻辑通过后用 `measure_page_first_step` 测第一步几何占比，<0.34 反馈重生成（治第一步大片空白）
  3. 整份 `check` 硬校验（错误非空即失败）
  4. 渲染无音频 HTML（产物名 `wf_<时间戳>`）
  5. `lecture_gen` 生成连贯口语讲稿
  6. 正式档：`tts_volc.synth_course` 跑火山 TTS + 自动 marks 词级对齐（个别对不齐的标记容错 dropped，不中断）
  7. 重渲染，注入音频与 markers
  8. 双质量门（见第 5 节），不过抛错、不分发
  9. 可选 `--deploy`：`upload_cos` 传音频到北京 COS、改 manifest 重渲染，`deploy_pages` 用 wrangler 部署 Pages
- 草稿档在第 5 阶段后接结构门即返回，不做 TTS。

**自由画布（free，布局全放开、强制每页版式不同）用 `run_free.py`**：

```powershell
# 自动判断内容模式（默认），跑逐页几何门+自动修复+讲稿
python run_free.py "你的主题"

# 指定教学/科普模式
python run_free.py "你的主题" --mode science

# 生成并部署到 Cloudflare Pages（用户选 Pages 就必须部署上）
python run_free.py "你的主题" --mode science --deploy
```

- 流程：`resolve_mode` → 大纲 → 逐页自由 HTML（含标签闭合/单页校验）→ 几何门逐态多视口 → 不通过自动修复（改善即写回，不中断）→ `lecture_gen` 讲稿（段数=步数）→ 可选 `--deploy` 走 `_pages_deploy`。
- 自由画布固定 1280×720 设计画布、等比缩放；正常流优先、absolute 仅装饰，从机制上根治溢出与裁切。

**杂志拼贴（collage，D53-D56）用 `run_collage.py`**：

```powershell
# 上传教材文档+一句话自动编排（brief 必填；讲稿随片自动生成）
python run_collage.py --brief "一句话要求" --source "教材.pdf"
# 纯主题兜底（无文档时 topic 必填）
python run_collage.py --brief "一句话要求" --topic "主题"
```

- 流程：提取文本（doc_extract）→ GPT 零坐标编排 → 双视口客观门 → 数据级定向修复 → 重测，最多 2 轮；扫描件 needs_ocr 返回码 3。
- 成片与讲稿落 `static/collage/`，源文件长期留档 `static/collage/source/`。

**白板手绘（D57-D59，当前视觉主线，尚未接入本站 CLI）**：在 `..\style-preview\_whiteboard_sample\` 工作，改完先 `node _syntax_check.mjs <文件>` 查语法，再用 772984 解释器跑 `_verify_full.py` 出 9 张截图验证；外部图片只来自 PDF（pypdfium2 提取，见 `..\style-preview\_pdf_clips\`）。图文增强处于暂停状态，重启先确认是否续做。

---

## 5. 核心动作 B — 怎么模拟用户去验收（用 Playwright，不是你点鼠标）

"模拟用户"= 用 Playwright 脚本驱动真实浏览器，**代码化地扮演用户**打开课件、逐布推进、量几何、抓报错。三个质量门都可作为模块导入，返回 `(ok, errors)`，也保留命令行：

| 门 | 适用 | 模块调用 | 命令行 |
| --- | --- | --- | --- |
| 结构/几何门 | 草稿（无音频） | `from _verify_structure import verify_structure; ok, errs = verify_structure(stem)` | `python _verify_structure.py <stem>` |
| 通用功能门 | 正式（需有音频） | `from _e2e_generic import verify_generic; ok, errs = verify_generic(stem)` | `python _e2e_generic.py <stem>` |
| 字幕不遮挡门 | 正式（需有音频） | `from _verify_caption import verify_caption; ok, errs = verify_caption(stem)` | `python _verify_caption.py <stem>` |
| 字幕卡拉OK门 | 正式（需有音频） | CLI 为主（`run(browser,w,h,errors)` 可导入，断言当前词唯一、已读随时间递增） | `python _verify_karaoke.py <stem>` |

- 函数签名统一为 `verify_xxx(stem, base_url="http://127.0.0.1:8123")`，返回 `(bool, list)`。
- 每个门都在**桌面 1280 和手机 375 两个视口**各跑一遍，自动断言：
  - 分步正确：逐布推进时当前页/步 `(pi, si)` 与 manifest 一致；`[data-s]` 元素该显的显（display 非 none）、该隐的隐。
  - 几何不溢出：sheet/行 `scrollWidth <= clientWidth`、可见元素不越界、字幕与内容不相交（1px 容差）、第一步占比达标、无零宽空壳、词字号不小于下限。
  - 正式档：一条常驻 `Audio`、cuts 单调、标记同时刻唯一且推进即取消、字幕正确、ended 停在最后一步、无 JS 错误（pageerror / console.error）。
- 测量前先等入场动画结束（`transform` 回 none），避免把瞬时态误判为越界。
- 评估"换主题稳定性"时，用全新主题端到端跑并记录各阶段耗时、重试、对齐率（参考 `_stability_test.py`、`_e2e_real_model.py` 的做法）。

**自由画布的验收（与上面标准门不同，单独跑）**：
- 几何门：`from _geometry_gate import run_course_gate; ok, problems, js_errors = run_course_gate(url)`，在固定 1280×720 坐标系逐页逐分步态检测，多视口 `(1280,900)/(1366,768)/(1536,864)` 兜底；TOL=4（卡片内文字越界）、CB=8（越画布）。
- 窄屏：`python _scan_narrow_generic.py <文件名> <截图标签>` 跑 375 宽，确认单列、不横向溢出。窄屏保护规则（max-width:100%、内联 width:auto、横向 flex 改 column、SVG 按 viewBox 比例 height:auto、flex:0 0 Npx 图片容器防塌缩）；**不要**强制改 position:absolute 或 writing-mode，否则破坏主题刻意的竖排/定位、造成新留白（D45 已验证的教训）。装饰层 aria-hidden 出血不算裁切。注意：SVG 内部元素 rect 可能报右边界超出，但只要 scrollWidth==clientWidth 即无真实横向滚动，属内容裁切而非布局溢出。
- 真实点击：`python _user_accept.py <stem>` 全链路真实点击，验证每个按钮/分步可操作、无僵尸按钮。

---

## 6. 核心动作 C — 不满意怎么改（开发者式调试闭环）

先**定位根因**，再动手：用 Playwright 实测几何 + 读相关代码，不靠猜、不凭感觉。按问题类型处理：

1. **内容 / 某一页不满意**：让模型针对该页带具体反馈重生成，或直接编辑该页 JSON 数据，然后用 `build.render` 重渲染（参考 `_rebuild_pages.py`、`_rebuild_lecture.py`）。
2. **系统级 / 排版 bug**（词卡大小、圈错位、留白、字幕遮挡、音画漂移等）：改对应模块（`template.html`、`tts_volc.py`、`deepseek_gen.py`、质量门脚本等），再用 `rerender_all.py` 把全部产物重渲染：
   ```powershell
   python rerender_all.py
   ```
3. **回归闭环**：改完重跑对应质量门 → 不过就根据新报错继续改、继续跑，**循环到全部通过**。不要把没过门的半成品交给用户。
4. 每次返工都保留备份，并在最终说明里写清：根因是什么、改了哪个文件、为什么这样改。

---

## 7. 产物如何进网站、留记录、给链接

- `workflow.py` 成功后产物直接写到 `static\courses\wf_<时间戳>.html`，音频在 `static\courses\audio\<stem>\`。
- 网站**不需要重启**即可见：`server.py` 的 `/api/courses` 每次实时扫描该目录并自动登记，`courses_meta.json` 持久化生成时间（重渲染不改变 created，最新的课稳定排最前），重启不丢。
- **两分区（不显示名次，便于区分）**：首页按状态分"精选与成品 / 草稿箱"两区。精选与成品区共 9 个——6 个紫框"精选"（含 2 个无音频科普样张）置顶、3 个绿框"成品"；草稿箱（非精选且无音频，26 个）为灰框"草稿"。界面不出现名次数字。`static/featured.json` 是精选文件名的有序数组，调整精选（增删/换序）只改这个文件，server 每次请求实时读、无需重启、无需改前端。状态判断：`_has_audio(fn)` 读 `audio/<stem>/manifest.json`，存在且 full 非空即含完整音频。**精选不再强制有音频**（D44 起）：优秀的无音频科普也可加精，featured 项一律进精选与成品区；非精选有音频是普通成品，非精选无音频进草稿箱。`/api/courses` 只返回 featured、has_audio 布尔，不返回序号。当前数量：精选 6（free_11141756457508、c43ff96de5、e2e_1112113207、wf_1112143632、wf_1112130958、free_1113234351）、普通成品 3、草稿 26（共 35 个课件）。选精选须用客观数据（对齐率/dropped/步数/几何门）+ Playwright 截图双重判断。
- 可访问链接：
  - 本地：`http://127.0.0.1:8123/courses/<stem>.html`
  - 外网入口：`https://awe.raysun.asia/courses/<stem>.html`（worker 回源，D62 起可正常打开）
  - 若走 `--deploy`：音频在北京 COS（默认域名、免备案、媒体元素可播），成品在 Cloudflare Pages `awe-course`，以部署返回的 `awe-course.pages.dev` 地址为准。
- 交付时把上述链接给用户，并在回复中说明页/步、是否含音频、质量门结果。

---

## 8. 完成定义（Definition of Done，逐条满足才算完成）

- [ ] 用 `workflow.py` 跑通，产物落在 `static\courses\` 并能在 `/api/courses` 列表中看到。
- [ ] 草稿：结构/几何门桌面+手机通过；正式：通用功能门 + 字幕门桌面+手机全部通过，无 JS 错误。
- [ ] 无横向溢出、无大片空白/失衡、无错位遮挡、无字号跳变；正式档音画同步、一条完整音频、讲完即停。
- [ ] 改动文件已备份，根因与改法已记录。
- [ ] 已把可访问链接（本地/隧道，或 Pages）交给用户。

---

## 9. 已知边界 / 勿重复

- **账号欠费是当前硬阻塞**：DeepSeek 返回 402、火山 TTS 返回 403 时，流程无法真实跑通，代码侧无法解决，需用户充值后再跑；本文件描述的机制（生成/验收/返工/登记）不依赖外部服务，可先验证。
- 已验证做不通、不要再试的方向（完整清单见《项目开发手册》第十节）：edge-tts 调 pitch（变音被否）、模拟鼠标点界面、Cloudflare Workers 免费版跑 Python、凭格式否定 UUID 形态的火山 API Key、`goto networkidle`、COS 默认域名/香港桶托管 HTML、在应用内自建 RBAC 登录系统、改守护脚本后不重启计划任务等。
- 【D57-D59 白板范式】pypdf 按嵌入对象提图在蒙版/组合图上错乱（应 pypdfium2 精确 bbox）；feDisplacementMap 直接作用含文字会扭曲（位移只作用 mask 形状）；模型绝对定位 v3、文档流 v4 各 5 轮不收敛（坚持引擎算坐标）；汉字扫光不能冒充手写；拉行距填版面是假满，纯文字在不编造前提下填不满，需图文结合（已暂停）。
- 已知质量边界：多词短语 cue 可能 dropped（只少几个圈画，不影响分步/音画/字幕）；写 cue 时英文优先用单词、不用多词短语或缩写。
- **Cloudflare 边缘强制缓存 HTML**：该 zone 有 Edge TTL 覆盖，无视源站 no-store/no-cache（`cf-cache-status: HIT`、Age 增长）。改完 HTML 必须用 `cf_purge.py` 清缓存（`python cf_purge.py` 清首页+全部课件，`--all` 清整个 zone，或指定 stem）；`workflow.py --deploy` 已在部署后自动 purge。浏览器本地不缓存（no-store），用户刷新即回源。彻底让边缘尊重源站需登录控制台改 Edge Cache TTL（当前 API 令牌无规则权限，待用户拍板）。
- 凭证与各类 ID 的明文只在对应配置文件中，本文件不记录。

---

## 10. 文档指针

- 本文件：智能体行动总控（怎么干）。
- 上一级《课件生成操作手册.md》：生成/修/分发课件的操作细节与课件清单（含方式 G 白板手绘）。
- 上一级《项目开发手册.md》：架构原理、模块内部、完整决策 D1–D59、部署、计费、勿重复。
- 上一级《项目修改记录.md》：逐次改动细节，新记录在最上面。
- 本目录 `决策记录-音频两档模式与成本优化.md`：草稿/正式两档与成本 ADR。

