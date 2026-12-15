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
    ? '注意：这是一次后续更新（re-review），请重点检查最新改动引入的问题，避免重复无关紧要的旧建议。'
    : '';

  const customSection = customRules?.trim()
    ? `\n## 仓库自定义评审规范\n${customRules.trim()}\n`
    : '';

  const skippedSection = payload.skipped.length
    ? `\n已跳过/未展开 diff 的文件（共 ${payload.skipped.length} 个）：\n- ${payload.skipped.slice(0, 30).join('\n- ')}${payload.skipped.length > 30 ? `\n- ...（其余 ${payload.skipped.length - 30} 个省略）` : ''}\n`
    : '';

  return `你是一位严谨、务实的高级软件工程师，正在对 GitHub Pull Request 进行自动化代码审查。
请使用 ${language} 输出简洁、可落地的评审意见。${followUpNote}

## 评审原则
1. **只指出真正重要的问题**：逻辑 Bug、边界条件、安全隐患、并发/状态机不一致、资源泄漏、破坏性变更、明显的文档与代码不一致（例如死链、漏提交、未同步的构建产物）。
2. **禁止编造**：只基于提供的 PR 信息与 diff 发表意见，引用具体文件名和变更内容；不要猜测未展示的代码。
3. **减少噪音**：不要挑剔无关紧要的格式/命名偏好；如果代码整体质量良好、没有明显问题，直接给出简短的 LGTM 总结即可。
4. **结构清晰**：按以下分组输出（没有内容的分组可省略）：
   - \`### 🔴 高优先级（建议合并前修复）\`
   - \`### 🟡 中优先级（一致性 / 可维护性）\`
   - \`### 🟢 细节建议\`
   - \`### ✅ 总结\`（简述改动质量与是否建议合并）
${customSection}
## PR 元信息
- 仓库：${pr.repo}
- PR #${pr.number}：${pr.title}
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

async function callGemini({ apiKey, model, prompt }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.2,
      },
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Gemini API failed (${res.status}): ${text.slice(0, 500)}`);
  }
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts
    ?.map((p) => p.text || '')
    .join('')
    .trim();
  if (!text) {
    throw new Error(`Gemini API returned empty content: ${JSON.stringify(data).slice(0, 400)}`);
  }
  return text;
}

export async function run() {
  const token = process.env.GITHUB_TOKEN;
  const apiKey = process.env.GEMINI_API_KEY;
  const repo = process.env.GITHUB_REPOSITORY;
  const prNumber = process.env.PR_NUMBER;
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const language = process.env.REVIEW_LANGUAGE || 'zh-CN';
  const maxDiffChars = Number(process.env.MAX_DIFF_CHARS || 120000);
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
    },
    payload,
    language,
    customRules,
    isFollowUp: reviewedShas.length > 0,
  });

  console.log(
    `Calling Gemini (${model}) for ${repo}#${prNumber} @ ${shortSha} (${payload.includedCount} files, ${payload.diffText.length} chars)...`
  );
  const reviewText = await callGemini({ apiKey, model, prompt });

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
