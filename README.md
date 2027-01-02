# Reach AI Bridge · 无垠学堂 AI 桥

把已经登录的教师端点交给本机 AI，让 Codex、Claude Code、豆包这类工具直接操课：建课、写课件、导题、调结构，全程不用手点。

不是爬虫，也不是模拟点击。原理是把浏览器的登录态借出来，变成一套可以脚本化的接口。

> **用 AI 操作本项目之前，先读 [`AGENTS.md`](AGENTS.md)。** 里面是两条硬规矩（不确定先问、任务结束问是否删记录）和一份给完全新手教师的最小可用路径。AI 读完再动手，别上来就改。

## 内容从哪来（只有两条路）

本仓库只负责"把内容写进平台并发布"，不自带出课引擎：

- **豆包/第三方做好的 PPT** → 存成 `.pptx` → `node tools/deck-pptx.js <ids.json> <课件.pptx>` 原生导入；
- **平台自己的能力** → 平台「一键备课」、编辑器，或 `tools/gen-course.py`、`tools/deck-decksmith.js`（都走平台接口）。

想直接开干，跳到 **[`skills/README.md`](skills/README.md)**：装一次技能，之后说人话就行。

```powershell
pwsh .\pipeline\setup.ps1        # 先自检：Node / 桥 / 扩展 / 登录 / 课程 ids
```

下面讲的是桥本身怎么工作。

## 为什么需要它

教师端的接口没公开，登录态在 cookie 里，脚本直接请求一律 401。三条路通常会走歪：

- 用账号密码硬登 —— 大部分平台走 SSO 或验证码，走不通
- 用 Playwright 之类开新浏览器 —— 得重新登一次，且登录态不共享
- 用无头浏览器爬 DOM —— 页面是服务端渲染 + RSC 载荷，抓出来的东西残缺

这个项目换了个思路：**让 Chrome 扩展待在已登录的页面里，把 fetch 能力借给本机**。扩展负责"带登录态"，本机桥负责"接线"，MCP 负责"让 AI 当工具调"。三段各管一件事，任何一段坏了都好定位。

```
         ┌──────────────┐        ┌──────────────┐        ┌──────────────┐
   AI ──▶│  MCP server  │───────▶│  本机桥 8787  │───────▶│ Chrome 扩展  │──▶ 教师端 API
         │  工具封装     │  HTTP  │  只做转发     │  ws    │  带 cookie   │
         └──────────────┘        └──────────────┘        └──────────────┘
```

## 快速开始

需要 Node.js 18+ 和 Chrome。

**1. 起桥**

```bash
node bridge/server.js
```

Windows 下双击 `bridge/start.cmd` 也行，`start-hidden.vbs` 是不留窗口的版本。看到「AI 桥已启动」就别关这个窗口。

**开机自启与看门狗（Windows，可选）**

- 自启：把 `bridge/start-hidden.vbs` 的快捷方式放进启动文件夹（`shell:startup`），登录后静默起桥。
- 看门狗：用计划任务每 3 分钟跑一次 `bridge/watchdog.vbs`，桥没应答就自动拉起（示例：`wscript.exe "…\bridge\watchdog.vbs"`，重复间隔 PT3M）。
- 看门狗只查 `GET /health`，**不杀进程**：端口已被占但 `/health` 不通时，留给人工排查，避免误杀。

**2. 装扩展**

打开 `chrome://extensions` → 开启「开发者模式」→「加载已解压的扩展程序」→ 选 `extension/` 目录。

**3. 确认连通**

打开任意教师端页面，登录。点扩展图标，能看到「已连接」就通了。也可以直接访问：

```
GET http://127.0.0.1:8787/health    →  {"ok":true,"connected":true}
```

**先确认「现在是哪个老师」。** 桥靠浏览器登录态干活，同一个浏览器换了账号、或者换了台机器，桥自己不会知道。所以先跑：

```
node tools/whoami.js            → 打印 teacherId / teacherName / organizationId / orgName
node tools/whoami.js --pin      → 把当前身份钉住，之后换人会被直接报出来

钉的是「人」（`teacherId` + `teacherName`），不是「工作台」：老师在界面上切机构
**不算换人**，只会出提醒。要让某个机构也钉死，在 `config/expect.json` 里加
`"orgStrict": true`；老师会自己改显示名就加 `"nameStrict": false`。
```

钉住后 `GET /health?deep=1` 会多报 `identityMatch: match / mismatch / unpinned`，不一致时列出具体哪一项不对。`--clear` 取消钉住。

