import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  shouldSkipFile,
  buildMarker,
  findReviewedShas,
  prepareDiffPayload,
  buildPrompt,
  callGemini,
  parseNumericEnv,
} from '../scripts/review.mjs';

test('skips lockfiles, minified bundles, binaries, and build directories', () => {
  assert.equal(shouldSkipFile('package-lock.json'), true);
  assert.equal(shouldSkipFile('web/pnpm-lock.yaml'), true);
  assert.equal(shouldSkipFile('assets/app.min.js'), true);
  assert.equal(shouldSkipFile('docs/diagram.png'), true);
  assert.equal(shouldSkipFile('dist/bundle.js'), true);
  assert.equal(shouldSkipFile('src/main.js'), false);
  assert.equal(shouldSkipFile('README.md'), false);
});

test('extracts reviewed commit SHAs from hidden HTML markers', () => {
  const sha1 = 'abcdef1234567890abcdef1234567890abcdef12';
  const sha2 = '1234567890abcdef1234567890abcdef12345678';
  const reviews = [
    { body: `Looks good\n${buildMarker(sha1)}` },
    { body: 'Human comment without marker' },
    { body: `Follow-up\n${buildMarker(sha2)}` },
  ];
  assert.deepEqual(findReviewedShas(reviews), [sha1, sha2]);
});

test('prepares diff payload respecting skip rules and character budgets', () => {
  const files = [
    { filename: 'package-lock.json', status: 'modified', additions: 500, deletions: 100, patch: '+lock' },
    { filename: 'img.png', status: 'added', additions: 0, deletions: 0 },
    { filename: 'src/a.js', status: 'modified', additions: 5, deletions: 2, patch: '@@ -1 +1 @@\n-old\n+new' },
    { filename: 'src/big.js', status: 'added', additions: 999, deletions: 0, patch: '+'.repeat(5000) },
  ];
  const payload = prepareDiffPayload(files, { maxTotalChars: 2500, maxFileChars: 1000 });
  assert.equal(payload.includedCount, 2);
  assert.equal(payload.skipped.length, 2);
  assert.equal(payload.truncated.length, 1);
  assert.match(payload.diffText, /src\/a\.js/);
  assert.match(payload.diffText, /truncated/);
});

test('builds structured prompt with custom rules and follow-up notice', () => {
  const prompt = buildPrompt({
    pr: {
      repo: 'TekhneC/demo',
      number: 7,
      title: 'Fix BLE parsing',
      body: 'Checks monotonicity',
      headRef: 'fix/ble',
      baseRef: 'main',
    },
    payload: {
      diffText: '### File: src/input.js\n```diff\n+check()\n```',
      includedCount: 1,
      skipped: ['package-lock.json (modified, +10/-5)'],
      truncated: [],
    },
    language: 'zh-CN',
    customRules: '所有蓝牙解析必须校验时间戳递增。',
    isFollowUp: true,
  });
  assert.match(prompt, /re-review/);
  assert.match(prompt, /PR \[#7\]\(https:\/\/github\.com\/TekhneC\/demo\/pull\/7\) Review 意见/);
  assert.match(prompt, /情况 B/);
  assert.match(prompt, /所有蓝牙解析必须校验时间戳递增/);
  assert.match(prompt, /package-lock\.json/);
  assert.match(prompt, /Fix BLE parsing/);
});

test('enforces full structured format on initial review without concise approval template', () => {
  const prompt = buildPrompt({
    pr: {
      repo: 'TekhneC/finger_prac_diy',
      number: 4,
      title: 'Add interval training',
      body: 'Implements F80',
      headRef: 'feat/f80',
      baseRef: 'main',
      shortSha: 'd6b9171',
    },
    payload: {
      diffText: '### File: lib/app.dart\n```diff\n+run()\n```',
      includedCount: 1,
      skipped: [],
      truncated: [],
    },
    language: 'zh-CN',
    customRules: '',
    isFollowUp: false,
  });
  assert.match(prompt, /## PR \[#4\]\(https:\/\/github\.com\/TekhneC\/finger_prac_diy\/pull\/4\) Review 意见/);
  assert.match(prompt, /首次审查强制使用完整结构/);
  assert.match(prompt, /### 🔴 高优先级/);
  assert.match(prompt, /### 🟡 中优先级/);
  assert.match(prompt, /### 🟢 低优先级 \/ 细节建议/);
  assert.doesNotMatch(prompt, /情况 B/);
  assert.doesNotMatch(prompt, /严格输出格式（二选一）/);
});

test('callGemini retries on 503 and 429 with configured delay and succeeds', async () => {
  let calls = 0;
  const sleeps = [];
  const fakeFetch = async () => {
    calls++;
    if (calls === 1) {
      return { ok: false, status: 503, headers: new Headers(), text: async () => 'high demand' };
    }
    if (calls === 2) {
      return { ok: false, status: 429, headers: new Headers({ 'retry-after': '1000' }), text: async () => 'rate limited' };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [{ content: { parts: [{ thought: true, text: 'thinking...' }, { text: '允许合并。' }] } }],
      }),
    };
  };

  const result = await callGemini({
    apiKey: 'test-key',
    model: 'gemini-4-hydrogen',
    thinkingLevel: 'high',
    prompt: 'review',
    maxRetries: 2,
    retryDelaySeconds: 900,
    fetchImpl: fakeFetch,
    sleep: async (ms) => sleeps.push(ms),
  });

  assert.equal(result, '允许合并。');
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [900000, 1000000]);
});

test('callGemini does not retry non-retryable 400 errors', async () => {
  let calls = 0;
  const sleeps = [];
  const fakeFetch = async () => {
    calls++;
    return { ok: false, status: 400, headers: new Headers(), text: async () => 'bad request' };
  };

  await assert.rejects(
    () =>
      callGemini({
        apiKey: 'test-key',
        model: 'gemini-4-hydrogen',
        prompt: 'review',
        maxRetries: 2,
        retryDelaySeconds: 900,
        fetchImpl: fakeFetch,
        sleep: async (ms) => sleeps.push(ms),
      }),
    /Gemini API failed \(400\)/
  );
  assert.equal(calls, 1);
  assert.deepEqual(sleeps, []);
});

test('parseNumericEnv falls back on empty, whitespace, or non-finite values', () => {
  assert.equal(parseNumericEnv(undefined, 900), 900);
  assert.equal(parseNumericEnv('', 900), 900);
  assert.equal(parseNumericEnv('   ', 2), 2);
  assert.equal(parseNumericEnv('abc', 2), 2);
  assert.equal(parseNumericEnv('Infinity', 2), 2);
  assert.equal(parseNumericEnv('0', 2), 0);
  assert.equal(parseNumericEnv(' 15 ', 2), 15);
});

test('callGemini falls back to safe defaults when retry parameters are NaN', async () => {
  let calls = 0;
  const sleeps = [];
  const fakeFetch = async () => {
    calls++;
    if (calls === 1) {
      return { ok: false, status: 503, headers: new Headers(), text: async () => 'busy' };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }),
    };
  };

  const result = await callGemini({
    apiKey: 'test-key',
    model: 'gemini-4-hydrogen',
    prompt: 'review',
    maxRetries: Number.NaN,
    retryDelaySeconds: Number.NaN,
    fetchImpl: fakeFetch,
    sleep: async (ms) => sleeps.push(ms),
  });

  assert.equal(result, 'ok');
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [900000]);
});
