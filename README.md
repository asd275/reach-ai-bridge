# Reach AI Bridge · 无垠学堂 AI 桥

把已经登录的教师端点交给本机 AI，让 Codex、Claude Code、豆包这类工具直接操课：建课、写课件、导题、调结构，全程不用手点。

不是爬虫，也不是模拟点击。原理是把浏览器的登录态借出来，变成一套可以脚本化的接口。

> **用 AI 操作本项目之前，先读 [`AGENTS.md`](AGENTS.md)。** 里面是两条硬规矩（不确定先问、任务结束问是否删记录）和一份给完全新手教师的最小可用路径。AI 读完再动手，别上来就改。

## 只想出课？直接看 pipeline

如果你要的是"一句话题目 → 平台草稿里能播的一节课"（native slide + 平台讲稿 + 平台 TTS），不用读完下面这些底层细节，直接跳到 **[`pipeline/README.md`](pipeline/README.md)**：

```powershell
pwsh .\pipeline\setup.ps1                                    # 先自检，缺什么它会说
pwsh .\pipeline\make-course.ps1 -Topic "全球航路的开辟" -Pages 6
```

配套的生成器仓库是 **asd275/course-studio**，克隆到本仓库的同级目录即可（`pipeline` 会自动找）。下面讲的是桥本身怎么工作。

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

**2. 装扩展**

打开 `chrome://extensions` → 开启「开发者模式」→「加载已解压的扩展程序」→ 选 `extension/` 目录。

**3. 确认连通**

打开任意教师端页面，登录。点扩展图标，能看到「已连接」就通了。也可以直接访问：

```
GET http://127.0.0.1:8787/health    →  {"ok":true,"connected":true}
```

**4. 接给 AI**

把 `config/codex-config.toml` 的内容追加到 `~/.codex/config.toml`，重启 Codex，工具会以 `reach_api`、`reach_dom` 等名字出现。

用 Claude Code 或其他支持 MCP 的客户端，配置里指向 `node /绝对路径/mcp/server.js` 即可。

## 工具清单

桥的入口统一是 `POST http://127.0.0.1:8787/tool/<名字>`，body 为 JSON。

| 名字 | 关键参数 | 用途 |
| --- | --- | --- |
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

高层工具只回摘要，是为了绕开扩展消息通道的体积上限 —— 几 MB 的课件文档直接回传会把 IPC 堵死。

## 自由画布风格蒸馏

平台的 native slide 只有五样元素：矩形、椭圆、custom path、文字、直线。字体固定、填充只有纯色。原来那套 HTML 自由画布（粗描边卡片、圆角、纹理、纸片叠层）没法直接搬过来。

`styles/free-canvas/` 解决的是这个问题：把自由画布的**设计判断**蒸馏成平台能表达的形式，而不是照抄它的实现。

- `tokens.json` —— 设计令牌。色板、字号阶梯、描边、圆角、间距。原稿 1280×720，平台 1600×900，所有数值乘 1.25。
- `BRIEF-SLIDE.md` —— 映射契约。原稿十一条规则逐条判定成「保留 / 变形 / 降级 / 放弃」，写清哪些损失必须接受、怎么绕过去。
- `tools/deck-style.js` —— 生成器。内容 JSON + 每页一个 `intent` → 七种骨架的 native slide，带动画时间轴。

```bash
node tools/deck-style.js tools/deck-style.example.json cache/out.json
```

**保得住的**：米白底、粗黑描边、高饱和色块、字重层级、一页一论点、结构和内容的匹配（时间上轴、并列上栏、对比走对称、核心走发散），以及**插画**——船、罗盘、地球、王冠都是用 `custom path` 画出来的，见 `styles/free-canvas/figures.js`。

**保不住的**：纹理、纸片叠层、噪点、撕边。这些在渲染器里没有对应元素，硬画只会变成一堆脏形状。

**绕过去的**：

