# 变更记录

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
- eval 因 CSP 移除，改为固定动作集。