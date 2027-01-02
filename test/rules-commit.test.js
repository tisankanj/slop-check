import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RULES } from '../src/rules.js';
import { checkCommit, checkPullRequestText } from '../src/check.js';

const EM_DASH = String.fromCharCode(0x2014);
const DEFAULT_RULES = new Set(RULES.filter((rule) => rule.defaultOn).map((rule) => rule.id));
const ALL_RULES = new Set(RULES.map((rule) => rule.id));
const SHA = 'abc1234def5678abc1234def5678abc1234def5';

function ruleIds(message, enabled) {
  return checkCommit({ sha: SHA, message }, enabled).map((finding) => finding.rule);
}

test('flags em dashes (when on) and buzzwords in commit messages', () => {
  assert.deepEqual(ruleIds(`feat: add cache ${EM_DASH} faster reads`, ALL_RULES), ['em-dash']);
  assert.deepEqual(ruleIds(`feat: add cache ${EM_DASH} faster reads`, DEFAULT_RULES), []);
  assert.deepEqual(ruleIds('feat: supercharge retries', DEFAULT_RULES), ['buzzword']);
});

test('skips the subject copied by git but checks the rest of the message', () => {
  for (const subject of [
    'Revert "feat: supercharge the cache"',
    'Revert "rename "supercharge" in help text"',
    'Reapply "feat: supercharge the cache"',
    'fixup! feat: supercharge the cache',
    'squash! feat: supercharge the cache',
    'amend! feat: supercharge the cache',
  ]) {
    assert.deepEqual(ruleIds(subject, DEFAULT_RULES), [], subject);
    assert.deepEqual(ruleIds(subject + '\n\nsupercharge retries', DEFAULT_RULES), ['buzzword'], subject);
  }
  assert.deepEqual(ruleIds('revert the supercharge flag', DEFAULT_RULES), ['buzzword']);
  assert.deepEqual(ruleIds('Revert "supercharge the cache" after testing', DEFAULT_RULES), []);
  assert.deepEqual(ruleIds('Revert "cache" to supercharge retries', DEFAULT_RULES), ['buzzword']);
  assert.deepEqual(ruleIds('fix: cache\n\nfixup! supercharge retries', DEFAULT_RULES), ['buzzword']);
});

test('skips quoted lines and nested release notes but keeps author text and trailers', () => {
  const message = [
    'fix: update cache',
    '',
    '> supercharge retries',
    '<blockquote cite="release">',
    'supercharge retries',
    '<blockquote>supercharge the cache</blockquote>',
    'supercharge the cache',
    '</blockquote> supercharge retries',
    '',
    'Co-Authored-By: Claude <noreply@anthropic.com>',
  ].join('\n');
  assert.deepEqual(ruleIds(message, ALL_RULES), ['buzzword', 'ai-attribution']);
  assert.deepEqual(ruleIds('supercharge retries <blockquote>quoted</blockquote>', DEFAULT_RULES), ['buzzword']);
});

test('a blockquote tag that is only named hides nothing below it', () => {
  const trailer = 'Co-Authored-By: Claude <noreply@anthropic.com>';
  assert.deepEqual(ruleIds(`fix: style <blockquote> tags\n\nsupercharge retries\n\n${trailer}`, ALL_RULES), ['buzzword', 'ai-attribution']);
  assert.deepEqual(ruleIds('fix: a\n\n<blockquote>\n<blockquote>supercharge</blockquote>\nsupercharge retries', DEFAULT_RULES), ['buzzword']);
  assert.deepEqual(ruleIds('fix: a\n\n</blockquote>\nsupercharge retries', DEFAULT_RULES), ['buzzword']);
});

test('commit findings carry the short sha', () => {
  const findings = checkCommit({ sha: SHA, message: 'feat: supercharge retries' }, DEFAULT_RULES);
  assert.deepEqual(findings, [
    { rule: 'buzzword', weight: 1, message: 'Marketing words where plain words would do.', commit: 'abc1234' },
  ]);
});

