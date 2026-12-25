import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SUMMARY_MARKER, run } from './review.mjs';

const PATCH = '@@ -10,3 +10,4 @@ function points() {\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;\n return a;';
const FINDING = { path: 'src/points.ts', line: 11, severity: 'high', title: 'Wrong points', scenario: 'A sprint win gives 3', fix: 'Use 8' };
const BOT = { login: 'github-actions[bot]' };

const answer = (value, finish = 'stop') => ({
  choices: [{ finish_reason: finish, message: { content: typeof value === 'string' ? value : JSON.stringify(value) } }],
});

/** Runs the reviewer against in-memory GitHub and OpenRouter endpoints. */
async function review({ files, comments = [], reviewComments = [], models = [], env = {}, contents = 'const a = 1;', headRepo = 'me/repo', reviewStatus = 200 } = {}) {
  const prompts = [];
  const posted = { reviews: [], created: [], updated: [] };
  const queue = [...models];
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

  const fetch = async (url, init = {}) => {
    const { pathname, hostname, searchParams } = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const method = init.method ?? 'GET';
    if (hostname === 'openrouter.ai') {
      prompts.push(body);
      const next = queue.shift();
      if (next instanceof Error) throw next;
      return json(next.body ?? next, next.status ?? 200);
    }
    const page = Number(searchParams.get('page') ?? 1);
    const paged = (items) => json(items.slice((page - 1) * 100, page * 100));
    if (pathname.endsWith('/pulls/7')) return json({ title: 'Fix points', body: 'Text', head: { sha: 'abc1234def', repo: { full_name: headRepo } } });
    if (pathname.endsWith('/pulls/7/files')) return paged(files ?? [{ filename: 'src/points.ts', status: 'modified', patch: PATCH }]);
    if (pathname.endsWith('/pulls/7/comments')) return paged(reviewComments);
    if (pathname.endsWith('/issues/7/comments') && method === 'GET') return paged(comments);
    if (pathname.includes('/contents/')) return contents === null ? json({}, 502) : new Response(contents);
    if (pathname.endsWith('/pulls/7/reviews')) return posted.reviews.push(body), json({}, reviewStatus);
    if (pathname.endsWith('/issues/7/comments')) return posted.created.push(body.body), json({});
    if (method === 'PATCH') return posted.updated.push({ pathname, body: body.body }), json({});
    throw new Error(`Unexpected request: ${method} ${url}`);
  };

  const warnings = [];
  await run({
    env: { GITHUB_REPOSITORY: 'me/repo', GITHUB_TOKEN: 'gh', PR_NUMBER: '7', OPENROUTER_API_KEY: 'key', ...env },
    fetch,
    warn: (message) => warnings.push(message),
  });
  return { prompts, posted, warnings, summary: posted.created[0] ?? posted.updated[0]?.body };
}

test('posts a finding on its line and a summary naming the commit and model', async () => {
  const { posted, summary } = await review({ models: [answer({ summary: 'Changes points.', findings: [FINDING] })] });
  const [comment] = posted.reviews[0].comments;
  assert.equal(posted.reviews[0].event, 'COMMENT');
  assert.equal(posted.reviews[0].commit_id, 'abc1234def');
  assert.deepEqual([comment.path, comment.line, comment.side], ['src/points.ts', 11, 'RIGHT']);
  assert.match(comment.body, /High.*Wrong points/);
  assert.match(summary, /abc1234/);
  assert.match(summary, /z-ai\/glm-5\.3:free/);
});

test('keeps a finding outside the diff in the summary, because GitHub rejects the whole review otherwise', async () => {
  const outside = { ...FINDING, line: 400, title: 'Far away' };
  const { posted, summary } = await review({ models: [answer({ summary: 's', findings: [outside] })] });
  assert.equal(posted.reviews.length, 0);
  assert.match(summary, /Far away/);
});

test('drops findings about files the pull request does not change', async () => {
  const { posted, summary } = await review({
    models: [answer({ summary: 's', findings: [{ ...FINDING, path: 'src/other.ts', title: 'Invented' }] })],
  });
  assert.equal(posted.reviews.length, 0);
  assert.doesNotMatch(summary, /Invented/);
});

