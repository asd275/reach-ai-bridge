---
name: reach-deck
description: 无垠学堂课件与讲稿：ids.json、课件读写、某页取改、讲稿与配音、预览发布、PPTX 原生导入（node tools/deck-pptx.js）、页型规则。老师说「把这几个 PPT 变课件」「改某一页」「配讲稿」「发布课件」时用。
---

# 分册 · 课件

> 身份、铁律、桥自检、失败签名都在 `../SKILL.md`。这份只讲课件怎么写、怎么发。
> 所有命令在仓库根目录执行。

## 一、先拿到 ids.json（所有课件命令的唯一钥匙）

课件命令不吃"课程id + 节点id"，吃一个 `ids.json`，里面是平台要求的六个 id：

```powershell
node pipeline/discover-ids.js <课程id>                   # 只打印清单，安全预览
node pipeline/discover-ids.js <课程id> --write           # 产出 course-ids-<hash>.json
node pipeline/discover-ids.js <课程id> --pick 3 --write  # 直接写成 course-ids.json（取清单第 3 个节点）
```

序号按全部节点算，**测验节点也占位**，所以"第 3 个"不一定是第 3 个课件。挑错了先 `deck-doc` 看一眼页数对不对。

六个字段：organizationId、courseId、courseNodeId、moduleId、moduleVersionId、courseWorkspaceType（默认 draft）。

## 二、读（改动前必做）

```powershell
node pipeline/platform-client.js deck-doc <ids.json>   # 页数 / revision / digest / 前 3 页讲稿字数
node pipeline/platform-client.js pages    <ids.json>   # 逐页体检：元素数、讲稿字数、音频、分段、动画、时长
```

`pages` 是验收主命令：`缺音频 0 / 缺讲稿 0` 才算这节课能播。

## 三、讲稿与配音

```powershell
node pipeline/platform-client.js narration <ids.json>            # 全量，串行，慢
node pipeline/platform-client.js narration <ids.json> 2 5 7      # 只跑第 2、5、7 页
```

平台侧生成讲稿 + TTS + 分段，不占本地算力。跑完必须再 `pages` 复核，别只信返回。

## 四、预览与发布

```powershell
node pipeline/platform-client.js preview      <ids.json>          # 草稿预览会话
node pipeline/platform-client.js preview-node <课程id> <节点id>    # 已发布版本预览
node pipeline/platform-client.js publish-node <课程id> <节点id>    # 发布（课件自动走 deck 发布）
```

发布 = 学生可见。执行前复述"发到哪门课、哪个课件、当前几页"。

## 五、PPTX 导入（平台原生通道，主力路径）

平台把"上传 PPT → 变成课件"拆成 preflight（预检）+ apply（落库）两笔，不是逐页拼。

```powershell
node tools/deck-pptx.js <ids.json> <课件.pptx>                       # 追加到末尾
node tools/deck-pptx.js <ids.json> <课件.pptx> --mode=create         # 新建课件
node tools/deck-pptx.js <ids.json> <课件.pptx> --mode=insert-after --after=<pageId>
node tools/deck-pptx.js <ids.json> <课件.pptx> --degraded            # 允许降级（丢版式保内容）
```

多份就循环：

```powershell
Get-ChildItem <ppt目录>\*.pptx | ForEach-Object {
  node tools/deck-pptx.js <ids.json> $_.FullName
}
```

实测：9 份 PPT、180 页、**17.1 秒**、0 失败。`tools/deck-pptx-batch.py` 是当时那台机器写死路径的批量版，别直接给别人跑；跨机用上面的循环。

导入后必须 `pages <ids.json>` 复核页数，再 `narration` 补讲稿。批量跑同样串行，别开两个进程。

## 六、课件页的三种型

- **slide**：普通幻灯片，正文是平台 native slide JSON，不是 HTML。
- **quiz**：课件里直接放题——不必另建测验模块。
- **GenUI**：互动页（正弦波这类可操作页面），有独立规范（`docs/GenUI互动页编写规范.md`）。
  批量把本地 HTML 变成互动页：`node tools/genui-upload.js ids.json <html目录> [--publish]`，
  一份 HTML 一页；先建页再 preflight/apply，成功口径是回读字节数等于 preflight 的 `candidate.documentHtmlUtf8Bytes`。

用户说"这页放两道题"时先问清：要课件里的 quiz 页，还是独立测验模块？两者写法完全不同。

## 七、坑（都真撞过）

| 坑 | 说明 |
|---|---|
| 整篇回写，不是页级 CRUD | 加一页 = 读全篇 → 改 → rematerialize 整篇。别承诺"只改这一页不影响别的" |
| 新模块没有 materialization | 模块从没在前端打开过时，`materialized-document` 返回 `{"materialized":false}`，增量推送会崩；`push-native.js` 已自动建空白文档兜底 |
| 大响应过不了桥 | 课件文档很大，读的时候必须限长/流式，否则超时 |
| 本仓库不生成课件 | 内容来自外部 PPTX 或平台一键备课；这里只负责推送、讲稿、发布、验收 |
| publish 不传播到轨道 | 课件改了内容再发布，班级轨道上挂的仍认旧版本，要逐条保存 |
| notes 必须是对象带 doc | `slide.notes` 传纯字符串直接 500；真正的讲稿在 `slide.narration` |

## 八、验收标准

发完要能回答四个数字：**落在哪个模块、几页、每页都有讲稿吗、每页都有音频吗**。缺一个都不算完。

