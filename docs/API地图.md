# 无垠学堂教师端 · 接口地图（实测版）

> 本版与前版的区别：**课程结构的读写接口已经跑通**，不再是静态猜测。
> 来源有两路：① 抓站点自己的 145 个 JS chunk（9.2MB）做静态提取；② 用插件在你真实登录态下打了真实请求，并回放验证。

---

## 1. 最重要的一条：课程结构走 `/teacher/...`，不走 `/api/...`

前版说「没有 Server Action」是对的，但漏了一点：**有一部分接口根本不在 `/api/` 前缀下**。
之前监听器只盯 `/api/*`，所以建章、删章全漏了。实际情况是：

| 动作 | 接口 |
| --- | --- |
| 读整课结构 | `GET  /teacher/courses/{courseId}/draft-navigation` |
| 改结构（排序、移动、跨章） | `PUT  /teacher/courses/{courseId}/authoring/ops` |
| 删除结构节点 | `DELETE /teacher/courses/{courseId}/authoring/ops` |
| 建课程 | `POST /teacher/authoring/create` |

**已实测通过**（见第 3 节），一次调用把 lockVersion 从 112 推到 113。

---

## 2. 读：draft-navigation 返回什么

`GET /teacher/courses/{courseId}/draft-navigation` 返回整棵课程树（扁平数组），实测返回 24 个节点：

```json
{
  "ok": true,
  "result": {
    "code": "DECK-62E7B8EC",
    "accessKind": "owner",
    "courseId": "...", "organizationId": "...",
    "workspace": { "workspaceId": "...", "workspaceType": "draft", "lockVersion": 112, "name": "数列", ... },
    "nodes": [
      {
        "courseNodeId": "48e2abae-...", "parentNodeId": null, "sortKey": 1024,
        "nodeType": "module",
        "moduleId": "42b3aa2f-...", "moduleVersionId": "b679e787-...",
        "moduleLockVersion": 3, "moduleType": "reach-deck",
        "moduleTitle": "数列的概念", "moduleVersionStatus": "draft",
        "moduleLifecycleStatus": "active", "moduleEditable": true,
        "modulePreviewStatus": "available"
      },
      {
        "courseNodeId": "6e8aa0c4-...", "parentNodeId": null, "sortKey": 14336,
        "nodeType": "chapter", "title": "等差数列"
      }
    ]
  }
}
```

关键字段语义：

- `nodeType`：`chapter` / `section` / `module`，三层树靠 `parentNodeId` 挂。
- `sortKey`：**稀疏整数**（1024、14336、15360…），插新节点只需在两者之间取中间值，不用重排全部。这点很关键——批量插入不用整树重写。
- `workspace.lockVersion`：乐观锁。所有写操作都要带当前值，冲突返回 409。
- 一个 module 节点同时带 `moduleId` 和 `moduleVersionId`，改课件内容用后者。

---

## 3. 写：authoring/ops 已验证

```
PUT /teacher/courses/{courseId}/authoring/ops
Headers: Idempotency-Key: <uuid v4>
Content-Type: application/json

{
  "expectedLockVersion": 112,
  "idempotencyKey": "<同一个 uuid>",
  "nodes": [ { "courseNodeId": "...", "parentNodeId": null, "sortKey": 1024 }, ... ]
}
```

成功返回：

```json
{ "ok": true, "result": { "lockVersion": 113, "updatedAt": "2026-12-08T00:05:26.698Z" } }
```

实测过的坑，必须写清楚：

1. **`Idempotency-Key` 必须在 header 里**，只放在 body 里会直接 400：`"UUID courseId and Idempotency-Key are required"`。
   这个报错信息有误导性——它同时说 courseId 缺失，其实 courseId 在 path 里就够了，真正缺的是 header。
2. body 里的 `idempotencyKey` 要和 header 一致。
3. `nodes` 是**全量的结构快照**（数组里每个节点的 courseNodeId/parentNodeId/sortKey），不是增量 diff。
4. 幂等：同一个 key 重放不会重复生效。批量脚本必须每次生成新 uuid，否则第二次等于没执行。

可复现的调用（走插件）：

```powershell
# 1) 读结构与锁版本
POST http://127.0.0.1:8787/tool/api
{"path":"/teacher/courses/<courseId>/draft-navigation"}

# 2) 写结构
POST http://127.0.0.1:8787/tool/api
{"path":"/teacher/courses/<courseId>/authoring/ops","method":"PUT",
 "headers":{"Idempotency-Key":"<uuid>"},
 "body":"{\"expectedLockVersion\":112,\"idempotencyKey\":\"<uuid>\",\"nodes\":[...]}"}
```

---

## 4. 还没拿到的：建章 / 删章的确切 body

抓到了，但 body 拿不到：`DELETE /teacher/courses/{id}/authoring/ops` 的请求体在 Chrome 里读不出来（流式 body，webRequest 只能拿到 null），header 也没录到。

已知事实：

- 删章走的就是这个 DELETE，删完 lockVersion 同样会推进。
- 建章**不产生任何可观测的请求**——建章在本地先落，随后才异步提交（实测建完后 6 秒内没有请求，但刷新后章确实在服务端）。
- 所以建章也是 ops 系，只是提交时机是异步的。

**结论：批量搭建不必去逆向建章的 body。** 用已验证的 PUT 就够——先把节点建出来再整体提交排序；如果一定要纯接口建章，再补一次抓包即可（需要能读到流式 body，得换 CDP 方案）。