**4. 接给 AI**

把 `config/codex-config.toml` 的内容追加到 `~/.codex/config.toml`，重启 Codex，工具会以 `reach_api`、`reach_dom` 等名字出现。

用 Claude Code 或其他支持 MCP 的客户端，配置里指向 `node /绝对路径/mcp/server.js` 即可。

## 多账号槽（同一台机器、多个教师账号同时在线）

一个账号 = 一个独立的 Chrome 配置目录，各自装一份扩展；桥按 `X-Acct` 把请求路由到对应槽，多个账号可以同时在线，互不顶替。扩展侧不需要任何改动——身份来自各浏览器自己的登录态，桥不碰 cookie。

```
GET  /accounts                    → 槽列表（id / 账号名 / 机构 / 是否已登录 / 是否可删）
GET  /ui                          → 控制台页面（新建、删除、切机构都在这页上点）
POST /tool/<名字>  头 X-Acct: c1   → 指定槽执行；c999 这类不存在的槽直接 404，不会悄悄落到别的账号
GET  /orgs?acct=c1                → 该槽能切的机构
POST /org/switch  {acct, org}     → 用平台自己的机构下拉真实切换
POST /acct/new    {name}          → 新建一个配置目录 + 装扩展 + 开登录页
POST /acct/remove {name}          → 关窗口并清掉该目录的登录态（只对控制台建出来的槽开放）
```

- **默认槽**：已登录且最近接入的那个；没有已登录的就取最近接入的存活槽。不带 `X-Acct` 的老调用照旧可用。
- **槽名**：优先取账号名（从该账号自己建的课的 `creatorName` 读），读不到退回机构名。
- **`profiles` 目录**：运行数据，不属于仓库。默认在 `../_run/acct-lab/profiles`，用 `BRIDGE_PROFILES` 覆盖。
- **边界**：不是控制台建出来的槽（例如手工开的 `profile-A`）没有独立配置目录，`/acct/remove` 会直接拒绝并说明原因，避免只关窗口、清不掉登录态却误伤真实账号。

## 工具清单

桥的入口统一是 `POST http://127.0.0.1:8787/tool/<名字>`，body 为 JSON。

| 名字 | 关键参数 | 用途 |
| --- | --- | --- |
| `whoami` | 无 | 当前登录的教师姓名 / ID 与机构；换账号、换机之后先调它 |
| `api` | `path, method, body` | 带登录态调 `/api/...`，返回 `{status, data}` |
| `download` | `path, sink` | 大响应边读边落盘，几十万字符的课件文档也拿得下 |
| `postFile` | `path, file` | 本地文件当请求体直发，1MB 级 JSON 回写靠它 |
| `dom` | `op, selector, value` | 页面固定动作：`text` `texts` `html` `attr` `count` `click` `fill` |
| `nav` | `url, tabId` | 让某个标签页跳转 |
| `tabs` | — | 列出教师端标签页 |
| `open` | `url, silent` | 打开页面。默认静默：在自建最小化窗口里跑，不抢焦点 |
| `storage` | `kind` | 读页面 localStorage / sessionStorage / IndexedDB |
| `hook` `hookLog` | — | 在页面主世界挂 fetch 探针，把请求体也记下来 |
| `net` `netClear` | `limit` | 看扩展记录的 `/api` 请求 |
| `publish`... | — | 见 `docs/API地图.md` |

MCP 侧封装了更高层的动作，AI 直接调这些就行：

| 工具 | 用途 |
| --- | --- |
| `reach_api` | 带登录态调接口，小请求用它 |
| `reach_dom` | 读页面文字、属性、计数，点按钮填表单 |
| `reach_tree` | 拉课程整棵结构树 |
| `reach_structure` | 加节点、挪节点、批量调序 |
| `reach_deck_texts` | 列出课件每页文字（只回摘要，不撑爆通道） |
| `reach_deck_replace` | 课件批量替换文字，支持干跑 |
| `reach_quiz_draft` | 拉测验草稿 |
| `reach_quiz_patch` | 改测验草稿（题目增删改） |
| `reach_prep_list` `reach_prep_new` `reach_prep_get` `reach_prep_apply` `reach_prep_delete` | 一键备课全流程：列工作区、新建、读产物、落库到真课程、删除 |

