#!/usr/bin/env node
import { constants, lstatSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { allRules, CONFIG_FILE, enabledRules, filterRules, findingSettings, loadConfig, loadConfigIfInRepo, loadNamedConfig, ruleHint, suggestKey, warnIgnoredSubfolderConfigs, warnRules } from '../src/config.js';
import { commitExists, findRepoRoot, parseRange, SlopCheckError } from '../src/git.js';
import { checkLimits, parseFailOn, requireMaxCount, requireMaxScore } from '../src/limits.js';
import { describeFile } from '../src/print-config.js';
import { findingsAre, formatAnnotations, formatGitlab, formatJson, formatJunit, formatMarkdown, formatSarif, formatText, formatUnusedIgnores, skippedNotes, warningsAre } from '../src/report.js';
import { ruleSection } from '../src/rule-docs.js';
import { RULES } from '../src/rules.js';
import { emptyRangeMessage, repoPathOf, runCheck } from '../src/run.js';
import { badgeMarkdown } from '../src/score.js';

const HELP = `Usage: slop-check [base] [options]

Checks the lines your branch added for leftovers of unreviewed AI output.

  slop-check               check the current branch against main
  slop-check <base>        check the current branch against <base>
  slop-check <A>..<B>      check commits from merge base of <A> and <B> up to <B>

Options:
  --staged                 check staged changes only
  --pre-push               check the refs supplied by the pre-commit pre-push hook
  --ignore-whitespace      ignore whitespace-only edits in git diffs
  --commit-msg <file>      check a commit message file (for a commit-msg hook)
  --all                    check every tracked file
  --baseline <file>        hide known findings with --all or --stdin-filename
  --update-baseline <file> with --all, save the current findings as a baseline
  --prune-baseline <file>  with --all, drop fixed entries without adding new findings
  --report-unused-ignores  with --all, list slop-check-ignore markers that hide nothing
  --fail-on-unused-ignores with --all, list unused markers and exit 1 when any are found
  --no-untracked           skip untracked files in branch mode
  --no-commits             skip commit messages in branch and range mode
  --stdin                  read a unified diff from standard input
  --stdin-filename <path>  check one unsaved file from standard input
  --quiet                  print nothing when there are no findings
  --show-source            print the flagged line under each finding, except a secret that a rule finds
  --stats                  summarize findings by rule and top 10 files (also with --json or --format markdown)
  --json                   print JSON instead of text
  --badge                  print a README badge for this score
  --format <name>          print a report in gitlab, github, sarif, markdown or junit format
  --output <file>          save the selected report and print text on stdout
  --max-score <n>          exit 1 if the score is above n
  --max-findings <n>       exit 1 if there are more than n findings
  --max-warnings <n>       exit 1 if there are more than n warnings
  --fail-on <level>        exit 1 if a finding is at or above high, medium or low
  --exit-zero              report failed limits but exit 0
  --hook claude            run as a Claude Code hook: over a limit, exit 2 with the report on stderr
  --config <file>          read this config file, not .slopcheckrc.json in the root
  --strict-config          exit 2 when the config has any warning
  --ignore <glob>          skip paths matching glob (repeatable)
  --path <path>            check only this file or folder, or a glob (repeatable)
  --rule <id>              run only this rule, ignoring config and overrides (repeatable)
  --skip-rule <id>         turn off this rule, ignoring config and overrides (repeatable)
  --list-rules             print every rule with its weight and status (supports --json)
  --print-config <path>    say whether a file is checked, or why not, and which rules are on for it
  --init                   create a starter .slopcheckrc.json in the repository root
  --explain <rule>         explain a rule with examples
  --no-color               disable colour (also set by NO_COLOR)
                           Non-empty FORCE_COLOR enables colour in pipes
                           unless --no-color or NO_COLOR disables it.
  -h, --help               show this help
  -v, --version            show the version
`;

const OPTIONS = {
  staged: { type: 'boolean' },
  'pre-push': { type: 'boolean' },
  'ignore-whitespace': { type: 'boolean' },
  'commit-msg': { type: 'boolean' },
  all: { type: 'boolean' },
  baseline: { type: 'string' },
  'update-baseline': { type: 'string' },
  'prune-baseline': { type: 'string' },
  'report-unused-ignores': { type: 'boolean' },
  'fail-on-unused-ignores': { type: 'boolean' },
  'no-untracked': { type: 'boolean' },
  'no-commits': { type: 'boolean' },
  stdin: { type: 'boolean' },
  'stdin-filename': { type: 'string' },
  quiet: { type: 'boolean' },
  'show-source': { type: 'boolean' },
  stats: { type: 'boolean' },
  json: { type: 'boolean' },
  badge: { type: 'boolean' },
  format: { type: 'string' },
  output: { type: 'string' },
  'max-score': { type: 'string' },
  'max-findings': { type: 'string' },
  'max-warnings': { type: 'string' },
  'fail-on': { type: 'string' },
  'exit-zero': { type: 'boolean' },
  hook: { type: 'string' },
  config: { type: 'string' },
  'strict-config': { type: 'boolean' },
  ignore: { type: 'string', multiple: true },
  path: { type: 'string', multiple: true },
  rule: { type: 'string', multiple: true },
  'skip-rule': { type: 'string', multiple: true },
  'print-config': { type: 'string' },
  init: { type: 'boolean' },
  'list-rules': { type: 'boolean' },
  explain: { type: 'string' },
  'no-color': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
};

function weightName(weight) {
  if (weight >= 5) {
    return 'high';
  }
  return weight >= 3 ? 'medium' : 'low';
}

function readVersion() {
  const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  return packageJson.version;
}

function initConfig() {
  const file = join(findRepoRoot(process.cwd()), CONFIG_FILE);
  const config = {
    $schema: `https://raw.githubusercontent.com/tisankanj/slop-check/v${readVersion()}/schema/slopcheckrc.schema.json`,
    rules: {},
    ignore: [],
    failOn: 'high',
  };
  try {
    writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw new SlopCheckError(`${file} already exists`);
    }
    throw new SlopCheckError(`could not write ${file}: ${error.message}`);
  }
  return `created ${file}\n`;
}

