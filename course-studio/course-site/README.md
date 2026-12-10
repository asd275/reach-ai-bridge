# 可交互分步课件生成器

输入任意主题，系统自动完成「写稿 → 校验 → 渲染 → 几何门 → 讲稿」，产出可分步、可上一步下一步、带过渡动画的单文件 HTML 课件。支持任意学科，不局限于英语语法。

## 两种内容模式

- **教学模式（teach）**：系统讲解、可带练习，正式档可接 TTS 真人语音、音画严格同步。
- **科普模式（science）**：客观叙述、不讲课、不套内置方法论。非语法主题默认走科普。
- 三态可选：`auto`（按主题自动判断，默认）、`teach`、`science`。分步交互在两种模式下都保留。

## 五种画面风格

- **V1 经典**：白紫经典路线，标准组件渲染。
- **V2 卡通**：Opus 卡通路线，庄重题材（如马克思）收敛处理。
- **自由画布（free）**：固定 1280×720 设计画布、等比缩放，页面内部布局全放开且强制每页版式不同，正常流优先、absolute 仅装饰。
- **杂志拼贴（collage，D53-D56）**：文科风格，报纸剪报/胶带/半色调照片/讲究排版；D54 起做可交互"幕内分步"，点一下一个元素贴入；支持上传教材文档+一句话自动编排。GPT 零坐标、零 HTML，只填结构化内容。
- **白板手绘（whiteboard，D57-D59，当前视觉主线）**：在白板上一笔笔写出，笔尖跟随、楷体逐字揭示；主干底图层+手写笔记层，笔记有常驻/临时生命周期、圈画强调、纸色擦除。满版引擎按语义数据自动分栏/换行/算坐标/分配时间，模型零坐标。目前在 `style-preview/_whiteboard_sample/` 打磨，尚未接入本站 CLI。

## 运行

```powershell
cd course-site
python -m uvicorn server:app --host 127.0.0.1 --port 8123
```

浏览器打开 `http://127.0.0.1:8123`。

停止服务：在运行 uvicorn 的窗口按 `Ctrl+C`；后台运行时执行
`Get-Process python | Where-Object { $_.CommandLine -match "uvicorn" } | Stop-Process`。

### 从仓库 clone 到本机首次跑通（必做四步）

仓库不带运行产物，直接跑会连挂两处，都不是代码 bug：

```powershell
# 1. 建出被 .gitignore 排除的产物目录，否则渲染直接 FileNotFoundError
New-Item -ItemType Directory -Force -Path static\courses, static\audio

# 2. 确认 8123 上跑的是这份代码，而不是别的副本
(Get-CimInstance Win32_Process -Filter "ProcessId=$((Get-NetTCPConnection -LocalPort 8123 -State Listen).OwningProcess)").CommandLine

# 3. 起服务（端口被占就换 8124，别去抢别人的）
python -m uvicorn server:app --host 127.0.0.1 --port 8123

# 4. 生成并验收
python workflow.py "你的主题" --auto --draft --style v1
```

- **症状 `FileNotFoundError: ...\static\courses\wf_xxx.html`**：只差第 1 步的目录。
- **症状 `Page.evaluate: ReferenceError: HAS_FULL is not defined`**：不是课件坏了。结构门默认访问 `http://127.0.0.1:8123`，若该端口被另一份副本占着，它去那份副本的 `static/courses` 里找不到刚生成的 stem，拿到 404 页面，页面上自然没有 `HAS_FULL`。换端口起服务后，验收要把 base_url 一起指过去：
  `from _verify_structure import verify_structure; verify_structure(stem, base_url="http://127.0.0.1:8124")`

## 质量门的已知盲区

2026-12-10 用「非谓语动词作状语」全流程实测（11 页 / 32 步，校验 0 错 0 警，桌面+手机门通过，32 步 `data-s` 显隐全对、0 JS 错误）后发现，门通过 ≠ 能上课：

- **手机端字号不放大**：`.ctable td` 13.06px、`th` 12.8px 在桌面和 375 宽下是同一个值，4 列表格挤进手机只能靠缩小视觉，门仍判「字号正常」。小屏要另加排版，不能只信门。
- **空页不拦**：单页 `s=2` 且正文只有一行时，整页大片留白，门放行。生成后仍需人工扫一遍 `s<=2` 的页。
- 门覆盖的是分步可见性、横向溢出、遮挡、字号下限、JS 错误这类硬故障；版式观感（留白、密度、底部提示条被表格线穿过）它不管。

## 命令行生成

```powershell
# 标准 V1/V2（草稿/正式，--deploy 走 COS + Pages）
python workflow.py "你的主题" --auto --draft
python workflow.py "你的主题" --auto --final --deploy

# 自由画布（--mode 指定内容模式，--deploy 部署 Pages）
python run_free.py "你的主题" --mode science
python run_free.py "你的主题" --mode science --deploy

# 杂志拼贴（上传文档+一句话自动编排，也可纯主题；讲稿随片自动生成）
python run_collage.py --brief "一句话要求" --source "教材.pdf"
```

## 配置

- `config.json`：多供应商结构（active_provider + providers），凭证只在本机读取、不回显。
- `tts_config.json`：火山 TTS（账号欠费/未授权时正式档出音阻塞，草稿与讲稿不受影响）。
- `cos_config.json`：腾讯云 COS，正式档音频托管。
- 没有配置或 key 为空时进入演示模式，不调用大模型。

## 部署

- 静态/动态分离（D55 起，D62 修正）：外网入口 `https://awe.raysun.asia` 由 Pages 边缘 `_worker.js` 接管。仅首页等纯静态走 Pages ASSETS；动态产物（`/api /courses /beta /story /collage`）经 worker 回源到 origin 子域、再走命名隧道回本地服务。D62 前只回源 /api 导致点课件被回退成首页（闪退），已修复。
- 标准 V1/V2 的 `--deploy`：音频上北京 COS、课件部署 Pages；自由画布的 `--deploy` 共用 `_pages_deploy.py`。
- 杂志拼贴成片与讲稿作为 Pages 静态资源部署，`wrangler pages deploy _pages_build --project-name awe-course --branch main`。
- 内容更新后边缘缓存用 `cf_purge.py` 清除（`--home` 清首页）。

## 文档与模块

完整的模块职责、输入输出、何时使用，见本目录 `AGENTS.md` 的「模块速查表」；架构原理、模块内部机制、完整决策 D1–D59、勿重复清单，见上一级《项目开发手册.md》；具体怎么操作、命令与验证，见上一级《课件生成操作手册.md》；逐次改动细节见《项目修改记录.md》。

## 边界

- 单进程、本地存储，不引入用户系统和数据库，保持零/极低服务器成本。
- 凭证只从配置文件读取，不写进任何前端或公开产物。
- 质量门不过的产物不分发。