- 圆角只能用 `custom path` 硬画。viewBox 必须等于元素实际尺寸，否则描边会被非等比拉伸，上下边和左右边粗细不一样。
- 卡片高度靠字数估算。平台不会像 HTML 那样自动撑开，估低就是文字溢出。估完还要用 `minH` 撑到版面高度、内容垂直居中，否则卡片会缩成一小团挤在上半页。
- 分步显隐换成 `animations` 时间轴，按旁白时间点触发。
- 图元的 `style.fill` 直接省略表示不填充；写 `"none"` 或 `"transparent"` 会被拒（要求 `#RRGGBB`）。

选骨架看的是「这一页让学生干什么」，不是按顺序轮换。轮换会让内容被硬塞进模板——该讲先后顺序的地方撞上四格网格，学生记住的是"有四件事"，不是"事情怎么一步步发生"。

生成器会自己报教学警告：块太多、标题超 26 字、正文超 56 字、缺 tag、空间放不下。这些不是格式错误，是学生真会卡住的地方。

## 配套脚本

`tools/` 下是命令行工具，也可以被 AI 调用：

| 脚本 | 用途 |
| --- | --- |
| `deck.js` | 课件读写。`read` 拉整份、`texts` 看文字、`replace` 批量替换（支持 `--dry` 干跑） |
| `deck-render.js` | 把课件或备课产物渲染成 1600×900 的 HTML，可再打印成 PDF |
| `deck-pptx.js` | 转成可编辑的 .pptx |
| `quiz-import.js` | Word 题库导入全链路：`draft` `count` `upload` `start` `wait` `apply` `revert` |
| `structure.js` | 课程结构：`tree` 看树、`add` 加节点、`move` 批量调序 |
| `prep-export.js` | 把一次备课 run 导出成 Markdown 教案 |
| `native-pages.js` | 把页面内容转成原生 slide 的元素树（纯矢量，无位图） |

## 静默模式

自动化默认跑在扩展自建的独立最小化窗口里，不复用你正在看的标签页，屏幕上没有任何可见变化。窗口句柄存在 `chrome.storage.local`，下次调用直接复用。

要肉眼确认时加环境变量 `REACH_VISIBLE=1` 走可见标签页；收尾用 `node tools/structure.js cleanup` 关掉静默窗口。

## 已知边界

这些是踩出来的，不是猜的：

- **不能任意 eval**。站点 CSP 禁了 `unsafe-eval`，字符串 eval 一定被拦。所以 `dom` 只能是预置动作集，要加新动作得改 `background.js` 再重载扩展。真要跑任意代码只能上 `chrome.debugger`，但那会在标签页顶部挂「正在调试」横幅。
- **native slide 的校验比想象中严**。`stroke.dash`、`geometry.cornerRadius`、`media.url`、`pages[].nativeSlideId`、`background.color` 传字符串 —— 这些全部会让整份文档 500，而且报错只指第一个出错的下标，改一次试一次。写生成器时把这类字段当雷区。
- **列表页是服务端渲染**。课程、模块列表不走 `/api`，XHR 里看不到，得从 DOM 或 RSC 载荷里取。
- **改了 `background.js` 必须手动重载扩展**。MV3 的 Service Worker 重启不会自动加载新代码，实测等 85 秒还是旧逻辑。
- **接口属逆向使用**。平台没公开这些接口，改版就会失效，而且改的是数据不是代码，出错可能无声失败。所以所有写操作都先小范围试一条，确认回读无误再批量。
- **音频、图片这类二进制资源**：素材解析接口只做解析、不入对象存储，真正的入库通道在编辑器 UI 里。想挂图得走界面，这是目前唯一稳的路。

## 目录

```
bridge/      本机桥，127.0.0.1:8787，零依赖，只用 Node 内置模块
extension/   Chrome 插件（MV3），负责带登录态
mcp/         MCP 服务，把桥的能力包成 AI 能调的工具
tools/       命令行脚本
config/      Codex 配置片段
docs/        接口地图（账号 ID 已脱敏）
```

## 风险声明

这套东西改的是你自己账号里的教学数据。用在别人的账号上、用在教学以外的场景、或者拿去批量灌数据，后果自负，跟本项目无关。

平台的接口随时可能变，出现无声失败是常态 —— 每次写操作都回读确认，别信返回值。

## License

MIT