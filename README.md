# ai-pr-reviewer

集中式 GitHub Actions Reusable Workflow，基于 **Gemini API** 为 `TekhneC` 名下任意公开或私有仓库提供自动化 Pull Request 代码审查。

> **为什么本仓库必须是 Public？**  
> GitHub 个人账号下，只有公开仓库中的 Reusable Workflow 才能被其他仓库（包括私有仓库）通过 `uses: TekhneC/ai-pr-reviewer/...` 调用。本仓库不包含任何密钥。

## 特性

- **零外部依赖**：基于 Node.js 22 原生 `fetch`，无需 `npm install`，单次运行约 5–15 秒。
- **自动去重**：在评审评论中写入隐藏 commit SHA 标记，同一 commit 不会重复刷屏；推送新 commit 后自动触发增量复审。
- **智能降噪**：自动跳过 lockfile、压缩文件、二进制资源与构建目录，并按预算截断超大 diff。
- **安全处理 Fork PR**：未配置 `GEMINI_API_KEY`（或来自外部 Fork PR）时优雅跳过，不阻断 CI。

## 快速接入（任意仓库只需 2 步）

### 1. 获取并配置 `GEMINI_API_KEY`

1. 前往 [Google AI Studio](https://aistudio.google.com/apikey) 创建免费的 Gemini API Key。
2. 在目标仓库的 **Settings → Secrets and variables → Actions → New repository secret** 中添加：
   - Name：`GEMINI_API_KEY`
   - Value：你的 API Key

> 批量给名下所有仓库同步 Secret：
> ```bash
> GEMINI_API_KEY="你的Key" ./scripts/sync-repos.sh --set-secret
> ```

### 2. 在目标仓库添加调用文件

将 [`templates/caller-pr-review.yml`](templates/caller-pr-review.yml) 复制到目标仓库的 `.github/workflows/pr-review.yml`：

```yaml
name: PR Review

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

concurrency:
  group: pr-review-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  ai-review:
    permissions:
      contents: read
      pull-requests: write
    uses: TekhneC/ai-pr-reviewer/.github/workflows/pr-review.yml@main
    with:
      model: gemini-4-hydrogen # Free Tier；开启 Paid Tier 后可改用 gemini-4-neon
    secrets:
      GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
```

> 或使用脚本一键给指定仓库提 PR 安装该文件：
> ```bash
> ./scripts/sync-repos.sh --install-workflow repo1 repo2
> ```

## 可选参数

| 参数 | 默认值 | 说明 |
|---|---|---|
| `model` | `gemini-4-hydrogen` | 默认使用支持免费档的 `gemini-4-hydrogen`；开启 API Paid Tier 后可切换为 `gemini-4-neon` |
| `thinking_level` | `high` | Gemini 4 思考深度：`low` / `medium` / `high` / `xhigh` |
| `language` | `zh-CN` | 输出语言 |
| `max_diff_chars` | `120000` | 单次送入模型的最大 diff 字符数 |
| `max_retries` | `2` | 遇到 Gemini API `503` / `429` 时的最大自动重试次数 |
| `retry_delay_seconds` | `900` | 重试间隔秒数（默认 `900` 秒 = 15 分钟；若响应带更大的 `Retry-After` 则按其等待） |
| `custom_rules` | `""` | 仓库专属评审规范（如禁止提交大文件、必须校验某协议等） |

## 本地测试

```bash
node --test tests/review.test.mjs
```