---

## 5. 其它接口家族（静态提取，尚未逐个实测）

### 5.1 备课（lesson-prep）——「一键备课」页对应

```
GET  /api/teacher/lesson-prep/runs/{runId}
POST /api/teacher/lesson-prep/runs/{runId}/observations?courseId=
POST /api/teacher/lesson-prep/runs/{runId}/presentations?courseId=
POST /api/teacher/lesson-prep/runs/{runId}/wait-observations?courseId=
```

run 状态机（从校验代码里读出来的完整枚举）：

```
draft → queued → running → waiting_approval → completed
                            ↘ failed / cancelled
```

`waiting_approval` 是人工确认关卡——AI 出方案，老师点确认。数据模型里能看到课的结构：
`lessons[i].title`、`lessons[i].objective`、`lessons[i].modules[j].title`（presentation schema `lesson-prep-preview-presentation/v1`，可见字段路径是 JSON Pointer，如 `/lessons/0/modules/1/title`）。

页面对应路由：`/teacher/courses/{courseId}/lesson-prep`（h1 文案「一键备课」，已验证可访问）。

### 5.2 课件生成（reach-deck）

```
GET  /api/reach-deck/workspace/materialized-document     ← 已实测
POST /api/reach-deck/workspace/apply/lesson-plan
POST /api/reach-deck/workspace/apply/page-outline
POST /api/reach-deck/workspace/adopt/lesson-plan
POST /api/reach-deck/workspace/adopt/page-outline
POST /api/reach-deck/workspace/stage/page-outline
GET  /api/reach-deck/generation/{jobId}
GET  /api/reach-deck/generation/{jobId}/result
POST /api/reach-deck/generation/{jobId}/retry
POST /api/reach-deck/generation/pages/{pageId}/...
```

### 5.3 测验

```
POST /api/teacher/quiz/formulas/recognize
*    /api/teacher/quiz/...  → 前端整体重写成 /api/v1/quiz/...
GET  /api/v1/quiz/review/submissions/page
```

### 5.4 班级 / 课程 / 学生（portal 侧）

```
GET  /api/portal/teacher/me/tracks | projects
GET  /api/portal/teacher/me/projects/{projectId}/students | class-students | student-candidates | overall-progress
POST /api/portal/teacher/me/projects/{projectId}/student-imports | student-onboardings
POST /api/portal/teacher/default-tracks/{templateId}/student-tracks | assignment-plans
POST /api/portal/teacher/me/tracks/batch-additions
POST /api/portal/teacher/courses/{courseId}/archive
GET  /api/portal/teacher/reach-deck-preview-sessions
```

### 5.5 AI 运行时

```
GET/POST /api/ai-runtime/threads
GET      /api/ai-runtime/runs/{runId}        （EventSource SSE）
POST     /api/ai-runtime/runs/{runId}/abort
```

### 5.6 杂项

```
POST /api/teacher/{...}/assets/upload | presign-download
POST /api/teacher/media/...
POST /api/attachment(s)/office-preview | text-preview
POST /api/teacher/group-collaboration/...  → /api/v1/group-collaboration/...
POST /api/teacher/review-history | classroom | srl/...
POST /api/client-errors | /api/feedback
```

---

## 6. 通用约定

- 响应包裹：`{ code, data }`，`code === 0` 才算成功；`/teacher/*` 那套则是 `{ ok, result }` / `{ ok, error }`，**两套风格并存**，写客户端时按前缀分流。
- 路径参数一律 `encodeURIComponent`；ID 全是 UUID。
- 极少先 PUT/PATCH/DELETE，写操作多用 POST + 子路径；但**结构类恰恰用 PUT/DELETE**（authoring/ops）。
- 有乐观锁 `lockVersion`：读一次 → 改 → 带 expectedLockVersion 提交 → 拿到新版本号。
- 没有 Next.js Server Action（`createServerReference` 出现 0 次）。

---

## 7. 对三个批量闭环的落点

| 闭环 | 走哪条 | 状态 |
| --- | --- | --- |
| ① 课程结构批量搭建 | `draft-navigation` 读 + `authoring/ops` PUT 写 | **读写都已验证**，可以直接写脚本 |
| ② 测验题目批量导入 | `/api/v1/quiz/*` | 接口族已知，具体子路径待抓一次导入 |
| ③ 课件内容批量改写 | `/api/reach-deck/workspace/apply/*` + `generation` | 接口族已知，`materialized-document` 已验证 |

①可以立刻动手：读一次结构 → 在内存里插节点、算 sortKey → 一次 PUT 提交 → 校验新 lockVersion。
注意 `sortKey` 是稀疏整数，插入取值区间中间即可，不必整树重排。

---

## 8. 2026-12-08 补充：word-import 全链路与两个坑

### 8.1 测验 Word 导入链路（源码 1493 chunk 实证）

1. `POST /api/teacher/word-import/upload?courseId=&courseNodeId=&filename=`，body 为 docx 原始字节，`content-type: application/vnd.openxmlformats-officedocument.wordprocessingml.document`，头 `idempotency-key`，上限 25MB。→ 返回 `{assetId, sha256, sizeBytes, status}`（**已实测 200**）
2. `POST /api/ai-runtime/word-import/runs` 启动 AI 解析。
3. `GET /api/ai-runtime/word-import/runs/{runId}` 轮询。
4. `GET /api/portal/teacher/courses/{c}/nodes/{n}/quiz/word-import/sources/{assetId}` 取预览（实测 200）。
5. `POST .../quiz/word-import/apply`，body：`{runId, sourceAssetId, previewId, previewSha256, paperId, expectedContentDigest, questions[]}`。

