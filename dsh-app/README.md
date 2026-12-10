# DSH 挂载器（A 阶段）

把 `reach-ai-bridge` 的业务能力挂到 **DeepSeek Harness 桌面版**上。
不改 DSH 一行源码，不重新打包，只写一份 profile 配置。

## 它做什么

| 步骤 | 内容 |
|---|---|
| 1 | 找 Node（`Program Files\nodejs` → x86 → 本地 → PATH） |
| 2 | 找 DeepSeek Harness 安装目录 |
| 3 | 确认 `mcp/server.js` 与 `bridge/server.js` 存在 |
| 4 | 桥没起就起（`127.0.0.1:8787`） |
| 5 | 往 `~/.dsh/profiles/desktop/cordis.patch.yml` 注入 `mcp-reach` |
| 6 | 跑一次真实的 MCP 握手，报告注册到的工具数 |
| 7 | 打印后续操作 |

**幂等**：Step 5 会先检查文件里有没有 `id: mcp-reach`，有就跳过。重复跑不会叠加重复配置。

## 用法

```powershell
cd E:\插件\reach-ai-bridge\dsh-app

.\setup-reach-dsh.ps1                  # 正常执行
.\setup-reach-dsh.ps1 -DryRun          # 只看会改什么
.\setup-reach-dsh.ps1 -NoStart         # 不自动起桥
.\setup-reach-dsh.ps1 -RepoRoot D:\x\reach-ai-bridge   # 仓库不在默认位置
```

改完必须**完全退出** DeepSeek Harness（托盘图标也要退），否则配置不重载。

## 这不是什么

诚实划界，避免误期待：

- **不是安装包。** 图标、名称、窗口标题仍是 DeepSeek Harness。
- **不是独立客户端。** 它依赖已经装好的官方桌面版。
- **不解决登录态。** 桥要靠 Chrome 扩展提供 cookie。老师如果只用桌面版、不打开浏览器，工具调不动。这是 A 阶段最大的坑，B 阶段用内嵌 BrowserWindow 解决。
- **不给老师做界面。** 老师进来看到的还是对话框，得自己会说话。

## 什么时候该上 B

A 跑通、日常确实在用之后，再做 B（改 `apps/desktop` 的品牌层，自己出 exe）。触发条件建议是这两条同时满足：

1. 除你之外至少有一个老师真的在用；
2. 你发现「让别人装 Chrome 扩展 + 拷贝配置」这件事的摩擦已经超过改品牌层的成本。

## 已知环境要求

- Node ≥ 24.9.0（DSH 的 engine 要求，低于此版本 `npm install` 会警告）
- DeepSeek Harness 至少启动过一次（否则 `~/.dsh/profiles/` 不存在）