高层工具只回摘要，不是怕"通道有体积上限"，而是因为 `scripting.executeScript` 把结果从页面回传给
Service Worker 那一跳在大 payload 时会概率性丢结果（实测 71KB 只成功 2/8，且既不 resolve 也不 reject）。
2026-12-31 起底层改成统一落盘回传：超过 8KB 的响应由页面自己写到本机文件，桥读回来再返回，
上层拿到的内容和以前完全一样。细节见 `docs/大响应回传-落盘方案.md`。

## 配套脚本

`tools/` 下是命令行工具，也可以被 AI 调用：

| 脚本 | 用途 |
| --- | --- |
| `deck.js` | 课件读写。`read` 拉整份、`texts` 看文字、`replace` 批量替换（支持 `--dry` 干跑） |
| `deck-render.js` | 把课件或备课产物渲染成 1600×900 的 HTML，可再打印成 PDF |
| `deck-pptx.js` | .pptx 原生导入平台课件 |
| `quiz-import.js` | Word 题库导入全链路：`draft` `count` `upload` `start` `wait` `apply` `revert` |
| `structure.js` | 课程结构：`tree` 看树、`add` 加节点、`move` 批量调序 |
| `prep-export.js` | 把一次备课 run 导出成 Markdown 教案 |

## 静默模式

自动化默认跑在扩展自建的独立最小化窗口里，不复用你正在看的标签页，屏幕上没有任何可见变化。窗口句柄存在 `chrome.storage.local`，下次调用直接复用。

要肉眼确认时加环境变量 `REACH_VISIBLE=1` 走可见标签页；收尾用 `node tools/structure.js cleanup` 关掉静默窗口。

## 已知边界

这些是踩出来的，不是猜的：

- **不能任意 eval**。站点 CSP 禁了 `unsafe-eval`，字符串 eval 一定被拦。所以 `dom` 只能是预置动作集，要加新动作得改 `background.js` 再重载扩展。真要跑任意代码只能上 `chrome.debugger`，但那会在标签页顶部挂「正在调试」横幅。
- **native slide 的校验比想象中严**。`stroke.dash`、`geometry.cornerRadius`、`media.url`、`pages[].nativeSlideId`、`background.color` 传字符串 —— 这些全部会让整份文档 500，而且报错只指第一个出错的下标，改一次试一次。写生成器时把这类字段当雷区。
- **列表页是服务端渲染**。课程、模块列表不走 `/api`，XHR 里看不到，得从 DOM 或 RSC 载荷里取。
- **改了 `background.js` 必须手动重载扩展**。MV3 的 Service Worker 重启不会自动加载新代码，实测等 85 秒还是旧逻辑。桥里有个 `POST /tool/selfReload`，调一次就替你重载。
- **扩展有两份，浏览器读哪份要自己确认**。Chrome 当前加载的是 `E:\插件\extension`（副本），仓库里的 `extension/` 是源。改完源必须同步到副本再重载，否则你以为改了、实际跑的还是旧的。确认方式：`GET /health` 的 `build` 字段就是 `background.js` 里的 `BUILD` 常量，对不上就是没生效。加载路径可从 `Secure Preferences` 的 `extensions.settings.*.path` 查到。
- **大响应不要自己拼回传**。超过 8KB 的返回值一律走落盘（页面写 `/sink` → 桥读回填），别在 `executeScript` 里直接 `return` 一大坨；`GET /health` 的 `spill` 计数能看出有没有走这条路（`filled` 涨、`lost` 为 0 就是正常）。
- **接口属逆向使用**。平台没公开这些接口，改版就会失效，而且改的是数据不是代码，出错可能无声失败。所以所有写操作都先小范围试一条，确认回读无误再批量。
- **音频、图片这类二进制资源**：素材解析接口只做解析、不入对象存储，真正的入库通道在编辑器 UI 里。想挂图得走界面，这是目前唯一稳的路。

## 目录

```
bridge/      本机桥，127.0.0.1:8787，零依赖，只用 Node 内置模块
extension/   Chrome 插件（MV3），负责带登录态
mcp/         MCP 服务，把桥的能力包成 AI 能调的工具
tools/       命令行脚本
skills/      技能包：唯一入口 reach-academy + 内部分册（intent / map / course / deck / quiz / doc-quiz / pdf-quiz / class），装法见 skills/README.md
config/      Codex 配置片段
docs/        接口地图（账号 ID 已脱敏）
```

## 风险声明

这套东西改的是你自己账号里的教学数据。用在别人的账号上、用在教学以外的场景、或者拿去批量灌数据，后果自负，跟本项目无关。

平台的接口随时可能变，出现无声失败是常态 —— 每次写操作都回读确认，别信返回值。

## License

MIT
