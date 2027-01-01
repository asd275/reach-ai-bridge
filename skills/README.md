# 技能包：唯一入口 + 内部分册

给 AI 用的无垠学堂操作手册。

只有 `reach-academy` 是 Codex 会发现和触发的技能。`reach-academy\references\` 下的文件都是它按路径读取的内部参考，不再各自拥有 `SKILL.md`，也不参与老师一句话的技能归属判断。

## 安装

```powershell
pwsh .\skills\install.ps1
```

脚本只安装 `reach-academy`，并清除以前装过的平级技能和重复副本。安装后重启 Codex。

## 目录

```text
skills\
└─ reach-academy\
   ├─ SKILL.md
   └─ references\
      ├─ intent.md      每轮必读：需求 / 目的 / 意图
      ├─ map.md         平台对象、坐标、动作与主工作流
      ├─ course.md      课程与结构
      ├─ deck.md        课件、讲稿、PPTX
      ├─ quiz.md        普通测验操作
      ├─ doc-quiz.md    Word / PDF / 扫描件 / 照片的判型与通道选择
      ├─ pdf-quiz.md    批量 PDF 通道的执行细则
      └─ class.md       班级、学情、批阅、课表、学习轨道
```

## 固定读取顺序

1. 每一轮先读 `references/intent.md`，不按关键词触发。
2. 进入平台操作后先读 `references/map.md`，确定对象、坐标和动作。
3. 按 `SKILL.md` 的路由只读当前任务需要的主分册。
4. 只有当前分册明确依赖另一份文档时才继续读取。

整份卷子入库的路由是固定的：

```text
Word / PDF / 扫描件 / 照片
  → doc-quiz.md 判型并选通道
      ├─ 批量 PDF 通道 → 再读 pdf-quiz.md
      └─ 少量题通道   → 直接用 doc-quiz.md 的规则写入
```

## 为什么不把九份都装成技能

技能的 `name` 和 `description` 会进入发现层，供模型决定“这次该加载哪个技能”。如果课程、课件、测验、PDF 卷、文档卷、班级和平台地图都各自拥有技能 description，同一句“把这份卷子传上去”会同时命中多份，触发结果就会不稳定。

因此分工固定为：

- `reach-academy` 负责唯一入口和路由。
- `intent.md` 靠仓库 `AGENTS.md` 和执行顺序保证每轮必过。
- 其余文件只在主入口选好路径后读取，不参与技能选择。
