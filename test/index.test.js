import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as api from '@tisankan/slop-check';
import { commitFile, git, makeDirtyBranch, makeRepo, makeTempDir } from './helpers.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = join(ROOT, 'bin', 'slop-check.js');
const { check, SlopCheckError } = api;

const DIFF = 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -0,0 +1 @@\n+debugger;\n';

test('only check and SlopCheckError are exported (#387)', async () => {
  assert.deepEqual(Object.keys(api).sort(), ['SlopCheckError', 'check']);
  await assert.rejects(import('@tisankan/slop-check/src/run.js'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  for (const file of ['package.json', 'schema/slopcheckrc.schema.json']) {
    assert.ok(import.meta.resolve(`@tisankan/slop-check/${file}`).endsWith(file));
  }
});

test('the declaration lists exactly the options check() accepts (#972)', () => {
  const types = readFileSync(join(ROOT, 'src/index.d.ts'), 'utf8');
  const options = /export type CheckOptions = ([\s\S]+?)\r?\n\);/.exec(types);
  assert.ok(options, 'missing CheckOptions declaration');
  const names = new Set(Array.from(options[1].matchAll(/\b(\w+)\??:/g), (match) => match[1]));

  // Ask the validator for its list so a new option cannot slip past the types.
  assert.throws(() => check({ unknown: true }), (error) => {
    const list = / Use (.+)\.$/.exec(error.message);
    assert.ok(list, error.message);
    assert.deepEqual([...names].sort(), list[1].split(', ').sort());
    return true;
  });
});

test('the declaration names every field check() returns (#972)', (t) => {
  const types = readFileSync(join(ROOT, 'src/index.d.ts'), 'utf8');
  const fields = /export interface CheckResult \{([\s\S]+?)\n\}/.exec(types)[1];
  for (const name of Object.keys(check({ cwd: makeDirtyBranch(t) }))) {
    assert.match(fields, new RegExp(`\\b${name}\\??:`), name);
  }
});

test('check() returns the fields of --json in each mode (#387)', (t) => {
  const dir = makeDirtyBranch(t);
  writeFileSync(join(dir, 'c.js'), 'debugger;\n');
  git(dir, 'add', 'c.js');
  const modes = [
    [{}, []],
    [{ base: 'main', paths: ['b.js'] }, ['main', '--path', 'b.js']],
    [{ base: 'main..HEAD' }, ['main..HEAD']],
    [{ mode: 'staged' }, ['--staged']],
    [{ mode: 'all' }, ['--all']],
  ];
  for (const [options, flags] of modes) {
    const { warnings, ...fields } = check({ cwd: dir, ...options });
    const cli = spawnSync(process.execPath, [BIN, ...flags, '--json'], { cwd: dir, encoding: 'utf8' });
    assert.deepEqual(fields, JSON.parse(cli.stdout), flags.join(' '));
    assert.deepEqual(warnings, []);
    assert.ok(fields.findings.length > 0);
  }
  assert.deepEqual(check({ cwd: dir, mode: 'stdin', diffText: DIFF }).findings.map((f) => f.rule), ['debug-leftover']);
  assert.equal(check({ cwd: makeTempDir(t, 'slop-check-api-'), mode: 'stdin', diffText: DIFF }).score > 0, true);
});

test('branch reports distinguish a missing base from a clean branch (#1202)', (t) => {
  const cwd = makeRepo(t);
  const onMain = check({ cwd });
  assert.equal(onMain.base, null);
  assert.equal(onMain.baseMissing, false);

  git(cwd, 'branch', '-m', 'trunk');
  commitFile(cwd, 'a.js', 'debugger;\n');
  const result = check({ cwd, maxScore: 0 });
  assert.equal(result.baseMissing, true);
  assert.equal(result.passed, true);
  assert.equal(result.files, 0);
  const cli = spawnSync(process.execPath, [BIN, '--json', '--max-score', '0'], { cwd, encoding: 'utf8' });
  assert.equal(cli.status, 0);
  assert.equal(JSON.parse(cli.stdout).baseMissing, true);
  assert.equal(Object.hasOwn(check({ cwd, mode: 'all' }), 'baseMissing'), false);
});

test('check() rejects an empty path without changing an empty list or a folder (#937)', (t) => {
  const cwd = makeRepo(t);
  mkdirSync(join(cwd, 'app'));
  commitFile(cwd, 'app/main.js', 'debugger;\n');
  const options = { cwd, mode: 'all' };
  for (const paths of [[''], ['app', '']]) {
    assert.throws(() => check({ ...options, paths }), (error) =>
      error instanceof SlopCheckError && /each path needs a file or folder/.test(error.message));
  }
  const all = check(options);
  assert.equal(all.files, 2);
  assert.deepEqual(check({ ...options, paths: [] }), all);
  const app = check({ ...options, paths: ['app'] });
  assert.equal(app.files, 1);
  assert.deepEqual(app.findings, all.findings);
});

test('check() matches paths through a symlink even when a diff names a missing folder (#1122)', (t) => {
  const cwd = makeRepo(t);
  const link = join(makeTempDir(t, 'slop-check-link-'), 'checkout');
  symlinkSync(cwd, link, process.platform === 'win32' ? 'junction' : 'dir');
  for (const [scope, source] of [[link, cwd], [cwd, link]]) {
    const file = join(source, 'gone', 'src', 'a.js');
    const diffText = `--- /dev/null\n+++ ${file}\n@@ -0,0 +1 @@\n+debugger;\n`;
    const result = check({ cwd, mode: 'stdin', diffText, paths: [join(scope, 'gone', 'src')] });
    assert.deepEqual(result.findings.map((f) => f.file), [file]);
  }
});

test('check() reads the limits and the warnings of the config (#387)', (t) => {
  const dir = makeRepo(t);
  commitFile(dir, 'a.js', 'debugger;\n');
  assert.equal(check({ cwd: dir, mode: 'all' }).passed, true);
  writeFileSync(join(dir, '.slopcheckrc.json'), '{"failOn":"low","typo":1}');
  const result = check({ cwd: dir, mode: 'all' });
  assert.equal(result.passed, false);
  assert.equal(result.failOn, 'low');
  assert.match(result.warnings[0], /unknown key "typo"/);
  assert.deepEqual(check({ cwd: dir, mode: 'all', paths: ['none'] }).warnings.slice(1), ['paths selected no files to check']);
});

test('check() warns on an empty reversed range without warning on valid ranges or main (#980)', (t) => {
  const dir = makeRepo(t);
  git(dir, 'checkout', '-q', '-b', 'feat');
  commitFile(dir, 'feat.js', 'debugger;\n');
  git(dir, 'checkout', '-q', 'main');

  assert.deepEqual(check({ cwd: dir, base: 'feat..main' }).warnings, [
    '"main" holds no commits that "feat" lacks. Is the range in the right order?',
  ]);
  assert.deepEqual(check({ cwd: dir, base: 'main..feat' }).warnings, []);
  assert.deepEqual(check({ cwd: dir }).warnings, []);
});

// Each option changes the result here: the config turns a rule off, skips a folder and sets limits.
function makeConfiguredRepo(t) {
  const dir = makeRepo(t);
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, 'old'));
  writeFileSync(join(dir, '.slopcheckrc.json'), JSON.stringify({ rules: { 'debug-leftover': 'off' }, ignore: ['skipped/**'], maxScore: 100, maxFindings: 9 }));
  writeFileSync(join(dir, 'ci.json'), JSON.stringify({ rules: { 'empty-catch': 'off' }, failOn: 'high' }));
  writeFileSync(join(dir, 'warn.json'), JSON.stringify({ rules: { 'empty-catch': 'warn', 'debug-leftover': 'off' }, ignore: ['skipped/**'], maxWarnings: 5 }));
  writeFileSync(join(dir, 'src', 'a.js'), 'try {\n  run();\n} catch (e) {}\ndebugger;\n');
  writeFileSync(join(dir, 'old', 'b.js'), 'try {\n  run();\n} catch (e) {}\n');
  mkdirSync(join(dir, 'skipped'));
  writeFileSync(join(dir, 'skipped', 'c.js'), 'try {\n  run();\n} catch (e) {}\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'add files');
  return dir;
}

