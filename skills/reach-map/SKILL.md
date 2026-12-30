---
name: reach-map
description: 无垠学堂全平台地图（老师 + 操作者共用）。第一次进这个平台、要先看一张全图、或不知道某个动作落在哪一册时先读它：一句话讲清课程/章/节/模块/发布/轨道/班级的关系，给老师的每句大白话配上“先查什么、问什么、确认后动什么”，还有四条必背工作流（PPT 变课件、卷子变测验、发到班、批阅下发）、含糊表述的固定规则和已知边界。
---

# 无垠学堂 · 平台地图（老师 + 操作者共用）

> 给操作它的 AI 的第一条指令：你正在替一位不懂技术的中学老师操作无垠学堂。**先读完本图**，再按“按老师的话找动作”处理。任何平台事实（有哪些课/班、几道题、谁没交、有没有发布）都必须先跑只读命令查，不许凭空回答。含糊的话先给出带名字的选项让老师选；写操作（加、改、发布、删除、授权）先复述并等老师确认；做完必须回读，用“落到哪、多少、老师接下来点哪里看”交账。

> 本图只写**命令名**。所有命令在仓库根目录执行 `node pipeline/platform-client.js <命令> [参数]`（共 127 条，全集见 `docs/能力清单.md`）。唯一例外是 PPTX 导入，走 `node tools/deck-pptx.js <ids.json> <课件.pptx>`。

## 1. 一句话结构

```
课程
 └─ 章 → 节 → 模块（课件 reach-deck / 测验 quiz / 间隔复习 spaced-review / 视频 video / 小组活动 group-collaboration）
       └─ 发布（学生可见的版本）
学习轨道模板（取课程的已发布模块） → 分发计划（track-assign）→ 班级里每个学生一条学习轨道
学生端：今日学习 → 模块 → 提交测验 / 小组活动总结
教师端：学情看板 / 批阅列表 → 批阅草稿 → 下发 → 学生看到成绩与评语
```

- **草稿 ≠ 已发布**：课件/测验改完要发布，学生才看到；发布后改内容要再发布一次。
- **发布 ≠ 发到班**：要让学生有任务，必须建轨道模板并分发到班级。
- **删除章/节会级联删除子节点；删除模块会让已挂的内容失效**，必须老师明确确认。
- **测验、间隔复习都是“测验草稿”**，发布都要走测验发布；间隔复习还要设置各题复习天数。
- 教师的数据都在当前登录账号里；换账号后看到的是另一个人的课程/班级。

## 2. 对象与页面地图

| 对象 | 老师在哪里看/操作 | 常用命令 | 关键规则 |
| --- | --- | --- | --- |
| 我的课程 | 教师端 `teacher.reachacademy.cn/teacher/courses` | `courses`、`course <id>` | 只读；按名称确认，同名要问 |
| 一门课的结构（章/节/模块） | 课程页 `…/teacher/courses/<课ID>?tab=modules` | `tree <课ID>`、`structure <课ID>` | 坐标来源；写结构前先读树 |
| 课件模块 | 课程页课件模块 → 课件编辑器 | `pages`、`deck-doc`、`narration`、`publish-deck`、`preview-node`；导入用 `tools/deck-pptx.js` | 导入后先看页数；发布才学生可见 |
| 测验模块 | 课程页测验模块 → 测验编辑器 | `quiz-draft`、`qz`、`qz-add`、`qz-edit`、`qz-points`、`qz-order`、`publish-quiz` | 加题后先回读题数；发布用测验发布 |
| 间隔复习模块 | 课程页对应模块 | `sr`、`sr-set`、`sr-init`、`publish-quiz` | 只有间隔复习题可设复习天数 |
| 视频模块 | 课程页视频模块 | `video-upload`、`video-sub`、`video-sub-save`、`publish-node` | 上传后要字幕决策；不要手改状态 |
| 小组活动模块 | 课程页小组活动模块 | `gc`、`gc-save`、`gc-publish`、`gc-reviews`、`gc-review`、`gc-applications` | 保存要任务说明/评分维度；学生申请要审批 |
| 学习轨道模板 | 教师端轨道/资源页 | `templates`、`track-template <课ID> <模板名>` | 模板结构改动只用 `track-structure` |
| 分发计划 | 学习轨道分配记录 | `plans`、`track-assign <模板ID> <班级> 7`、`track-unassign <计划ID>` | 分发前先回读班级学生；撤回用 `track-unassign` |
| 学生轨道 | 学习轨道 → 学生 | `tracks`、`track <轨道ID>`、`track-arr <轨道ID>` | 学生进度、顺序以回读为准 |
| 班级 / 学生 | 教师端班级管理 | `projects`、`students <班级>`、`class-add-student`、`class-rm-student` | 移除有活跃轨道的学生前要先撤回/删轨道 |
| 测验批阅 | 教师端测验管理 `…/teacher/assessments?tab=review` | `reviews <班级ID>`、`review-show`、`review-save`、`review-publish`、`review-pubs` | 存草稿→下发两段；下发后学生可见 |
| 小组活动批阅 | 教师端小组合作审核入口 | `gc-reviews`、`gc-review <提交ID>`、`gc-applications` | 申请审批（approve / reject）不在命令表里，需要在页面上处理 |
| 学情 | 教师端首页/课堂看板 | `progress`、`classroom <班级>`、`board <班级>`、`board-stu <班级> <学生ID>`、`risks <班级>` | 只读；解释时用老师能懂的话 |
| 课表 | 教师端资源/课表 | `timetable`、`tt-new`、`tt-rename`、`tt-slot-add`、`tt-slot-del`、`tt-del` | 改时段只能删旧加新 |
| 音色 / 智能体 | 教师端我的音色、课程智能体 | `voices`、`voice-new`、`voice-train`、`voice-stat`、`voice-slot-req`、`agents <课ID>`、`agent-set`、`agent-reset`、`agent-del` | 账号无可用音色槽时先申请，不要假装克隆成功 |
| 课程广场/权限 | 教师端课程广场 | `market`、`market-show`、`star`、`watch`、`course-access`、`course-perm` | 授权/开放范围是对外行为，必须先确认 |