function printConfigProblems(config) {
  for (const warning of config.warnings) {
    process.stderr.write(`slop-check: warning: ${warning}\n`);
  }
  for (const error of config.errors) {
    process.stderr.write(`slop-check: error: ${error}\n`);
  }
}

// With --strict-config a warning ends the run with exit 2. Without this line the log shows only
// a warning and then a failed step.
function stoppedByStrictConfig(config, nothing) {
  const count = config.warnings.length;
  process.stderr.write(`slop-check: --strict-config: ${count} config ${count === 1 ? 'warning' : 'warnings'}, nothing was ${nothing}\n`);
  return 2;
}

function listRules(json, config) {
  const enabled = enabledRules(config);
  const warned = warnRules(config);
  const settings = findingSettings(config);
  const rules = allRules(config).map((rule) => ({ ...rule, ...settings.get(rule.id) }));
  if (json) {
    const version = readVersion();
    const list = rules.map(({ id, weight, message, custom, help, url }) => ({
      id,
      weight,
      severity: weightName(weight),
      enabled: enabled.has(id),
      ...(warned.has(id) && { level: 'warn' }),
      ...(custom && { custom: true }),
      message,
      docs: custom ? url : `https://github.com/tisankanj/slop-check/blob/v${version}/docs/rules.md#${id}`,
      help,
    }));
    return `${JSON.stringify(list, null, 2)}\n`;
  }
  const width = rules.reduce((size, rule) => Math.max(size, rule.id.length + 1), 24);
  const rows = [];
  for (const rule of rules) {
    const status = warned.has(rule.id) ? 'warn' : (enabled.has(rule.id) ? 'on' : 'off');
    rows.push(`${rule.id.padEnd(width)}${weightName(rule.weight).padEnd(8)}${status.padEnd(5)}${rule.message}`);
  }
  return `${rows.join('\n')}\n`;
}

