# AI 互动课件生产系统（course-studio）

把任意学科的知识点，自动加工成"可交互、可分步、画面不溢出不裁切"的单文件 HTML 课件。本仓库是开发机工程的**可移植副本**，用于在另一台电脑部署、继续开发与历史分析。

## 它能产出什么

| 链路 | 入口脚本 | 特点 |
| --- | --- | --- |
| 标准 V1 | `workflow.py` | 白紫经典版式，九阶段生产，正式档带整条 TTS 语音、音画严格同步 |
| 标准 V2 | `workflow.py --style v2` | 卡通内联 SVG 版式（乐高原语拼搭，模型不写裸 path） |
| 自由画布 | `run_free.py` | 固定 1280×720 画布 + 等比缩放，每页版式强制不同，几何门自动修复 |
| 杂志拼贴 | `run_collage.py` | 报纸剪贴/胶带/半色调，幕内分步"点一下贴入一个元素"，支持上传教材文档编排 |
| Beta 实验室 | `beta_orchestrator.py` | 完全自由实验链路，客观门是唯一裁判，最多 3 轮修复收敛 |
| 叙事版 | `story_orchestrator.py` | 滚动分幕 scrollytelling，双视口客观门；**已暂停，仅存档** |
| 白板手绘 | （仅开发机保留） | 逐笔书写、笔尖跟随、常驻/临时笔记；当前视觉主线，尚未接入主站 CLI，样张目录不进本仓库 |
| 自由画布独立包 | `free-canvas-style/` | 可搬到其他项目的风格包（模板 + 渲染器 + 独立几何门 + 示例） |

内容分两种模式：**教学（teach）** 系统讲解、可配语音；**科普（science）** 客观叙述、不套内置方法论。非语法主题默认科普。

## 仓库里有什么、没有什么

已包含：全部 Python 源码与前端、四个播放模板、质量门脚本、构建/部署脚本、三份主文档与改动流水、Cloudflare 隧道与 Pages 部署脚本（已脱敏）、可搬走的自由画布风格包。

另有 `examples/` 精选 6 份可直接打开的示例（3 份英语带完整讲解音频 + 3 份自由画布纯代码），作为"成品该长什么样"的回归基准，详见 `examples/README.md`。

**未包含（有意为之）**：

- 任何密钥：`config.json`、`tts_config.json`、`cos_config.json` 只留 `*.example.json`，真实文件在 `.gitignore` 里；隧道 token 只留 `.txt.example`。
- Python 环境 `.venv/`、`__pycache__/`、`node_modules/`：用 `requirements.txt` 重建。
- 音频产物（`static/courses/audio/`，约 67 MB mp3）、测试截图、逐次备份 `_backup/`、构建中间目录 `_pages_build/`：都可重新生成或与本仓库无关。**例外**是 `examples/english-with-audio/audio/` 下 3 条 `full.mp3`（约 17 MB），它们属于示例课件本体，必须随仓库走。
- 运行产物与一次性脚本：`static/courses/` 下历史生成课件的 HTML、`style-preview/` 白板样张、`theme-samples/`、拼贴/Beta/Story 产物目录，以及 `_diag_*`/`_shot_*`/`_probe_*`/`verify_*` 这类逐次调试脚本，都不进库——它们由链路现场重新跑出来，留在库里只会让人以为示例有几十份。
- 开发机的参考视频、下载素材、PDF 教材扫描件。

因此克隆下来的仓库**开箱不能直接生成带语音的正式档**，需按 `docs/DEPLOY.md` 补齐依赖与密钥；草稿档、几何门、前端服务在没有密钥时会进入演示模式。

## 五分钟跑起来

```powershell
git clone <本仓库地址> course-studio
cd course-studio
python -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
.venv\Scripts\python.exe -m playwright install chromium

copy course-site\config.example.json course-site\config.json   # 填 api_key
cd course-site
..\.venv\Scripts\python.exe -m uvicorn server:app --host 127.0.0.1 --port 8123
```

浏览器打开 `http://127.0.0.1:8123`。逐步细节与排障见 `docs/DEPLOY.md`。

## 目录地图

