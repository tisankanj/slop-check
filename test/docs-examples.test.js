import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ruleSection } from '../src/rule-docs.js';
import { RULES } from '../src/rules.js';
import { makeRepo } from './helpers.js';

const BIN = fileURLToPath(new URL('../bin/slop-check.js', import.meta.url));

// A rule listed here may have a section without a Bad and a Good example. Say why.
// `removed-test` reads removed lines in a diff, which this test does not apply.
const WITHOUT_EXAMPLES = new Set(['removed-test']);

const COMMIT_MESSAGE = 'commit message';
const FILE_BY_LANGUAGE = {
  js: 'a.js', ts: 'a.ts', python: 'a.py', go: 'a.go', ruby: 'a.rb', rust: 'a.rs', kotlin: 'a.kt', csharp: 'a.cs',
  yaml: 'a.yml', md: 'README.md', markdown: 'README.md',
};
// Rules that need another kind of file than the language of the block says.
const FILE_BY_RULE = {
  'focused-test': 'a.test.js',
  'placeholder-test': 'a.test.js',
  'edit-marker': 'a.js',
  'truncation-notice': 'a.js',
  'em-dash': 'a.js',
  'chat-citation': 'README.md',
  buzzword: COMMIT_MESSAGE,
  'ai-attribution': COMMIT_MESSAGE,
};

// "// Bad", "# Good (a.py)" and "<!-- Bad (README.md, when ...) -->" stand on their own line.
const COMMENT_LABEL = /^(?:\/\/|#|<!--) (?<kind>Bad|Good)(?: \((?<file>[\w./-]+)[^)]*\))?(?: -->)?$/;
// "Bad:  code" and "Bad (a.ts):" are used in text blocks.
const TEXT_LABEL = /^(?<kind>Bad|Good)(?: \((?<file>[\w./-]+)\))?:\s*(?<code>.*)$/;

function codeBlocks(section) {
  const blocks = [];
  let open = null;
  let above = '';
  for (const line of section.split('\n')) {
    const fence = line.match(/^(`{3,}|~{3,})(.*)$/);
    if (open && fence && fence[1].startsWith(open.fence) && fence[2] === '') {
      blocks.push(open);
      open = null;
    } else if (open) {
      open.lines.push(line);
    } else if (fence) {
      open = { fence: fence[1], language: fence[2], above, lines: [] };
    } else if (line !== '') {
      above = line;
    }
  }
  assert.equal(open, null, 'a code block is not closed');
  return blocks;
}

function readExamples(id) {
  const examples = [];
  for (const { language, above, lines } of codeBlocks(ruleSection(id))) {
    const start = (kind, file) => {
      examples.push({ kind, lines: [], file: file ?? FILE_BY_RULE[id] ?? FILE_BY_LANGUAGE[language] });
    };
    const before = examples.length;
    if (above === 'Bad' || above === 'Good') {
      start(above, COMMIT_MESSAGE);
    }
    for (const line of lines) {
      const label = line.match(COMMENT_LABEL) ?? (language === 'text' ? line.match(TEXT_LABEL) : null);
      if (label) {
        start(label.groups.kind, label.groups.file);
        if (label.groups.code) examples.at(-1).lines.push(label.groups.code);
      } else {
        assert.ok(examples.length > before, `docs/rules.md: a block of ${id} has no Bad or Good label above "${line}"`);
        examples.at(-1).lines.push(line);
      }
    }
  }
  return examples.map(({ kind, file, lines }) => ({ kind, file, code: `${lines.join('\n').trim().replaceAll('<U+2014>', '\u2014')}\n` }));
}

// Writes each example to its own file and returns the ones with a finding.
function findReported(repo, rule, examples) {
  const runCli = (...args) => {
    const result = spawnSync(process.execPath, [BIN, '--rule', rule.id, '--json', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(result.stderr, '');
    return JSON.parse(result.stdout).findings;
  };
  const reported = new Set();
  const byPath = new Map();
  for (const [i, example] of examples.entries()) {
    const isCommit = example.file === COMMIT_MESSAGE;
    assert.ok(example.file, `docs/rules.md: ${rule.id} has an example in a language this test does not know`);
    const path = `${rule.id}/${i}/${isCommit ? 'message.txt' : example.file}`;
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), example.code);
    if (isCommit) {
      if (runCli('--commit-msg', path).length > 0) reported.add(example);
    } else {
      byPath.set(path, example);
    }
  }
  if (byPath.size > 0) {
    for (const { file } of runCli('--path', rule.id)) reported.add(byPath.get(file));
  }
  return reported;
}

test('every Bad example in docs/rules.md is reported and every Good one is not (#923)', async (t) => {
  const repo = makeRepo(t);
  // `missing-npm-script` compares its examples with the scripts of this file.
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { migrate: 'node migrate.js' } }));

  for (const rule of RULES) {
    await t.test(rule.id, () => {
      if (WITHOUT_EXAMPLES.has(rule.id)) {
        return;
      }
      const examples = readExamples(rule.id);
      if (!WITHOUT_EXAMPLES.has(rule.id)) {
        for (const kind of ['Bad', 'Good']) {
          assert.ok(examples.some((example) => example.kind === kind), `docs/rules.md: ${rule.id} has no ${kind} example`);
        }
      }
      const reported = findReported(repo, rule, examples);
      for (const example of examples) {
        const isReported = reported.has(example);
        assert.equal(isReported, example.kind === 'Bad', `docs/rules.md: this ${example.kind} example of ${rule.id} is ${isReported ? '' : 'not '}reported:\n${example.code}`);
      }
    });
  }
});