function explainRule(ruleId, config) {
  const rule = RULES.find((item) => item.id === ruleId);
  if (rule) {
    const section = ruleSection(rule.id);
    if (!section) {
      throw new SlopCheckError(`no documentation found for rule "${rule.id}"`);
    }
    return `${section}\n`;
  }
  const custom = config.customRules?.find((item) => item.id === ruleId);
  if (!custom) {
    const validIds = allRules(config).map((item) => item.id);
    throw new SlopCheckError(`unknown rule "${ruleId}".${ruleHint(ruleId, validIds)} Valid rules: ${validIds.join(', ')}`);
  }
  const definition = config.parts.findLast((part) => part.customRules?.some((item) => item.id === ruleId));
  return [
    `## ${custom.id}`,
    `weight: ${custom.weight}`,
    `message: ${custom.message}`,
    ...(custom.help ? [`help: ${custom.help}`] : []),
    ...(custom.url ? [`url: ${custom.url}`] : []),
    `pattern: ${JSON.stringify(custom.pattern)}`,
    `files: ${JSON.stringify(custom.files ?? null)}${custom.files ? '' : ' (all files)'}`,
    `in: ${custom.in ?? 'any text'}`,
    `ignoreCase: ${Boolean(custom.ignoreCase)}`,
    `config: ${definition.name}`,
  ].join('\n') + '\n';
}

// Only `--config` and `--ignore` change the answer, so any other flag is a mistake.
function printConfig(flags, positionals, namedConfig) {
  const other = Object.keys(flags).find((name) => !['print-config', 'config', 'ignore', 'no-color'].includes(name));
  if (other !== undefined || positionals.length > 0) {
    throw new SlopCheckError(`--print-config cannot be used with ${other === undefined ? 'a base' : `--${other}`}`);
  }
  if (flags['print-config'] === '') {
    throw new SlopCheckError('--print-config needs a file');
  }
  const root = findRepoRoot(process.cwd());
  const config = namedConfig || loadConfig(root);
  printConfigProblems(config);
  if (config.errors.length > 0) {
    return 2;
  }
  config.ignore = [...config.ignore, ...(flags.ignore || [])];
  process.stdout.write(describeFile(root, repoPathOf(flags['print-config'], root, process.cwd(), '--print-config'), config));
  return 0;
}

// Number('') is 0 and Number('0x1e') is 30, so only digits count.
function parseWholeNumber(value) {
  const text = value.trim();
  return /^\d+$/.test(text) ? Number(text) : NaN;
}

const VALUE_OPTIONS = new Set(['--max-score', '--max-findings', '--max-warnings', '--config', '--ignore', '--rule', '--skip-rule', '--fail-on', '--baseline', '--update-baseline', '--prune-baseline', '--output', '--stdin-filename', '--print-config', '--hook']);

// `--commit-msg` takes the file as a positional so pre-commit can run
// `slop-check --commit-msg <user-args...> <file>`, while still allowing
// `--commit-msg=<file>` on the command line.
function parseCliArgs(argv) {
  const args = [];
  let inlineCommitMsg = null;
  let commitMsgCount = 0;
  let afterDoubleDash = false;
  let expectsValue = false;
  for (const arg of argv) {
    if (afterDoubleDash) {
      args.push(arg);
      continue;
    }
    if (expectsValue) {
      expectsValue = false;
      args.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      args.push(arg);
      continue;
    }
    if (VALUE_OPTIONS.has(arg)) {
      expectsValue = true;
      args.push(arg);
      continue;
    }
    if (arg === '--commit-msg') {
      commitMsgCount += 1;
      args.push(arg);
      continue;
    }
    if (arg.startsWith('--commit-msg=')) {
      commitMsgCount += 1;
      const file = arg.slice('--commit-msg='.length);
      if (file === '') {
        throw new SlopCheckError('--commit-msg needs a commit message file');
      }
      inlineCommitMsg = file;
      args.push('--commit-msg');
      continue;
    }
    args.push(arg);
  }
  if (commitMsgCount > 1) {
    throw new SlopCheckError('use --commit-msg only once');
  }

  let parsed;
  try {
    parsed = parseArgs({ args, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    if (error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
      const match = /^Unknown option '--([^']+)'/.exec(error.message);
      if (match) {
        const name = match[1];
        const suggestion = suggestKey(name.replaceAll('_', '-'), Object.keys(OPTIONS));
        const hint = suggestion ? ` Did you mean --${suggestion}?` : '';
        throw new SlopCheckError(`Unknown option --${name}.${hint} Run slop-check --help.`);
      }
    }
    throw new SlopCheckError(`${error.message}. Run slop-check --help.`);
  }
  return { flags: parsed.values, positionals: parsed.positionals, inlineCommitMsg };
}

