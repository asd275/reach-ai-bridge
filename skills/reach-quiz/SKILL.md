---
name: reach-quiz
description: 无垠学堂测验：测验草稿读写、题目增删改、分值、题序、附卷、变式、发布。老师说「出套题」「加几道题」「改分值」「换个题序」「发布测验」时用。要把 Word/PDF/扫描卷子整份入库，不要用本技能里的平台解析通道，改读 reach-doc-quiz。
---

# 分册 · 测验

> 身份、铁律、桥自检、失败签名都在 `../SKILL.md`。PDF 整卷入库看 `pdf-quiz-import.md`。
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

```powershell
node pipeline/platform-client.js publish-quiz <课程id> <节点id>
```

发布前复述：几题、总分、发给谁。发布后回读 `qz` 确认题数与分值，记下 `versionNo`。

发布不传播到已挂的班级轨道——轨道那边仍是旧版本，要逐条保存才认（见 `class.md`）。

## 六、Word / 文档卷：禁用平台解析（硬规矩）

**不用平台的 Word 解析通道**：`import-word`、`tools/quiz-import.js` 的 upload→ai-runtime→apply 三段、markitdown 之类转换器，一律禁用。它们只认 Word 公式编辑器写的 OMML 对象，PDF 转出的 docx 实测只解出 1 条残题、latex=0，还会静默丢题。

拿到 `.docx` 也一样当"要看图的纸"：Word COM 导出 PDF → 渲页图 → 视觉模型逐页读成题稿 → 走自有写入通道（`python pipeline/pdf_quiz_pack.py` + `pdf_batch.py run`，或逐题 `qz-add`）。完整做法、题稿格式、验收三数、故障表见独立技能 **`reach-doc-quiz`**。

## 七、PDF 整卷入库走另一条

见 `pdf-quiz-import.md`：判型 → 渲页图 → 视觉转写题稿 → 编译体检 → 串行写入 → 发布 → KaTeX 校验。实测 19 题整卷 **7–9 秒**、308 个公式、KaTeX 严格 0 失败。

## 八、验收三个数

题数对不对、内联公式数与编译时一致吗、KaTeX 严格失败是不是 0。任一不达标，别跟用户说"传好了"。