`runs` 请求体（schema 严格，多一个字段就 invalid-input）：

```json
{ "kind":"word-import", "message":"", "parserVersion":"word-import/v1",
  "diagnosticVersion":"word-import-diagnostics/v1", "mode":"fast|smart",
  "sourceAssetId":"", "sourceSha256":"", "courseId":"", "courseNodeId":"",
  "moduleId":"", "moduleVersionId":"", "paperId":"", "paperIdentityContract":"quiz-paper-identity/v1" }
```

### 8.2 paperId 的真相（**已修正，前一版结论只对了一半**）

源码 `function eV({initialPaperId:t="primary"})` 里的 `"primary"` **只是首次未保存时的默认占位**。
草稿一旦存在，服务端里存的是**真 uuid**：

```
GET /api/teacher/quiz/courses/{c}/nodes/{n}/draft
→ data.content.paper_id = "<uuid>"
  data.content.paper_identity_contract = "quiz-paper-identity/v1"
  data.content.paper_identity_lineage_id = "<等于 moduleVersionId>"
  data.contentDigest = "009f15…"
```

用 `"primary"` 或随便编一个 uuid 去起 runs，只会得到 `409 word-import.target-unavailable`。

页面上那三个 uuid 全部是身份 ID，别当试卷 ID：
`<uuid>…` = actorAccountId；`<uuid>…` / `<uuid>…` = 两个 roleGrantId。

### 8.3 坑一：一类接口从插件侧直接挂死

这两个接口从内容脚本 fetch 出去会一直不返回（桥侧表现为「等待插件超时：api」，网关侧 502）：

- `GET /api/teacher/quiz/courses/{c}/nodes/{n}/draft`
- `GET /api/reach-deck/workspace/materialized-document?...`（用 `api` 读时）

试过无效：60/120/240s 超时、`Accept: text/event-stream`、`X-Reachany-Review-Snapshot: 1`、换可见标签页、换别的 quiz 节点。
对照组：`/api/teacher/messages/unread-count` 200 正常；`draft-navigation` 200 正常。

### 8.4 坑二：大响应过不了桥，必须用 `stream` 且限长

`materialized-document` 用 `stream`（`maxMs` 15–25s、`maxChars` 2 万）能拿到 200 + 前 2 万字符；`maxChars` 提到 80 万就整包丢失（`text` 为 null）。
也就是说**能看结构，不能整包读回、更不能原样回写**。要真正读写整套课件，得让扩展把大响应直接落盘（见 8.5）。

### 8.5 结论：下一步必须动一次扩展

要让 ②③ 真正跑通，需要在 `background.js` 里加三样东西，然后**手动点一次「重新加载」**（MV3 自然重启不加载新代码）：

1. `download`：`stream` 到上限后把累计文本 `POST` 给本机桥落盘，绕开 sendMessage 体积上限；
2. `storage`：读页面 `localStorage` / `IndexedDB`（草稿离线缓存大概率在这里，draft 502 时页面仍能渲染说明有本地态）；
3. `selfReload`：`chrome.runtime.reload()`，以后升级不用再手点。

### 8.6 课件文档结构（`materialized-document` 实测）

```json
{ "materialized": true,
  "document": { "schemaVersion":"reach-deck-document/v2", "id":"<moduleVersionId>",
    "title":"数列的概念", "stage":{"width":1600,"height":900,"aspectRatio":"16:9"},
    "theme":{...}, "resources":{"themes":[],"masters":[],"layouts":[],"media":[...]}, "pages":[...] } }
```

写侧接口族：`/api/reach-deck/workspace/{stage|apply|adopt}/{lesson-plan|page-outline}`、
`/api/reach-deck/generation/{kind|jobId|jobId/result|pages/...}`；`GET /api/reach-deck/workspace` 只有 GET。

---

## 9. 课件读写已打通（2026-12-08 实测）

### 9.1 读：`download` 落盘

`materialized-document` 1.1MB、26 段、`partial=false`，完整拿到。桥 `/sink?path=&truncate=1` 追加写文件。

### 9.2 写：`POST /api/reach-deck/workspace/rematerialize`

```
POST /api/reach-deck/workspace/rematerialize
  ?organizationId&courseId&courseWorkspaceType=draft&courseNodeId&moduleId&moduleVersionId[&moduleTitle]
body: { document, expectedDraftRevision, expectedContentDigest }
```

- URL 拼接规则来自 9486 chunk：`basePath(/api/reach-deck) + path + ?6个workspace参数(可选moduleTitle)`。
- `expectedDraftRevision` / `expectedContentDigest` 直接取 `materialized-document` 响应里的 `materialization` 字段（实测 rev=98，digest=15e5312f…）。
- 返回体是**重新物化后的整份 document**（1.03MB）。**别用 `api` 收**，会堵死插件通道；用 `postFile`（页面从桥取文件当 body → 发请求 → 只回 1500 字摘要 + 长度）。
- 内容与云端完全一致时服务端不推进 `draftRevision`（幂等），这点已实测。
- 大请求体（1MB）必须走 `postFile`，`api` 发不动。

### 9.3 幻灯片正文在哪

