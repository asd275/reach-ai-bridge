# 分册 · 测验

> 身份、铁律、桥自检、失败签名都在 `../SKILL.md`。Word / PDF / 扫描件 / 照片整卷入库先从 `doc-quiz.md` 判型；确认走批量 PDF 通道后再看 `pdf-quiz.md`。本册只管普通测验操作。
> 命令统一 `node pipeline/platform-client.js <命令> <课程id> <节点id> ...`，在仓库根目录执行。

## 一、先看清草稿

```powershell
node pipeline/platform-client.js qz <课程id> <节点id>
```

输出三块：判分设置、题清单（题型/分值/题干首句）、附卷有几份各几题。空草稿会直接说"还没建题"——先去 `course.md` 那册建一个测验模块节点。

## 二、题目增删改

```powershell
# 加题：specs.json 是数组 [{type,stem,options,answer,points,analysis}]
node pipeline/platform-client.js qz-add <课程id> <节点id> specs.json

# 改一题：ref 可以是题号或 questionId
node pipeline/platform-client.js qz-edit <课程id> <节点id> 3 --points=8
node pipeline/platform-client.js qz-edit <课程id> <节点id> 3 --stem="已知 $x^2=4$，求..." --answer=A,B --options="a|b|c"

# 删题
node pipeline/platform-client.js qz-rm <课程id> <节点id> 5

# 重排：给新顺序（题号逗号分隔）
node pipeline/platform-client.js qz-order <课程id> <节点id> 3,1,2

# 批量调分：三选一
node pipeline/platform-client.js qz-points <课程id> <节点id> --all=5
node pipeline/platform-client.js qz-points <课程id> <节点id> --type=single_choice:3
node pipeline/platform-client.js qz-points <课程id> <节点id> --q=2:10

# 给一道大题加小问
node pipeline/platform-client.js qz-sub <课程id> <节点id> 18 sub.json

# 给题干或解析挂图
node pipeline/platform-client.js qz-attach <课程id> <节点id> 7 fig.png
node pipeline/platform-client.js qz-attach <课程id> <节点id> 7 sol.png --analysis
```

`qz-add` 的 `specs.json` 里 `stem` 用 `$...$` 写公式，字母和数字都要进公式——这是平台 KaTeX 渲染的要求。

### 表格：写 Markdown 管道表，转换器自动转成平台真表格

卷面里的数据表（滴定体积、沉淀 pH、键能、实验方案对比…）**不许拍平成「编号：A；实验内容：…；实验目的：…」这种一行行文字**。表头与数据的对应关系一旦拍平就没了，学生既读不了表也找不到该在哪一格对空。

不用记额外 API：`stem` / `analysis` / 选项里直接写标准 Markdown 管道表，`quizDoc` 会自动生成平台的 `table / tableRow / tableHeader / tableCell` 节点。**第二行必须是 `---` 分隔行才会被识别**，所以正文里的绝对值 `$|x|<1$`、单行 `a | b | c` 都不会被误判成表格。

```json
{
  "type": "single_choice",
  "stem": "下列实验能达到预期目的的是\n| 编号 | 实验内容 | 实验目的 |\n| --- | --- | --- |\n| $A$ | 用玻璃棒蘸取$0.1\\ \\mathrm{mol\\cdot L^{-1}}\\ NH_4Fe(SO_4)_2$溶液滴在$pH$试纸上，试纸呈微红色 | 证明$NH_4^+$发生水解 |\n| $B$ | 室温下，测定$0.1\\ \\mathrm{mol\\cdot L^{-1}}\\ NaClO$溶液的$pH$ | 比较$HClO$和$HF$的酸性 |",
  "options": ["蘸取溶液滴在 pH 试纸上", "测定两种溶液的 pH", "加入少量固体后看颜色", "滴加两种溶液观察沉淀"],
  "answer": ["A"],
  "points": 3
}
```

正文分段用**空行**；单换行只是同一段内的软换行。

**表格型选择题有一条反直觉的坑**：不要把选项 `label` 写成空串、指望「表格已经代替选项」。实测平台会把整块选项区**直接不渲染**——题干表格后面紧接下一题，学生连点的地方都没有；而 API 回读选项还在、`contentDigest` 正常，光看返回值完全看不出来。选项必须带可见文字，最省事的做法是用表格「实验内容」那一列的原文。

## 三、判分规则

```powershell
node pipeline/platform-client.js qz-set <课程id> <节点id> --scoring=on --pass=60 --multi=on --lock=10 --review=on --ai=off --time=30 --switch=on --switch-limit=3
```

只写要改的项，其余保持平台现值。改判分会影响学生已交卷的判定，**先问"要不要重算历史成绩"**，别默认改完就完事。

## 四、附卷（一个模块放多套卷）

