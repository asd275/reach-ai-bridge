---
name: reach-course
description: 无垠学堂的课程本体与结构操作。用户说建课、改课名、复制课、删课、加章节、加模块、调整顺序、看课程树、发布/取消发布某个模块、逛课程广场或搬课时使用。只管"课的骨架"，不管课件内容（那是 reach-deck）和题目（那是 reach-quiz）。
---

# 课程与结构

先读 `reach-hub` 的铁律与环境自检。这里的每条命令都在仓库根目录执行：

```powershell
node pipeline/platform-client.js <命令> ...
```

## 一、先看清楚再改

```powershell
node pipeline/platform-client.js courses                  # 我的课：id / 名称 / 学段学科 / 模块数
node pipeline/platform-client.js course <课程id>          # 单课详情
node pipeline/platform-client.js tree <课程id>            # 章 → 节 → 模块（模块行会标类型和"已发布"）
node pipeline/platform-client.js structure <课程id>       # 结构的另一种读法
```

`tree` 是后续所有操作的坐标来源：建模块、发布、挂轨道，都要这里的节点 id。**拿不到 id 就别动手**，也别拿名字猜。

## 二、结构增删

```powershell
node pipeline/platform-client.js add-chapter <课程id> <标题>
node pipeline/platform-client.js add-section <课程id> <父节点id> <标题>
node pipeline/platform-client.js add-node    <课程id> <父节点id> <标题> <类型>
node pipeline/platform-client.js rename      <课程id> <节点id> <新标题>
node pipeline/platform-client.js rm-node     <课程id> <节点id>
```

规矩：

- 建模块前先确认父节点是"节"，别挂到课程根上。
- `rm-node` 不可逆，删之前把标题和 id 复述给用户确认。
- 类型写错会撞 `Unsupported module type`；不确定就用 `tree` 看同层已有模块的类型字段。

## 三、发布

```powershell
node pipeline/platform-client.js publish-node <课程id> <节点id>
node pipeline/platform-client.js unpublish    <课程id> <节点id>
```

发布是**学生可见**的动作。执行前复述：发到哪门课、哪个模块、版本号会变成几。

两个坑（都实测过）：

1. **发布不传播到你已挂的轨道**。模块改了内容再发布，挂在班级轨道上的那条仍是旧版本，需要进轨道逐条无改动保存才会认新版本。
2. 发布后轨道侧偶尔出现两行版本记录，需要二次保存才收敛成单行。看到"两行"不是数据坏了。

## 四、建课 / 复制 / 删除

```powershell
node pipeline/platform-client.js create-course <标题> --subject=<学科> --grade=<学段>
node pipeline/platform-client.js course-copy <源课程id> <新标题>
node pipeline/platform-client.js node-copy  <课程id> <源节点id> <目标父节点id>
node pipeline/platform-client.js delete-course <课程id>
```

- 学科枚举里**没有"政治"**，遇到就说明平台不支持，别硬填。
- `delete-course` 是彻底不可逆，必须用户明确说"删"再执行，且先把课程名念一遍确认。

## 五、课程广场与搬运

```powershell
node pipeline/platform-client.js market            # 广场列表
node pipeline/platform-client.js market-show <id>  # 详情/预览
node pipeline/platform-client.js market --batch    # 批量搬运（复制/引用共用底座）
```

复制 = 拿一份本地副本；引用 = 指向别人的课。引用改不了内容，要改先"转本地副本"。别把两者当同义词回答用户。

## 六、课程设置与外观

```powershell
node pipeline/platform-client.js course-config <课程id>     # 读设置
node pipeline/platform-client.js course-set   <课程id> ...  # 改设置
node pipeline/platform-client.js course-cover <课程id>      # 封面（上传或智能生成）
node pipeline/platform-client.js course-perm  <课程id> ...  # 授权管理权/使用权
```

设置与封面都改完即生效，不需要发布。**授权类操作属于权限变更**，执行前必须说清"授给谁、给什么权"。