function selectedReport(result, flags, options) {
  if (flags.format === 'gitlab') return formatGitlab(result);
  if (flags.format === 'github') {
    const lines = formatAnnotations(result.findings, 'Run slop-check without --format to see the rest.');
    return lines.map((line) => `${line}\n`).join('');
  }
  if (flags.format === 'sarif') return formatSarif(result, { version: readVersion() });
  if (flags.format === 'markdown') return formatMarkdown(result, { ...options, version: readVersion() });
  if (flags.format === 'junit') return formatJunit(result);
  if (flags.json) return formatJson(result, options);
  if (flags.badge) return `${badgeMarkdown(result.score, result.color)}\n`;
  return formatText(result, { ...options, color: false });
}

function writeReport(file, report) {
  try {
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) {
      throw new SlopCheckError(`--output "${file}" must be a regular file`);
    }
    const flag = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW || 0);
    writeFileSync(file, report, { flag });
  } catch (error) {
    if (error instanceof SlopCheckError) throw error;
    throw new SlopCheckError(`cannot write --output "${file}". Check that the parent folder exists and is writable.`);
  }
}

// A turn that the agent started because this hook refused the last one. Refusing it too would keep
// the agent going over a finding it cannot fix.
function isRefusedTurn() {
  // A person typed the command, so there is no input to wait for.
  if (process.stdin.isTTY) return false;
  const text = readFileSync(0, 'utf8').trim();
  if (text === '') return false;
  try {
    return JSON.parse(text)?.stop_hook_active === true;
  } catch {
    throw new SlopCheckError('--hook claude needs the JSON of the hook on standard input');
  }
}

function withPathHint(message, positionals) {
  const cwd = process.cwd();
  const pathGiven = positionals.some((value) => {
    let info;
    try {
      info = statSync(resolve(cwd, value), { throwIfNoEntry: false });
    } catch {
      return false;
    }
    return (info?.isFile() || info?.isDirectory()) && !commitExists(cwd, value);
  });
  if (!pathGiven) return message;
  return `${message}${message.endsWith('.') ? '' : '.'} To check a file or folder, use --path (repeatable).`;
}

