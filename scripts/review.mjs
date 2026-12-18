import { pathToFileURL } from 'node:url';

const SKIP_PATTERNS = [
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|Gemfile\.lock|composer\.lock)$/i,
  /\.min\.(js|css)$/i,
  /\.(png|jpe?g|gif|webp|ico|svg|bmp|tiff|mp4|mov|webm|mp3|wav|pdf|zip|tar|gz|7z|woff2?|ttf|eot|exe|dll|so|dylib|bin|elf|hex)$/i,
  /(^|\/)(dist|build|vendor|node_modules)\//i,
];

const MARKER_PREFIX = '<!-- ai-pr-reviewer:sha=';

export function shouldSkipFile(filename) {
  return SKIP_PATTERNS.some((re) => re.test(filename));
}

export function buildMarker(sha) {
  return `${MARKER_PREFIX}${sha} -->`;
}

export function findReviewedShas(reviews) {
  const shas = [];
  const re = /<!-- ai-pr-reviewer:sha=([0-9a-f]{7,40}) -->/g;
  for (const item of reviews) {
    const body = item?.body || '';
    let match;
    while ((match = re.exec(body)) !== null) {
      shas.push(match[1]);
    }
  }
  return shas;
}

export function prepareDiffPayload(files, { maxTotalChars = 120000, maxFileChars = 20000 } = {}) {
  const included = [];
  const skipped = [];
  const truncated = [];
  let usedChars = 0;

  for (const f of files) {
    const meta = `${f.filename} (${f.status}, +${f.additions}/-${f.deletions})`;
    if (shouldSkipFile(f.filename) || !f.patch) {
      skipped.push(meta);
      continue;
    }

    let patch = f.patch;
    let wasTruncated = false;
    if (patch.length > maxFileChars) {
      patch = `${patch.slice(0, maxFileChars)}\n... [truncated ${patch.length - maxFileChars} chars]`;
      wasTruncated = true;
    }

    const section = `### File: ${meta}\n\`\`\`diff\n${patch}\n\`\`\`\n`;
    if (usedChars + section.length > maxTotalChars) {
      const remaining = maxTotalChars - usedChars;
      if (remaining > 600) {
        included.push(
          `### File: ${meta}\n\`\`\`diff\n${patch.slice(0, remaining - 120)}\n... [truncated due to total diff budget]\n\`\`\`\n`
        );
        truncated.push(meta);
        usedChars = maxTotalChars;
      } else {
        skipped.push(`${meta} [omitted: diff budget reached]`);
      }
      continue;
    }

    included.push(section);
    usedChars += section.length;
    if (wasTruncated) truncated.push(meta);
  }

  return {
    diffText: included.join('\n'),
    includedCount: included.length,
    skipped,
    truncated,
  };
}