`document.pages[]` 只有 `{pageId,title,order,revision,sceneType}`；
真正的内容在 `document.nativeSlides[]` → `{pageId, slide}`，`slide.schemaVersion = reach-deck-slide/v2`，`slide.elements[]` 是图元（type/transform/zIndex/geometry/style/text…）。
《数列的概念》实测：45 页、27 张 nativeSlide、131 个 media。

### 9.4 编辑器路由

`/teacher/courses/{courseId}/modules/{courseNodeId}/reach-deck`（其它后缀一律 404）。页面 chunk `page-777eb294855f1b9f.js` 是编辑器主逻辑（495KB）。

### 9.5 回写已验证会落库（2026-12-08）

实测三步：改第 2 页标题加一个空格 → `rematerialize` 200 → 重新读，标题带空格、`contentDigest` 从 `15e5312f47ae` 变成 `c15d6ab408d9`；再改回 → digest **精确回到** `15e5312f47ae`。说明：

- 写的是真数据，不是回显；
- `contentDigest` 是内容版本令牌（内容变则变），`draftRevision` 只在结构/物化变化时才推进，**并发锁用 digest 判断内容冲突**；
- 内容完全相同再提交 = 幂等 no-op，不推进任何版本号。

工具：`node tools/deck.js read|texts|replace|json <courseId> <courseNodeId>`。
`replace` 走"读全文 → 原地替换 textFrame 里的 text 节点 → rematerialize → 重新读校验残留"，实测干跑命中 9 处 5 页。
---

## 10. 测验导入已打通（2026-12-08 实测，17→21 题→回滚 17）

### 10.1 完整链路（每步都跑过）

```
POST /api/teacher/word-import/upload?courseId&courseNodeId&filename
     body=docx 字节, content-type=...wordprocessingml.document, idempotency-key
  → {assetId, sha256, sizeBytes}

POST /api/ai-runtime/word-import/runs
  → 201 {run:{runId, status:"queued", paperId, paperIdentityContract, ...}}

GET  /api/ai-runtime/word-import/runs/{runId}          ← 用 download 读
  → {run:{status:"completed"}, preview:{questions[4], diagnostics[...]},
     previewId:"c78697a4-…", previewSha256:"fd3fd5f0…"}

POST /api/portal/teacher/courses/{c}/nodes/{n}/quiz/word-import/apply
  → 200 / 400
```

### 10.2 三个硬门槛（全部实测，少一个就过不去）

1. **`runs` 必须带 `paperIdentityContract:"quiz-paper-identity/v1"`**。
   不带 → `409 word-import.target-unavailable`。这个报错文案完全误导，实际是缺契约字段。
2. **`paperId` 必须是草稿里的真 uuid**，见 8.2。
3. **`apply` 的每道题必须带 `points`**。
   解析产物里没有 points → `400 word-import.missing-points`。
   另外 apply 内部会校验 `run.paperId === 当前草稿.paperId`，不一致直接报 `preview`。

### 10.3 apply 的请求体（源码 1493 @48556 逐字）

```json
{ "runId":"", "sourceAssetId":"", "previewId":"", "previewSha256":"",
  "paperId":"", "paperIdentityContract":"quiz-paper-identity/v1",
  "expectedContentDigest":"<GET draft 的 data.contentDigest>",
  "questions":[ ... ] }
```

`questions` 在发送前要**递归剔除**这些字段（源码里的 Set）：
`wordImportItemId, sourceAnswer, diagnostics, fieldDiagnostics, sourceRanges,
sourceExcerpts, unresolvedItems, diagnosticVersion, diagnosticsTruncated,
parse_error, parse_error_desc`。
标题带 `wordImportItemId` 的选项尤其要清掉。

### 10.4 apply 会超时，但**已经生效**

实测这一次：桥侧 `等待插件超时：api`（110s），可回读草稿已经是 21 题、
digest 从 `009f15…` 变 `531820ee…`。
所以 **apply 超时不许重放**，必须先 `GET draft` 数题。重放会重复插题。

### 10.5 反向：直接改草稿 / 回滚

```
PUT /api/teacher/quiz/courses/{c}/nodes/{n}/draft
body: { "content": <GET draft 的 data.content 原样>, "expectedContentDigest": "<当前 digest>" }
→ 200 { contentDigest:"…", moduleVersionId:"…" }
```

实测：把 21 题的 content 换成 17 题快照 → 200，digest **精确回到 `009f15…`**。
和课件那边一个套路：**digest 是内容版本令牌，内容一致就完全一致**，天然幂等。
这意味着"批量改题 / 删题 / 换题"根本不需要 apply，直接 PUT draft 更快。

### 10.6 工具

`node tools/quiz-import.js draft|count|upload|start|wait|apply|revert <args>`
- `count` 只读题数 + digest，最常用于验证；
- `start` 自己读 draft 取 paperId、读 draft-navigation 取 moduleId，不用手填；
- `apply` 自动补 `points=5`、自动清洗字段、超时后自动回读判定，不重放；
- `revert` 用快照回滚。

### 10.7 为什么 `api` 读 draft 会"挂死"（真正的根因）

draft 响应 289KB、run 响应 10KB 但嵌套深，`api` 会把整包经 `chrome.scripting.executeScript`
回传给桥，超过 IPC 体积上限后 Promise 永不 resolve → 桥只看到超时。
**不是后端 502，也不是登录态问题**。同一时刻 `download` 落盘一次就 200。
判据：`api` 超时但 `dom`/小接口正常 → 换 `download`，别怀疑账号。

---

## 11. 一键备课（lesson-prep）全接口（2026-12-08，源码 + 实跑）