test('chat-reply-commit flags pasted replies on the subject and body lines', () => {
  const message = 'Certainly! Here is the commit message:\nfix: keep the cart\nI hope this helps!';
  assert.deepEqual(ruleIds(message, DEFAULT_RULES), ['chat-reply-commit', 'chat-reply-commit']);
  for (const line of [
    'Here is the commit message:',
    'Here is the commit message',
    "Here's a commit message for this change:",
    "Sure, here's a commit message for your changes:",
    "Sure, here's the updated README:",
    "Of course! Here's the updated file:",
    'Sure! Here is the commit message:',
    '  Here’s the updated code:',
    'Let me know if you would like me to add tests.',
    'As an AI language model, I cannot run the tests.',
    "Sure, here's a commit message for your changes:",
    'Sure! Here is the commit message:',
    "sure, here's the commit message:",
    "Sure, here's a commit message that follows the convention",
  ]) {
    assert.deepEqual(ruleIds(line, DEFAULT_RULES), ['chat-reply-commit'], line);
  }
});

test('chat-reply-commit leaves ordinary prose and quoted replies alone', () => {
  for (const line of [
    'Let me explain why this is needed.',
    'I have added a regression test.',
    'Here is the commit history.',
    'Here is the commit message parser.',
    'Sure, this is slower, but it is safe.',
    'sure, here the lock is held',
    'The error says: Here is the commit message:',
    '> Certainly! Here is the commit message:',
    'fixup! I hope this helps!',
    'Sure, this is slower, but it is safe.',
    'sure, here the lock is held',
    'Sure, here is the plan for the release.',
  ]) {
    assert.deepEqual(ruleIds(line, DEFAULT_RULES), [], line);
  }
});

test('ai-attribution is off by default', () => {
  const message = 'feat: add cache\n\nCo-Authored-By: Claude <noreply@anthropic.com>';
  assert.deepEqual(ruleIds(message, DEFAULT_RULES), []);
});

test('ai-attribution flags tool credit when enabled', () => {
  for (const trailer of [
    'Co-Authored-By: Claude <noreply@anthropic.com>',
    'Co-Authored-By: Claude Sonnet <noreply@anthropic.com>',
    'Co-authored-by: Copilot <175728472+Copilot@users.noreply.github.com>',
    'Co-authored-by: Cursor <cursoragent@cursor.com>',
    'Co-authored-by: devin-ai-integration[bot] <devin-ai-integration[bot]@users.noreply.github.com>',
    'Co-authored-by: claude[bot] <41898282+claude[bot]@users.noreply.github.com>',
    'Co-authored-by: Copilot Autofix powered by AI <62310815+github-advanced-security[bot]@users.noreply.github.com>',
    'Co-authored-by: Claude Sonnet 4.5 (1M context) <x@example.com>',
    'Co-authored-by: devin-ai-integration <devin@example.com>',
    'Co-authored-by: cursor[bot] <206951365+cursor[bot]@users.noreply.github.com>',
    'Co-authored-by: gemini-code-assist[bot] <gemini-code-assist[bot]@users.noreply.github.com>',
    'Co-authored-by: chatgpt-codex-connector[bot] <chatgpt-codex-connector[bot]@users.noreply.github.com>',
    'Co-authored-by: Claude Opus 4.5 <claude@users.noreply.github.com>',
    'Co-authored-by: Gemini 2.5 Pro <noreply@google.com>',
    'Co-authored-by: OpenAI Codex <codex@openai.com>',
    'Co-authored-by: Claude',
    'Co-authored-by: aider (gpt-4o) <aider@aider.chat>',
    'Co-authored-by: Amp <amp@ampcode.com>',
    'Co-Authored-By: Warp <agent@warp.dev>',
    'Co-authored-by: Oz <oz-agent@warp.dev>',
    'Co-authored-by: google-labs-jules[bot]',
    'Assisted-by: Claude:claude-opus-4',
    'Assisted-by: aider:gpt-4o',
  ]) {
    assert.deepEqual(ruleIds(`feat: a\n\n${trailer}`, ALL_RULES), ['ai-attribution'], trailer);
  }
  assert.deepEqual(ruleIds('feat: a\n\nGenerated with [Claude Code](https://claude.com/claude-code)', ALL_RULES), ['ai-attribution']);
});