export function buildPrompt({ pr, payload, language, customRules, isFollowUp }) {
  const followUpNote = isFollowUp
    ? '注意：这是一次后续更新（re-review），请重点核对最新提交是否已修复此前问题，以及是否引入新问题。仅当确认此前问题已全部修复且无新增阻塞或中高优先级问题时，才按“情况 B”输出简洁复审通过结论。'
    : '注意：这是本次 PR 的首次审查，必须进行全面细致的静态审查，并严格按完整结构输出评审意见，不要使用简短的复审放行格式。';

  const prHeading = pr.repo
    ? `## PR [#${pr.number}](https://github.com/${pr.repo}/pull/${pr.number}) Review 意见`
    : `## PR #${pr.number} Review 意见`;

  const fullFormatTemplate = `\`\`\`markdown
${prHeading}

<1 段简明总体确认：说明已确认 commit \`${pr.shortSha || ''}\` 同步了哪些文档/规则及核心改动，以及基于本次 diff 静态审查后的总体判断；若有待修改项，结尾写“以下是待跟进的修改建议：”>

### 🔴 高优先级

1. **<问题标题>**（\`<文件路径>\` L<起>–L<止>）
   - <问题描述与触发场景>
   - **建议**：<具体可落地的修复建议>

---

### 🟡 中优先级

2. **<问题标题>**（\`<文件路径>\` L<起>–L<止>）
   - <问题描述>
   - **建议**：<修复建议>

---

### 🟢 低优先级 / 细节建议

- **<标题>**（\`<文件路径>\` L<行号>）：<一句话问题描述与建议>
\`\`\`
（要求：🔴 高优先级 与 🟡 中优先级使用全局连续数字编号 \`1.\` \`2.\` \`3.\`…；🟢 低优先级使用无序列表 \`-\`；分组之间用 \`---\` 分隔；无问题的空分组可省略。）`;

  const outputFormatSection = isFollowUp
    ? `## 严格输出格式（二选一）

### 情况 A：仍存在未修复问题或引入新问题时，严格按以下结构输出
${fullFormatTemplate}

### 情况 B：复审确认此前问题已全部修复且无新问题时，严格按以下简洁格式输出
\`\`\`markdown
✅ \`${pr.shortSha || ''}\` <概括已确认/已修复的核心改动>。
✅ <文档与链接/边界检查确认>。
允许合并。
\`\`\``
    : `## 严格输出格式（首次审查强制使用完整结构）

首次审查**禁止**只输出简短的几行 \`✅ ... 允许合并。\` 结论，必须严格按以下完整结构输出（若确实无任何高/中/低优先级问题，也需保留标题与总体确认段落，并在末尾写明“本次静态审查未发现阻塞问题，允许合并。”）：
${fullFormatTemplate}`;

  const customSection = customRules?.trim()
    ? `\n## 仓库自定义评审规范\n${customRules.trim()}\n`
    : '';

  const skippedSection = payload.skipped.length
    ? `\n已跳过/未展开 diff 的文件（共 ${payload.skipped.length} 个）：\n- ${payload.skipped.slice(0, 30).join('\n- ')}${payload.skipped.length > 30 ? `\n- ...（其余 ${payload.skipped.length - 30} 个省略）` : ''}\n`
    : '';

  return `你是一位严谨、务实的高级软件工程师，正在对 GitHub Pull Request 进行自动化代码审查。
请使用 ${language} 输出简洁、精确、可落地的评审意见。${followUpNote}

## 评审原则
1. **只指出真正重要的问题**：逻辑 Bug、边界条件、手势/交互冲突、并发/状态机不一致、容错与数据完整性风险、文档与代码口径不一致（死链、漏提交、未同步的构建产物）。
2. **禁止编造**：只基于提供的 PR 信息与 diff 发表意见，精确引用文件名和行号；不要猜测未展示的代码。
3. **减少噪音**：不要挑剔无关紧要的格式或命名偏好。

${outputFormatSection}
${customSection}
## PR 元信息
- 仓库：${pr.repo}
- PR #${pr.number}：${pr.title}
- Commit：\`${pr.shortSha || ''}\`
- 分支：\`${pr.headRef}\` → \`${pr.baseRef}\`
- PR 描述：
${pr.body ? pr.body.slice(0, 4000) : '（无描述）'}
${skippedSection}
## 变更 Diff（已纳入 ${payload.includedCount} 个文件）
${payload.diffText || '（无可评审的文本 diff）'}
`;
}