test('check() takes the run options of the command line with the same result (#968)', (t) => {
  const dir = makeConfiguredRepo(t);
  const cases = [
    [{ ignore: ['old/**'] }, ['--ignore', 'old/**'], ['src/a.js empty-catch']],
    [{ rules: ['debug-leftover'] }, ['--rule', 'debug-leftover'], ['src/a.js debug-leftover']],
    [{ skipRules: ['empty-catch'] }, ['--skip-rule', 'empty-catch'], []],
    [{ rules: ['debug-leftover', 'empty-catch', 'empty-catch'], skipRules: ['em-dash'], ignore: ['old/**'] },
      ['--rule', 'debug-leftover', '--rule', 'empty-catch', '--skip-rule', 'em-dash', '--ignore', 'old/**'],
      ['src/a.js debug-leftover', 'src/a.js empty-catch']],
    [{ config: 'ci.json' }, ['--config', 'ci.json'], ['src/a.js debug-leftover']],
    [{ maxScore: 0 }, ['--max-score', '0'], ['old/b.js empty-catch', 'src/a.js empty-catch']],
    [{ maxFindings: 1 }, ['--max-findings', '1'], ['old/b.js empty-catch', 'src/a.js empty-catch']],
    [{ config: 'warn.json', maxWarnings: 0 }, ['--config', 'warn.json', '--max-warnings', '0'], ['old/b.js empty-catch', 'src/a.js empty-catch']],
    [{ failOn: 'low' }, ['--fail-on', 'low'], ['old/b.js empty-catch', 'src/a.js empty-catch']],
    [{ config: 'ci.json', failOn: 'low', maxScore: 100 }, ['--config', 'ci.json', '--fail-on', 'low', '--max-score', '100'], ['src/a.js debug-leftover']],
  ];
  for (const [options, flags, expected] of cases) {
    const { warnings, ...fields } = check({ cwd: dir, mode: 'all', ...options });
    const cli = spawnSync(process.execPath, [BIN, '--all', '--json', ...flags], { cwd: dir, encoding: 'utf8' });
    assert.deepEqual(fields, JSON.parse(cli.stdout), flags.join(' '));
    assert.equal(fields.passed, cli.status === 0, flags.join(' '));
    assert.deepEqual(fields.findings.map((f) => `${f.file} ${f.rule}`).sort(), expected, flags.join(' '));
    assert.deepEqual(warnings, []);
  }
});

