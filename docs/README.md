# VSCode Codex Speed

简体中文 | [English](https://github.com/NO00/vscode-codex-speed/blob/main/docs/README.en.md) | [插件市场说明](https://github.com/NO00/vscode-codex-speed/blob/main/docs/MARKETPLACE.md)

在 VS Code 状态栏实时查看 **Codex 及多款 AI 编程工具** 的输出速度（`tok/s`）、用量统计、API 等值费用与订阅额度。扩展采用 `workspace` 运行模式，原生支持 **Remote SSH**、本机、WSL 与开发容器，无需额外配置 SSH 或同步日志。

> 本项目为独立社区扩展，不属于 OpenAI 官方产品或 Agent Speed 项目。

## 功能特性

- **状态栏实时测速与额度提醒**：实时显示 3 秒窗口输出速度（`tok/s`）与可选订阅额度（≥95% 自动标红预警），悬停可查看最近调用模型、耗时与各周期重置倒计时。
- **多来源自动监测**：原生支持 Codex，并自动检测 **Claude Code、Antigravity、Qoder CLI、CodeBuddy Code、OpenBitFun**，未安装时静默跳过。
- **Remote SSH 原生支持**：在远程扩展宿主直接读取远程日志，支持汇总整机会话或仅统计当前工作区。
- **可视化监控仪表盘**：点击状态栏打开面板，包含 1／2／5 分钟实时曲线、近 5 分钟与今日峰值（含出现时刻）、按模型速度、首段内容等待与会话列表。
- **用量与 API 等值费用**：支持近 30 分钟／今天／近 7 天／近 30 天用量汇总与按模型拆分估算（含普通输入、缓存输入、输出与自定义单价）。
- **多语言与只读隐私**：支持英文、简体中文、繁体中文即时切换；纯本地只读日志，不上传对话内容，不读取登录凭证，不额外消耗 token。

## 0.1.13 更新日志

### 新增功能

- **多来源支持**：新增 Claude Code、Antigravity、Qoder CLI（国际版／国内版）、CodeBuddy Code、OpenBitFun 自动监测及 `codexSpeed.sources.*` 开关。
- **状态栏额度显示**：新增 `codexSpeed.statusBarQuota`（`used` / `remaining` / `off`），支持高用量标红预警与悬停重置倒计时；兼容 Claude Code 单模型周额度与 Antigravity `agy` 兜底报告。
- **仪表盘今日峰值**：顶部并列展示「近 5 分钟峰值」与「今日峰值（含 `HH:MM` 时刻）」。
- **模型定价更新（2026-12-03 核验）**：新增 GPT-6.2 Astra / Sol（含 `-fast` 与 272K 长上下文分层）、Claude 5.x、Gemini 4 等多来源官方单价。

### 问题修复

- **状态栏动态来源名**：修复状态栏固定显示 `Codex` 前缀的问题，改为自动展示当前活跃或最近使用的 CLI 来源名（多来源并发时显示 `Agents` 并在悬停提示列出各来源）。

- **Antigravity 测速与轮询**：改用 SQLite 增量游标轮询修复 Windows NTFS `-wal` 缓存延迟导致的 `0.0 tok/s`；修复多轮对话终止状态误判、大行模型识别（#77）、`Extra`/`-xhigh` 强度规范化（#78）与 2.32.1+ 进程改名兼容。
- **多来源历史统计与估算**：放宽非 Codex 来源样本保留期至 30 天，补齐今天／7 天／30 天用量与费用；未定稿流式分片走估算通道，不同来源的第三级回退彼此隔离。
- **Claude Code & Qoder CLI**：修复 API 重试期间误估算与错误行未结束轮次（#61/#67）、旧快照重放重开已完成请求（#79），以及 Qoder 多行拆分调用丢失起点（#73）。

## 支持的来源

| 来源 | 自动检测开关 | 说明 |
| --- | --- | --- |
| **Codex** | 默认启用 | 读取 `CODEX_HOME` 或 `~/.codex/sessions` 下的 JSONL 日志与额度快照 |
| **Claude Code** | `codexSpeed.sources.claude` | 读取会话日志及本地用量缓存（支持单模型周额度） |
| **Antigravity** | `codexSpeed.sources.antigravity` | 只读 SQLite 轨迹库，并支持 `agy` 额度报告兜底 |
| **Qoder CLI** | `codexSpeed.sources.qoder` | 自动识别国际版与国内版日志目录 |
| **CodeBuddy Code** | `codexSpeed.sources.codebuddy` | 读取项目与子 agent 会话日志（支持精确调用耗时与首 token 延迟） |
| **OpenBitFun** | `codexSpeed.sources.openbitfun` | 结合账本与会话日志计算流式耗时与用量 |

## 快速开始

### 安装

- **扩展市场**：在 VS Code 扩展面板搜索 **VSCode Codex Speed**（`@id:NO00.vscode-codex-speed`）。
- **本地 VSIX**：在命令面板执行 **Extensions: Install from VSIX...**，选择 `vscode-codex-speed-0.1.13.vsix`。
- **Remote SSH**：连接远程主机后，确认扩展已安装到 **SSH: 服务器名** 一侧。

### 基础配置示例

所有配置均为机器级（`machine`），请在 **用户设置** 或 **远程设置（JSON）** 中修改：

```json
{
  "codexSpeed.codexHome": "/home/your-user/.codex",
  "codexSpeed.scope": "all",
  "codexSpeed.statusBarQuota": "used",
  "codexSpeed.usageRange": "today",
  "codexSpeed.priceOverrides": {
    "gpt-6.2-sol": { "input": 2, "cachedInput": 0.1, "output": 10 }
  }
}
```

> `codexSpeed.codexHome` 应填写包含 `sessions` 的数据目录（支持 `~/`），无需填到 `sessions` 内部。

## 配置项与命令

### 设置项

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| `codexSpeed.enabled` | `true` | 开启或暂停监控 |
| `codexSpeed.codexHome` | 空 | 自定义 Codex 数据目录（默认读 `CODEX_HOME` 或 `~/.codex`） |
| `codexSpeed.scope` | `all` | 统计范围：`all`（整机近期会话）或 `workspace`（仅当前工作区） |
| `codexSpeed.statusBarQuota` | `used` | 状态栏额度：`used`（已用）、`remaining`（剩余）或 `off`（关闭） |
| `codexSpeed.sources.*` | `true` | 分别开关 `claude`、`antigravity`、`qoder`、`codebuddy`、`openbitfun` |
| `codexSpeed.usageRange` | `today` | 仪表盘默认统计周期：`30m`、`today`、`7d`、`30d` |
| `codexSpeed.showEstimates` | `true` | 生成中是否显示带 `~` 的估算速度 |
| `codexSpeed.pollIntervalMs` | `500` | 轮询与界面刷新间隔（`500`～`10000` ms） |
| `codexSpeed.scanDays` | `3` | 扫描近期修改日志的天数范围（`1`～`30` 天） |
| `codexSpeed.language` | `auto` | 界面语言：`auto`、`en`、`zh-cn`、`zh-tw`（即时生效） |
| `codexSpeed.priceOverrides` | `{}` | 按精确模型名覆盖单价（美元／百万 token），支持 `longContext` |

### 命令面板

- **Codex Speed: 打开仪表盘**（`codexSpeed.openDashboard`）
- **Codex Speed: 查看测速详情**（`codexSpeed.showDetails`）
- **Codex Speed: 重新扫描日志**（`codexSpeed.refresh`）
- **Codex Speed: 打开设置**（`codexSpeed.openSettings`）
- **Codex Speed: 查看诊断日志**（`codexSpeed.showLogs`）

## 统计口径与隐私

- **测速口径**：沿用 Agent Speed 的 3 秒滑动窗口规则；生成中以近期实测速率估算（标记 `~`），响应完成后以实际日志计数重建并校正历史曲线。
- **费用口径**：按离线公开价格快照（`2026-12-03` 核验）计算 API 等值美元金额，仅作参考，不代表实际订阅账单。
- **隐私与只读**：仅读取本地日志元数据（时间、计数、模型、工作目录），不持久化对话正文、不修改工具配置、不读取登录凭证，也不发起模型请求。

## 本地开发与发布

环境要求：**Node.js 22+** 与 **Bash**（Windows 可使用 Git Bash）。

```bash
bash scripts/setup.sh          # 安装依赖
bash scripts/test.sh           # 编译并运行单元测试
bash scripts/package.sh        # 打包并校验 artifacts/vscode-codex-speed-0.1.13.vsix
bash scripts/host-test.sh      # 启动隔离 VS Code 实例执行宿主集成测试
```

推送与 `package.json` 版本一致的 `vX.Y.Z` 标签将自动触发 GitHub Actions 测试、构建并发布 GitHub Release，详见 [自动发布说明](publishing.md)。

## 参考与许可

- [VS Code 远程扩展开发文档](https://code.visualstudio.com/api/advanced-topics/remote-extensions)
- [OpenAI Codex](https://github.com/openai/codex)
- [Agent Speed 测速规格](https://github.com/zoefix/agent-speed/blob/main/spec/METRICS.md)
- License: [MIT](../LICENSE)
