---
name: reach-class
description: 无垠学堂的班级、学生、学情、批阅、课表与学习轨道。用户说建班、导名单、加/删学生、看谁没交、批阅主观题、查学情进度、排课表、把课挂到班级轨道、发学习计划、改推进方案、配音色或智能体时使用。轨道撤销与批量挂载有平台限制，这里写清怎么做、哪些做不了。
---

# 班级 · 学情 · 轨道（reach-class）

先读 `reach-hub` 铁律与环境自检。命令统一 `node pipeline/platform-client.js <命令> ...`。

## 一、班级与学生

```powershell
node pipeline/platform-client.js projects                      # 我有哪些班（projectId / 名称 / 状态）
node pipeline/platform-client.js students <班级id或班级名>       # 名单：姓名 / studentId / 学号 / 状态
node pipeline/platform-client.js class-create <班级名称>
node pipeline/platform-client.js class-import <班级id> 名单.csv [--dry]
node pipeline/platform-client.js class-add-student <班级id> <学生>
node pipeline/platform-client.js class-rm-student  <班级id> <学生>
node pipeline/platform-client.js class-candidates  <班级id>
node pipeline/platform-client.js class-del <班级id>
```

名单 CSV 的列名固定为：`username,display_name,email,student_no,grade_level`。导名单是**两步**（先预览拿 token，再确认），且必须真 multipart——CLI 已封装，别自己拼。

两个已知行为，别误判成数据坏了：

- 平台把"学生已在该班"的重复行也算 `invalid`，CLI 会识别并继续导入其余有效行；真有脏行才需要 `--force`。
- `class-del` 不可逆，删前把班级名和人数量一遍。

## 二、学情与批阅

```powershell
node pipeline/platform-client.js progress            # 各班的学情进度概览
node pipeline/platform-client.js progress <班级>      # 指定班级
node pipeline/platform-client.js assessments         # 测验/测评列表
node pipeline/platform-client.js reviews             # 待批阅清单
node pipeline/platform-client.js review-show <id>    # 某份提交的作答
node pipeline/platform-client.js review-save <id> ...  # 存批阅草稿
node pipeline/platform-client.js review-publish <id>   # 发布批阅结果（学生可见）
node pipeline/platform-client.js board               # 课堂看板
node pipeline/platform-client.js classroom <id>      # 课堂实例
```

`review-publish` 会把分数和评语放给学生看，**属于不可逆对外动作**，执行前复述"批哪份、给几分、发给谁"。

## 三、课表

```powershell
node pipeline/platform-client.js timetable            # 课表
node pipeline/platform-client.js tt-new <名称>
node pipeline/platform-client.js tt-slot-add <课表id> ...
node pipeline/platform-client.js tt-slot-del <课表id> <槽id>
```

## 四、学习轨道（最容易翻车的一块）

### 1. 从课程生成模板

```powershell
node pipeline/platform-client.js track-template <课程id> [模板名]
```

输出 `templateId`、阶段数、模块数。注意三种回执：`未改动`（结构已最新）、`vN 新建/复用`、**`旧模板已分发，不能改结构，另建版本`**——最后一种要告诉用户"之前发出去的轨道不会跟着变"，需要重新分发。

### 2. 分发到班级

```powershell
node pipeline/platform-client.js track-assign <templateId> <班级> 7 --due=20:00
node pipeline/platform-client.js track-assign <templateId> <班级> 7 --free --no-changes --dry
```

参数含义：天数默认 7；`--free` 取消"必须按顺序"；`--no-changes` 禁止学生提变更；`--due=20:00` 每日截止；`--dry` 只预演不提交。

先 `--dry` 看一遍 `主轨道顺序学 / 允许学生提变更 / 每日截止`，再真发——一发就是全班学生可见的日程。

### 3. 查与改

```powershell
node pipeline/platform-client.js tracks                       # 轨道列表
node pipeline/platform-client.js track-arr <trackId>          # 编排详情（主轨道模块、自学轨道阶段）
node pipeline/platform-client.js track-policy <trackId> --changes=on --main-seq=off --dry
node pipeline/platform-client.js plan-show <planId>            # 推进方案
node pipeline/platform-client.js plan-edit <planId> ...
```

`track-policy` 是**改**不是查，只看现值要加 `--dry`；没传的字段沿用平台现值，不会清空。

### 4. 三条硬限制（实测，做不到就是做不到）

1. **撤销分发走不通**：DELETE/PATCH/PUT 全被平台判 405，只能进平台"学习轨道 → 分配记录"手动取消。别答应"我帮你撤"。
2. **发布不传播到轨道**：模块更新发布后，轨道上仍是旧版本，要逐条无改动保存才认新版本；轨道多时这是分钟级的手工活。
3. **没有批量挂载接口**：一次一条。46 条轨道就是 46 次保存，不要承诺秒级。

还有一条：`track-catalog` 别用于日常读取，会 60 秒超时；列课程用 `courses`。

## 五、附属能力（简短）

```powershell
node pipeline/platform-client.js voices      # 音色克隆列表
node pipeline/platform-client.js agents      # 课程智能体（老师/助教/同学三种角色）
node pipeline/platform-client.js kb          # 知识库
```

音色克隆与智能体配置都涉及账号级资源，改之前确认是哪个课程、哪个角色。

## 六、回答用户时的口径

- 能做的给具体数字：几班几人、多少条轨道、批了几份。
- 做不到的直接说做不到，并给替代路径（比如"撤销只能进平台手动点"）。
- 不建议为了"看起来完成"去伪造进度。