页面：`/teacher/courses/{courseId}/lesson-prep`
语义（页面原话）：**"填写课程需求，在隔离缓存区生成完整课程草稿，预览全部课时后再一次确认追加。"**
所以它天生就是"批量备课"：一次 run = 一个隔离工作区 = 一整门课的草稿，确认前不碰真课程。

状态机：`draft → queued → running → waiting_approval → completed`，异常走 `failed / cancelled`。

### 11.1 接口清单

```
GET    /api/teacher/lesson-prep/runs?courseId=           列表 {runs:[...]}
POST   /api/teacher/lesson-prep/runs                     建草稿 / 启动，两种 body 见下
GET    /api/teacher/lesson-prep/runs/{runId}?courseId=   详情 {run, input, preview, previewLocator, retryableSlots}
PATCH  /api/teacher/lesson-prep/runs/{runId}?courseId=   改需求 {courseId, draft...}
DELETE /api/teacher/lesson-prep/runs/{runId}?courseId=   删工作区
GET    /api/teacher/lesson-prep/runs/{runId}/events?courseId=   SSE：run.completed / run.failed
POST   /api/teacher/lesson-prep/runs/{runId}/retry?courseId=
POST   /api/teacher/lesson-prep/runs/{runId}/slots/{slotId}/retry?courseId=
POST   /api/teacher/lesson-prep/runs/{runId}/approve?courseId=   {artifactId, approvalId, contentSha256}
POST   /api/teacher/lesson-prep/runs/{runId}/apply?courseId=     {courseId, artifactId, approvalId, applyKey}
POST   /api/teacher/lesson-prep/runs/{runId}/sources?courseId=   传课件素材（FormData: file + metadata）
```

### 11.2 建草稿 ≠ 启动，两个 body 完全不同

建草稿（不花 AI 额度，只开一个空工作区）：

```json
POST /api/teacher/lesson-prep/runs
{ "mode":"create-draft", "runId":"<自己生成的 uuid>", "courseId":"…",
  "input": { "teacherRequirements":"…", "learningObjectives":"…",
             "promptOwnerAllowlistVersion":"lesson-prep-prompt-owners/v1",
             "ownerInstructions":{}, "sourceAssets":[] } }
```

启动生成（要带 `idempotency-key` 头）：

```json
POST /api/teacher/lesson-prep/runs
{ "runId":"<同一个 uuid>", "courseId":"…",
  "baseline": { "expectedWorkspaceLockVersion": 0 },
  "input": { …同上一模一样… } }
→ 202 { runId, status:"queued", eventsUrl, reused:false }
```

### 11.3 实测记录

2026-12-08 用 MCP 跑通：`create-draft` + `start` → 202 queued →
60 秒后 `GET run` 已经是 `running`，`input` 原样回显，`previewLocator` 还没出。
（生成完才会出 `preview.lessons[].title/objective/modules[].title` 和 `previewLocator.artifactId/approvalId/contentSha256`。）

注意 `baseline.expectedWorkspaceLockVersion` 固定传 0 即可——这是页面自己写死的值，不是课程锁版本。

### 11.4 与课件/测验的关系

`apply` 之后，课时计划会以「模块」形式追加进课程，此时才有 courseNodeId，才能接着走
`reach-deck` 改课件、`quiz` 出题。顺序是 **备课 → 生成节点 → 改内容 → 出题**，不要反过来。

### 11.5 新增的两个底层能力（扩展插件的关键）

- `hook`：在页面主世界挂 fetch / XHR 探针，**连请求体一起记**（`webRequest` 拿不到 body，
  这就是之前"知道调了哪个接口但不知道发什么"的根本原因）。
- `hookLog / hookClear`：取探针记录，默认只取写请求。
用法：`hook` → 页面里触发一次操作 → `hookLog`，写接口的完整 body 直接出来。
扩展升到 0.4.0，MCP 升到 0.3。

### 11.6 实测补充：生成完成后的真实结构（2026-12-08）

跑完约 6 分钟，状态从 `running` 到 `waiting_approval`，`GET run` 返回：

```json
{ "run": { "status": "waiting_approval", ... },
  "input": { "teacherRequirements": "…", "learningObjectives": "…", "ownerInstructions": {} },
  "preview": { "lessons": [ { "title": "从错位相减到实际求和",
                              "objective": "能在区分公比q=1与q≠1的前提下推导…",
                              "modules": ["回顾等比数列与学习任务", "…共 10 个模块"] } ] },
  "previewLocator": { "artifactId": "01a254c6-…", "contentSha256": "70fd8d89…",
                      "presentationEligible": true, "approvalId": "01a254c6-…",
                      "decision": "pending", "applyStatus": "not_requested" },
  "retryableSlots": [] }
```

要点：
- `preview.lessons[].modules[].title` 就是将要追加进课程的模块标题，**这一层已经能看清整门课**，不必先 apply 才能看。
- `previewLocator.decision: pending` / `applyStatus: not_requested` 是确认闸门的两个状态位；
  approve 成功后应转 `approved`，apply 成功后转 `completed`。
- 在 `waiting_approval` 阶段，课程本身完全没被改动 —— 这是可以放心让 AI 反复试的地方。

---

## §12 建课程 / 建节点 / 写课件（2026-12-08 实测打通）

### 12.1 建课程
`POST /teacher/authoring/create`
header: `Idempotency-Key` **必须等于 body.courseId**（否则 400 "Idempotency-Key must be the UUID courseId"）