test('the limits given to check() win over the config, and 0 is a limit (#968)', (t) => {
  const dir = makeConfiguredRepo(t);
  const limits = (options) => {
    const { maxScore, maxFindings, failOn, passed } = check({ cwd: dir, mode: 'all', ...options });
    return [maxScore, maxFindings, failOn, passed];
  };
  assert.deepEqual(limits({}), [100, 9, null, true]);
  assert.deepEqual(limits({ maxScore: 0 }), [0, 9, null, false]);
  assert.deepEqual(limits({ maxFindings: 0 }), [100, 0, null, false]);
  assert.deepEqual(limits({ failOn: 'low' }), [100, 9, 'low', false]);
  assert.deepEqual(limits({ maxScore: undefined, maxFindings: undefined, failOn: undefined, config: undefined }), [100, 9, null, true]);
});

test('an empty list filters nothing (#968)', (t) => {
  const dir = makeConfiguredRepo(t);
  const plain = check({ cwd: dir, mode: 'all' });
  assert.equal(plain.findings.length, 2);
  assert.deepEqual(check({ cwd: dir, mode: 'all', ignore: [], rules: [], skipRules: [] }), plain);
});

test('check() reads config from cwd, also for a diff outside a repository (#968)', (t) => {
  const dir = makeConfiguredRepo(t);
  assert.deepEqual(check({ cwd: join(dir, 'src'), mode: 'all', config: '../ci.json' }).findings.map((f) => f.rule), ['debug-leftover']);
  assert.throws(() => check({ cwd: join(dir, 'src'), mode: 'all', config: 'ci.json' }), /could not read ci\.json/);

  const plain = makeTempDir(t, 'slop-check-api-');
  writeFileSync(join(plain, 'ci.json'), '{"rules":{"debug-leftover":"off"}}');
  assert.equal(check({ cwd: plain, mode: 'stdin', diffText: DIFF }).findings.length, 1);
  assert.equal(check({ cwd: plain, mode: 'stdin', diffText: DIFF, config: 'ci.json' }).findings.length, 0);
});

