---
name: reach-hub
description: 无垠学堂平台操作的入口。用户用大白话说建课、改课、加章节、出题、做课件、导 PPT、传试卷、管班级、看学情、排轨道、配音、发布时，先读我：我给能力边界、把口语归一到意图、自检桥与登录、再路由到 reach-course / reach-deck / reach-quiz / reach-class / pdf-quiz-import。不建课具体参数在这里，参数去对应技能或 docs/能力清单.md。
---

# 无垠学堂 · 入口

## 一、铁律：先问清楚，再动手（优先级最高）

用户是许愿，不是下规格。**目标/落点/范围没对齐就开工，返工代价远大于多问一句。**

开跑前必须问明：

1. **目标**——要建/改/查什么？只说"把课弄好"就是没锁定。
2. **落点**——哪门课、哪个章节节点、哪个模块？给不出就调 `courses` / `tree` 列候选让他选。
3. **范围**——整卷还是部分、全部班级还是某个班、要不要发布（发布=学生可见，不可逆）。

执行中出现下面情况**立刻停**：他说的和平台现状对不上（说发过测验，平台一条没有）；接口没实测过（先声明"我要试这个，可能失败"）；马上要发布/删除/覆盖；一个词有两种解法。

## 二、第 0 步：环境自检（30 秒，必做）

所有写操作走本机桥，桥不通就别往下走。

```powershell
try { (Invoke-WebRequest http://127.0.0.1:8787/health -TimeoutSec 4).Content } catch { "桥没起" }
```

- 期望 `{"ok":true,"connected":true,"pending":0}`。
- 桥没起：`bridge\start.cmd`（窗口别关）。
- `connected:false`：浏览器里没有加载扩展的教师端页面。用带扩展的 Chrome 打开 `https://teacher.reachacademy.cn` **人工登录**（替不了）。
- **health=true 不等于能用**：僵尸连接也会显示 true。以一次真实读取为准（`node pipeline/platform-client.js courses`，240ms 出 30 门课才算通）。

## 三、口语 → 意图 → 交给谁

| 用户说 | 意图 | 去哪 |
|---|---|---|
| "建门课 / 改课名 / 把这门课删了 / 复制一份" | 课程本体 | `reach-course` |
| "加一章 / 加一节 / 加个测验模块 / 调顺序 / 发布" | 结构 | `reach-course` |
| "做一节课件 / 生成几页 / 把这几个 PPT 传上去 / 加一页 / 配讲稿 / 配音" | 课件 | `reach-deck` |
| "出套题 / 加几道题 / 改分值 / 换题序 / 加附卷 / 导 Word 卷子" | 测验 | `reach-quiz` |
| "把这份 PDF 试卷传到平台 / 能不能导 / 先给我题稿" | 试卷入库 | `pdf-quiz-import` |
| "建个班 / 加学生 / 导名单 / 排课表 / 看学情 / 批阅" | 班级与学情 | `reach-class` |
| "把模块挂到 221 班 / 排学习轨道 / 发模板 / 改推进方案" | 轨道 | `reach-class` |
| "配个音色 / 配智能体 / 建知识库" | 附属能力 | `reach-class`（末节） |

跨技能的组合任务按依赖顺序串：结构先于内容，内容先于发布，发布先于挂轨道。

## 四、命令地图（都在这一个文件里）

统一入口：`node pipeline/platform-client.js <命令> <参数...>`，参数用 `--key=value`。
121 个命令按域分组见 `docs/能力清单.md` §1；每个命令的 body/字段细节见 `docs/平台接口全图.md`、`docs/API地图.md`。

先记住这五条保命的：

```powershell
node pipeline/platform-client.js courses                                # 列课程（240ms，别用 track-catalog 会超时）
node pipeline/platform-client.js course <课程id>                        # 单课详情
node pipeline/platform-client.js tree <课程id>                          # 章/节/模块树
node pipeline/platform-client.js qz <课程id> <节点id>                    # 看测验草稿与题清单
node pipeline/platform-client.js publish-quiz <课程id> <节点id>          # 发布测验
```

## 五、能力边界（想清楚再答应）

- **模块类型五种**（课件/测验/视频/小组活动等）；课件里可以放"测验页""GenUI 互动页"，不必另建测验节点。
- **课件内容只有两种来源**：豆包/第三方做好的 PPTX（`tools/deck-pptx.js` 原生导入），或平台自己的能力（一键备课、编辑器、`tools/gen-course.py`）。本仓库不自带出课引擎，别答应"我帮你生成一节课"。
- **平台没有**：学案、教案、跨课程题库。别顺着用户说法编。
- **没有批量写接口**的地方：轨道挂载、发布传播到已挂轨道——只能逐条保存，一次一条。
- **单通道**：写入串行，别并行跑两个批。

## 六、失败长什么样（先认签名）

| 签名 | 真相 | 动作 |
|---|---|---|
| `等待插件超时：api`（health 仍 true） | 扩展 socket 僵尸 | 重启带扩展的浏览器；确定性错误不重试 |
| `没有打开的无垠学堂教师端标签页` | 没登录/没开页面 | 人工登录 |
| `JWT actor cannot manage the course`（403） | 登录账号不是该课 owner | 别猜，让用户确认账号或换课 |
| `quiz module creation does not match the active draft course scope`（422） | 浏览器所在草稿课程 ≠ 目标课 | 先 `add-node` 建模块，再 `--node <id>` 导入 |
| 读 draft 超时但内容已变 | 一次 PUT 附件太多，服务端转存阻塞 | 逐题推进，别一次塞上百张图 |