async function githubFetch(path, { token, method = 'GET', body } = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub API ${method} ${path} failed (${res.status}): ${text.slice(0, 400)}`);
  }
  return res.json();
}

async function listAllPullFiles(repo, prNumber, token) {
  const files = [];
  for (let page = 1; page <= 10; page++) {
    const batch = await githubFetch(
      `/repos/${repo}/pulls/${prNumber}/files?per_page=100&page=${page}`,
      { token }
    );
    files.push(...batch);
    if (batch.length < 100) break;
  }
  return files;
}

const RETRYABLE_STATUSES = new Set([429, 503]);

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(headerValue) {
  if (!headerValue) return 0;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000);
  const dateMs = Date.parse(headerValue);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return 0;
}

export function parseNumericEnv(raw, fallback) {
  if (raw === undefined || raw === null) return fallback;
  const trimmed = String(raw).trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export async function callGemini({
  apiKey,
  model,
  thinkingLevel,
  prompt,
  maxRetries = 2,
  retryDelaySeconds = 900,
  fetchImpl = fetch,
  sleep = defaultSleep,
}) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const generationConfig = { temperature: 0.2 };
  if (thinkingLevel && /^gemini-4-/i.test(model)) {
    generationConfig.thinkingConfig = { thinkingLevel };
  }

  const body = JSON.stringify({
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig,
  });

  const safeRetries = Number.isFinite(maxRetries) ? maxRetries : 2;
  const safeDelaySeconds = Number.isFinite(retryDelaySeconds) ? retryDelaySeconds : 900;
  const totalAttempts = Math.max(1, Math.floor(safeRetries) + 1);
  const baseDelayMs = Math.max(0, Math.round(safeDelaySeconds * 1000));

  for (let attempt = 1; attempt <= totalAttempts; attempt++) {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body,
    });

    if (res.ok) {
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts
        ?.filter((p) => !p.thought)
        ?.map((p) => p.text || '')
        .join('')
        .trim();
      if (!text) {
        throw new Error(`Gemini API returned empty content: ${JSON.stringify(data).slice(0, 400)}`);
      }
      return text;
    }

    const text = await res.text();
    if (RETRYABLE_STATUSES.has(res.status) && attempt < totalAttempts) {
      const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'));
      const waitMs = Math.max(baseDelayMs, retryAfterMs);
      const waitMin = (waitMs / 60000).toFixed(1);
      console.log(
        `Gemini API returned ${res.status} on attempt ${attempt}/${totalAttempts}. Waiting ${waitMin} min (${Math.round(waitMs / 1000)}s) before retry...`
      );
      await sleep(waitMs);
      continue;
    }

    throw new Error(`Gemini API failed (${res.status}): ${text.slice(0, 500)}`);
  }
}

export async function run() {
  const token = process.env.GITHUB_TOKEN;
  const apiKey = process.env.GEMINI_API_KEY;
  const repo = process.env.GITHUB_REPOSITORY;
  const prNumber = process.env.PR_NUMBER;
  const model = process.env.GEMINI_MODEL || 'gemini-4-hydrogen';
  const thinkingLevel = process.env.THINKING_LEVEL || '';
  const language = process.env.REVIEW_LANGUAGE || 'zh-CN';
  const maxDiffChars = parseNumericEnv(process.env.MAX_DIFF_CHARS, 120000);
  const maxRetries = parseNumericEnv(process.env.MAX_RETRIES, 2);
  const retryDelaySeconds = parseNumericEnv(process.env.RETRY_DELAY_SECONDS, 900);
  const customRules = process.env.CUSTOM_RULES || '';

  if (!token || !repo || !prNumber) {
    throw new Error('Missing required env vars: GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER');
  }
  if (!apiKey) {
    console.log('GEMINI_API_KEY is empty; skipping review.');
    return;
  }

  const prData = await githubFetch(`/repos/${repo}/pulls/${prNumber}`, { token });
  const headSha = prData.head.sha;
  const shortSha = headSha.slice(0, 7);

  const existingReviews = await githubFetch(
    `/repos/${repo}/pulls/${prNumber}/reviews?per_page=100`,
    { token }
  );
  const reviewedShas = findReviewedShas(existingReviews);
  if (reviewedShas.includes(headSha)) {
    console.log(`Commit ${shortSha} already reviewed. Skipping.`);
    return;
  }

  const files = await listAllPullFiles(repo, prNumber, token);
  const payload = prepareDiffPayload(files, { maxTotalChars: maxDiffChars });
  if (payload.includedCount === 0) {
    console.log('No reviewable text diff found; skipping Gemini call.');
    return;
  }

  const prompt = buildPrompt({
    pr: {
      repo,
      number: prNumber,
      title: prData.title,
      body: prData.body,
      headRef: prData.head.ref,
      baseRef: prData.base.ref,
      shortSha,
    },
    payload,
    language,
    customRules,
    isFollowUp: reviewedShas.length > 0,
  });

  console.log(
    `Calling Gemini (${model}${thinkingLevel ? `, thinking=${thinkingLevel}` : ''}) for ${repo}#${prNumber} @ ${shortSha} (${payload.includedCount} files, ${payload.diffText.length} chars)...`
  );
  const reviewText = await callGemini({
    apiKey,
    model,
    thinkingLevel,
    prompt,
    maxRetries,
    retryDelaySeconds,
  });

  const footer = `\n\n---\n<sub>🤖 Automated PR Review by <code>${model}</code> · commit <code>${shortSha}</code> · reviewed ${payload.includedCount}/${files.length} files</sub>\n${buildMarker(headSha)}`;

  await githubFetch(`/repos/${repo}/pulls/${prNumber}/reviews`, {
    token,
    method: 'POST',
    body: {
      commit_id: headSha,
      event: 'COMMENT',
      body: `${reviewText}${footer}`,
    },
  });

  console.log(`Posted Gemini review comment on ${repo}#${prNumber} @ ${shortSha}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