test('ai-attribution leaves human co-authors alone', () => {
  for (const trailer of [
    'Co-authored-by: Kapishan Yogarasa <240426761+kapishan-2005@users.noreply.github.com>',
    'Co-authored-by: Devin Moreno <devin.moreno@example.com>',
    'Co-authored-by: Claude Martin <claude.martin@example.fr>',
    'Assisted-by: Claude Martin <claude@example.org>',
    'Co-authored-by: Amp <amp@example.com>',
    'Co-authored-by: Aider <aider@example.org>',
    'Co-authored-by: Jules <jules@example.org>',
    'Co-authored-by: Ana Silva <ana@cursor.example>',
    'Co-authored-by: Jane Doe <jane@anthropic.com>',
    'Co-authored-by: Priya Shah <priya@cursor.com>',
    'Co-authored-by: Devin <devin@example.com>',
  ]) {
    assert.deepEqual(ruleIds(`feat: a\n\n${trailer}`, ALL_RULES), [], trailer);
  }
});

test('chat-citation runs on commit messages', () => {
  assert.deepEqual(ruleIds('fix: keep retries capped 【4†source】', DEFAULT_RULES), ['chat-citation']);
  assert.deepEqual(ruleIds('fix: keep retries capped', DEFAULT_RULES), []);
});

test('sandbox-path runs on commit messages', () => {
  assert.deepEqual(ruleIds('docs: link [report](sandbox:/mnt/data/report.csv)', DEFAULT_RULES), ['sandbox-path']);
  assert.deepEqual(ruleIds('docs: describe container sandbox', DEFAULT_RULES), []);
});

test('model-control-tag runs on commit messages', () => {
  assert.deepEqual(ruleIds('fix: keep retries capped\n\n</thinking>', DEFAULT_RULES), ['model-control-tag']);
  assert.deepEqual(ruleIds('fix: keep retries capped\n\n<|im_end|>', DEFAULT_RULES), ['model-control-tag']);
  for (const tag of ['</think>', '</invoke>', '</parameter>', '<|im_start|>assistant']) {
    assert.deepEqual(ruleIds(`fix: keep retries capped\n\n${tag}`, DEFAULT_RULES), ['model-control-tag']);
  }
  assert.deepEqual(ruleIds('docs: show the format\n\n<parameter name="city">\nOslo\n</parameter>', DEFAULT_RULES), []);
  assert.deepEqual(ruleIds('fix: strip `<|im_end|>` token', DEFAULT_RULES), []);
});

test('truncation-notice runs on commit messages', () => {
  assert.deepEqual(ruleIds('fix: keep retries capped\n\n[... 12 lines omitted ...]', DEFAULT_RULES), ['truncation-notice']);
  assert.deepEqual(ruleIds('fix: cut long logs\n\nA cut log ends in `[truncated]`.', DEFAULT_RULES), []);
});

test('chat-tracking-link runs on commit messages', () => {
  assert.deepEqual(ruleIds('docs: see https://nodejs.org/api/fs.html?utm_source=chatgpt.com', DEFAULT_RULES), ['chat-tracking-link']);
  assert.deepEqual(ruleIds('docs: see https://example.org/fs?utm_source=newsletter', DEFAULT_RULES), []);
});

test('code rules do not run on commit messages', () => {
  assert.deepEqual(ruleIds('fix: remove debugger; and console.log("debug", x)', DEFAULT_RULES), []);
});

test('pull request text findings carry their heading and skip fences and comments (#390)', () => {
  const findings = checkPullRequestText(
    'a game-changer\n```\na game-changer\n```\n<!-- a game-changer -->',
    DEFAULT_RULES,
    'pull request description',
  );
  assert.deepEqual(findings, [
    { rule: 'buzzword', weight: 1, message: 'Marketing words where plain words would do.', heading: 'pull request description', line: 1, excerpt: 'a game-changer' },
  ]);
});


test('pull request fences close only on a valid matching delimiter', () => {
  for (const text of [
    ['````markdown', '```', 'a game-changer', '````', 'a game-changer'],
    ['```', '``` not a closer', 'a game-changer', '```', 'a game-changer'],
    ['~~~', '<!-- sample', '~~~', 'a game-changer', '<!-- hidden a game-changer -->'],
  ]) {
    const findings = checkPullRequestText(text.join('\n'), DEFAULT_RULES, 'pull request description');
    assert.deepEqual(findings.map(f => f.rule), ['buzzword']);
  }
});