function main() {
  const { flags, positionals, inlineCommitMsg } = parseCliArgs(process.argv.slice(2));

  if (flags.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (flags.version) {
    process.stdout.write(`${readVersion()}\n`);
    return 0;
  }
  if (flags['print-config'] !== undefined) {
    return printConfig(flags, positionals, flags.config === undefined ? null : loadNamedConfig(flags.config, process.cwd(), '--config'));
  }
  const command = ['init', 'list-rules', 'explain'].find((name) => flags[name] !== undefined);
  if (command) {
    const allowed = [command, 'no-color', 'strict-config'];
    if (command !== 'init') allowed.push('config');
    if (command === 'list-rules') allowed.push('json');
    const other = Object.keys(flags).find((name) => !allowed.includes(name));
    if (['rule', 'skip-rule', 'output', 'hook'].includes(other)) {
      throw new SlopCheckError(`--${other} only works with a check, not with --init, --list-rules or --explain`);
    }
    if (other !== undefined || positionals.length > 0) {
      throw new SlopCheckError(`--${command} cannot be used with ${other === undefined ? 'a base' : `--${other}`}`);
    }
  }
  for (const name of ['baseline', 'update-baseline', 'prune-baseline']) {
    if (flags[name] === '') {
      throw new SlopCheckError(`--${name} needs a file`);
    }
  }
  // The report is written last, so it would replace the baseline this run reads or saves.
  const baselineFile = flags.baseline ?? flags['update-baseline'] ?? flags['prune-baseline'];
  if (flags.output !== undefined && baselineFile !== undefined && resolve(flags.output) === resolve(baselineFile)) {
    throw new SlopCheckError('--output and the baseline must be two different files');
  }
  if (flags.hook !== undefined) {
    if (flags.hook !== 'claude') {
      throw new SlopCheckError(`unknown --hook "${flags.hook}". Use --hook claude.`);
    }
    const other = ['stdin', 'stdin-filename', 'commit-msg', 'pre-push'].find((name) => flags[name] !== undefined);
    if (other !== undefined) {
      throw new SlopCheckError(`--hook cannot be used with --${other}`);
    }
    if (isRefusedTurn()) return 0;
  }
  if (flags.init) {
    process.stdout.write(initConfig());
    return 0;
  }
  const namedConfig = flags.config === undefined ? null : loadNamedConfig(flags.config, process.cwd(), '--config');
  if (flags['list-rules']) {
    const config = namedConfig || loadConfigIfInRepo(process.cwd());
    if (namedConfig || flags['strict-config']) {
      printConfigProblems(config);
      if (config.errors.length > 0) {
        return 2;
      }
      if (flags['strict-config'] && config.warnings.length > 0) {
        return stoppedByStrictConfig(config, 'printed');
      }
    }
    process.stdout.write(listRules(flags.json, config));
    return 0;
  }
  if (flags.explain !== undefined) {
    if (RULES.some((rule) => rule.id === flags.explain)) {
      process.stdout.write(explainRule(flags.explain));
      return 0;
    }
    const config = namedConfig || loadConfigIfInRepo(process.cwd());
    // A config that cannot be read is often why a custom rule is unknown.
    printConfigProblems(config);
    if (namedConfig && config.errors.length > 0) return 2;
    if (flags['strict-config'] && config.errors.length > 0) return 2;
    if (flags['strict-config'] && config.warnings.length > 0) return stoppedByStrictConfig(config, 'printed');
    process.stdout.write(explainRule(flags.explain, config));
    return 0;
  }
  if (flags['pre-push']) {
    if (positionals.length || flags.staged || flags.all || flags['commit-msg'] || flags.stdin || flags['stdin-filename'] !== undefined) {
      throw new SlopCheckError('--pre-push cannot be used with a base or another input mode');
    }
    const from = process.env.PRE_COMMIT_FROM_REF;
    const to = process.env.PRE_COMMIT_TO_REF;
    if (from && to) {
      positionals.push(`${from}..${to}`);
    } else if (from || to) {
      throw new SlopCheckError('--pre-push needs both PRE_COMMIT_FROM_REF and PRE_COMMIT_TO_REF, or neither');
    } else {
      // pre-commit supplies no refs when the push includes the root commit.
      flags.all = true;
      // Whole files have no old side to compare, and the option must not block the first push.
      flags['ignore-whitespace'] = false;
    }
  }
  if (flags.stdin && (flags.staged || flags.all)) {
    throw new SlopCheckError('--stdin cannot be used with --staged or --all');
  }
  if (flags.stdin && flags['commit-msg']) {
    throw new SlopCheckError('--stdin cannot be used with --commit-msg');
  }
  if (flags.stdin && positionals.length > 0) {
    throw new SlopCheckError('--stdin cannot be used with a base');
  }
  // An empty value from a shell variable would otherwise check the whole folder and score it as one.
  for (const value of flags.path || []) {
    if (value === '') {
      throw new SlopCheckError('--path needs a file or folder');
    }
  }
  if (flags['stdin-filename'] !== undefined) {
    if (flags['stdin-filename'] === '') {
      throw new SlopCheckError('--stdin-filename needs a file name');
    }
    if (flags.stdin) {
      throw new SlopCheckError('--stdin-filename cannot be used with --stdin');
    }
    if (flags.staged || flags.all || flags['commit-msg']) {
      throw new SlopCheckError('--stdin-filename cannot be used with --staged, --all or --commit-msg');
    }
    if (positionals.length > 0) {
      throw new SlopCheckError('--stdin-filename cannot be used with a base');
    }
  }
  const modeCount = [flags.staged, flags.all, flags['commit-msg']].filter(Boolean).length;
  if (modeCount > 1) {
    if (flags.staged && flags.all && !flags['commit-msg']) {
      throw new SlopCheckError('use --staged or --all, not both');
    }
    throw new SlopCheckError('use only one of --staged, --all or --commit-msg');
  }
  // A diff shows only some of the lines, so a marker that hides nothing in it may still be needed.
  const unusedFlag = flags['report-unused-ignores']
    ? '--report-unused-ignores'
    : flags['fail-on-unused-ignores']
      ? '--fail-on-unused-ignores'
      : null;
  if (flags.rule && unusedFlag) {
    throw new SlopCheckError(`--rule cannot be used with ${unusedFlag}, which needs every rule`);
  }
  if (flags['skip-rule'] && unusedFlag) {
    throw new SlopCheckError(`--skip-rule cannot be used with ${unusedFlag}, which needs every rule`);
  }
  if (unusedFlag && !flags.all) {
    throw new SlopCheckError(`${unusedFlag} only works with --all`);
  }
  if (flags['no-commits'] && flags['commit-msg']) {
    throw new SlopCheckError('--no-commits cannot be used with --commit-msg');
  }
  if (flags.rule && flags['update-baseline'] !== undefined) {
    throw new SlopCheckError('--rule cannot be used with --update-baseline');
  }
  if (flags['skip-rule'] && flags['update-baseline'] !== undefined) {
    throw new SlopCheckError('--skip-rule cannot be used with --update-baseline');
  }
  if (flags['prune-baseline'] !== undefined) {
    if (flags.path?.length > 0) {
      throw new SlopCheckError('--path cannot be used with --prune-baseline');
    }
    if (flags.ignore?.length > 0) {
      throw new SlopCheckError('--ignore cannot be used with --prune-baseline');
    }
    if (flags.rule) {
      throw new SlopCheckError('--rule cannot be used with --prune-baseline');
    }
    if (flags['skip-rule']) {
      throw new SlopCheckError('--skip-rule cannot be used with --prune-baseline');
    }
    if (flags.format === 'github' || flags.format === 'sarif' || flags.format === 'gitlab') {
      throw new SlopCheckError(`--format ${flags.format} cannot be used with --prune-baseline`);
    }
  }
  let commitMsgFile = null;
  if (flags['commit-msg']) {
    const files = inlineCommitMsg !== null ? [inlineCommitMsg, ...positionals] : positionals;
    if (files.length === 0) {
      throw new SlopCheckError('--commit-msg needs a commit message file');
    }
    if (files.length > 1) {
      throw new SlopCheckError('give one commit message file with --commit-msg');
    }
    commitMsgFile = files[0];
  } else if ((flags.staged || flags.all) && positionals.length > 0) {
    throw new SlopCheckError(withPathHint('a base only works without --staged or --all', positionals));
  } else if (positionals.length > 1) {
    throw new SlopCheckError(withPathHint('give at most one base. Run slop-check --help.', positionals));
  } else if (positionals[0] === '') {
    // `slop-check "$BASE"` with an unset variable would otherwise check against another base.
    throw new SlopCheckError('the base is empty. Pass a branch, or leave it out.');
  } else if (positionals.length === 1) {
    try {
      parseRange(positionals[0]);
    } catch (error) {
      // `../src` looks like a range with no base.
      error.message = withPathHint(error.message, positionals);
      throw error;
    }
  }
  if (flags.format !== undefined && !['gitlab', 'github', 'sarif', 'markdown', 'junit'].includes(flags.format)) {
    throw new SlopCheckError(`unknown --format "${flags.format}". Use --format gitlab, --format github, --format sarif, --format markdown or --format junit.`);
  }
  if (flags.format && (flags.json || flags.badge)) {
    throw new SlopCheckError('use only one of --format, --json and --badge');
  }
  if (flags.stats && (flags.badge || (flags.format && flags.format !== 'markdown'))) {
    throw new SlopCheckError('--stats cannot be combined with --badge or --format other than markdown');
  }
  if (flags['show-source'] && flags.stats) {
    throw new SlopCheckError('--show-source cannot be combined with --stats');
  }
  // With --output the text report still goes to stdout.
  if (flags['show-source'] && flags.output === undefined && (flags.format || flags.json || flags.badge)) {
    throw new SlopCheckError('--show-source needs the text report. Add --output to save the other report to a file.');
  }
  if (flags.quiet && (flags.format || flags.json || flags.badge)) {
    throw new SlopCheckError('--quiet cannot be combined with --json, --badge or --format');
  }

  const flagMaxScore = flags['max-score'] === undefined ? null : requireMaxScore(parseWholeNumber(flags['max-score']), '--max-score');
  const flagMaxFindings = flags['max-findings'] === undefined ? null : requireMaxCount(parseWholeNumber(flags['max-findings']), '--max-findings');
  const flagMaxWarnings = flags['max-warnings'] === undefined ? null : requireMaxCount(parseWholeNumber(flags['max-warnings']), '--max-warnings');
  const flagFailOn = flags['fail-on'] === undefined ? null : parseFailOn(flags['fail-on'], '--fail-on');
  let repoRoot = null;
  let config;
  if (namedConfig) {
    config = namedConfig;
  } else if (flags['commit-msg'] || flags.stdin || flags['stdin-filename'] !== undefined) {
    try {
      repoRoot = findRepoRoot(process.cwd());
    } catch {
      repoRoot = null;
    }
    config = repoRoot ? loadConfig(repoRoot) : loadConfig(process.cwd());
  } else {
    repoRoot = findRepoRoot(process.cwd());
    config = loadConfig(repoRoot);
  }
  if (repoRoot) {
    warnIgnoredSubfolderConfigs(repoRoot, process.cwd(), config);
  }
  printConfigProblems(config);
  if (config.errors.length > 0) {
    return 2;
  }
  if (flags['strict-config'] && config.warnings.length > 0) {
    return stoppedByStrictConfig(config, 'checked');
  }
  if (flags.ignore) {
    config.ignore = [...config.ignore, ...flags.ignore];
  }
  filterRules(config, ['--rule', '--skip-rule'], flags.rule, flags['skip-rule']);

  let mode = 'branch';
  if (flags['stdin-filename'] !== undefined) {
    mode = 'stdin-file';
  } else if (flags.stdin) {
    mode = 'stdin';
  } else if (flags.staged) {
    mode = 'staged';
  } else if (flags.all) {
    mode = 'all';
  } else if (flags['commit-msg']) {
    mode = 'commit-msg';
  }
  if (flags['ignore-whitespace'] && mode !== 'branch' && mode !== 'staged') {
    throw new SlopCheckError('--ignore-whitespace only works with branch, range or staged diffs');
  }
  const diffText = flags.stdin ? readFileSync(0, 'utf8') : undefined;
  const stdinText = flags['stdin-filename'] !== undefined ? readFileSync(0, 'utf8') : undefined;
  let result;
  try {
    result = runCheck({
      baseline: flags.baseline, updateBaseline: flags['update-baseline'], pruneBaseline: flags['prune-baseline'],
      cwd: process.cwd(), mode, ref: positionals[0], commitMsg: commitMsgFile, config, diffText, stdinText, stdinFilename: flags['stdin-filename'],
      ignoreWhitespace: flags['ignore-whitespace'],
      reportUnusedIgnores: Boolean(flags['report-unused-ignores'] || flags['fail-on-unused-ignores']), paths: flags.path, extraIgnores: Boolean(flags.ignore), untracked: !flags['no-untracked'], commits: !flags['no-commits'], output: flags.output,
      notebooks: flags.format !== 'gitlab' && flags.format !== 'github' && flags.format !== 'sarif',
    });
  } catch (error) {
    if (error instanceof SlopCheckError && error.message === `unknown base "${positionals[0]}"`) {
      error.message = withPathHint(error.message, positionals);
    }
    throw error;
  }
  for (const warning of result.notebookWarnings || []) {
    process.stderr.write(`slop-check: warning: ${warning}\n`);
  }
  if (result.baseMissing) {
    process.stderr.write(
      'slop-check: no base branch found, checking uncommitted changes only. Pass a base, for example: slop-check trunk\n',
    );
  }
  if (result.emptyRange) {
    process.stderr.write(`slop-check: ${emptyRangeMessage(result.emptyRange)}\n`);
  }
  if (result.pruneSkipped) {
    process.stderr.write('slop-check: --prune-baseline removed nothing, because some files could not be read\n');
  }
  // A typo in `--path` would otherwise give a green gate that checked nothing.
  if ((flags.path || []).length > 0 && result.files === 0) {
    process.stderr.write('slop-check: --path selected no files to check\n');
  }
  const maxScore = flagMaxScore === null ? config.maxScore : flagMaxScore;
  const maxFindings = flagMaxFindings === null ? config.maxFindings : flagMaxFindings;
  const maxWarnings = flagMaxWarnings === null ? config.maxWarnings : flagMaxWarnings;
  const failOn = flagFailOn === null ? config.failOn : flagFailOn;
  const { worst, failOnHit, scoreLimitHit, counted, warningCount, findingsLimitHit, warningsLimitHit, unusedIgnoresHit, passed } = checkLimits(result, {
    maxScore,
    maxFindings,
    maxWarnings,
    failOn,
    failOnUnusedIgnores: Boolean(flags['fail-on-unused-ignores']),
  });
  if (failOnHit) {
    process.stderr.write(`slop-check: a ${worst} finding is at or above --fail-on ${failOn}\n`);
  }
  if (unusedIgnoresHit) {
    const count = result.unusedIgnores.length;
    process.stderr.write(
      `slop-check: ${count} unused slop-check-ignore ${count === 1 ? 'marker' : 'markers'} found (--fail-on-unused-ignores)\n`,
    );
  }
  // The text report already prints the reason. Every other output usually goes to a
  // file in CI, so without this line the job log shows a red step with no explanation.
  const printsTextToStdout = flags.output !== undefined || (!flags.format && !flags.json && !flags.badge);
  if (scoreLimitHit && !printsTextToStdout) {
    process.stderr.write(`slop-check: score ${result.score} is above --max-score ${maxScore}\n`);
  }
  if (findingsLimitHit && !printsTextToStdout) {
    process.stderr.write(`slop-check: ${findingsAre(counted)} above --max-findings ${maxFindings}\n`);
  }
  if (warningsLimitHit && !printsTextToStdout) {
    process.stderr.write(`slop-check: ${warningsAre(warningCount)} above --max-warnings ${maxWarnings}\n`);
  }
  // These outputs have no place for the list.
  if (!printsTextToStdout && (flags.badge || flags.format === 'gitlab' || flags.format === 'github' || flags.format === 'sarif' || flags.format === 'junit')) {
    for (const line of formatUnusedIgnores(result)) {
      process.stderr.write(`${line}\n`);
    }
  }
  if (!printsTextToStdout && ['gitlab', 'github', 'sarif', 'junit'].includes(flags.format)) {
    for (const note of skippedNotes(result)) {
      process.stderr.write(`slop-check: ${note}\n`);
    }
  }

  const options = {
    maxScore, maxFindings, maxWarnings, failOn, passed,
    scoreLimitHit, counted, warningCount, findingsLimitHit, warningsLimitHit, failOnHit, unusedIgnoresHit,
    stats: flags.stats, showSource: flags['show-source'],
  };
  if (flags.output !== undefined) {
    writeReport(flags.output, selectedReport(result, flags, options));
  }
  const failed = !passed && !flags['exit-zero'];
  // An agent reads only stderr when it refuses the turn.
  const out = failed && flags.hook ? process.stderr : process.stdout;
  if (!printsTextToStdout) {
    out.write(selectedReport(result, flags, options));
  } else if (!flags.quiet || result.findings.length > 0 || result.unusedIgnores?.length > 0) {
    const color = !flags['no-color'] && !process.env.NO_COLOR &&
      Boolean(out.isTTY || process.env.FORCE_COLOR);
    out.write(formatText(result, { ...options, color }));
  }

  return failed ? 1 : 0;
}

// An agent refuses the turn on exit 2 and only shows the message of any other code, so `--hook` swaps
// 1 and 2. Read from the arguments, since a command line that cannot be parsed must not refuse one.
const isHook = process.argv.slice(2).some((arg) => arg === '--hook' || arg.startsWith('--hook='));

function exitCodeOf(code) {
  return isHook && code !== 0 ? 3 - code : code;
}

// The reader of a pipe (`| head`, `| grep -m1`) closing early is the reader
// choosing to stop, not a failure. Node reports it as an async 'error' event
// on stdout, so the try/catch below never sees it. macOS reports ENOTCONN
// instead of EPIPE when stdout is a socket, as it is for a child started by
// Node's spawn.
process.stdout.on('error', (error) => {
  if (error.code === 'EPIPE' || error.code === 'ENOTCONN') {
    // Keep the code main() already set, so a score above --max-score still exits 1.
    process.exit();
  }
  process.stderr.write(`${error.stack ?? error}\n`);
  process.exit(exitCodeOf(2));
});

try {
  process.exitCode = exitCodeOf(main());
} catch (error) {
  if (error instanceof SlopCheckError) {
    process.stderr.write(`slop-check: ${error.message}\n`);
  } else {
    // A crash is a bug in slop-check, so keep the stack trace. It still
    // exits 2, because exit 1 means a limit failed.
    process.stderr.write(`${error.stack ?? error}\n`);
  }
  process.exitCode = exitCodeOf(2);
}