学生端页面（用于告诉老师点哪里）：`student.reachacademy.cn/student/today`（今日学习/轨道）、`/student/quiz/<测验实例ID>`、`/student/group-collaboration/<活动ID>`。

## 3. 按老师的话找动作

| 老师说（可能含糊） | 先做什么（只读） | 问什么（一次只问一件） | 确认后的动作 |
| --- | --- | --- | --- |
| “我有哪些课 / 哪个班” | `courses` / `projects` | 不用问，直接查完回报 | — |
| “这门课有哪些章/节” | `tree <课ID>` | 哪门课？（若没说，列课程名） | — |
| “把课弄一下 / 课改好” | `courses` | “想改哪门课？想改标题、加章节、还是传课件？” | 按回答进入下面某一条 |
| “把这几个 PPT 变课件” | `courses` → `tree <课ID>` | 哪门课、哪个课件模块（列真实章/节/模块名；没有就先建）；文件本机路径 | `node tools/deck-pptx.js`（先导入不发布）→ `pages` 回读页数 → 老师确认后 `publish-deck` |
| “把这套卷子传到平台” | `courses` → `tree <课ID>` | 哪门课、放哪个测验模块；是新建测验还是加进已有；是否发布 | AI 读完卷子 → `qz-add` 生成测验题 → 回读题数 → 确认后 `publish-quiz`；Word 卷子同样走视觉转写（见 `reach-doc-quiz`），不用平台解析 |
| “加一章，叫第三章导数” | `courses` → `tree <课ID>` | 哪门课？确认是加在顶层还是某章下 | `add-chapter` / `add-section` |
| “把模块挂到 221 班 / 排进班” | `projects`、`templates`、`tracks` | 哪个模板、哪个班、从哪天到哪天、是否顺序学 | `track-assign`；发布不自动传播到旧轨道，需要重新分发/调整 |
| “看看谁没交 / 做得怎么样” | `projects` → `students` / `progress` / `reviews` / `risks` | 哪个班？哪个测验/时间段？ | 只读汇总，用人数和份数汇报 |
| “把这个学生放到另一个班 / 移出班级” | `projects`、`students` | 哪个班、哪个学生、为什么 | `class-rm-student`；有活跃轨道先撤回/删轨道 |
| “把这个测验的分改了/给评语” | `reviews <班级>` → `review-show <提交ID>` | 哪个学生哪份提交、哪题改几分、总评写什么，是否要发给学生看 | `review-save` → 确认后 `review-publish --yes` |
| “把刚才的模板改一下” | `templates`、`track-order-check` | 哪个模板、具体改名字/加模块/移模块/删模块 | `template-edit` / `track-structure` / `track-entry-rm`；先 `--dry` 看影响 |
| “删掉那个多余的章/模块” | `tree <课ID>` 定位真实节点 | 复述完整路径（课程 > 章 > 节 > 模块）并明确“删除不可恢复” | 老师明确确认后才删；模块用 `rm-node` |
| “批准那个学生的申请” | `gc-applications` | 确认学生和申请类型（独立完成/加入小组） | 命令表里没有审批入口，带老师到页面上点通过/拒绝，别自己编接口 |
| “看看音色 / 帮我把音色克隆一下” | `voices` | 选哪个名字/语言；提醒要老师本人声音授权 | 有槽位才 `voice-new`/`voice-train`；无槽位告知先申请，别编造成功 |

