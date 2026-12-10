# 部署手册（另一台电脑从零跑通）

目标：克隆仓库 → 装依赖 → 填密钥 → 起服务 → 生成第一节草稿课件 → 跑质量门。预计 20–40 分钟，主要耗在 `pip install` 与 `playwright install`。

本文所有命令按 Windows PowerShell 写；Linux/macOS 把 `.venv\Scripts\python.exe` 换成 `.venv/bin/python`、`copy` 换成 `cp` 即可，其余逻辑相同。

---

## 0. 前置条件

| 项 | 要求 | 说明 |
| --- | --- | --- |
| 操作系统 | Windows 10/11 或 Linux/macOS | 开发机是 Windows |
| Python | 3.11 及以上，实测 3.14.6 | 必须 64 位 |
| 磁盘 | ≥ 1.5 GB | 依赖 + Playwright 浏览器约 700 MB |
| Node.js | 可选，仅分发到 Cloudflare Pages 时需要 | `wrangler` 走 npx |
| cloudflared | 可选，仅"用隧道暴露到外网"时需要 | 官方单文件 exe，放 `cf-tunnel\` 下即可 |
| ffmpeg | 可选，仅正式档（TTS）合并音轨需要 | 建议加入 PATH |
| 网络 | 能访问 api.deepseek.com；被代理阻断时需放行 | 见排障 T3 |

---

## 1. 获取代码

```powershell
git clone <私有仓库地址> course-studio
cd course-studio
```

仓库是**私有**的，克隆需要你自己的 GitHub 凭据（HTTPS + PAT，或已登录的 gh CLI）。

验证结构：

```powershell
Get-ChildItem
# 应看到 course-site\  docs\  cf-tunnel\  free-canvas-style\  AGENTS.md  README.md
```

---

## 2. 建虚拟环境并装依赖

不要用系统全局 Python 直接跑，依赖容易和别的项目打架。

```powershell
python -m venv .venv
.venv\Scripts\python.exe -m pip install --upgrade pip
.venv\Scripts\python.exe -m pip install -r requirements.txt
```

装完自检（这一步最容易漏 `python-multipart`，漏了会在导入 server 时报错）：

```powershell
cd course-site
..\.venv\Scripts\python.exe -c "import server; print('routes =', len(server.app.routes))"
# 期望输出：routes = 30
```

---

## 3. 装质量门用的浏览器

```powershell
..\.venv\Scripts\python.exe -m playwright install chromium
```

装完验证探测结果：

```powershell
..\.venv\Scripts\python.exe -c "import _paths; print(_paths.CHROME); print(_paths.FFMPEG_BIN or '(none)')"
```

- `CHROME` 打印出路径 = 探测成功；打印 `None` 也能用（Playwright 会退回自带浏览器，只要上一步装过）。
- 引擎装了但不放心？`$env:CHROME_PATH="C:\...\chrome.exe"` 显式指定。
- `FFMPEG_BIN` 为空不影响草稿档，只影响正式档出音。

---

## 4. 配置密钥

仓库只带模板，真实文件被 `.gitignore` 挡住，需要你自己复制一份：

```powershell
cd course-site
copy config.example.json config.json          # 大模型：必填
copy tts_config.example.json tts_config.json  # 火山 TTS：正式档才需要
copy cos_config.example.json cos_config.json  # 腾讯云 COS：正式档分发才需要
```

### 4.1 config.json（必填）

```json
{
  "active_provider": "deepseek",
  "ui_providers": ["deepseek"],
  "providers": {
    "deepseek": { "label": "DeepSeek", "api_key": "<填你的>", "base_url": "https://api.deepseek.com", "model": "deepseek-flash" },
    "reachllm": { "label": "ReachLLM", "api_key": "", "base_url": "https://llm-api.reachany.cn/v1", "model": "gpt-5.6-sol" }
  }
}
```

- 只用一个供应商时，把 `ui_providers` 收窄成一项，右上角徽章就不再出现选择器（D65 机制）。
- 想恢复多选：删掉 `ui_providers` 或把名字加回去，**不需要重填 key**。
- `api_key` 留空 = 演示模式，不调模型，页面可开、不能真生成。

### 4.2 tts_config.json（正式档）

字段：`api_key`、`resource_id`（seed-tts-2.0）、`speaker`、`format`、`sample_rate`、`speech_rate`、`loudness_rate`、`emotion`、`emotion_scale`。

火山账号欠费或未授权时返回 403/45000030，这是账号侧问题，改代码无效。草稿档和讲稿生成不受影响。

### 4.3 cos_config.json（分发才需要）

字段：`secret_id`、`secret_key`、`region`（ap-beijing）、`bucket`、`appid`。音频托管到 COS 才有外网可播的正式档。

---

## 5. 起服务

```powershell
cd course-site
..\.venv\Scripts\python.exe -m uvicorn server:app --host 127.0.0.1 --port 8123
```

浏览器打开 `http://127.0.0.1:8123`。验收四点：