test('skipping files or rules in check() does not make the baseline look stale (#968)', (t) => {
  const dir = makeConfiguredRepo(t);
  execFileSync(process.execPath, [BIN, '--all', '--update-baseline', 'base.json'], { cwd: dir });
  writeFileSync(join(dir, '.slopcheckrc.json'), '{"rules":{"debug-leftover":"off"},"baseline":"base.json"}');
  const all = check({ cwd: dir, mode: 'all' });
  assert.equal(all.staleBaseline, 0);
  assert.equal(all.baselined, 2);
  assert.equal(check({ cwd: dir, mode: 'all', ignore: [], rules: [], skipRules: [] }).staleBaseline, 0);
  for (const options of [{ ignore: ['old/**'] }, { rules: ['debug-leftover'] }, { skipRules: ['empty-catch'] }]) {
    const { staleBaseline } = check({ cwd: dir, mode: 'all', ...options });
    assert.equal(staleBaseline, undefined, JSON.stringify(options));
  }
});

test('check() rejects a wrong run option with its own name in the message (#968)', (t) => {
  const dir = makeConfiguredRepo(t);
  const wrong = [
    [{ rules: ['nope'] }, /^unknown rule "nope"\. Valid rules: .*empty-catch/],
    [{ skipRules: ['nope'] }, /^unknown rule "nope"/],
    [{ rules: ['empty-catch'], skipRules: ['empty-catch'] }, /^rule "empty-catch" is in both rules and skipRules$/],
    [{ config: 'missing.json' }, /^could not read missing\.json/],
    [{ config: '' }, /^config needs a config file$/],
    [{ config: {} }, /^config must be a string$/],
    [{ failOn: 'critical' }, /^failOn must be high, medium or low$/],
    [{ failOn: 'constructor' }, /^failOn must be/],
    [{ failOn: null }, /^failOn must be/],
    ...['ignore', 'rules', 'skipRules'].flatMap((name) => ['empty-catch', [1], null]
      .map((value) => [{ [name]: value }, new RegExp(`^${name} must be a list of strings$`)])),
    ...[-1, 101, 1.5, NaN, '10', null].map((maxScore) => [{ maxScore }, /^maxScore must be a whole number from 0 to 100$/]),
    ...[-1, 1.5, '10', null].map((maxWarnings) => [{ maxWarnings }, /^maxWarnings must be a whole number, 0 or more$/]),
    ...[-1, 1.5, Infinity, '10', null].map((maxFindings) => [{ maxFindings }, /^maxFindings must be a whole number, 0 or more$/]),
  ];
  for (const [options, message] of wrong) {
    assert.throws(() => check({ cwd: dir, mode: 'all', ...options }), (error) => {
      assert.ok(error instanceof SlopCheckError, error.stack);
      assert.match(error.message, message);
      return true;
    });
  }
});

