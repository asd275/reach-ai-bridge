# 变更记录

## v0.5.2 —— 批量上传 HTML 成 GenUI 互动页（2026-12-21）

新增 `tools/genui-upload.js`：一份 HTML 一页，批量落进同一个课件模块，端到端实测通过。

- 流程：激活 workspace → 读 `materialized-document` → 建占位互动页（一次 `rematerialize`）→ 逐份 `preflight` → `apply` → 轮询回读确认。
- apply 的四个必带值（这次才定的）：`pageId` + `sourceDigest` + `candidateDigest` + `targetContentDigest`/`targetDraftRevision`。少 candidateDigest 报 409「requires the exact sourceDigest and candidateDigest」，少 targetIdentity 报 409「requires the target identity returned by preflight」，多带 `applicationId` 报 400「unsupported multipart fields」。
- **apply 回包不可靠**：实测服务端已落库（回读该页 7790 B、revision +1），但 HTTP 响应体长时间不结束，桥侧 120 s 超时。所以脚本不靠回包判成功，改为轮询该页 `documentHtml` 字节数是否等于 preflight 的 `candidate.documentHtmlUtf8Bytes`。
- 目标页必须先存在：对不存在的 pageId 做 preflight → 409 `Page ... does not exist in this Reach Deck`。所以先建页再传，不能靠 apply 建页。
- 平台会改写 HTML（补 head/body、内联内置库），`candidateDigest` 不是原文 sha256；核对落地结果要跟 preflight 的 `candidate.page.scene.documentHtml` 比，不要拿本地文件哈希比。
- 实测样本（测试课「空白环境验证-可删的」模块「秦的统一」）：3 份 HTML → 2 份落地（0.6 KiB / 7.4 KiB，各在 43 s 内由轮询确认）、1 份外链图片被 preflight 拦下（`html.interactive.external_url/error`）；再 `deckPublish` 200 发布。验证完已把草稿恢复成原来的 2 页（digest 回到 `6b1a4a08…`）。
- 顺手更正规范两处：`document_incomplete` 实测触发不了（fragment 会被解析器补全）；自动注入 `ReachInteractive.ready` 只发生在上传通道，走 `rematerialize` 写 `documentHtml` 不会注入。

## v0.5.1 —— 写入通道故障修复（2026-12-21）

一份外部故障报告把「写请求随机卡 90–120 秒」归因为 SW 被回收。实测更正：SW 回忆只是背景条件，**直接放大器是桥的缺陷**——请求只在自己定时器到点时失败，socket 断开/出错时既不 reject 也不清账。修完的实测数据：

- `bridge/server.js`：断线 / error / end 一律 `failAllPending` 立刻打回；新连接顶掉旧连接并作废旧请求；`wsSend` 无连接时直接抛错而不是静默；心跳 3 秒 + 2.5 秒 pong 闸门 + 连续 2 次无 pong 判死并主动断开；`/health` 新增 `alive`/`build`/`connects`/`lastPongMsAgo`/`misses`；可选 `BRIDGE_LOG` 落运行日志；`/tool/*` 响应带 `ms`。
- `extension/background.js`（0.4.2，BUILD=`2026-12-21-writefix`）：回包绑定 receiving 端口，断开进 `outbox` 等 `onopen` 补发；`api` 支持 `maxMs`；网络日志改内存缓存 + 合并落盘，`onBeforeSendHeaders` 不再回回整份读 storage。
- `pipeline/platform-client.js`：`assignTrackPlan` 查重降级（列表接口不可用就跳查重继续分发，返回值带 `duplicateCheck`）；`structure` 提交前本地自检重复 nodeId / 平台有而本次未提交 / 本次提交平台没有；`api()` 新增 `gateMs`——桥侧超时。页面里的 `maxMs` 靠 setTimeout+AbortController，隐藏标签页会被节流（实测给 5000 仍跑到 35 s），**只有桥侧闸门真能收口**；查重那条列表请求因此从 33.5 s 降到 3.7 s。

实测对照（同一台机、同一条通道）：

| 场景 | 修前 | 修后 |
|---|---|---|
| 插件被杀/重载后，在途请求多久报错 | 60.0 s | 3.4 s |
| 插件装死（连着但不回包） | 60.0 s 后报「等待插件超时」 | 9.5 s 报「插件无响应（心跳连续 2 次失败）」 |
| 40 次真实写 + 68 次读 | 随机 90–120 s 卡死 | p50 101 ms / p95 193 ms / max 302 ms，超 5 s 零条 |

报告里两条结论已被实测推翻：`/health` 不是只看 CDP（它看的就是扩展连接，但 socket 可以半开）；`assignment-plans` 列表接口不是「必然卡 120 秒等桥超时」，该路由在服务端本身就挂（主框架直接导航 44 秒 0 字），桥只是受害者。

## v0.4.0 —— 测验闭环打通 + MCP 重构