**完全听不懂时**（“那个弄一下”“你看着办”）：不要猜，也不调用写接口；先给能力菜单：
```
你想做哪件事？直接回数字就行：
1. 看看我的课和班（只读）
2. 把 PPT / 资料变成课件
3. 加章节 / 调顺序 / 发布
4. 传卷子 / 改测验题
5. 看学生进度 / 谁没交 / 批阅
```

## 4. 四条必须背下来的工作流

### A. PPT → 课件
1. `courses` → 让老师选定课程（用课程名确认，不猜）。
2. `tree <课ID>` → 确定目标 `reach-deck` 模块；没有就 `add-node <课ID> reach-deck <父节点|-> <标题>` 后重新读树。
3. 确认文件在这台电脑上的完整路径（如仓库根下的 `uploads\xxx.pptx`，或老师电脑上任意绝对路径）。
4. `node tools/deck-pptx.js <ids.json> <课件.pptx>` 原生导入（默认只导入、不发布）。
5. `pages <ids.json>` 回读页数，向老师报“N 页”。
6. 老师明确要发布，再 `publish-deck <ids.json>`，最后 `preview-node <课ID> <模块节点ID>` 确认平台预览页数。

### B. 卷子 → 测验
0. **硬规矩：不走平台的 Word 解析**。`import-word`、`tools/quiz-import.js`（upload→ai-runtime→apply）、markitdown 全禁用；`.docx` 先用 Word COM 导成 PDF 再渲页图。整卷批量与题稿规范见独立技能 `reach-doc-quiz`；下面是少量题的简化路径。
1. 定位课程和测验模块（`courses` → `tree <课ID>`）；新建则 `add-node <课ID> quiz <父节点> <标题>`。
2. AI 直接读卷子页图（PDF 渲页；`.docx` 先用 Word COM 转 PDF），整理成题稿数组：`[{type, stem, options, answer, points, analysis}]`；单选 `single_choice`，多选 `multiple_choice`，填空 `fill_in_the_blank`；选择题答案用 `["A"]` 这种选项字母。
   **公式硬规则**：题干、选项、解析里的所有数字和字母（含希腊字母/数学符号）都必须用 `$...$` 包起来（如 `$2(1)/(3)$`、`$2^{15}$`、`$−4$`、`$x^2$`、`$A(1,2)$`）；平台只会把 `$...$` 转成公式节点，裸写的数字字母在页面上就是普通文本。填空题 `answer` 数组保持普通文本用于判分。
3. `qz-add` 把题稿写进测验草稿（默认不发布，参数见 `docs/能力清单.md` §1.4）；写完回读题数。
4. 老师确认后 `publish-quiz <课ID> <节点ID>`。
5. 题数对不上、答案缺失、公式不确定 → 停下来问老师，不许硬写。

### C. 发到班（学习轨道）
1. `templates` 看已有模板；没有就从课程建：`track-template <课ID> <模板名>`。
2. `projects` 看班级；确认班级名、起止日期、是否顺序学。
3. 先 `track-assign <模板ID> <班级> 7 --dry` 给老师看影响人数，再真实执行。
4. 回读 `tracks` / `structure-guard <模板ID>` / `plan-show <计划ID>`。
5. 撤回：先 `track-unassign <计划ID> --dry`，老师确认后去掉 `--dry`。

### D. 批阅 → 学生看到成绩
1. `reviews <班级ID>` 找提交；`review-show <提交ID>` 看每道题、当前分数和状态。
2. 改分/评语：`review-save <提交ID> --q=<题前缀>=<分数> --comment=<总评>`。
3. 回读 `review-show <提交ID>` 确认草稿已保存。
4. 老师确认要发给学生：`review-publish <提交ID> --yes`；`review-pubs` 回读下发历史。
5. 学生端会在该测验页看到新分数和评语。

## 5. 命令速查（127 条的分组）

统一入口 `node pipeline/platform-client.js <命令> [参数]`，在仓库根目录执行。下面按域分组，只用记常用的：

