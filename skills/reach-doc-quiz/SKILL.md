---
name: reach-doc-quiz
description: 把老师的 PDF / 扫描件 / 手机照片 / Word(.docx) / WPS 卷子写进平台测验。硬规矩：绝对不是用平台 Word 解析通道——import-word 命令、tools/quiz-import.js 的 upload→ai-runtime→apply 三段、任何 markitdown/文档转换器，全部禁用；一律先把文档变成页图、用视觉模型逐页读出题稿，再走咱们自己的写入通道（pdf_quiz_pack + pdf_batch，或逐题 qz-add）。老师说「把这个 Word 卷子导进测验」「这份 PDF 传上去」「扫描件能导吗」时用。
---

# 文档 / Word 卷子 → 平台测验

> 身份、先问后做的铁律在 `reach-academy`；本技能只管一件事：**把一份看得见字的卷子，变成平台里学生能做的测验，且全程不碰平台的 Word 解析。**

## 0. 一句话流程

```
老师的文件（pdf / 扫描 / 照片 / docx）
  → 判型（文字层可用？还是只能看图？）
  → docx 先转 PDF（Word COM，实测可用）
  → 渲成页图
  → 视觉模型逐页读 → 写题稿 JSON（唯一不能自动的一步）
  → 编译体检（题数 / 公式 / 图 三数对齐）
  → 自有通道写入草稿 → 回读 → 发布
```

## 1. 为什么平台 Word 解析必须禁用

这不是偏好，是实测结论，写在 `docs/` 的测试记录里：

| 通道 | 实测结果 | 后果 |
|---|---|---|
| `import-word`（平台服务端解析 docx） | 只认 Word 公式编辑器写的 **OMML 对象**；PDF 转出的 docx 是 0 个 OMML，实测只解析出 **1 条残题**、latex=0 | 题丢一半、公式全空，交出去就是事故 |
| `tools/quiz-import.js`（upload → ai-runtime runs → apply） | 同一套平台解析，外加三个硬门槛（`paperIdentityContract`、草稿真 `paper_id`、每题必带 `points`），apply 常超 110 秒 | 桥报超时后若重放，会重复落库；静默失败难查 |
| markitdown / 任意文档转换器 | 只抽文本，公式位全是空洞，多栏卷会串行 | 题块结构错乱 |

**所以本技能的规矩是硬的**：拿到 `.docx` 也不走解析，一样当"要看图的纸"处理。视觉模型读出结构，写入走我们自己的通道——这样题数、公式、选项顺序都由我们自己校验，不依赖平台猜。

## 2. 判型：五种输入，一个出口

| 老师给的东西 | 怎么变页图 | 注意 |
|---|---|---|
| PDF（文字层完好） | `pdf_quiz_pack.py pages` 直接渲 | probe 会判 A 型；文字层可用也**不抽文字**，统一按视觉读，保证口径一致 |
| PDF（公式是小图 / 文字层有洞） | 同上，2 倍分辨率 | B 型，公式必须从图上读，别信文字层 |
| 整页扫描 PDF | 同上 | C 型，唯一可信来源就是图 |
| 手机照片 / 截图 | 直接当页图用，按页序命名 `p01.jpg` | 提醒老师：别逆光、别截半边、四角要全 |
| `.docx` / `.doc` / WPS 文档 | **先转 PDF 再渲页**（见第 3 节） | 绝不用平台的 Word 解析；也不用转换器抽文字 |

判型结论要说给老师听，用一句话："这份是扫描件，我只能按图读，公式可能有个别符号要你确认。"

## 3. docx → PDF（Word COM，本机实测可用）

```powershell
$w = New-Object -ComObject Word.Application
$w.Visible = $false
$d = $w.Documents.Open("D:\卷子\期中数学.docx", $false, $true)   # 只读打开
$d.SaveAs("D:\卷子\期中数学.pdf", 17)                              # 17 = wdFormatPDF
$d.Close(0); $w.Quit()
```

- 导出后按 PDF 走第 2 节。页数、页序和 Word 里一致，这是实测的。
- COM 起不来（机器没装 Office、或被 WPS 劫持报错）→ **不要硬试**，直接请老师「另存为 PDF 发我」，或「直接拍照发我」。这两条都能继续，别因为工具缺失就答应"导不了"。
- `.doc`（老格式）、WPS 的 `.wps` 同理，先另存 PDF。
- 转换出来的 PDF 要检查：有没有丢页、公式有没有变成空白方块（截图看一眼首页和中间页）。

## 4. 页图 → 题稿（唯一不能自动化的一步）

题稿放 `<工作目录>/drafts/<卷名>.json`，卷名与文件同名（不带扩展名）。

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

四条写稿规则（违反等于返工）：