```powershell
# 1) 首页 200
Invoke-WebRequest "http://127.0.0.1:8123/" -Proxy $null
# 2) 配置接口：能看到 provider/model/has_key，且不含任何 key 明文
Invoke-RestMethod "http://127.0.0.1:8123/api/config" -Proxy $null
# 3) 课件列表：数量应与 static\courses 里实际 HTML 数一致
#    新克隆的仓库不带运行产物，这里是 0；跑完第 6 节一课之后变 1
(Invoke-RestMethod "http://127.0.0.1:8123/api/courses" -Proxy $null).Count
# 4) 看成品长什么样：examples\ 里 6 份示例是独立单文件，用浏览器直接打开即可
#    start examples\index.html
```

停止服务：运行窗口 `Ctrl+C`；后台残留用
`Get-Process python | Where-Object { $_.CommandLine -match "uvicorn" } | Stop-Process`。

---

## 6. 生成第一节草稿课

草稿档不做语音（零 TTS 成本），但会出连贯讲稿，用来验证整条链路是否通。

```powershell
cd course-site
..\.venv\Scripts\python.exe workflow.py "为什么天空是蓝的" --auto --draft
```

成功的标志：

- 控制台依次出现 大纲 → 逐页 → 整份校验 → 渲染 → 讲稿 → 结构门；
- `static\courses\` 下多出 `wf_<时间戳>.html`；
- `/api/courses` 列表里能看到它（服务不用重启，实时扫描目录）；
- 打开 `http://127.0.0.1:8123/courses/<stem>.html` 能分步翻页。

自由画布更适合看新引擎：

```powershell
..\.venv\Scripts\python.exe run_free.py "为什么天空是蓝的" --mode science
```

---

## 7. 跑质量门（不满意就返工）

| 场景 | 命令 |
| --- | --- |
| V1 草稿 | `..\.venv\Scripts\python.exe _verify_structure.py <stem>` |
| V2 草稿 | `..\.venv\Scripts\python.exe _verify_structure_v2.py <stem>` |
| 自由画布 | `..\.venv\Scripts\python.exe _geometry_gate.py <stem>` |
| 自由画布窄屏 | `..\.venv\Scripts\python.exe _scan_narrow_generic.py <文件名> <标签>` |
| 正式档（有音频） | `..\.venv\Scripts\python.exe _e2e_generic.py <stem>` |
| 字幕不遮挡 | `..\.venv\Scripts\python.exe _verify_caption.py <stem>` |

门都返回 `(ok, errors)`；`ok=False` 就先修，不要分发。返工方法见 `AGENTS.md` 第 6 节。

---

## 8. 可选：暴露到外网

两条路，目的不同：**Pages** 是把"静态快照"推到 Cloudflare 的 CDN（写完就发，不依赖本机开机）；**命名隧道**是把本机 8123 直接穿透出去（能实时生成、能看新产物，但本机必须开着）。

### 8.1 分发静态包到 Cloudflare Pages

仓库里的脚本已经脱敏，凭证从环境变量读：

```powershell
$env:CF_API_TOKEN = "<你的 Cloudflare API Token，需 Pages 写权限>"
$env:CF_ACCOUNT_ID = "<你的 Account ID>"
```

