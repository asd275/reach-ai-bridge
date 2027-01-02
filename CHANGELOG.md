# 变更记录

## v0.6.1 —— 机构降为软判据：切机构不再被当成换人（2027-01-02）

与云项目 `reach-ai-cloud` 同源修正（两仓库彼此独立，代码各写各的，只统一口径）。

- **问题**：v0.6.0 把 `organizationId` 和 `teacherId` 一起当硬判据。但老师在界面上把工作台切到另一个机构时，人并没有换——`identityMatch` 却当场变 `mismatch`。云项目那边这条更狠：校验失败会强制登出，等于「切机构」这个动作把自己撤销了，老师刚切完就被踢回登录页。
- **改法**：硬判据只留「是不是同一个人」——`teacherId` + `teacherName`；`organizationId` 降为**软判据**，不符只进 `warns`，不影响 `identityMatch`。
- **新增字段**：`matched` 返回值带 `judgedBy`（参与了硬判定的字段）和 `softJudgedBy`（只提醒的字段），`/whoami` 与 `/health?deep=1` 的响应都带 `warns`。这样出问题时能一眼看出「是判据说不行，还是只是提醒」。
- **两个开关**（写在 `config/expect.json` 里）：
  - `"orgStrict": true` —— 这台机器必须钉死在某一个机构时才开，把机构重新升级成硬判据；
  - `"nameStrict": false` —— 老师可能自己改显示名，硬件环境需要放宽时把姓名降级成提醒。
- **`--pin` 一并钉 `teacherName`**，并在输出里提示 orgStrict 的用法。
- **离线单测 6 条全过**：同一人同机构 → 通过；**同一人切到别机构 → 通过，仅 1 条提醒**（关键回归）；同一人切机构且 `orgStrict` → 不通过；换人（ID 不同）→ 不通过；ID 相同名字不同 → 不通过；名字不符且 `nameStrict:false` → 通过 + 提醒。
- 顺带记一条踩过的坑：判断「登录失败」不能只看页面文案。平台那句 `The username or password was not accepted.` 同时对应「密码真错」和「短时间内重登太多次被限流」，两者文案一样；验证可疑凭证要用独立 profile 的新 Chrome 单独试，别在主会话上反复强制登出。

## v0.6.0 —— 身份可查、可钉住（换账号不再「假成功」）（2027-01-02）

- **新增 `whoami`**：插件方法 + `GET /whoami` + MCP 工具 `reach_whoami` + CLI `node tools/whoami.js`。返回 `teacherId` / `organizationId` / `orgName` / `scopeHash` / 当前页面。
- **为什么需要**：桥靠浏览器登录态干活。同一个浏览器被换了账号、或者换了台机器，桥自己不知道——`/health` 里 `connected: true` 只证明插件连着，不证明登录的是谁。以前只能读页面文字（头像是姓的第一字）去猜。
- **可钉住**：`node tools/whoami.js --pin` 把当前 `teacherId` + `organizationId` 写进 `config/expect.json`；之后 `GET /health?deep=1` 直接报 `identityMatch: match / mismatch / unpinned`，不一致还给出具体哪一项不对。`--clear` 取消。
- **实测结论（很重要）**：前端那个 `scopeHash` 是**会话级**的——同一账号强制登出重登后从 `6622b4e8…` 变成 `3e5c7213…`，而 `teacherId` 不变。所以它只能用来判断「会话换没换」，**绝不能当账号指纹**，否则每次重登都会误判换人、无限重登。比对只比 `teacherId` + `organizationId`。
- 浅查 `/health` 保持原样不查身份（避免每次健康检查都打一趟插件）；要身份就加 `?deep=1`。
- **口径必须与平台一致（实测撞出来的坑）**：同一账号在平台上**有两套 ID**——`/api/portal/teacher/me/projects` 的 `ownerId` 是 `01a0bce8…`，`/api/portal/teacher/courses` 的 `ownerTeacherId` 是 `01a1a56b…`。桥的 `probeIdentity` 早就在用后者，所以 `whoami` 也统一改用 `courses` + `ownerTeacherId`，否则同一账号在两处会互判为「换人」。顺带从同一响应取 `creatorName` / `organizationName`，机构名和账号名都不用再靠页面文本猜。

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
## v0.5.4 —— 通用闸门：不再为单个问题写规则（2026-12-21）

上一版只针对"顺序误判"写规则，问题种类无限，按个案补规则必然漏。这版把判断权从 AI 收进代码：任何结构写都过同一套不变量。

- 新增 `structureSnapshot(templateId)`：一次拍下模板（阶段/条目/顺序）与它名下每条学生轨道的可见状态（条目数、去重后条目数、学生端顺序、进度分子/分母）。
- 新增 `compareSnapshots(before, after)`：只判四条对所有结构写都成立的不变量 —— ① 进度分子不得下降 ② 学生端顺序必须等于模板 ③ 同轨道不得重复条目 ④ 条目数必须等于模板条目数；另报"轨道整条消失"。违规逐条列名字，不违规就明确说"没有学生受损，不需要做任何操作"。
- 新增 `withStructureGuard()`：写前快照 → 执行 → 写后快照 → 比对。`track-stage-add` / `track-entry-rm` / `template-edit` 已接入；`--no-check` 可跳过。
- 新增只读命令 `structure-guard <模板id>`：随时体检现状。实测真实模板「1数列大题」47 条轨道：19 模块、47 条全绿。
- 负例测试（`_run/guard-neg-test.js`）：进度被清 2→0、出现重复条目、条目数少一条、顺序被换位、整条轨道消失、两名学生一人受损 —— 6 种伪造快照全部被捕获，PASS 7/7（含正常无改动的干净例）。
- SKILL 改为通用口径：① 现状结论只准来自仓库状态接口，不准自己读原始 JSON 推断；② "平台做不到/只能人工/只能重建"这类否定结论，没有 `--dry` 或闸门实测就不许说；③ 汇报只答"学生看到什么、有没有人受损、你要不要动手"，不出字段名、不派待办、不提重建。
## v0.5.5 —— 结构改动收敛为唯一入口 `track-structure`（2026-12-21）

- 新增 `structureChange()` 与 CLI `track-structure <模板id> --add=courseId:courseNodeId:位置:标题:类型 --rm=条目 --move=条目:位置 [--dry]`：一次调用把增/删/移全做完，写前后各拍一次快照，最后只给一句结论。SKILL 已写死"结构改动只准走这一条"。
- 删除分两种情况：有学生轨道 → 先按学生移除条目再删模板；模板没有轨道 → 直接改模板（此前 `trackEntryRemove` 在零轨道时会拒绝）。
- 闸门判定改为**以 `projection` 为准**（学生真正看到的条数与顺序），raw 里的重复挂载降级为提醒，不再判违规。原因见 FAIL-043：按 raw 判会把"学生没受影响"误判成受损。
- 取消违规后的自动回退。实测回退模板只清模板、不清学生侧挂载，反而留下不可清的不可见残留（FAIL-043）。现在改为停住并报给人。
- 已知坑：加同一个 `courseNodeId` 的第二个条目会在每人轨道留一条学生看不见、API 也清不掉的残留。别这么加。