test('check() throws SlopCheckError for a broken config, a wrong option and a Git error (#387)', (t) => {
  const dir = makeRepo(t);
  const wrong = [
    [{ mode: 'every' }, /unknown mode "every"/],
    [{ ref: 'main' }, /unknown option "ref"/],
    [{ base: 'nope' }, /unknown base "nope"/],
    [{ mode: 'staged', base: 'main' }, /base only works/],
    [{ base: 1 }, /base must be a string/],
    [{ base: '' }, /base is empty/],
    [{ cwd: 5 }, /cwd must be a string/],
    [{ paths: 'src' }, /paths must be a list/],
    [{ mode: 'stdin' }, /needs diffText/],
    [{ mode: 'all', diffText: DIFF }, /no other mode takes it/],
    [{ mode: 'stdin', diffText: 'not a diff' }, /not a unified diff/],
  ];
  for (const [options, message] of wrong) {
    assert.throws(() => check({ cwd: dir, ...options }), (error) => error instanceof SlopCheckError && message.test(error.message));
  }
  assert.throws(() => check(null), SlopCheckError);
  assert.throws(() => check({ cwd: makeTempDir(t, 'slop-check-api-') }), SlopCheckError);
  writeFileSync(join(dir, '.slopcheckrc.json'), '{');
  assert.throws(() => check({ cwd: dir, mode: 'all' }), (error) => error instanceof SlopCheckError && /could not read \.slopcheckrc\.json/.test(error.message));
});

test('check() names cwd when it does not exist or is a file (#930)', (t) => {
  const dir = makeTempDir(t, 'slop-check-cwd-');
  const missing = join(dir, 'no-such-folder');
  const file = join(dir, 'a.js');
  writeFileSync(file, 'const x = 1;\n');
  for (const bad of [missing, file]) {
    assert.throws(
      () => check({ cwd: bad }),
      (error) => error instanceof SlopCheckError && error.message === `cwd "${bad}" is not a folder`,
    );
    assert.throws(
      () => check({ cwd: bad, mode: 'stdin', diffText: DIFF }),
      (error) => error instanceof SlopCheckError && error.message === `cwd "${bad}" is not a folder`,
    );
  }
  assert.throws(
    () => check({ cwd: dir }),
    (error) => error instanceof SlopCheckError && error.message === 'not inside a git repository',
  );
  assert.ok(check({ cwd: dir, mode: 'stdin', diffText: DIFF }).score > 0);
});

test('check() throws SlopCheckError for a file it cannot read (#387)', { skip: process.platform === 'win32' || process.getuid() === 0 }, (t) => {
  const dir = makeRepo(t);
  commitFile(dir, 'a.js', 'run();\n');
  chmodSync(join(dir, 'a.js'), 0o000);
  assert.throws(() => check({ cwd: dir, mode: 'all' }), (error) => error instanceof SlopCheckError && error.cause.code === 'EACCES');
});

test('the packed package holds every file the API and the command import (#387)', (t) => {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const dir = makeTempDir(t, 'slop-check-api-');
  const output = execFileSync(npm, ['pack', '--json', '--pack-destination', dir], {
    cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32',
  });
  // npm 12 prints an object with the package name as its key, older versions print a list.
  const packed = new Set(Object.values(JSON.parse(output))[0].files.map((file) => file.path));
  const seen = new Set();
  const visit = (path) => {
    if (seen.has(path)) return;
    seen.add(path);
    assert.ok(packed.has(path), `${path} is not in the package`);
    const folder = new URL(`../${path}`, import.meta.url);
    for (const [, name] of readFileSync(folder, 'utf8').matchAll(/^import .* from '(\.[^']+)';$/gm)) {
      visit(fileURLToPath(new URL(name, folder)).slice(ROOT.length).replaceAll('\\', '/'));
    }
  };
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.types, './src/index.d.ts');
  assert.equal(pkg.exports['.'].types, pkg.types);
  assert.ok(packed.has('src/index.d.ts'));
  visit('src/index.js');
  visit('bin/slop-check.js');
  assert.ok(seen.size > 10);
});