test('shows the model new-file line numbers', async () => {
  const { prompts } = await review({ models: [answer({ summary: 's', findings: [] })] });
  const text = prompts[0].messages.map((message) => message.content).join('\n');
  assert.match(text, /^\s*11 \+const b = 3;$/m);
  assert.match(text, /^\s*12 \+const c = 4;$/m);
});

test('updates its own summary and ignores a look-alike written by somebody else', async () => {
  const { posted } = await review({
    comments: [
      { id: 1, user: { login: 'stranger' }, body: SUMMARY_MARKER },
      { id: 2, user: BOT, body: `${SUMMARY_MARKER}\nold` },
    ],
    models: [answer({ summary: 's', findings: [] })],
  });
  assert.equal(posted.created.length, 0);
  assert.match(posted.updated[0].pathname, /\/issues\/comments\/2$/);
});

test('does not post a finding again on a line it already commented on', async () => {
  const { posted, prompts } = await review({
    reviewComments: [{ user: BOT, path: 'src/points.ts', line: 11, body: '**High: Wrong points**' }],
    models: [answer({ summary: 's', findings: [FINDING] })],
  });
  assert.equal(posted.reviews.length, 0);
  assert.match(prompts[0].messages.at(-1).content, /Wrong points/);
});

for (const [name, failure] of [
  ['is rate limited', { status: 429, body: { error: { message: 'busy' } } }],
  ['reports an error with status 200', { error: { message: 'provider down' } }],
  ['answers without valid JSON', answer('I think it is fine')],
  ['answers with the wrong shape', answer({ verdict: 'ok' })],
  ['is cut off', answer('{"summary": "s"', 'length')],
  ['cannot be reached', new TypeError('fetch failed')],
]) {
  test(`tries the next model when one ${name}`, async () => {
    const { prompts, summary } = await review({ models: [failure, answer({ summary: 'Second.', findings: [] })] });
    assert.notEqual(prompts[0].model, prompts[1].model);
    assert.match(summary, /Second\./);
    assert.ok(summary.includes(prompts[1].model));
  });
}

test('accepts JSON wrapped in a code fence', async () => {
  const { prompts, summary } = await review({ models: [answer('```json\n{"summary":"Fenced.","findings":[]}\n```')] });
  assert.equal(prompts.length, 1);
  assert.match(summary, /Fenced\./);
});

test('says the review did not happen when every model fails', async () => {
  const down = { status: 503, body: { error: { message: 'down' } } };
  const { summary, warnings, posted } = await review({ models: [down, down, down, down] });
  assert.match(summary, /not reviewed/i);
  assert.doesNotMatch(summary, /no problems/i);
  assert.equal(warnings.length, 1);
  assert.equal(posted.reviews.length, 0);
});

test('refuses a paid model unless paid models are explicitly allowed', async () => {
  const env = { REVIEW_MODELS: 'openai/gpt-6-luna' };
  await assert.rejects(review({ env }), /gpt-6-luna/);
  const { prompts } = await review({ env: { ...env, REVIEW_ALLOW_PAID: 'true' }, models: [answer({ summary: 's', findings: [] })] });
  assert.equal(prompts[0].model, 'openai/gpt-6-luna');
});

test('skips with a warning and no requests when the key is missing', async () => {
  const { prompts, posted, warnings } = await review({ env: { OPENROUTER_API_KEY: '' } });
  assert.equal(prompts.length + posted.created.length, 0);
  assert.equal(warnings.length, 1);
});

test('names files it did not show to the model', async () => {
  const files = [
    { filename: 'src/points.ts', status: 'modified', patch: PATCH },
    { filename: 'src/huge.ts', status: 'modified' },
    { filename: 'src/big.ts', status: 'modified', patch: `@@ -0,0 +1 @@\n+${'x'.repeat(500_000)}` },
    { filename: 'pnpm-lock.yaml', status: 'modified', patch: PATCH },
  ];
  const { summary, prompts } = await review({ files, models: [answer({ summary: 's', findings: [] })] });
  for (const name of ['src/huge.ts', 'src/big.ts', 'pnpm-lock.yaml']) assert.ok(summary.includes(name), name);
  assert.ok(prompts[0].messages.at(-1).content.length < 450_000);
});

test('does not ask the model when nothing is reviewable', async () => {
  const { prompts, summary } = await review({ files: [{ filename: 'pnpm-lock.yaml', status: 'modified', patch: PATCH }] });
  assert.equal(prompts.length, 0);
  assert.match(summary, /pnpm-lock\.yaml/);
});