```powershell
node pipeline/platform-client.js qz-variant <课程id> <节点id> <标题> specs.json
```

已知行为：平台**不持久化新建附卷的标题**，回读 title 为空是预期（FAIL-014），不要当 bug 报给用户，也别反复重试。

## 五、发布

### 发布前必须先问：智能反馈要求

平台的智能反馈默认开着，但「智能反馈要求」是一个空文档。留空交卷，学生拿到的就是模型自发的泛泛点评：不分点、不抓错因、不指向关键步骤。

**发布前停下来问一次，给三个选项，别跳过**：

- **甲 他自己写**——"这一栏要写点什么吗？比如按步骤给分、指出错在哪一步。"
- **乙 给方案他挑**——把下面三个模板摆出来，让他选一个或改。
- **丙 保持默认**——他明确说"不用"，就留空发布。**留空是合法选择，但必须是他选过的**，不能你替他省，也不能自己编一段直接写进去。

三个现成模板（可直接念给老师听）：

- **A 按步骤给分**（适合理科计算、解答题）：按解题步骤逐点给分：写对关键方程或关系式得分；只给最终结果、不写过程的，扣掉过程分并说明缺哪一步。指出失分点在第几步，不要只报总分。
- **B 点出错因**（适合选择题、概念辨析）：只评价错因，不复述正确答案。指出这个选项错在哪个概念或哪条规律被误用，用一句话讲清，再给一个可自查的追问。
- **C 只指方向不给答案**（适合探究、实验设计、开放题）：不直接给答案。指出方案里缺失的控制变量、未考虑的因素或逻辑跳跃，给一条"下一步该怎么想"的提示。

选定后一条命令写进去：

```powershell
node pipeline/platform-client.js qz-set <课程id> <节点id> --ai=on --feedback="<要求正文>"
```

三个坑：

1. **只写 `--feedback` 没开 `--ai`，等于白写**——智能反馈关着时这段文字不会被用。命令里必须同时带 `--ai=on`。
2. 这段正文走 `quizDoc`，所以 `$...$` 会渲染成公式、Markdown 管道表会渲染成真表格，和题干同一个转换器。评分细则里有公式就直接写，别用文字代替。
3. 写完回读 settings，确认 `AI批阅: true` 且要求非空；选「保持默认」时反过来确认它**确实是空的**，别把上一门课的要求带过来。

### 发布动作

```powershell
node pipeline/platform-client.js publish-quiz <课程id> <节点id>
```

发布前复述：几题、总分、发给谁。发布后回读 `qz` 确认题数与分值，记下 `versionNo`。

发布不传播到已挂的班级轨道——轨道那边仍是旧版本，要逐条保存才认（见 `class.md`）。

## 六、Word / 文档卷：禁用平台解析（硬规矩）

**不用平台的 Word 解析通道**：`import-word`、`tools/quiz-import.js` 的 upload→ai-runtime→apply 三段、markitdown 之类转换器，一律禁用。它们只认 Word 公式编辑器写的 OMML 对象，PDF 转出的 docx 实测只解出 1 条残题、latex=0，还会静默丢题。

拿到 `.docx` 也一样当"要看图的纸"：先读 **`doc-quiz.md`** 完成判型并选写入通道；确认走批量 PDF 通道后再读 `pdf-quiz.md`。

## 七、PDF 整卷入库走另一条

先读 `doc-quiz.md` 判型并选通道；确认走批量 PDF 后再读 `pdf-quiz.md`。该通道会完成判型、渲页图、视觉转写题稿、编译体检、串行写入、发布与 KaTeX 校验。

## 八、验收：四个数，加一次前端确认

题数、内联公式数、**表格数**、KaTeX 严格失败 0。任一不达标，别跟用户说"传好了"。

`qz-add` / `qz-edit` 现在会直接打一行回执，例如：

```
回执 {"题数":18,"表格":5,"表行":17,"表头":15,"公式":794,"图片":15}
```

拿它跟"原卷里有几张表、几个公式"对一下——**你写了几张表、回执却是 0，就是被静默拍平了**。这类丢失不会报错，保存照样成功，只有学生打开卷子才发现。

只剩数据层对上还不够。要确认前端真的渲染成表格，用桥的 DOM 通道在已登录标签页里数真实元素（不占桌面、不用截图）：

```powershell
# POST http://127.0.0.1:8787/tool/dom  body: {"op":"count","selector":"table"}
# 再数 "table tr" / "table th"，应与写入的行数、表头格数一致
```

`<table>` 数量对得上、且该题区域的正文里能读到表格内容、表格后面没有"直接跳到下一题"的断层，才算真的好了。

改完转换器本身（`quizDoc` / 表格解析），先跑离线自检，不连平台、不写草稿：

```powershell
node tools/quiz-rich-selftest.mjs
```