- 构建静态包：`..\.venv\Scripts\python.exe _build_pages.py`（生成 `_pages_build`，含 `index.html` 与根 `_worker.js`）
- 部署：`npx wrangler pages deploy _pages_build --project-name <你的项目名> --branch main`
  - 首次用 npx 会提示装包；非交互环境加 `--yes` 并设 `$env:CI=1`
- 清边缘缓存：`..\.venv\Scripts\python.exe cf_purge.py --all`（需要 `CF_API_TOKEN`）

### 8.2 命名隧道：把本机 8123 暴露成固定域名

原理一句话：`cloudflared` 在本机主动向 Cloudflare 建立出站长连接，Cloudflare 边缘收到 `<你的子域>` 的请求后从这条连接回源到 `http://localhost:8123`。所以**不需要公网 IP、不需要路由器端口映射、不开入站端口**；代价是本机必须开机、uvicorn 与 cloudflared 两个进程都在跑，否则域名打不开（典型报错 530 / 1033）。

**A. 控制台建（推荐，最省事，免配 config.yml）**

1. Zero Trust → Networks → Tunnels → Create a tunnel → 选 Cloudflared → 起个名字（如 `course-site`）。
2. 建完页面会给出安装命令，里面带 `--token eyJ...`。**只复制 token 本身**，写进文件：

```powershell
New-Item -ItemType Directory -Force cf-tunnel\secrets | Out-Null
Set-Content -LiteralPath cf-tunnel\secrets\cloudflared-token.txt -Value "<粘贴 token>" -Encoding UTF8 -NoNewline
```

该文件已被 `.gitignore` 挡住（`cf-tunnel/secrets/*.txt`，只放行 `.example`），**永远不要提交，也不要贴进聊天**。

3. 同一页面的 Public Hostname 标签：Subdomain 填你要的子域，Domain 选你的 zone，Service 填 `http://localhost:8123`。保存后 DNS 会自动生成一条 CNAME 指向 `<隧道ID>.cfargotunnel.com`（橙云代理必须开）。
4. 本机启动（仓库里两个入口都读上面那个 token 文件）：

```powershell
cf-tunnel\启动课件服务.bat          # 起 uvicorn + 起隧道，各开一个窗口
```

```powershell
# 或者手动起隧道（--protocol http2 在弱网/翻墙环境下比默认 quic 稳）
cloudflared tunnel --no-autoupdate --protocol http2 run --token "<token>"
```

5. 想要开机自启 + 掉线自动拉起：用 `cf-tunnel\守护课件服务.ps1` 注册计划任务。**它里面有三处写死的常量必须先改成本机实际值**，否则拉不起来：`$root`（工程根目录）、`$cfExe`（cloudflared.exe 路径）、`$tunnelId`（你的隧道 ID）；它用 token 匹配进程，避免误杀别的 cloudflared。

**B. CLI 建（要 config.yml 时用）**

```powershell
cloudflared tunnel login                                   # 浏览器授权，落地证书
cloudflared tunnel create course-site                      # 产出隧道 ID + ~\.cloudflared\<ID>.json
cloudflared tunnel route dns course-site course.example.com
cloudflared tunnel run --config <你的 config.yml> course-site
```

`config.yml` 里 `ingress` 第一条写 `hostname: course.example.com` + `service: http://localhost:8123`，最后一条必须 `service: http_status:404`。

仓库里 `cf-tunnel\step3_tunnel.py`、`step4_rename.py`、`_setup_origin.py` 是用 Cloudflare API 直接建隧道 / 改 CNAME 的脚本，改掉文件头的常量（账号、zone、隧道 ID）可以复用；不想改就直接用上面 A 的控制台流程。

**验证（外网侧，必须做，别只看本机）**

```powershell
curl.exe -sI "https://<你的子域>"            # 期望 200，响应头有 cf-cache-status
curl.exe -sI "https://<你的子域>/api/config"  # 期望 200 且不含 key 明文
```

打不开时按顺序查：① 本机 uvicorn 是否 200（`Invoke-WebRequest http://127.0.0.1:8123/api/config -Proxy $null`）；② cloudflared 进程在不在、日志有没有 `Registered tunnel connection`；③ 控制台隧道状态是不是 `Healthy`；④ DNS 那条 CNAME 是否 proxied；⑤ 边缘缓存有没有盖住新内容（T8）。

