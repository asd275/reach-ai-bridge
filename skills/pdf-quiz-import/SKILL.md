---
name: pdf-quiz-import
description: 把任意 PDF 试卷/讲义变成无垠学堂平台上"学生能直接作答"的测验模块。用户说"把这份卷子传到平台""这份 PDF 能不能导""帮我出题稿""导进测验""批量把这些卷子上传"等模糊说法时使用；也用于判断 PDF 有没有文字层（A/B/C 判型）和生成题稿。不用于 PPT/Word 导入，也不用于平台后台运维。
---

# PDF 试卷 → 平台测验 一条龙

> 本技能是 `reach-quiz` 的细节补充：测验草稿怎么读、怎么改题调分、怎么发布，看 `reach-quiz`；这里只管"PDF 怎么变成一套能直接写进去的题稿"。入口和路由见 `reach-hub`。


## 铁律零：先问清楚，再动手（死要求，优先级最高）

这条是许愿式的前提：用户给的是愿望，不是规格。**信息没对齐就开工，返工代价远大于多问一句。**

开跑前必须把这三件事问明白，缺一件就停：

1. **目标**：要的是"能不能导"的体检结论，还是题稿，还是学生能作答的模块？
2. **落点**：写进哪门课、哪个章节？给不出就列候选让他选，绝不拿相似名字猜。
3. **范围**：这一卷整卷都要，还是只要某些题型/某几页？答案从卷面抄还是我自解？

执行过程中，出现下面任一情况**立刻停下问**，不许自己拍板往下走：

| 触发 | 为什么必须停 |
|---|---|
| 判型结果和用户预期冲突（他说是文字版，我测出 C 类扫描） | 后续做法完全不同，硬跑等于白跑 |
| 题号/题量对不上（卷面 19 题，提出来 16 题） | 大概率漏题或多栏错序，得先定位丢在哪 |
| 答案找不到，或两个来源答案不一致 | 写错答案进平台比不写更糟 |
| 某张图不确定是"真配图"还是"公式截图" | 裁错就违反硬规则一 |
| 课程/章节 id 对应不上，或权限报 403 | 猜错会写进别人班 |
| 马上要发布（学生可见、不可逆） | 复述一遍"发到哪门课、几题"再执行 |

同时遵守仓库 `AGENTS.md` 铁律一：不确定就先问，不许猜着干。

## 你会听到的话，对应做哪一段

用户通常不会说"跑 pdf_batch"，只会许愿。先按这张表判断他要到哪一步，别一上来就全跑。

| 用户的话 | 真正要的 | 做到哪一步 |
|---|---|---|
| "这份卷子能导吗 / 能识别吗 / 是扫描的还是文字的" | 体检 | 只跑 `probe` |
| "把题提出来 / 先给我题稿看看" | 题稿 | `probe` + `pages` + 写题稿 + `build --strict`（**不写平台**） |
| "传到平台 / 导进测验 / 学生要能做" | 全链路 | 课程 + 章节定位后 `pdf_batch.py run` |
| "好几份 / 一整套 / 批量" | 批量 | 同上，PDF 放一个目录一次跑 |
| "上次那个课" | 目标未锁定 | **不许猜**，先 `courses` 列出来让他选 |

课程 id 和章节节点 id 是写平台的必填项，问不到就别动手——猜错课程会把题写进别人班里。

## 三条硬规则（违反等于重做）

1. **不许裁文字图。** 题干、选项、公式一律不能用图片代替。只有真的需要看图（几何体、函数图像、表格）才裁图。
2. **正文里出现的字母和数字，全部进 `$...$`。** 包括 `A(1,2)`、`x^2`、选项里的 `−2`。体检会拦，拦下来就是返工。
3. **每题必须标答案来源 `ansrc`。** `paper`＝抄自卷面/参考答案页；`solve`＝自己解出来的，必须双解互校。没标直接判失败。

Word 通道不要用：平台的 Word 导题要靠 OMML 公式对象，PDF 转出来的 docx 是 0 个 OMML，实测只能解析出 1 条残题。MS markitdown 也不要指望，它只抽文本，公式位全是空洞、多栏会串行。

## 第 0 步：环境自检（30 秒）

```powershell
# 桥在不在
try { (Invoke-WebRequest http://127.0.0.1:8787/health -TimeoutSec 4).Content } catch { "桥没起" }
```

- 期望 `{"ok":true,"connected":true,"pending":0}`。
- 桥没起：跑 `bridge\start.cmd`（那个窗口别关）。
- `connected:false`：浏览器里没有加载扩展的教师端标签页。用带扩展的 Chrome 打开 `https://teacher.reachacademy.cn` 并登录（登录只能人工，无法代登录）。
- `connected` 显示 true 但调用超时，也不代表真通——以一次真实读取为准（见故障表）。

## 第 1 步：定位课程和章节

```powershell
node pipeline/platform-client.js courses          # 列课程：courseId / 名称 / 模块数
node pipeline/platform-client.js tree <courseId>  # 看结构：章 / 节 / 模块，记下章节节点 id
```

`tree` 里 `chapter` 那一层的 id 就是 `--chapter` 要的。新建章节用 `add-chapter`。

## 第 2 步：判型 + 渲页图

```powershell
python pipeline/pdf_quiz_pack.py probe <pdf> --out probe.json
python pipeline/pdf_quiz_pack.py pages <pdf> --out <卷名>-pack
```