- **测验导入端到端跑通**：upload → runs → wait → apply → 回读，实测 17 题变 21 题，再 PUT 回滚 17 题、digest 精确复原。
- 三个硬门槛写进 `docs/API地图.md` 第 10 节：`paperIdentityContract` 必带、`paperId` 用草稿真 uuid、每题必带 `points`。
- 纠正 8.2 的错误结论：`"primary"` 只是首存默认值，不是真 paperId。
- **apply 会超时但已生效**：桥报超时后必须回读草稿数题，严禁重放（会重复插题）。
- 反向能力：`PUT /api/teacher/quiz/courses/{c}/nodes/{n}/draft`，body `{content, expectedContentDigest}`。批量改题、删题直接走它，比 Word 导入快得多。
- `tools/quiz-import.js` 重写：`draft|count|upload|start|wait|apply|revert`，start 自动取 paperId/moduleId，apply 自动补 points、清洗字段、超时自动回读判定。
- `mcp/server.js` 升到 0.2：删掉跑不了的 `reach_eval`（CSP 禁 unsafe-eval），新增 `reach_dom / reach_tree / reach_quiz_draft / reach_quiz_patch / reach_deck_texts / reach_deck_replace / reach_structure`。高层工具只回摘要，绕开 IPC 体积上限。

## v0.4.0（扩展）—— 从「能改」到「能生成」

- 扩展 0.4.0 新增 `hook` / `hookLog` / `hookClear`：在页面主世界挂 fetch / XHR 探针，把请求体也记下来。`webRequest` 只能拿到 URL + method，这是过去「知道调了哪个接口却不知道发什么」的根因。
- MCP 0.3 新增 5 个一键备课工具：`reach_prep_list / new / get / apply / delete`。一次备课 = 一个隔离工作区 = 一整门课草稿，`apply` 前不碰真课程。
- 实测：`create-draft` + `start` → 202 queued → `running`，接口全通。

## v0.3.1 —— 大请求体直发 + 课件工具

- `postFile`：页面从桥取本地文件当请求体，直接 POST 给站点接口，只回 1500 字摘要。1MB 级 JSON 回写靠它。
- 桥新增 `GET /sink?path=`（把本地文件喂给页面）。
- `tools/deck.js`：课件读、看字、批量替换（`--dry`、`--page=N`）、看版本。实测 45 页 27 张 slide，`replace` 命中 9 处 5 页。
- 坑：`postFile` 若把大响应原样回传，插件消息通道会堵死、桥 60 秒超时，已改为只回摘要。

## v0.3.0 —— 大响应落盘 + 本地存储 + 自重启

- `download`：边读边把内容分段写文件。大响应不再走插件消息通道，几十万字符的课件文档也能整包拿到。
- `storage`：读页面 localStorage / sessionStorage / IndexedDB。接口挂掉时草稿类数据通常还有本地副本。
- `selfReload`：`chrome.runtime.reload()`，升级代码不用再去 `chrome://extensions` 手点。
- 桥新增 `POST /sink`（零依赖，`text/plain` 免预检）。

## v0.2.0 —— 静默模式

- `open` 改为在独立最小化窗口跑（不抢焦点、不占标签栏），新增 `autoTab` / `close`。
- `dom` 的 `count` 零匹配时返回 0 而不是报错。
- `structure.js` 新增 `del` 与 `cleanup`。

## v0.1.0 —— 跑通

- 桥 + 插件 + MCP 打通；`api` / `net` / `dom` / `nav` 可用。
- eval 因 CSP 移除，改为固定动作集。## v0.5.3 —— 改结构不再让老师当"接口工程师"（2026-12-21）

起因：真实模板「1数列大题」被另一台机器加了两个探针后，那个 AI 读 `mainTrack` 原始列表判顺序，误判"探针在学生轨道第 18、19 位、只能重建 47 条轨道"，把一次正常追加说成灾难。用户的话是"这对老师门槛太高了，老师根本想不到"。

- `track-order-check <模板id>`：只按 `projection.stages[].modules[].moduleOrder` 比对渲染顺序，输出「顺序正确 N/N + 每人进度 + 重复条目数」。实测 47/47 一致、进度分子未清零（陈彦硕 3/19、张长乐 4/19）。
- `track-stage-add … --at=N`：插到第 N 位并顺位重写 `moduleOrder`，不再永远追加到队尾（新增模块在学生端"翻不到"的根因）。实测重排已有模块顺序不清进度。
- `track-stage-add` / `track-entry-rm` / `template-edit` **成功后自动打印人话体检**：学生端顺序、轨道数、进度，末句「使用者不需要做任何操作」，可用 `--no-check` 关闭。
- SKILL 增两条铁律：判顺序只看 `projection`，绝不看 `mainTrack`/`moduleSelectionIds`；向老师汇报不准出现 projection / moduleOrder / 挂载 / 重建 等词，也不准把"去页面拖拽"当解法。
- docs 新增 FAIL-042（含证据与"PUT 200 但顺序没变"的真实解释）。