test('commit messages skip closed code fences but keep unclosed fences and trailers (#749)', () => {
  const message = [
    'docs: show the new error text',
    '',
    'The model answer was:',
    '',
    '```',
    'I hope this helps!',
    '```',
    '',
    'Co-Authored-By: Claude <noreply@anthropic.com>',
  ].join('\n');
  assert.deepEqual(ruleIds(message, ALL_RULES), ['ai-attribution']);
  assert.deepEqual(ruleIds('docs: show text\n\nI hope this helps!', DEFAULT_RULES), ['chat-reply-commit']);
  assert.deepEqual(ruleIds('docs: show text\n\n```\nI hope this helps!', DEFAULT_RULES), ['chat-reply-commit']);
  assert.deepEqual(ruleIds('docs: show text\n\n~~~text\na game-changer\n~~~\n\nsupercharge retries', DEFAULT_RULES), ['buzzword']);
  // The fence in the quote does not pair with the author's own fence below it.
  assert.deepEqual(ruleIds('docs: show text\n\n> ```\n> log\n\nI hope this helps!\n\n```\nlog\n```', DEFAULT_RULES), ['chat-reply-commit']);
});

test('pull request text skips closed details blocks only when asked (#686)', () => {
  const body = [
    '<details>',
    '<summary>Release Notes</summary>',
    '<details>',
    '<summary>v2.0</summary>',
    'A game-changer release.',
    '</details>',
    'Another supercharge note.',
    '</details>',
  ].join('\n');
  assert.equal(checkPullRequestText(body, DEFAULT_RULES, 'pull request description').length, 2);
  assert.deepEqual(
    checkPullRequestText(body, DEFAULT_RULES, 'pull request description', null, [], { skipClosedDetails: true }),
    [],
  );

  const openDetails = '<details open>\n<summary>Notes</summary>\nA game-changer.\n</details>';
  assert.equal(
    checkPullRequestText(openDetails, DEFAULT_RULES, 'pull request description', null, [], { skipClosedDetails: true }).length,
    1,
  );
  // GitHub cuts a long description, so the last block may have no end tag.
  const cutOff = 'This supercharge stays.\n<details>\n<details>\nA game-changer.\n</details>\nA game-changer.';
  assert.equal(
    checkPullRequestText(cutOff, DEFAULT_RULES, 'pull request description', null, [], { skipClosedDetails: true }).length,
    1,
  );
  assert.equal(checkPullRequestText(cutOff, DEFAULT_RULES, 'pull request description').length, 3);
  const outside = '<details>\nA game-changer.\n</details>\nThis supercharge stays.';
  assert.equal(
    checkPullRequestText(outside, DEFAULT_RULES, 'pull request description', null, [], { skipClosedDetails: true }).length,
    1,
  );
});

test('tool addresses and explicit assistance trailers', () => {
  for (const text of ['Co-authored-by: aider (gpt-4o) <aider@aider.chat>', 'Co-authored-by: Amp <amp@ampcode.com>',
    'Co-Authored-By: Warp <agent@warp.dev>', 'Co-Authored-By: Oz <oz-agent@warp.dev>',
    'Co-authored-by: google-labs-jules[bot]', 'Assisted-by: Claude:claude-opus-4']) {
    assert.deepEqual(ruleIds(text, ALL_RULES), ['ai-attribution']);
    assert.deepEqual(ruleIds(text, DEFAULT_RULES), []);
  }
  for (const text of ['Assisted-by: Claude Martin <claude@example.org>', 'Co-authored-by: Amp <amp@example.org>']) {
    assert.deepEqual(ruleIds(text, ALL_RULES), []);
  }
});

test('suggested commit introductions and ordinary prose', () => {
  for (const text of ["Here's a concise commit message:", 'Here is a suggested commit message:', "Here's your commit message:", "Based on the changes, here's a commit message:"]) {
    assert.deepEqual(ruleIds(text, DEFAULT_RULES), ['chat-reply-commit']);
  }
  for (const text of ['Here is a commit message linter.', 'Let me explain', "> Here's your commit message:", "Revert \"Here's your commit message\""]) {
    assert.deepEqual(ruleIds(text, DEFAULT_RULES), []);
  }
});

test('pull request introductions in commits and descriptions', () => {
  for (const text of ["Here's a pull request description:", 'Here is the PR title and description:', "Sure, here's the PR description:"]) {
    assert.deepEqual(ruleIds(text, DEFAULT_RULES), ['chat-reply-commit']);
    assert.equal(checkPullRequestText(text, DEFAULT_RULES, 'description').length, 1);
  }
  for (const text of ['Here is the PR that added this.', 'Here is the description of the bug:', "> Here's a pull request description:"]) {
    assert.deepEqual(ruleIds(text, DEFAULT_RULES), []);
  }
});

