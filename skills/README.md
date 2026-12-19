# 无垠学堂 · 技能包（Skills）

这个目录是**给 AI 客户端吃的说明书**，不是代码。拉下仓库后装一次，之后用大白话就能干活，不用记命令、不用查文档。

## 装（二选一）

**Windows PowerShell**：

```powershell
cd skills
powershell -File .\install.ps1
```

**手工**：把 `skills/reach-*` 和 `skills/pdf-quiz-import` 这几个目录整个复制到你的技能目录
（豆包/Claude 等一般读 `%USERPROFILE%\.agents\skills\` 或客户端自己的 skills 目录）。

装完确认：技能目录里能看到 `reach-hub`、`reach-course`、`reach-deck`、`reach-quiz`、`reach-class`、`pdf-quiz-import`。

## 用（说人话就行）

| 你说 | 会发生什么 |
|---|---|
| "把这份卷子传到平台，学生要做" | 先问你哪门课哪章，再走 `pdf-quiz-import` 全链路 |
| "帮我看看这份 PDF 能不能导" | 只出体检结论，不碰平台 |
| "把这几个 PPT 变成课件" | 走 `reach-deck` 的 PPTX 导入，秒级写完 |
| "这门课加一章，叫第三章导数" | 走 `reach-course` 建章，回你节点 id |
| "把测验 3 改成 8 分，题序换一下" | 走 `reach-quiz` 改草稿再发布 |
| "把这个模块挂到 221 班的轨道上" | 走 `reach-class`，提醒你轨道没有批量接口 |
| "这周学生做得怎么样" | 走 `reach-class` 拉学情和批阅 |

## 三件事必须先知道

1. **技能会先问你，不会猜。** 目标没锁定、参数缺失、有不可逆副作用，一律停下来问——这是死规矩，写在 `reach-hub` 第 1 条。
2. **桥是命门。** 所有写操作走本机 `http://127.0.0.1:8787`，桥不在、浏览器没登录，一条都写不进。`reach-hub` 第 0 步就是自检。
3. **命令都在 `pipeline/platform-client.js`。** 121 个子命令的分组清单见 `docs/能力清单.md` §1；参数细节见 `docs/平台接口全图.md`。技能只写"什么场景用哪组、坑在哪"，不抄接口文档。

## 目录里都有什么

| 技能 | 管什么 |
|---|---|
| `reach-hub` | 入口。能力边界、口语→意图路由、先问后做、环境自检、命令地图 |
| `reach-course` | 课程本体、章/节/模块结构、复制与删除、课程广场 |
| `reach-deck` | 课件读写、PPTX 导入、GenUI 互动页、讲稿与配音、发布 |
| `reach-quiz` | 测验草稿与题目、调分改序、附卷、发布、Word 导题 |
| `reach-class` | 班级学生、课表批阅学情、学习轨道与推进方案 |
| `pdf-quiz-import` | PDF 试卷的细节：判型、页图、题稿格式、批量写入、故障表 |