**注意**：控制台里的域名、隧道 ID、Pages 项目名都是所有者私有资源，仓库里出现这些名字只是历史记录，**不要照抄去部署**，一律换成你自己的。


---

## 9. 排障表

| 编号 | 症状 | 原因与处理 |
| --- | --- | --- |
| T1 | `import server` 报 `ModuleNotFoundError: python_multipart` | 漏装 `python-multipart`（FastAPI 处理上传表单必需）：`pip install python-multipart` |
| T2 | `Fatal Python error: Failed to import encodings module` | 指向了一个被删空内容的 Python 目录。换解释器，别设 `PYTHONHOME` 硬救 |
| T3 | 调 DeepSeek 超时 / 连接被重置 | 本机开着代理。设 `$env:NO_PROXY='*'` 再跑，或让代理放行 `api.deepseek.com` |
| T4 | `Invoke-WebRequest` 报代理错误 | PowerShell 继承了系统代理，本地/线上访问都加 `-Proxy $null` |
| T5 | Playwright `goto(..., wait_until="networkidle")` 报错/卡死 | 本机页面有长连接，统一用 `domcontentloaded`；launch 加 `--autoplay-policy=no-user-gesture-required` |
| T6 | `Executable doesn't exist at ...chromium_headless_shell-<版本>` | Playwright 版本和已装内核不匹配：`playwright install chromium`；或设 `CHROME_PATH` 指向本机 Chrome/Edge |
| T7 | 8123 起不来 / 端口被占 | `Get-NetTCPConnection -LocalPort 8123 -State Listen` 查占用，先停旧进程 |
| T8 | 改了 `index.html` 外网不变 | Cloudflare 边缘 TTL 覆盖源站 no-store：`cf_purge.py --home`，看响应头 `cf-cache-status` |
| T9 | 正式档出音失败 403 / 45000030 | 火山账号欠费或资源未授权，账号侧问题；先跑草稿档 |
| T10 | 页面元素在窄屏/大屏错位 | 四个模板都已改成固定 1280×720 + 整体 scale，别再引入 `cqw/cqh` 或 `container-type` |
| T11 | 生成中途断电/关页面 | 每页完成都会落盘 `_wf_checkpoint/<主题slug>/`，同主题重跑自动续；`--fresh` 强制从头 |
| T12 | 外网域名 530 / 1033，本机 8123 正常 | 隧道没连上：cloudflared 进程不在、token 错、或 ingress 没配 `http://localhost:8123`。看 cloudflared 日志有无 `Registered tunnel connection`；控制台该隧道状态应为 Healthy |
| T13 | 外网能开但很慢、大文件偶尔首包超时 | 云端边缘节点回源抖动。换 `--protocol http2` 再测；国内链路走海外节点本身有 RTT 损耗，别指望和本机一样快 |
| T14 | 域名能开、生成出来的新课看不到 | Cloudflare Pages/边缘缓存盖住动态路由，见 T8；隧道模式下改查本机是否真的有那个文件 |

---

## 10. 部署完成定义

- [ ] `import server` 通过，`/` 返回 200。
- [ ] `/api/config` 有 `provider` 与 `model`，且响应里没有任何 key 明文。
- [ ] `/api/courses` 数量与 `static\courses` 里实际 HTML 文件数一致（新克隆为 0），跑完一课能 +1。
- [ ] `examples\index.html` 里 6 份示例都能打开，3 份英语的讲解音频能播放。
- [ ] （要用外网时）`https://<你的子域>` 返回 200，`/api/config` 无 key 明文；关掉本机服务后能复现 530，说明链路确实是隧道在起作用而不是缓存。
- [ ] 用 `workflow.py --draft` 成功生成一节新课，产物进列表。
- [ ] 对应质量门 `ok=True`，无 JS 错误。
- [ ] `git status` 干净：`config.json`、`tts_config.json`、`cos_config.json`、`cf-tunnel\secrets\*.txt` 都不应出现在待提交列表里。