test('buzzword ignores package names, repo names and URLs in commits and PR descriptions (#870)', () => {
  assert.deepEqual(
    ruleIds('chore(deps): bump @supercharge/promise-pool to 3.0.0\n\nSee https://github.com/supercharge/redis-github-action.', DEFAULT_RULES),
    [],
  );
  assert.deepEqual(
    ruleIds('feat: supercharge @supercharge/promise-pool usage', DEFAULT_RULES),
    ['buzzword'],
  );
  assert.deepEqual(
    checkPullRequestText(
      'Bumps [@supercharge/promise-pool](https://github.com/supercharge/promise-pool) and supercharge/redis-github-action from 1.0 to 2.0.',
      DEFAULT_RULES,
      'pull request description',
      null,
      [],
      { skipClosedDetails: true },
    ),
    [],
  );
  assert.equal(
    checkPullRequestText(
      'Bumps @supercharge/promise-pool to supercharge the queue.',
      DEFAULT_RULES,
      'pull request description',
      null,
      [],
      { skipClosedDetails: true },
    ).length,
    1,
  );
});

test('Assisted-by names a tool with a model, and a person stays quiet (#979)', () => {
  for (const text of ['Assisted-by: Claude:claude-opus-4 coccinelle sparse', 'Assisted-by: Claude (claude-opus-4)', 'Assisted-by: Claude Code <noreply@anthropic.com>']) {
    assert.deepEqual(ruleIds(text, ALL_RULES), ['ai-attribution'], text);
  }
  assert.deepEqual(ruleIds('Assisted-by: Claude (reviewer) <claude@example.org>', ALL_RULES), []);
});

test('a very long line in a pull request is read quickly by buzzword (#870)', () => {
  const text = `We supercharge ${'a'.repeat(60000)} and ${'a.'.repeat(30000)}`;
  const start = performance.now();
  assert.equal(checkPullRequestText(text, new Set(['buzzword']), 'pull request description').length, 1);
  assert.ok(performance.now() - start < 1000);
});

const blanks = (text) => checkPullRequestText(text, DEFAULT_RULES, 'pull request description')
  .filter((finding) => finding.rule === 'placeholder-value');

const TEMPLATE_BLANKS = [
  'Fixes #(issue)',
  'Fixes # (issue)',
  'Fixes #(issue number)',
  '[Describe your changes here]',
  'Tested by [Your Name]',
  'See github.com/yourusername/cart',
];

test('pull request titles and descriptions flag unfilled template blanks (#966)', () => {
  for (const heading of ['pull request title', 'pull request description']) {
    for (const text of TEMPLATE_BLANKS) {
      assert.deepEqual(checkPullRequestText(text, DEFAULT_RULES, heading), [
        { rule: 'placeholder-value', weight: 3, message: 'Template blank left in the pull request.', heading, line: 1, excerpt: text },
      ], text);
    }
  }
  assert.equal(blanks(TEMPLATE_BLANKS.join('\n')).length, TEMPLATE_BLANKS.length);
  // A code span elsewhere on the line does not hide the blank.
  assert.equal(blanks('Run `npm test`, then ask [Your Name] about `cart`').length, 1);
});

test('pull request template blanks stay quiet where they are not left behind (#966)', () => {
  for (const blank of TEMPLATE_BLANKS) {
    for (const text of [
      `<!-- ${blank} -->`,
      `<!--\n${blank}\n-->`,
      '```\n' + blank + '\n```',
      `> ${blank}`,
      `<blockquote>\n${blank}\n</blockquote>`,
      '`' + blank + '`',
      '``a ` ' + blank + '``',
    ]) {
      assert.deepEqual(blanks(text), [], text);
    }
  }
  for (const text of [
    'Fixes #123',
    '[x] Tests added',
    'Replace #(issue) with the issue number',
    '[Your Name] should be replaced with the author',
    'Port the C#(issue) sample',
    '## (issue) tracker notes',
  ]) {
    assert.deepEqual(blanks(text), [], text);
  }
});

test('pull request template blanks follow the rule settings and do not reach commits (#966)', () => {
  assert.deepEqual(checkPullRequestText('Fixes #(issue)', new Set(['buzzword']), 'pull request description'), []);
  for (const text of TEMPLATE_BLANKS) {
    assert.deepEqual(ruleIds(text, ALL_RULES), [], text);
  }
});