`probe` 给结论：A（文字层可用）/ B（文字层有洞、公式是小图）/ C（整页扫描，只能视觉转写）。
`pages` 出 2 倍分辨率页图 + `pages.json`（页号、尺寸）。**页图是给你读的**，不是给平台看的。

## 第 3 步：写题稿（唯一不能自动化的一步）

放在 `<工作目录>/drafts/<卷名>.json`，卷名与 PDF 文件名一致（不带 `.pdf`）。

```json
{
  "title": "高二期中联考·数学",
  "pdf": "D:/卷子/期中卷.pdf",
  "questions": [
    {
      "no": 1, "type": "single_choice", "points": 5, "_p": 1,
      "ansrc": "paper",
      "stem": "已知抛物线 $y^2=12x$ 的焦点为 $F$，则 $p$ 的值为",
      "options": ["A．$2$", "B．$3$", "C．$6$", "D．$12$"],
      "answer": ["C"],
      "analysis": "由 $2p=12$ 得 $p=6$。",
      "images": []
    }
  ]
}
```

要点：

- `stem` / `analysis` / `options` 里，普通中文留在 `$...$` 外面，符号、字母、数字进 `$...$`。
- 真配图写 `[[IMG:fig-q7.png:p2:x0,y0,x1,y1]]`，坐标是 PDF 里的 pt（页左上为原点）；页号可省，默认本题 `_p`。
- 拉丁标点必须 ASCII：公式里出现全角"："会让 KaTeX 校验失败。
- 题号 `no` 必须连续；`type` 取 `single_choice` / `multiple_choice` / `short_answer`（真填空契约写入器还没接，先用简答并把答案写进解析）。

写完编译体检：

```powershell
python pipeline/pdf_quiz_pack.py build drafts/<卷名>.json --out <工作目录>/specs/<卷名> --pdf <pdf> --strict
```

`--strict` 有任何 issue 就 exit 1，三个常见问题：裸字母/数字、缺 `ansrc`、图配额或坐标越界。

## 第 4 步：一条命令跑完（建模块 → 写入 → 发布 → 校验 → 出报告）

```powershell
$env:PDF_BATCH_PYTHON = "<装了 fitz 的 python>"     # 跑 pdf_quiz_pack 用
$env:PDF_BATCH_KATEX  = "<check_draft_katex.js 路径>" # 可选，做 KaTeX 严格校验
python pipeline/pdf_batch.py run <pdf目录> --course <课程id> --chapter <章节id> --workdir <工作目录>
```

行为：

- 每卷独立推进，阶段依次 `PROBED → PAGED → WAIT_DRAFT → BUILT → MODULE → IMPORTED → PUBLISHED → VERIFIED`。
- 没有题稿的卷标 `WAIT_DRAFT` **挂起等待，不阻塞其他卷**；补齐后重跑会接着走。
- 建模块失败/写通道超时标 `FAILED`，其他卷照跑；重跑自动从断点续（编译产物还在就跳过 probe/pages/build）。
- 已完成的卷再跑只输出"已完成，跳过"，不会重复建模块（`manifest.json` 里存 nodeId）。
- 端口只有一个，写入必须串行，别并行开两个批。

报告在 `<工作目录>/report.md`，逐题耗时在 `<工作目录>/specs/<卷名>/import-state.json` 的 `timing` 里。

## 第 5 步：验收（要看数字，不看感觉）

一条卷算通过，必须同时满足：

- 报告里「题 / 公式 / 图」与 spec 编译时输出一致，`与 spec 一致=True`；
- KaTeX 严格校验 `严格失败 0`；
- 回读草稿里没有残留 `[[IMG:` 占位、没有滞留附件。

不满足就别跟用户说"传好了"。

## 故障速查

| 现象 | 原因 | 动作 |
|---|---|---|
| `api 失败: 等待插件超时：api`，但 `/health` 还是 true | 扩展的 socket 是僵尸连接（浏览器进程已退、连接没断） | 重启带扩展的浏览器；`writeRetry` 会自动重试，批量会标 FAILED 待续跑 |
| `没有打开的无垠学堂教师端标签页` | 没登录或页面没开 | 人工登录，无法代登录 |
| `JWT actor cannot manage the course`（403） | 当前登录账号不是该课的 owner（常见于两个账号混用） | 不猜、不换课硬写：让用户确认账号或换课程 |
| `quiz module creation does not match the active draft course scope`（422） | 浏览器当前草稿课程 ≠ 目标课程时自建节点必错 | 先用 `add-node` 建模块，再 `--node <id>` 导入 |
| `--node=<id>` 没生效 | 导入器参数是空格分隔 | 写成 `--node <id>` |
| 一次 PUT 卡很久 | 单次塞上百张附件，服务端转存阻塞读草稿 | 逐题推进（导入器已内置，别绕过） |
| `WAIT_DRAFT` | 缺题稿 | 正常状态，补稿后重跑 |

## 不做清单

- **不在目标/落点/范围没问清之前开跑**；也不在遇到歧义时"先跑了再说"。
- 不猜课程 id、章节 id、账号。
- 不把题干/选项做成图片，不跳过 `ansrc`。
- 不并行跑两份卷的写入。
- 不用 Word/Markdown 转换器代替"读图写稿"：公式和题块结构会丢。
- 轨道挂载（把模块挂进班级轨道）平台没有批量接口，得逐条保存；不在本流程里，单独做收尾。