```json
{
  "courseId": "<客户端生成的 uuid>",
  "name": "全球航路的开辟",
  "code": "HIST-GRP-2026",
  "platformOpenOnCreate": false,
  "agentPresetSelection": [],
  "classification": {
    "stageMode": "preset", "stage": "高中",
    "gradeLevel": "高二", "subjectMode": "preset", "subjectCode": "历史"
  }
}
```
返回 `{ok:true, id:<courseId>}`。classification 五个字段只要是非空字符串即可，无枚举校验。

### 12.2 建节点（关键：authoring/ops 是命令总线，不只是排序）
`POST /teacher/courses/{courseId}/authoring/ops`
header: `Idempotency-Key` = 随机 uuid

| action | body |
|---|---|
| create-chapter | `{action, title}` |
| create-section | `{action, chapterId, title}` |
| create-module  | `{action, moduleType, parentNodeId, title}` |
| rename-node    | `{action, courseNodeId, expectedLockVersion, title}` |

moduleType 实测有效：`reach-deck`、`openmaic`（`reachDeck` / `OPENMAIC` 均报 Unsupported）。
返回 `{ok:true, result:{courseNodeId}}`。
注意：create-module 的 title 不落库，需再调 rename-node 补。

### 12.3 删节点
`DELETE /api/portal/teacher/courses/{courseId}/nodes/{courseNodeId}`（该端点只支持 DELETE；GET/PUT 均 405）

### 12.4 初始化课件工作区（不调则 rematerialize 报 404）
`POST /api/reach-deck/workspace/blank?organizationId&courseId&courseWorkspaceType=draft&courseNodeId&moduleId&moduleVersionId`
body `{}` → 201 `{status:"applied"}`

### 12.5 写入课件内容
先 `GET /api/reach-deck/workspace/materialized-document?...` 取 `materialization.{draftRevision, contentDigest}`
再 `POST /api/reach-deck/workspace/rematerialize?organizationId&courseId&courseWorkspaceType=draft&courseNodeId&moduleId&moduleVersionId[&moduleTitle]`
body: `{document, expectedDraftRevision, expectedContentDigest}`

三个必踩的坑：
1. `expectedContentDigest` 不能为 null/空串（首次写传 blank 后拿到的 digest）
2. `document.id` **必须等于 moduleVersionId**，否则 409 "ownership is invalid"
3. 未初始化 workspace 直接写 → 404 "authoring workspace not found"，必须先 /blank

验证：`materialized:true`，`document.pages/nativeSlides` 与写入一致。

### 12.6 实测产物
《全球航路的开辟》courseId=`<uuid>`
章 `<uuid>`
课件节点 `<uuid>`（reach-deck，27 slide 已落库）

---

## 13. reach-deck `interactive` 场景 —— 底层写入路径（2026-12-08 实测通过）

### 13.1 结论
平台原生支持一种 **整页自定义 HTML** 的页面类型：`sceneType:"interactive"`，scene schema 为 `reach-interactive-scene/v2`，正文放在 `scene.documentHtml`（完整 HTML 字符串）。
它不受 slide 的坐标系/元素类型约束，不需要 nativeSlide 绑定，`nativeSlides` 可以为空。
**这是把自由画布原样搬进平台的正确通道**，不是贴图、不是 PPT 导入、不是 DOM 还原。

### 13.2 page 结构
```json
{
  "pageId": "pgxxxxxxxx",
  "title": "页标题",
  "order": 1,
  "revision": 1,
  "sceneType": "interactive",
  "scene": {
    "schemaVersion": "reach-interactive-scene/v2",
    "id": "<= pageId>",
    "title": "页标题",
    "sceneType": "interactive",
    "documentHtml": "<!doctype html>...",
    "bridgeVersion": "reach-interactive-bridge/v1",
    "runtimeDependencies": [],
    "runtimePolicy": {"completionMode":"none","allowReset":true,"maximumDurationSeconds":null},
    "eventManifest": {"schemaVersion":"reach-interactive-event-manifest/v1","events":[]}
  }
}
```
可选字段：`narration`、`mediaBindings`、`speechClips`、`bundledFonts`。

### 13.3 写入 body 的三个坑（都会 500）
1. `metadata.contentDigest` 必须非空字符串（形如 `staged-xxxxxxx`）
2. `document.revisions` 必须是 **数组**，即使 GET 读回来是对象
3. `document.id` 必须 = moduleVersionId

### 13.4 平台渲染机制（决定了 HTML 里能写什么）
- 宿主用 `<iframe sandbox="allow-scripts" referrerPolicy="no-referrer">`，**没有 allow-same-origin** → opaque origin
- 宿主会 `remove()` 掉 HTML 里自带的 `<base>` 和 `meta[http-equiv="Content-Security-Policy"]`
- 宿主自己拼 CSP：`default-src 'none'; script-src <inline script 的 sha256...>; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; connect-src 'none'; media-src 'none'; frame-src 'none'; object-src 'none'`
- 推论：
  - ✅ inline `<script>` 和 `<style>` 可执行（宿主自动算 hash 授权）
  - ✅ `data:` / `blob:` 图片
  - ❌ 任何外链资源（http 图片、CDN 字体、`<link>`）
  - ❌ fetch / XHR / WebSocket
  - ❌ localStorage / sessionStorage / cookie（opaque origin 会直接抛错）
  - ❌ 嵌套 iframe / object / form
