# VSCode Codex Speed

English | [简体中文](https://github.com/NO00/vscode-codex-speed/blob/main/docs/README.md) | [Marketplace Overview](https://github.com/NO00/vscode-codex-speed/blob/main/docs/MARKETPLACE.md)

Monitor real-time output speed (`tok/s`), usage, API-equivalent cost, and subscription quota for **Codex and multi-agent AI coding tools** directly in the VS Code status bar. Built as a `workspace` extension, it works natively over **Remote SSH**, local VS Code, WSL, and dev containers without extra SSH setup or log syncing.

> This is an independent community extension, not an official OpenAI product or part of Agent Speed.

## Features

- **Live status bar speed & quota**: Displays trailing 3-second output `tok/s` with optional subscription quota (`≥95%` red alert); hover for latest model, duration, and reset countdowns.
- **Multi-source auto-detection**: Supports Codex out of the box plus **Claude Code, Antigravity, Qoder CLI, CodeBuddy Code, OpenBitFun, and Command Code**, silently skipping uninstalled tools.
- **Native Remote SSH support**: Reads logs directly on the remote extension host, aggregating all host sessions or only the active workspace.
- **Interactive dashboard**: Click the status item for 1/2/5-minute charts, 5-minute & today peaks (with timestamps), per-model live speed, first-content wait, and session breakdowns.
- **Usage & API-equivalent cost**: Summarizes tokens, requests, and estimated USD cost across 30m / Today / 7d / 30d with customizable per-model prices.
- **Multi-language & local-only privacy**: Supports English, Simplified Chinese, and Traditional Chinese with instant switching; strictly read-only on local logs with no uploads, credential access, or extra API calls.

## Changelog (0.1.17)

### Bug Fixes

- **Prevent Today peak & usage drops**: Raised the Antigravity tracked database cap from 48 to 512 across the 30-day window and ranked candidates by actual session activity to prevent stale Windows NTFS `-wal` timestamps from evicting today's conversations, while throttling idle `-wal` polling to 5 seconds.

## Changelog (0.1.16)

### New Features

- **Gemini Helium & MiniMax-M4 pricing (verified 2026-12-21, upstream table v19)**: Added `gemini-helium` ($1.50 / $0.075 / $7.50, including `models/`, `google/`, `-tiered-*`, and display-label aliases) plus `minimax-m4` / `minimax-m4-highspeed` rates.
- **Antigravity compound suffix normalization**: Strips combined `-tiered` and thinking-effort suffixes (e.g. `gemini-helium-tiered-xhigh`) cleanly to base model IDs.

## Changelog (0.1.15)

### Bug Fixes

- **Antigravity model normalization & pricing**: Fixed experiment-suffixed IDs (`gemini-4-neon-control`), `(XHigh)` display labels, and Claude effort-suffixed IDs (`claude-sonnet-5-5-high`, `claude-opus-5-5-high`) showing as Unpriced or splitting across separate rows while keeping `-fast` / `-ultrafast` tiers intact.

## Changelog (0.1.14)

### New Features

- **GPT-6.3 Astra & Orchestrator pricing (verified 2026-12-14)**: Added `gpt-6.3-astra` (including `openai/` alias, `-fast` tier, and 272K long-context rates; `-ultrafast` remains unpriced per OpenAI docs) plus Antigravity Orchestrator (Neon / Hydrogen) aliases (#89).
- **Command Code source (#102)**: Added auto-detection for Command Code v3 session logs under `~/.commandcode/projects` (skipping sidecars and copied history), toggleable via `codexSpeed.sources.commandcode`.
- **Expanded Antigravity discovery (#90/#105)**: Automatically discovers Antigravity stores created by **T3 Code** (`$T3CODE_HOME` / `~/.t3`) and **Orca** (`orca/agy-sessions`, `~/.gemini/sessions`).

### Bug Fixes

- **Claude Code #101**: Replayed earlier partial chunks of an interrupted or failed turn merge usage without reopening generation.
- **Antigravity quota #86**: Supports blank group names and top-level `buckets` inference, and retains quota windows omitted by a later response until reset.

## Supported Sources

| Source | Toggle Setting | Notes |
| --- | --- | --- |
| **Codex** | Built-in | Reads JSONL session logs and rate-limit snapshots under `CODEX_HOME` or `~/.codex` |
| **Claude Code** | `codexSpeed.sources.claude` | Reads session logs and local usage cache (including per-model weekly quotas) |
| **Antigravity** | `codexSpeed.sources.antigravity` | Read-only SQLite trajectory reader (native, T3 Code, and Orca stores) with `agy` quota fallback |
| **Qoder CLI** | `codexSpeed.sources.qoder` | Auto-detects both International and CN log directories |
| **CodeBuddy Code** | `codexSpeed.sources.codebuddy` | Reads project and subagent logs with exact call duration and TTFT |
| **OpenBitFun** | `codexSpeed.sources.openbitfun` | Combines ledger and session logs for stream timing and usage |
| **Command Code** | `codexSpeed.sources.commandcode` | Reads v3 session JSONL files under `~/.commandcode/projects` |

## Quick Start

### Install

- **Marketplace**: Search for **VSCode Codex Speed** (`@id:NO00.vscode-codex-speed`) in VS Code Extensions.
- **Local VSIX**: Run **Extensions: Install from VSIX...** and select `vscode-codex-speed-0.1.17.vsix`.
- **Remote SSH**: Ensure the extension is installed on **SSH: your-server**.

### Minimal Configuration

All settings use VS Code's `machine` scope—add them to **User Settings** or **Remote Settings (JSON)**:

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

> Point `codexSpeed.codexHome` to the data directory containing `sessions` (`~/` supported), not to `sessions` itself.

## Configuration & Commands

### Settings

| Setting | Default | Description |
| --- | --- | --- |
| `codexSpeed.enabled` | `true` | Enable or pause monitoring |
| `codexSpeed.codexHome` | Empty | Custom Codex data directory (defaults to `CODEX_HOME` or `~/.codex`) |
| `codexSpeed.scope` | `all` | Monitor `all` host sessions or current `workspace` folders only |
| `codexSpeed.statusBarQuota` | `used` | Status bar quota display: `used`, `remaining`, or `off` |
| `codexSpeed.sources.*` | `true` | Toggle `claude`, `antigravity`, `qoder`, `codebuddy`, `openbitfun`, and `commandcode` |
| `codexSpeed.usageRange` | `today` | Default dashboard range: `30m`, `today`, `7d`, or `30d` |
| `codexSpeed.showEstimates` | `true` | Show `~` in-flight estimates while generating |
| `codexSpeed.pollIntervalMs` | `500` | Polling and refresh interval (`500`–`10000` ms) |
| `codexSpeed.scanDays` | `3` | Lookback days for modified session logs (`1`–`30`) |
| `codexSpeed.language` | `auto` | UI language: `auto`, `en`, `zh-cn`, or `zh-tw` (applies immediately) |
| `codexSpeed.priceOverrides` | `{}` | Per-model USD pricing per million tokens (supports `longContext`) |

### Commands

- **Codex Speed: Open Dashboard** (`codexSpeed.openDashboard`)
- **Codex Speed: Show Speed Details** (`codexSpeed.showDetails`)
- **Codex Speed: Rescan Logs** (`codexSpeed.refresh`)
- **Codex Speed: Open Settings** (`codexSpeed.openSettings`)
- **Codex Speed: Show Diagnostic Logs** (`codexSpeed.showLogs`)

## Metrics & Privacy

- **Speed calculation**: Follows Agent Speed's trailing 3-second window. In-flight estimates (`~`) are derived from recent measured calls and replaced by completed log counts once available.
- **Cost estimates**: Calculated from an offline public price snapshot (verified `2026-12-21`) as an API-equivalent reference, not your actual subscription bill.
- **Privacy**: Reads local metadata only (timestamps, token counts, model IDs, working directories). Never persists conversation text, modifies tool settings, reads credentials, or makes model requests.

## Development & Release

Requires **Node.js 22+** and **Bash** (Git Bash on Windows).

```bash
bash scripts/setup.sh          # Install dependencies
bash scripts/test.sh           # Build and run unit tests
bash scripts/package.sh        # Package & verify artifacts/vscode-codex-speed-0.1.17.vsix
bash scripts/host-test.sh      # Run isolated VS Code extension-host integration tests
```

Pushing a stable `vX.Y.Z` tag matching `package.json` automatically tests, builds, verifies, and publishes a GitHub Release via GitHub Actions. See [publishing.md](publishing.md) for details.

## References & License

- [VS Code Remote Extensions](https://code.visualstudio.com/api/advanced-topics/remote-extensions)
- [OpenAI Codex](https://github.com/openai/codex)
- [Agent Speed Measurement Spec](https://github.com/zoefix/agent-speed/blob/main/spec/METRICS.md)
- License: [MIT](../LICENSE)