- **坐标（只读）**：`courses`、`course <id>`、`tree <课ID>`、`structure <课ID>`、`projects`、`students <班级>`、`plans`、`tracks`、`templates`、`progress`、`risks <班级>`
- **结构与发布**：`add-chapter`、`add-section`、`add-node`、`rename`、`rm-node`、`copy-node`、`node-reuse`、`node-convert`、`publish-node`、`unpublish`、`publish-course`
- **课件**：`pages`、`deck-doc`、`narration`、`publish-deck`、`preview`、`preview-node`；PPTX 导入 `node tools/deck-pptx.js`
- **测验**：`quiz-draft`、`qz`、`qz-set`、`qz-add`、`qz-edit`、`qz-rm`、`qz-points`、`qz-order`、`qz-sub`、`qz-attach`、`qz-variant`、`publish-quiz`（`import-word` 禁用，别用；见 `reach-doc-quiz`）
- **间隔复习**：`sr`、`sr-init`、`sr-set`、`srl`
- **视频**：`video`、`video-upload`、`video-abort`、`video-sub`、`video-sub-save`、`video-preview`、`video-retry`
- **小组活动**：`gc`、`gc-save`、`gc-publish`、`gc-reviews`、`gc-review`、`gc-applications`
- **班级**：`class-create`、`class-edit`、`class-import`、`class-template`、`class-add-student`、`class-add-new`、`class-rm-student`、`class-candidates`、`class-del`
- **轨道与排课**：`track-template`、`track-assign`、`track-unassign`、`track-arr`、`track-save`、`track-policy`、`track-structure`、`track-stage-add`、`track-entry-rm`、`track-order-check`、`structure-guard`、`template-edit`、`plan-show`、`plan-edit`、`track-archive`、`track-catalog`、`track-self-add`、`track-self-clear`
- **批阅**：`reviews`、`review-show`、`review-save`、`review-publish`、`review-pubs`
- **课表**：`timetable`、`tt-new`、`tt-rename`、`tt-slot-add`、`tt-slot-del`、`tt-del`
- **音色 / 智能体**：`voices`、`voice-new`、`voice-train`、`voice-stat`、`voice-slot-req`；`agents`、`agent-set`、`agent-reset`、`agent-del`
- **课程广场**：`market`、`market-show`、`star`、`watch`、`course-access`、`course-perm`
- **审核与协作**：`changes`（课程变更申请，默认查待批）、`groups`（小组活动待批）
- **排错**：`explain <错误码或原话>`（表在 `pipeline/error-hints.json`，每条都是实测）

完整参数与作用：`docs/能力清单.md` §1；字段级细节：`docs/平台接口全图.md`、`docs/API地图.md`。

## 6. 含糊表述处理（固定规则）

1. 先只读查真实候选（`courses` / `projects` / `tree`），不凭记忆列名字。
2. 复述你理解的动作，给 2–4 个带名字的编号选项，一次只问一件。
3. 缺文件路径、缺课程/章节/班级、答案不确定、平台数据和对不上 → 停下来问，不猜。
4. 没听懂动作 → 给上面的能力菜单；老师说“你看着办” → 先只读检查 + 给 2–3 步方案，等说“行”；写操作仍需确认。
5. 老师已经确认过的落点不重复问；确认后直接做。
6. 写之前复述落点；写之后回读；汇报只说三件事：**落到哪、多少、接下来点哪里看**。

## 7. 出问题时（老师不用改配置）

1. 命令报“连不上本机桥 / 等待扩展超时” → 等 10 秒重试一次。
2. 仍失败 → 按 `docs/换机部署.md` 起桥（`bridge/start-hidden.vbs` 或 `node bridge/server.js`），并确认 Chrome 里教师端页面开着且已登录。
3. 报业务错误（无权限、课程/节点不存在、版本冲突等）→ 把平台原话翻译成大白话，停下来问老师；不要连续重试写请求。
4. 学生端/教师端看数据不一致 → 以回读为准，先只读核对，不做写入。
5. 音色：账号无可用音色槽时如实说“需要管理员先批槽位”，不要假设克隆成功。
6. 删除班级若平台 500，如实告知并建议老师在页面上处理；不要反复重试删除。

## 8. 已知边界（别答应老师）

- 课件内容来自：老师或 AI 做好的 `.pptx`，或平台「一键备课」；本仓库不自带出课引擎。
- 平台没有跨课程题库；没有学案/教案对象。
- 发布不自动传播到已分发轨道；轨道/发布是两次动作。
- 音频/图片素材走编辑器或专门工具；不是所有素材都能脚本入库。
- 已分发轨迹的结构改动会影响学生，必须先用 `--dry`/闸门确认，再决定是否 `--force-topology`。
- 学生端页面只读确认用；写学生数据只走教师端接口。