1. **正文里的字母、数字、符号全部进 `$...$`**：`$x^2$`、`$−2$`、`$A(1,2)$`、`$2^{15}$`、`$p=6$`；中文留在 `$...$` 外面。裸写的数字字母在页面上就是普通文本，看起来"没排版"。
2. **`ansrc` 必填**：`paper`＝抄自卷面或参考答案页；`solve`＝自己解出来的，必须双解互校。没标直接判失败。
3. **真配图才裁图**：几何体、函数图像、表格写 `[[IMG:fig-q7.png:p2:x0,y0,x1,y1]]`（坐标是 PDF 里 pt，页左上为原点）。题干、选项、公式**不许**做成图片。
4. **题号连续**、拉丁标点必须 ASCII（公式里出现全角"："会让 KaTeX 校验失败）。`type` 取 `single_choice` / `multiple_choice` / `short_answer`。

读页图的动作要求：一页一页读完再动笔，读完先报"这份 N 页、看到 M 题"给老师对一下，再写 JSON。题数对不上（卷面 20、你读出 17）就先查多栏错序和跨页题，别硬凑。

## 5. 写入：两条通道，都绕开平台解析

### A. 整卷批量（主通道，需要 python + fitz）

```powershell
$env:PDF_BATCH_PYTHON = "<装了 fitz 的 python>"   # 本机 python 命令不可用时必须显式指定
python pipeline/pdf_quiz_pack.py probe <pdf> --out probe.json
python pipeline/pdf_quiz_pack.py pages <pdf> --out <卷名>-pack
python pipeline/pdf_quiz_pack.py build drafts/<卷名>.json --out <工作目录>/specs/<卷名> --pdf <pdf> --strict
python pipeline/pdf_batch.py run <pdf目录> --course <课程id> --chapter <章节id> --workdir <工作目录>
```

`probe` 判 A/B/C 型；`pages` 出 2 倍页图（给你读，不给平台）；`build --strict` 有任何问题就 exit 1（裸字母数字、缺 `ansrc`、图坐标越界）；`run` 串行推进 `PROBED → PAGED → WAIT_DRAFT → BUILT → MODULE → IMPORTED → PUBLISHED → VERIFIED`。

### B. 少量题 / 机器没有 python（保底通道）

视觉读出题稿后，逐题走 `qz-add` 直接写测验草稿，不经过任何解析器：

```powershell
node pipeline/platform-client.js courses              # 定位课程
node pipeline/platform-client.js tree <courseId>      # 定位章节节点 id
node pipeline/platform-client.js qz-add <courseId> <nodeId> --file=drafts/<卷名>.json
node pipeline/platform-client.js qz <courseId> <nodeId>   # 回读题数与分值
node pipeline/platform-client.js publish-quiz <courseId> <nodeId>
```

题图（几何图/函数图像）素材入库目前只能走编辑器界面，脚本挂不上去：如实告诉老师"这几道带图的题要你在编辑器里点一下上传"，别假装已经完成。

## 6. 验收三个数，不看感觉

一条卷算通过，必须同时满足：

- **题数**：报告/spec 的题数 = 卷面题数，且 `与 spec 一致=True`；
- **公式**：内联公式数与编译时一致，KaTeX 严格校验 `严格失败 0`；
- **图**：草稿里没有残留 `[[IMG:` 占位、没有滞留附件。

任一不达标，不说"传好了"，说"传到第几步、差什么"。

## 7. 故障速查

| 现象 | 原因 | 动作 |
|---|---|---|
| `等待插件超时：api` 但 `/health` 为 true | 扩展 socket 僵尸（浏览器退了连接没断） | 重启带扩展的浏览器；批量标 FAILED 可续跑 |
| `没有打开的无垠学堂教师端标签页` | 没登录或页面没开 | 让老师登录，无法代登录 |
| `JWT actor cannot manage the course`（403） | 账号不是该课 owner | 不猜不硬写，确认账号或换课 |
| `quiz module creation does not match the active draft course scope`（422） | 浏览器当前草稿课 ≠ 目标课 | 先 `add-node` 建模块，再按节点 id 导入 |
| Word COM 报错 / 卡住 | 没装 Office、被 WPS 劫持、弹窗阻塞 | 改走"老师另存 PDF / 拍照" |
| `probe` 报 C 型 | 整页扫描 | 正常，全靠视觉读，别去找文字层 |
| 题数少几道 | 多栏错序、跨页题被切 | 回页图逐页核，别用"应该差不多"交差 |

## 8. 不做清单（写死的红线）

- **不用 `import-word`**，不用 `tools/quiz-import.js` 的 upload/start/wait/apply 链路，不用 markitdown 或任何文档转换器抽文字。
- 不把题干、选项、公式做成图片；不跳过 `ansrc`。
- 不猜课程 id、章节 id、账号；落点不清就停下来问。
- 不并行跑两份卷的写入（端口只有一个，必须串行）。
- 不因为本机缺 python / 缺 Word 就说"导不了"——换保底通道或请老师转格式。