- 单页 `documentHtml` 上限 4MB（`4194304`），实测 425KB 正常

### 13.5 状态机要点
- 空白课件 `POST /workspace/blank` 后 `pages:[]`、`nativeSlides:[]`，需要自己造页
- 每次 rematerialize 后 `contentDigest` 变化，下一次必须重新 GET 拿基线
- `draftRevision` 一直是 0，不能当乐观锁用；真正起作用的是 `expectedContentDigest`

### 13.6 已验证产物
课程《全球航路的开辟》courseId=`<uuid>`，courseNodeId=`<uuid>`，moduleVersionId=`<uuid>`
6 页 interactive，与源文件 sha256 完全一致（P1 425442B，P2-P6 约 16KB）。

### 13.7 openmaic 已确认不可用
- i18n：`teacher.route.openmaicUnavailableTitle` = "OpenMAIC editing is temporarily unavailable"
- `No OpenMAIC editing-service address is currently available`
- 学生端：`Learning module unavailable`
- 它是外挂编辑服务，当前机构没配地址；`module-context` 只返回 stageId 用于跳 `/teacher/openmaic/{stageId}`，服务没配就进不去
- 结论：**不要走 openmaic**

### §13.7 全屏去壳版（2026-12-08 实测）

interactive 页可以做成"无外观、无分步、整屏呈现"的课件，平台 iframe 会撑满：

- **去壳**：`.player` 改 `100vw/100vh` 且 `display:block`；`.stagewrap` 去掉 flex gap；`.stage` 去 `border-radius/box-shadow/border`；隐藏 `.rail/.pagebadge/.dots/.drawer/#prev/#next/#tToc/#tFull`。
- **分步改全显（关键坑）**：**不要**用 `[data-s]{display:revert!important}` 去覆盖隐藏规则 —— `revert` 回退到浏览器默认值（div→block），会把原本的 `display:flex/grid` 全部打回 block，布局整个垮掉（实测 P1 地图撑爆、P3 船帆撑满屏、文字全消失）。
  正确做法：**给目标元素加 `.show` 类**，让原有 `[data-s]:not(.show){display:none}` 自然失效，元素回到自身 display；再用 Web Animations 逐个入场（delay = idx*80ms）。
- **等比缩放保留**：`fitCanvas()` 仍按 1280×720 对 `.stage` 的 rect 做 `Math.min(w/1280, h/720)` 居中缩放，16:9 视口正好铺满。
- **写入后状态**：6 页写入成功、6 页 sha256 与服务端读回逐字节一致；`draftRevision` 仍恒为 0，`contentDigest` 每次写入必变（本次 `9f9195246a420a7e…`）。
- **发布仍不可用**：`publish-module` 卡 `expectedDraftRevision is required`，前端 ops 白名单不放该字段，7 种传法全 400 —— 平台前后端契约不一致，客户端侧无解。

产物：`E:\插件\free-canvas\out\flat\f1..f6.html`（单页）、`E:\插件\全球航路的开辟-高二历史-全屏播放版v10.html`（合集，方向键/滚轮翻页）、生成器 `E:\插件\free-canvas\make-flat.js`、写入脚本 `E:\插件\tools\write-flat6.js`。

### §13.8 节点删除已打通 / 发布仍死（2026-12-08 复测）

- **删除模块改用** `POST /teacher/courses/{cid}/authoring/ops`，body `{action:"remove-module", courseNodeId}`，header `Idempotency-Key` = 随机 uuid，**直接 200**。
  之前试过的 `DELETE /nodes/{nid}`、`ops delete-node`、`ops remove-node` 全 400 —— 正确的 action 名是 **`remove-module`**，不需要 `expectedLockVersion`。
  实测一次清掉 3 个空壳（2 个 openmaic + 1 个 reach-deck），课程从 5 节点降到 2 节点（章 + 课件）。
- **publish-module 仍然 400**：`expectedDraftRevision is required to publish a Reach Deck module`。已用 **全新课程 + 全新模块**（刚建、刚写、revision=0）复测，同样 400，排除"这个模块坏了"的可能。结论：BFF 按 action 逐个校验 body 白名单，`publish-module` 只放 `{action, courseNodeId}`，服务端却强制要第三字段 —— 平台前后端契约不同步，客户端侧无解。
- **旁白只服务原生 slide**：`POST /workspace/narration/regenerate` 对纯 interactive 页返回 409 `No document pages are eligible for narration regeneration`。
- **interactive iframe 不能播音频**：宿主注入 CSP 为 `default-src 'none'; ...; media-src 'none'; ...`，音频连加载都不行；宿主→iframe 的桥只有 `bridge_ready / suspend / resume / dispose`，不传播放进度。
- **离线配音方案（可用）**：`edge-tts`（zh-CN-YunxiNeural）+ ffmpeg concat，逐句生成后按句切点拼成每页一条音轨，HTML 内 `<audio>` + `timeupdate` 驱动元素出现。脚本 `E:\插件\free-canvas\gen-voice.py`，讲稿 `voice-script.json`，产物 `audio/page1..6.mp3` + `audio-manifest.json`，生成器 `make-flat.js`，成品 `全球航路的开辟-高二历史-配音讲解版v12.html`（2.89MB，22 句，4 分 03 秒）。

## 13.9 平台内放声音的正确答案：Web Audio 绕开 media-src

**结论：interactive 页能放声音，`media-src 'none'` 只拦传统媒体标签，拦不住 Web Audio API。**

