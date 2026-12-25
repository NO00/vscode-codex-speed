# VSCode Codex Speed

**在 VS Code 状态栏实时查看 Codex 及多款 AI 编程工具的输出速度、用量与额度，原生支持 Remote SSH。**

**Track real-time output speed, usage, and quota for Codex and multi-agent coding tools in the VS Code status bar, with native Remote SSH support.**

[简体中文](#简体中文) · [English](#english) · [GitHub](https://github.com/NO00/vscode-codex-speed) · [反馈问题 / Report an issue](https://github.com/NO00/vscode-codex-speed/issues)

```text
Codex 85.0 tok/s · 5h 42%     实测速度 + 可选额度 / Measured rate + optional quota
Codex ~85.0 tok/s             生成中估算 / In-flight estimate
Codex 0.0 tok/s               当前无输出 / Idle
```

## 简体中文

### 0.1.17 更新内容

**问题修复**

- 修复 Antigravity 对话数据库数量超过 48 个时，受 Windows NTFS `-wal` 时间戳滞后影响误淘汰今日活跃会话，导致「今日峰值」和今日用量突然回落的问题；将跟踪上限提升至 512，按真实活动时间排序，并对长期空闲残留 `-wal` 库按 5 秒节流轮询以降低开销。

### 0.1.16 更新内容

**新增功能**

- **Gemini Helium 与 MiniMax-M4 定价支持**：价格表核验更新至 **2026-12-21**，新增 **Gemini Helium**（含 `models/gemini-helium`、`google/gemini-helium`、`gemini-helium-tiered-xhigh` 及 `Gemini Helium (Low/Medium/High/XHigh)` 展示名）以及 **MiniMax-M4 / MiniMax-M4-Highspeed** 官方单价。
- **Antigravity `-tiered` 复合后缀归一**：自动将 `gemini-helium-tiered-xhigh`、`gemini-4-neon-tiered-xhigh` 等复合后缀归一到基础模型，避免拆行或未计价。

### 0.1.15 更新内容

**问题修复**

- 修复 Antigravity 实验变体与思考强度模型 ID（如 `gemini-4-neon-control`、`Gemini 4 Neon (XHigh)`、`claude-sonnet-5-5-high`、`claude-opus-5-5-high` 等）显示「未计价」及同一模型被拆分成多行统计的问题。

### 0.1.14 更新内容

**新增功能**

- **GPT-6.3 Astra 定价支持**：价格表核验更新至 **2026-12-14**，新增 `gpt-6.3-astra`（含 `openai/` 前缀、`-fast` 档位与 272K 长上下文分层）及 Antigravity Orchestrator（Neon / Hydrogen）模型别名计价。
- **新增 Command Code 来源**：自动监测 **Command Code** 会话日志（`~/.commandcode/projects`），未安装时静默跳过，并可通过 `codexSpeed.sources.commandcode` 开关。
- **扩展 Antigravity 自动发现**：同时支持自动读取 **T3 Code** 与 **Orca** 创建的 Antigravity 会话目录。

**问题修复**

- 修复 Claude Code 轮次中断或报错结束后，收到旧分片重放导致错误回到「生成中」状态的问题。
- 修复 Antigravity 额度接口偶发漏返某个窗口（如 Gemini 5h/7d）导致已显示额度突然消失的问题，并在重置前保留有效值。

### 你能看到什么

- **状态栏实时读数**：无需切换窗口即可查看当前输出 `tok/s` 与订阅额度，悬停查看最近调用的模型、耗时和额度重置倒计时。
- **Remote SSH 即装即用**：直接运行在远程主机上，自动读取服务器日志，无需手动同步日志或额外配置 SSH。
- **可视化监控仪表盘**：点击状态栏打开面板，查看 1／2／5 分钟速度曲线、近 5 分钟与今日峰值、按模型实时速度、首段内容等待时间及会话明细。
- **用量与费用估算**：按近 30 分钟／今天／近 7 天／近 30 天统计输入、输出、请求数与 API 等值美元费用，并支持自定义模型单价。
- **多语言切换**：支持英文、简体中文、繁体中文，默认跟随 VS Code，可在设置或仪表盘顶部即时切换。

### 快速上手

1. 在扩展市场搜索 **VSCode Codex Speed**（或 `@id:NO00.vscode-codex-speed`）并安装。
2. 使用 **Remote SSH** 时，确保扩展安装在 **SSH: 服务器名** 一侧。
3. 正常使用 Codex 或其他受支持的 AI 编程工具，状态栏会自动显示速度读数；点击状态栏即可打开仪表盘。

如果使用了自定义 Codex 数据目录，可在 VS Code **用户或远程设置**中指定：

```json
{
  "codexSpeed.codexHome": "/home/your-user/.codex"
}
```

### 状态栏说明

| 显示示例 | 含义 |
| --- | --- |
| `85.0 tok/s` | 最近 3 秒窗口内的实测输出速度 |
| `~85.0 tok/s` | 生成中，根据近期调用速度实时估算 |
| `等待计数` | 正在生成，等待首条可用计数（或已关闭估算） |
| `工具中` / `0.0 tok/s` | 正在执行工具，或当前空闲 |
| `5h 42%` / `7d 56%` | 订阅额度已用或剩余比例（≥95% 自动标红预警） |

### 常用设置

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `codexSpeed.statusBarQuota` | `used` | 状态栏额度：`used`（已用）、`remaining`（剩余）或 `off`（关闭） |
| `codexSpeed.sources.*` | `true` | 分别开关 Claude Code、Antigravity、Qoder、CodeBuddy、OpenBitFun、Command Code |
| `codexSpeed.usageRange` | `today` | 仪表盘默认统计周期：`30m`、`today`、`7d`、`30d` |
| `codexSpeed.scope` | `all` | `all`（统计本机全部会话）或 `workspace`（仅当前工作区） |
| `codexSpeed.language` | `auto` | 界面语言：`auto`、`en`、`zh-cn`、`zh-tw`（即时生效） |
| `codexSpeed.priceOverrides` | `{}` | 自定义模型单价（美元／百万 token） |
| `codexSpeed.showEstimates` | `true` | 是否在生成中显示 `~` 估算速度 |
| `codexSpeed.enabled` | `true` | 开启或暂停监控 |

### 隐私与帮助

- **纯本地只读**：仅读取本地日志，不修改工具配置、不读取登录凭证、不上传对话内容，也不发起任何模型请求或额外消耗 token。
- **看不到速度？**：悬停状态栏查看状态提示，或在命令面板运行 **Codex Speed: 查看诊断日志**。确认扩展与 AI 工具在同一主机且当前用户有日志读取权限。
- 完整配置与开发文档请查看 [GitHub 仓库说明](https://github.com/NO00/vscode-codex-speed/blob/main/docs/README.md)。本扩展为独立社区项目，非 OpenAI 官方产品。

## English

### What's New in 0.1.17

**Bug Fixes**

- Fixed **Today peak** and daily usage totals suddenly dropping when Antigravity accumulated more than 48 conversation databases and stale Windows NTFS `-wal` timestamps caused active conversations to be evicted. Raised the tracked database cap to 512, sorted by actual conversation activity, and throttled idle `-wal` polling to 5 seconds.

### What's New in 0.1.16

**New Features**

- **Gemini Helium & MiniMax-M4 pricing**: Price snapshot verified on **2026-12-21**, adding **Gemini Helium** (including `models/gemini-helium`, `google/gemini-helium`, `gemini-helium-tiered-xhigh`, and `Gemini Helium (Low/Medium/High/XHigh)`) plus **MiniMax-M4 / MiniMax-M4-Highspeed** official rates.
- **Antigravity `-tiered` compound suffix normalization**: Normalizes compound suffixes such as `gemini-helium-tiered-xhigh` and `gemini-4-neon-tiered-xhigh` to their base models so they stay priced and grouped cleanly.

### What's New in 0.1.15

**Bug Fixes**

- Fixed Antigravity experiment and thinking-effort model IDs (such as `gemini-4-neon-control`, `Gemini 4 Neon (XHigh)`, `claude-sonnet-5-5-high`, and `claude-opus-5-5-high`) showing as **Unpriced** or splitting the same model across multiple rows.

### What's New in 0.1.14

**New Features**

- **GPT-6.3 Astra pricing**: Price snapshot updated to **2026-12-14**, adding `gpt-6.3-astra` (including `openai/` alias, `-fast` tier, and 272K long-context rates) and Antigravity Orchestrator (Neon / Hydrogen) model aliases.
- **Command Code support**: Automatically monitors **Command Code** session logs (`~/.commandcode/projects`), silently skipped when absent, with a `codexSpeed.sources.commandcode` toggle.
- **Expanded Antigravity discovery**: Automatically discovers Antigravity session stores created by **T3 Code** and **Orca**.

**Bug Fixes**

- Fixed interrupted or failed Claude Code turns erroneously reopening a generating state when older partial chunks are replayed.
- Fixed Antigravity quota windows (such as Gemini 5h/7d) disappearing when temporarily omitted by a later response; retained until reset.

### What You Get

- **Live status bar readout**: See output `tok/s` and optional quota at a glance; hover for the latest model, duration, and reset countdown.
- **Native Remote SSH support**: Runs directly on your remote host to read server logs with no manual log syncing or extra SSH setup.
- **Interactive dashboard**: Click the status item to view 1/2/5-minute speed charts, 5-minute & today peaks, per-model speed, first-content wait, and session breakdowns.
- **Usage & API-equivalent cost**: Track input, output, requests, and estimated USD cost across 30m / Today / 7d / 30d with customizable per-model prices.
- **Multi-language UI**: Supports English, Simplified Chinese, and Traditional Chinese with instant switching.

### Quick Start

1. Install **VSCode Codex Speed** from the Marketplace (or search `@id:NO00.vscode-codex-speed`).
2. In **Remote SSH** windows, make sure it is installed on **SSH: your-server**.
3. Run Codex or any supported coding agent—speed readings appear automatically in the status bar. Click the item to open the dashboard.

To point to a custom Codex data directory, configure **User or Remote Settings**:

```json
{
  "codexSpeed.codexHome": "/home/your-user/.codex"
}
```

### Status Bar Guide

| Display | Meaning |
| --- | --- |
| `85.0 tok/s` | Measured output rate over the trailing 3-second window |
| `~85.0 tok/s` | Generating, estimated from recent measured calls |
| `Waiting for counts` | Generating, waiting for usage counts (or estimates disabled) |
| `Tools` / `0.0 tok/s` | Running tools, or currently idle |
| `5h 42%` / `7d 56%` | Subscription quota used or remaining (red alert at ≥95%) |

### Key Settings

| Setting | Default | Description |
| --- | --- | --- |
| `codexSpeed.statusBarQuota` | `used` | Status bar quota: `used`, `remaining`, or `off` |
| `codexSpeed.sources.*` | `true` | Toggle Claude Code, Antigravity, Qoder, CodeBuddy, OpenBitFun, and Command Code |
| `codexSpeed.usageRange` | `today` | Default usage range: `30m`, `today`, `7d`, or `30d` |
| `codexSpeed.scope` | `all` | `all` host sessions or current `workspace` only |
| `codexSpeed.language` | `auto` | UI language: `auto`, `en`, `zh-cn`, or `zh-tw` (applies immediately) |
| `codexSpeed.priceOverrides` | `{}` | Custom model pricing in USD per million tokens |
| `codexSpeed.showEstimates` | `true` | Show `~` in-flight speed estimates while generating |
| `codexSpeed.enabled` | `true` | Enable or pause monitoring |

### Privacy & Troubleshooting

- **Local & read-only**: Only reads local logs. Never modifies tool settings, reads credentials, uploads conversation content, or sends model requests.
- **No speed showing?**: Hover the status item for status hints or run **Codex Speed: Show Diagnostic Logs** from the Command Palette. Verify the extension runs on the same host with read access to the logs.
- For full configuration and development instructions, see the [GitHub README](https://github.com/NO00/vscode-codex-speed/blob/main/docs/README.en.md). This is an independent community extension, not an official OpenAI product.