```
course-site\             核心工程（服务、生成器、模板、质量门、产物）
  server.py               FastAPI 入口 + 任务状态机 + API
  index.html              网页工作台（主题/风格/模式/分发）
  workflow.py             标准 V1/V2 九阶段编排
  run_free.py             自由画布编排
  run_collage.py          杂志拼贴编排（上传文档链路）
  beta_orchestrator.py    Beta 实验链路
  story_orchestrator.py   叙事版（暂停）
  deepseek_gen.py / free_v2_gen.py / collage_gen.py / beta_gen.py / story_gen.py
  _modes.py               教学内容模式单一事实源
  _themes.py              画风皮肤单一事实源（水墨/手账/报纸）
  template.html / template_v2.html / free_v2_template.html / collage_template.html
  _geometry_gate.py / _verify_structure*.py / _e2e_generic.py / collage_gate.py ...
  _pages_deploy.py / _build_pages.py / cf_purge.py   分发链路
  static\courses\         空目录：运行时生成的课件落这里，不入库（示例见 examples\）
examples\                 精选 6 份可直接打开的示例（英语带音频 3 份 + 自由画布 3 份），index.html 为目录页
docs\                     模块上手手册 MODULES.md / 部署手册 DEPLOY.md / 项目开发手册 / 课件生成操作手册 / 项目修改记录 / 设计方案 / 契约
cf-tunnel\                隧道守护、origin 子域、DNS、Pages 域名脚本（凭证走环境变量）
free-canvas-style\        可移植自由画布风格包
style-preview\_whiteboard_sample\   白板手绘样张（当前视觉范式）
AGENTS.md                 **给 AI 的零上下文总控手册**（先读这份）
```

## 文档索引

按上手顺序排。前两份读完就能干活；后四份是追溯用的，不用先读。

- `AGENTS.md`：AI 智能体入口。铁律、环境事实、仓库地图、质量门、返工方法、提交规则、禁区。
- `docs/MODULES.md`：**模块上手手册**。十个模块逐个写"职责 / 入口 / 跑法 / 产出 / 验收 / 故障"，开头有任务路由表，要改哪块就跳哪节。
- `docs/DEPLOY.md`：人读部署手册。另一台电脑从零到跑通，含排障表 T1–T11。
- `docs/项目开发手册.md`：架构原理与模块内部机制。其中 D1–D66 决策流水是历史记录，只在追问"为什么这么设计"时查。
- `docs/课件生成操作手册.md`：生成/修/分发课件的操作细节。
- `docs/项目修改记录.md`：逐次改动流水（最新在最下面），排障时从尾部倒着看。

## 技术栈

Python + FastAPI/uvicorn；DeepSeek（OpenAI 兼容）出内容；火山引擎 seed-tts-2.0 出语音（当前账号侧受限，草稿档不受影响）；ffmpeg 拼完整音轨；Playwright 跑客观质量门；Cloudflare Pages + 命名隧道负责分发与回源；腾讯云 COS 托管音频。

## 输出到无垠学堂平台（native slide）

除了产出 HTML 课件，本仓库还可以把一节课直接生成成平台原生幻灯片（native slide），推进课程草稿并让平台配音。这是"自由画布"在平台上的供给点，不是另起一套：

| 文件 | 作用 |
|---|---|
| `course-site/free_native_gen.py` | 平台版生成器：提示词 + 零件表（card/text/chip/fig/line/rect/round/svg）+ 结构校验 |
| `course-site/run_native.py` | 平台版编排：大纲 → 逐页生成 → 渲染 native slide → 几何门多轮修复 |
| `course-site/lecture_native.py` | 逐页逐步讲稿（喂给平台做 narration 底稿） |
| `course-site/static/native/` | 产物：`*.json`（平台格式）、`*.pages.json`（元素源数据）、`*.lecture.json`（讲稿） |

渲染器、几何门、推送与配音脚本在配套仓库 **asd275/reach-ai-bridge** 的 `tools/` 和 `pipeline/`（Node 侧）。两者用 `DECK_STYLE` 指向渲染器，`run_native.py` 会自动找同级目录下的 `reach-ai-bridge`：

```powershell
cd course-site
..\.venv\Scripts\python.exe run_native.py "全球航路的开辟" --pages 6
```

要从"一句话"直接到"平台草稿里能播的课"，用那边的一键脚本 `pipeline/make-course.ps1`，步骤与新机器部署见 `pipeline/README.md`。

## 边界

单进程、无数据库、无用户系统；任务状态存内存 + 本地 JSON；密钥只从配置文件读取，不进任何前端产物；质量门不过的产物不分发。

> 本仓库为**私有**代码库，包含未公开的课程内容与工程决策，请勿公开转存。