探针实测（`E:\插件\tools\make-audio-probe.js`，页面 `E:\插件\deploy\probe-audio.html`，CSP 与平台完全一致）：

| 检测项 | 结果 |
|---|---|
| `new AudioContext()` | 可用 |
| `context.state` | running |
| `decodeAudioData(arrayBuffer)` | 成功，解出 9.05 秒 |
| `source.start()` | 无异常 |
| 对照：`<audio src="data:...">` | **被 CSP 拦截** |

做法：音频以 base64 内联进脚本文本 → `atob()` → `Uint8Array` → `ctx.decodeAudioData()` → `BufferSource.start()`。全程不发网络请求，`connect-src 'none'` 和 `media-src 'none'` 都无从介入。

**必须留一个用户手势入口**（"▶ 开始讲解"按钮）来解锁 AudioContext，否则 `state` 停在 suspended。

### 单页 documentHtml 上限是 512KB（不是 4MB）

报错原文：`document_too_large: documentHtml exceeds 524288 UTF-8 bytes.`

压体积的两个手段（已落地）：
- 音频 64kbps → **32kbps / 22050Hz / mono**：单页音轨 343KB→172KB，v12 总体 2.89MB→1.43MB
- P1 托勒密地图 307680B → **760px 宽 + q:v 6**（128897B，base64 约 172KB）；替换在 `make-flat.js` 里用正则换掉 `data:image/jpeg;base64,...`

六页最终体积：418 / 294 / 212 / 182 / 275 / 194 KB，全部低于 512KB。

### 元素随音频出现的实现

不用 `<audio>` 的 `timeupdate`，改用 `requestAnimationFrame` 轮询 `ctx.currentTime - t0`，与 `audio-manifest.json` 的 cues 比对，到点给 `[data-s]` 元素加 `.show` 并触发 `reachIn` 动画。每页一个"↻ 重听"按钮。

产物：`E:\插件\free-canvas\out\flat\fa\fa1..6.html`；生成器 `make-flat.js` 的 `audioSingleScript()`；写入脚本 `E:\插件\tools\write-fa6.js`（与 write-flat6 同构，只改读 fa 目录）。

**已验证写入**：课程 `b32afae7` 课件节点 `34dd6225`，6 页 rematerialize 返回 200，逐页 sha256 与本地一致，`draftRevision=0` / digest `06f07a296e1ff8e9`。

> 注意：`narration/media/generate` 的 `items[]` 字段名仍未解出，但已经不需要它——本地 edge-tts 出音频 + base64 内联，比平台 TTS 更可控。

## 13.10 interactive 页必须主动发 ready，否则编辑器永远转圈

**症状**：编辑器预览显示"互动内容无法启动 / 没有捕获到脚本错误，但互动内容一直未发出就绪信号"，页面内容其实已经渲染出来，只是被遮罩盖住。

**根因**：平台把一段 bridge runtime 注入 iframe（独立 script，追加在文档末尾），它对外暴露 `window.ReachInteractive`，其中 `ready()` 的实现是：

```js
const emitReady = (payload) => {
  if (phase === 'active' || phase === 'disposed') return;
  if (phase !== 'initializing') { queuedReady = readyPayload; return; }  // 先排队
  phase = 'active';
  send('ready', readyPayload);   // 只有这里才真正发出去
};
```

`emitReady` **只在页面主动调用 `ReachInteractive.ready()` 时才会执行**，runtime 自己不会在 load 后自动发。所以缺这一步，宿主永远停在 booting。

**页面侧正确写法**（runtime 注入在作者脚本之后，必须轮询等它出现）：

```js
(function signalReady(){
  var tries = 0;
  var timer = setInterval(function(){
    if(window.ReachInteractive && typeof window.ReachInteractive.ready === "function"){
      try{ window.ReachInteractive.ready({}); }catch(e){}
      clearInterval(timer);
    } else if(++tries > 120){ clearInterval(timer); }
  }, 50);
})();
```

`ready({})` 的 payload 会被 `normalizeReadyPayload` 补成 `{restored:false}`，合法。调用时机早于 `initialize` 也没关系，会进 `queuedReady`，等宿主 `initialize` 到达后自动补发。

**握手常量**（`reach-interactive` 场景）：
- channel `reach-interactive`
- version `reach-interactive-bridge/v1`
- nonce 由宿主写入 iframe 的 `data-bridge-nonce`，长度 >= 16
- 消息体 `{channel, version, nonce, sequence, type, payload}`，`sequence` 递增，payload 上限 65536 字节

**阶段的合法消息**：booting → `bridge_ready`/`navigation`/`error`；initializing → `ready`/`navigation`/`error`；active → `stateChange`/`complete`/`reset`/`interaction`/`media_observation`/`play_audio`/`component_focus`/`geometry_edit_proposal`/`error`/`pong`/`navigation`。

**另外**：写 1.5MB body 时网关会先回 504，但服务端其实已经写进去了。判断成功与否必须看写完后的 `verify`（sha256 逐页比对），不能只看 HTTP 状态码。连续写要注意"Another Reach Deck document writer is active for this deck"写锁，等 30-60 秒再重试。

**编辑器左侧"GENUI 互动"标签**：那是 `reachDeck.editor.default.pageTitle.${sceneType}` 的 i18n 文案，只由 `sceneType` 决定，`interactive` 就显示这个，title 改不掉。要显示"幻灯片"只能改成 `sceneType: "slide"`，代价是失去任意 SVG 容器和整页自由版式。