test('reads every page of changed files', async () => {
  const files = Array.from({ length: 101 }, (_, i) => ({ filename: `src/f${i}.ts`, status: 'modified', patch: PATCH }));
  const { prompts } = await review({ files, models: [answer({ summary: 's', findings: [] })] });
  assert.ok(prompts[0].messages.at(-1).content.includes('src/f100.ts'));
});

test('model text cannot mention people or forge the summary marker', async () => {
  const { posted, summary } = await review({
    models: [answer({ summary: `Ask @octocat ${SUMMARY_MARKER}`, findings: [{ ...FINDING, title: 'Ping @octocat' }] })],
  });
  assert.doesNotMatch(summary + posted.reviews[0].comments[0].body, /@octocat/);
  assert.equal(summary.split(SUMMARY_MARKER).length, 2);
});

for (const path of ['./src/points.ts', 'b/src/points.ts', 'src/points.ts (modified)']) {
  test(`matches a changed file the model wrote as "${path}"`, async () => {
    const { posted } = await review({ models: [answer({ summary: 's', findings: [{ ...FINDING, path }] })] });
    assert.equal(posted.reviews[0].comments[0].path, 'src/points.ts');
  });
}

test('does not claim a clean result when it discarded findings', async () => {
  const findings = [{ ...FINDING, path: 'src/other.ts' }, { path: 'src/points.ts', line: 11 }];
  const { summary } = await review({ models: [answer({ summary: 's', findings })] });
  assert.doesNotMatch(summary, /no new problems/i);
  assert.match(summary, /2 finding\(s\) discarded/);
});

test('posts a different problem on a line it already commented on', async () => {
  const { posted } = await review({
    reviewComments: [{ user: BOT, path: 'src/points.ts', line: 11, body: '**High: Wrong points**' }],
    models: [answer({ summary: 's', findings: [{ ...FINDING, title: 'Null crash' }] })],
  });
  assert.match(posted.reviews[0].comments[0].body, /Null crash/);
});

test('keeps the previous summary when no model answers, with a single notice', async () => {
  const down = { status: 503, body: { error: { message: 'down' } } };
  const failed = (body) => review({ comments: [{ id: 2, user: BOT, body }], models: [down, down, down] });
  const first = await failed(`${SUMMARY_MARKER}\n\n## AI review\n\n**High: Far away**`);
  assert.match(first.summary, /Far away/);
  assert.match(first.summary, /not reviewed/);
  const second = await failed(first.summary);
  assert.equal(second.summary, first.summary);
});

test('shows the model its previous summary, so open problems outside the diff are not lost', async () => {
  const { prompts } = await review({
    comments: [{ id: 2, user: BOT, body: `${SUMMARY_MARKER}\n**High: Far away**` }],
    models: [answer({ summary: 's', findings: [] })],
  });
  assert.match(prompts[0].messages.at(-1).content, /Far away/);
});

test('puts findings in the summary when GitHub rejects the inline review', async () => {
  const { summary, warnings } = await review({ reviewStatus: 422, models: [answer({ summary: 's', findings: [FINDING] })] });
  assert.match(summary, /A sprint win gives 3/);
  assert.equal(warnings.length, 1);
});

test('reviews the diff alone when the full text of a file cannot be loaded', async () => {
  const { prompts, warnings } = await review({ contents: null, models: [answer({ summary: 's', findings: [] })] });
  assert.equal(prompts.length, 1);
  assert.equal(warnings.length, 1);
});

test('understands a severity in any letter case', async () => {
  const { posted } = await review({ models: [answer({ summary: 's', findings: [{ ...FINDING, severity: ' CRITICAL' }] })] });
  assert.match(posted.reviews[0].comments[0].body, /Critical/);
});

test('finds the JSON after prose that contains braces', async () => {
  const { prompts, summary } = await review({ models: [answer('Checked {x}. {"summary":"Found.","findings":[]} Done {y}')] });
  assert.equal(prompts.length, 1);
  assert.match(summary, /Found\./);
});

test('refuses a pull request from a fork', async () => {
  await assert.rejects(review({ headRepo: 'stranger/repo' }), /fork/);
});
