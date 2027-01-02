// Prints a result as text for people or as JSON for scripts.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { messageExcerpt } from './check.js';
import { ruleSection } from './rule-docs.js';
import { RULES } from './rules.js';
import { badgeMarkdown } from './score.js';

const RULES_BY_ID = new Map(RULES.map((rule) => [rule.id, rule]));
const REPO_URL = 'https://github.com/tisankanj/slop-check';

const RULE_COLUMN = 24;
const COLORS = { bold: 1, dim: 2, red: 31, green: 32, yellow: 33 };
const SCORE_COLORS = { brightgreen: 'green', green: 'green', yellow: 'yellow', orange: 'yellow', red: 'red' };

function paint(text, color, useColor) {
  return useColor ? `\x1b[${COLORS[color]}m${text}\x1b[0m` : text;
}

function cutLabel(label) {
  // The cut can fall inside an emoji, which is two characters long.
  return label.length > 240 ? `${label.slice(0, 237).replace(/[\uD800-\uDBFF]$/, '')}...` : label;
}

// With --path only part of the repository was checked, so the header says which part.
function describeScope(result) {
  const where = result.paths?.length ? ` in ${cutLabel(result.paths.join(', ').replace(/\p{Cc}/gu, ' '))}` : '';
  if (result.mode === 'all') {
    return `all tracked files${where}`;
  }
  if (result.mode === 'staged') {
    return `staged changes${where}`;
  }
  if (result.mode === 'stdin') {
    return 'diff from stdin';
  }
  if (result.mode === 'stdin-file') {
    return 'file from stdin';
  }
  if (result.mode === 'commit-msg') {
    return 'commit message';
  }
  if (result.baseMissing) {
    return `uncommitted changes${where} (no base branch found)`;
  }
  if (result.range) {
    return `changes in ${result.range}${where}`;
  }
  return result.base ? `changes since ${result.base}${where}` : `uncommitted changes${where}`;
}

function findingRow(lineNumber, finding, useColor, width) {
  const warnTag = finding.level === 'warn' ? `${paint('[warn]', 'yellow', useColor)} ` : '';
  return `${lineNumber}  ${paint(finding.rule.padEnd(width), 'dim', useColor)}${warnTag}${finding.message}`;
}

function byFileThenLine(a, b) {
  if (a.file !== b.file) {
    return a.file < b.file ? -1 : 1;
  }
  return (a.cell ?? 0) - (b.cell ?? 0) || (a.line ?? 0) - (b.line ?? 0);
}

export function severityOf(finding) {
  return finding.weight >= 5 ? 'high' : finding.weight >= 3 ? 'medium' : 'low';
}

export function countSeverities(findings) {
  const counts = { high: 0, medium: 0, low: 0 };
  for (const finding of findings) {
    counts[severityOf(finding)] += 1;
  }
  return counts;
}

function formatSeverityCounts(counts) {
  return `${counts.high} high, ${counts.medium} medium, ${counts.low} low.`;
}

export function countBySeverity(findings) {
  const enforced = findings.filter((finding) => finding.level !== 'warn');
  const warnings = findings.length - enforced.length;
  if (warnings === 0) {
    return formatSeverityCounts(countSeverities(findings));
  }
  const warnText = `${warnings} ${warnings === 1 ? 'warning' : 'warnings'}`;
  if (enforced.length === 0) {
    return `${warnText}.`;
  }
  return `${formatSeverityCounts(countSeverities(enforced)).slice(0, -1)} (${warnText}).`;
}

function baselineNote(result) {
  if (result.baselined === undefined) return [];
  const lines = [`Baseline hid ${result.baselined} ${result.baselined === 1 ? 'finding' : 'findings'}.`];
  if (result.staleBaseline > 0) {
    const entries = result.staleBaseline === 1 ? 'entry no longer matches' : 'entries no longer match';
    lines.push(`${result.staleBaseline} baseline ${entries}. Run --update-baseline.`);
  }
  return lines;
}

function suppressedNote(result) {
  if (!(result.suppressed > 0)) return [];
  return [`Markers hid ${result.suppressed} ${result.suppressed === 1 ? 'finding' : 'findings'}.`];
}

function suppressedFilesNote(result) {
  if (!(result.suppressedFiles > 0)) return [];
  return [`${result.suppressedFiles} ${result.suppressedFiles === 1 ? 'file' : 'files'} skipped by file markers.`];
}

// The list `--report-unused-ignores` asks for. Empty when the run did not ask.
export function formatUnusedIgnores(result) {
  if (!result.unusedIgnores) return [];
  if (result.unusedIgnores.length === 0) return ['No unused slop-check-ignore markers.'];
  const rows = result.unusedIgnores.map(({ file, cell, line, marker, rules }) => {
    const place = cell ? `${file} cell ${cell}, line ${line}` : `${file}:${line}`;
    return `  ${[place, '', marker, ...rules].join(' ')}`;
  });
  return ['Unused slop-check-ignore markers and rule ids:', ...rows];
}

function summarize(findings) {
  const rules = new Map();
  const files = new Map();
  for (const { rule, file, weight, level } of findings) {
    if (!rules.has(rule)) rules.set(rule, { rule, findings: 0, warnings: 0, files: new Set() });
    const byRule = rules.get(rule);
    byRule.findings += 1;
    if (level === 'warn') byRule.warnings += 1;
    if (!file) continue;

    byRule.files.add(file);
    if (!files.has(file)) files.set(file, { file, findings: 0, points: 0 });
    const byFile = files.get(file);
    byFile.findings += 1;
    byFile.points += level === 'warn' ? 0 : weight;
  }
  return {
    rules: [...rules.values()]
      .map((row) => ({
        rule: row.rule,
        findings: row.findings,
        files: row.files.size,
        ...(row.warnings > 0 && { warnings: row.warnings }),
      }))
      .sort((a, b) => b.findings - a.findings || (a.rule < b.rule ? -1 : 1)),
    files: [...files.values()]
      .sort((a, b) => b.points - a.points || (a.file < b.file ? -1 : 1))
      .slice(0, 10),
  };
}

function formatStats(findings, maxWidth = Infinity) {
  const { rules, files } = summarize(findings);
  // An override can warn in some files only, so the mark holds a count.
  const ruleNames = rules.map((row) => (row.warnings ? `${row.rule} [${row.warnings} warn]` : row.rule));
  const width = Math.min(maxWidth, Math.max(RULE_COLUMN, ...files.map((row) => row.file.length), ...ruleNames.map((name) => name.length)));
  function row(name, count, total) {
    const label = name.length > width ? `${name.slice(0, width - 1)}…` : name;
    return `${label.padEnd(width)}  ${String(count).padStart(8)}  ${String(total).padStart(6)}`;
  }
  const out = [row('Rule', 'Findings', 'Files')];
  rules.forEach((rule, index) => out.push(row(ruleNames[index], rule.findings, rule.files)));
  if (files.length) {
    out.push('', row('File', 'Findings', 'Points'));
    for (const file of files) out.push(row(file.file, file.findings, file.points));
    const hidden = new Set(findings.map((finding) => finding.file).filter(Boolean)).size - files.length;
    if (hidden > 0) out.push(`${hidden} more ${hidden === 1 ? 'file' : 'files'} with findings not shown.`);
  }
  return out;
}

function scopeLine(result, rowFor) {
  const fileWord = result.files === 1 ? 'file' : 'files';
  let lineWord = result.addedLines === 1 ? 'line' : 'lines';
  if (result.mode !== 'all' && result.mode !== 'commit-msg') {
    lineWord = `added ${lineWord}`;
  }
  const counts = result.mode === 'commit-msg'
    ? `${result.addedLines} ${lineWord}`
    : `${result.files} ${fileWord}, ${result.addedLines} ${lineWord}`;
  // A path can hold `@name` or `#12`, which GitHub reads in plain Markdown.
  const scope = rowFor ? escapeText(describeScope(result)) : describeScope(result);
  return `slop-check  ${scope}  ${counts}`;
}

function skippedLargeNote(result) {
  if (!(result.skippedLarge > 0)) return [];
  return [`${result.skippedLarge} ${result.skippedLarge === 1 ? 'file' : 'files'} skipped: over 1 MiB.`];
}

function skippedBinaryNote(result) {
  if (!(result.skippedBinary > 0)) return [];
  return [`${result.skippedBinary} ${result.skippedBinary === 1 ? 'file' : 'files'} skipped: binary or non-UTF-8 in diff.`];
}

// For the formats that have no place for these notes.
export function skippedNotes(result) {
  return [...skippedLargeNote(result), ...skippedBinaryNote(result)];
}

function reportNotes(result) {
  return [...baselineNote(result), ...suppressedNote(result), ...suppressedFilesNote(result), ...skippedLargeNote(result), ...skippedBinaryNote(result)];
}

export function formatText(result, options) {
  const useColor = options.color;
  const out = [scopeLine(result, options.rowFor), ''];

  if (result.addedLines === 0 && result.findings.length === 0) {
    // The Action, --stdin and --commit-msg have no --all mode to suggest (#91, #193, #45).
    const showAllHint = options.allHint !== false && result.mode !== 'stdin' && result.mode !== 'stdin-file' && result.mode !== 'commit-msg';
    out.push(showAllHint ? 'Nothing to check. Use --all to check every tracked file.' : 'Nothing to check.');
    out.push(...baselineNote(result));
    if (result.ignoredFiles > 0) {
      out.push(`${result.ignoredFiles} ${result.ignoredFiles === 1 ? 'file' : 'files'} skipped by file markers or Git attributes.`);
    } else {
      out.push(...suppressedFilesNote(result));
    }
    out.push(...suppressedNote(result));
    out.push(...skippedLargeNote(result));
    out.push(...skippedBinaryNote(result));
    out.push(...formatUnusedIgnores(result));
    out.push('');
    return out.join('\n');
  }

  if (result.findings.length > 0) {
    if (options.stats) {
      out.push(...formatStats(result.findings));
    } else if (options.rowFor) {
      out.push(...linkedFindingLines(result.findings, options.rowFor));
    } else {
      appendFindings(out, result.findings, useColor, options.showSource);
    }
    out.push('');
  }
  const scoreText = paint(`Slop score: ${result.score}/100  ${result.label}`, SCORE_COLORS[result.color], useColor);
  const summary = result.findings.length === 0 ? 'No slop found.' : countBySeverity(result.findings);
  const badgeHint = options.badgeHint === false ? '' : '  Run with --badge to add it to your README.';
  out.push(scoreText, summary + badgeHint);
  out.push(...reportNotes(result));
  // `passed` is false for a --fail-on hit too, and that is not a score-limit
  // failure: the caller says which one bit.
  const overLimit = options.scoreLimitHit ?? (options.maxScore != null && options.passed === false);
  if (options.maxScore != null && overLimit) {
    out.push(paint(`Score ${result.score} is above the limit of ${options.maxScore}.`, 'red', useColor));
  }
  if (options.findingsLimitHit) {
    out.push(paint(`${findingsAre(options.counted)} above the limit of ${options.maxFindings}.`, 'red', useColor));
  }
  if (options.warningsLimitHit) {
    out.push(paint(`${warningsAre(options.warningCount)} above the limit of ${options.maxWarnings}.`, 'red', useColor));
  }
  out.push(...formatUnusedIgnores(result));
  out.push('');
  return out.join('\n');
}

// The start of the sentence for a failed `maxFindings`.
export function findingsAre(count) {
  return count === 1 ? '1 finding is' : `${count} findings are`;
}

// The start of the sentence for a failed `maxWarnings`.
export function warningsAre(count) {
  return count === 1 ? '1 warning is' : `${count} warnings are`;
}

function messageLocation(finding, markdown = false) {
  if (!finding.heading || !finding.line) return '';
  if (!finding.excerpt) return ` line ${finding.line}`;
  const quote = finding.excerpt.replaceAll('::', ': :');
  return ` line ${finding.line}: "${markdown ? escapeText(quote) : quote}"`;
}

function appendFindings(out, findings, useColor, showSource = false) {
  const width = findings.reduce((size, finding) => Math.max(size, finding.rule.length + 1), RULE_COLUMN);
  const fileFindings = findings.filter((finding) => finding.file);
  fileFindings.sort(byFileThenLine);
  let currentFile = null;
  for (const finding of fileFindings) {
    if (finding.file !== currentFile) {
      if (currentFile !== null) {
        out.push('');
      }
      out.push(paint(finding.file, 'bold', useColor));
      currentFile = finding.file;
    }
    const location = finding.cell
      ? `  cell ${finding.cell}, line ${finding.line}`
      : Number.isInteger(finding.line) ? String(finding.line).padStart(4) : '    ';
    out.push(findingRow(location, finding, useColor, width));
    const source = showSource && finding.lineText && !finding.hasSecret() ? messageExcerpt(finding.lineText, 100) : '';
    if (source) out.push(`      ${source}`);
  }

  let currentCommit = null;
  for (const finding of findings.filter((item) => item.commit || item.heading)) {
    const heading = finding.heading || `commit ${finding.commit}`;
    if (heading !== currentCommit) {
      if (currentFile !== null || currentCommit !== null) {
        out.push('');
      }
      out.push(paint(heading, 'bold', useColor));
      currentCommit = heading;
    }
    out.push(findingRow('    ', finding, useColor, width) + messageLocation(finding));
  }
}

// GitHub shows 10 annotations per level per step. Two errors are kept free, because the Action
// also prints one for max-score and max-findings and one for fail-on.
const ANNOTATION_LIMITS = { high: 8, medium: 10, low: 10 };
const ANNOTATION_COMMANDS = { high: 'error', medium: 'warning', low: 'notice' };

export function escapeMessage(value) {
  return String(value)
    .replaceAll('%', '%25')
    .replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A');
}

function escapeProperty(value) {
  return escapeMessage(value)
    .replaceAll(':', '%3A')
    .replaceAll(',', '%2C');
}

function byWeightThenLocation(a, b) {
  const warnOrder = (a.level === 'warn') - (b.level === 'warn');
  if (warnOrder !== 0) {
    return warnOrder;
  }
  if (a.weight !== b.weight) {
    return b.weight - a.weight;
  }
  if (a.file !== b.file) {
    return a.file < b.file ? -1 : 1;
  }
  return (a.line ?? 0) - (b.line ?? 0);
}

let cachedDocsUrl;

export function docsUrl() {
  if (!cachedDocsUrl) {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    cachedDocsUrl = `${REPO_URL}/blob/v${version}/docs/rules.md`;
  }
  return cachedDocsUrl;
}

function ruleDocUrl(rule) {
  return `${docsUrl()}#${encodeURIComponent(rule)}`;
}

// The Action and `--format github` print the same lines. Only `restHint`, the text about the findings
// that were left out, differs, since the command line has no job summary.
export function formatAnnotations(findings, restHint = 'See the job summary for the rest.') {
  const fileFindings = findings.filter((finding) => finding.file && (Number.isInteger(finding.line) || finding.line === undefined));
  fileFindings.sort(byWeightThenLocation);
  const lines = [];
  const remaining = { ...ANNOTATION_LIMITS };
  for (const finding of fileFindings) {
    // A notebook finding has a cell line, which is not a line of the .ipynb file.
    if (finding.cell) continue;
    const level = finding.level === 'warn' ? 'low' : severityOf(finding);
    if (remaining[level] === 0) continue;
    remaining[level] -= 1;
    const file = escapeProperty(finding.file);
    const title = escapeProperty(finding.rule);
    const doc = finding.custom ? '' : ` ${ruleDocUrl(finding.rule)}`;
    const message = escapeMessage(`${finding.message}${doc}`);
    // A removed line has no number in the new file, so the annotation names the file only.
    const line = Number.isInteger(finding.line) ? `,line=${finding.line}` : '';
    lines.push(`::${ANNOTATION_COMMANDS[level]} file=${file}${line},title=${title}::${message}`);
  }
  if (lines.length < fileFindings.length) {
    lines.push(`slop-check: Annotated ${lines.length} of ${fileFindings.length} file findings. ${restHint}`);
  }
  return lines;
}

const GITLAB_SEVERITY = [
  [5, 'major'],
  [2, 'minor'],
  [0, 'info'],
];

function gitlabSeverity(weight) {
  for (const [floor, name] of GITLAB_SEVERITY) {
    if ((weight ?? 0) >= floor) return name;
  }
  return 'info';
}

export function formatGitlab(result) {
  const seen = new Map();
  const entries = result.findings
    .filter((finding) => finding.file)
    .map((finding) => {
      const key = JSON.stringify([finding.rule, finding.file, finding.lineText ?? finding.message]);
      const count = (seen.get(key) ?? 0) + 1;
      seen.set(key, count);
      const input = count === 1 ? key : `${key}:${count}`;
      return {
        description: finding.message,
        check_name: finding.rule,
        fingerprint: createHash('sha256').update(input).digest('hex'),
        severity: finding.level === 'warn' ? 'info' : gitlabSeverity(finding.weight),
        // GitLab needs a line. A finding with none uses line 1.
        location: { path: finding.file, lines: { begin: finding.line ?? 1 } },
      };
    });
  return `${JSON.stringify(entries, null, 2)}\n`;
}

const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';

// A SARIF `uri` is a URI reference, so a space or `#` in a file name is encoded. The slashes stay.
function sarifUri(path) {
  return path.split('/').map(encodeURIComponent).join('/');
}

function sarifLevel(weight) {
  if ((weight ?? 0) >= 5) {
    return 'error';
  }
  return (weight ?? 0) >= 3 ? 'warning' : 'note';
}

export function formatSarif(result, options = {}) {
  // A notebook finding has a cell line, which is not a line of the .ipynb file.
  const fileFindings = result.findings.filter((finding) => finding.file && !finding.cell);
  const rulesRef = options.version ? `v${options.version}` : 'main';
  const rulesById = new Map();
  for (const finding of fileFindings) {
    if (!rulesById.has(finding.rule)) {
      const ruleDef = RULES_BY_ID.get(finding.rule);
      const { help, url } = result.customRules?.find((rule) => rule.id === finding.rule) ?? {};
      const message = ruleDef?.message ?? finding.message;
      const section = ruleDef && ruleSection(ruleDef.id);
      const paragraphs = section?.split('\n\n');
      const why = paragraphs?.find((paragraph) => paragraph.startsWith('Why'));
      rulesById.set(finding.rule, {
        id: finding.rule,
        shortDescription: { text: message },
        fullDescription: { text: why?.replaceAll('\n', ' ') ?? message },
        // The help of a custom rule is plain text, so it is not repeated as Markdown.
        help: help ? { text: help } : {
          text: paragraphs?.slice(1).join('\n\n') || message,
          markdown: section ?? message,
        },
        defaultConfiguration: { level: sarifLevel(ruleDef?.weight ?? finding.weight) },
        ...(ruleDef && { helpUri: `${REPO_URL}/blob/${rulesRef}/docs/rules.md#${finding.rule}` }),
        // SARIF needs a valid URI, so a letter such as é in the link is percent-encoded.
        ...(url && { helpUri: new URL(url).href }),
      });
    }
  }

  const results = fileFindings.map((finding) => ({
    ruleId: finding.rule,
    level: finding.level === 'warn' ? 'note' : sarifLevel(finding.weight),
    message: { text: finding.message },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: sarifUri(finding.file) },
          // GitHub code scanning needs a line. A finding with none uses line 1.
          region: { startLine: finding.line ?? 1 },
        },
      },
    ],
  }));

  const log = {
    $schema: SARIF_SCHEMA,
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'slop-check',
            ...(options.version ? { version: options.version } : {}),
            informationUri: REPO_URL,
            rules: [...rulesById.values()].sort((a, b) => a.id < b.id ? -1 : 1),
          },
        },
        results,
      },
    ],
  };
  return `${JSON.stringify(log, null, 2)}\n`;
}

function xmlEscape(value) {
  return String(value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uD800-\uDFFF\uFFFE\uFFFF]/gu, '\uFFFD')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// Jenkins reads only the first <failure> in a test case. Keep its usual rule
// and message for one finding and list all details together for several.
function junitFailure(failures) {
  if (failures.length === 0) return '';
  const type = failures.length === 1 ? failures[0].rule : 'slop-check';
  const message = failures.length === 1 ? failures[0].message : `${failures.length} findings`;
  const details = failures.map((failure) => failure.text).join('\n');
  return `<failure type="${xmlEscape(type)}" message="${xmlEscape(message)}">${details}</failure>`;
}

export function formatJunit(result) {
  const files = new Map();
  const commits = new Map();
  for (const finding of result.findings) {
    const groups = finding.file ? files : commits;
    const key = finding.file ?? finding.commit;
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(finding);
  }
  const cases = [];
  // Jenkins rejects an empty test suite by default.
  if (result.findings.length === 0) {
    cases.push('<testcase name="slop-check" classname="slop-check"/>');
  }
  let failed = 0;
  for (const [name, findings] of [...files, ...[...commits].map(([commit, found]) => [`commit ${commit}`, found])]) {
    const failures = [];
    const warnings = [];
    for (const finding of findings) {
      const cell = finding.cell ? `:${finding.cell}` : '';
      const where = finding.file
        ? `${finding.file}${cell}${Number.isInteger(finding.line) ? `:${finding.line}` : ''} `
        : `${name}: `;
      const text = xmlEscape(`${where}${finding.rule}: ${finding.message}`);
      if (finding.level === 'warn') {
        warnings.push(text);
      } else {
        failures.push({ rule: finding.rule, message: finding.message, text });
      }
    }
    failed += failures.length > 0 ? 1 : 0;
    const output = warnings.length > 0 ? `<system-out>${warnings.join('\n')}</system-out>` : '';
    cases.push(`<testcase name="${xmlEscape(name)}" classname="slop-check">${junitFailure(failures)}${output}</testcase>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="slop-check" tests="${cases.length}" failures="${failed}">${cases.join('')}</testsuite>\n`;
}

// The public fields of a result, for `--json` and the Node API.
export function jsonFields(result, options = {}) {
  const maxScore = options.maxScore ?? null;
  const maxFindings = options.maxFindings ?? null;
  const maxWarnings = options.maxWarnings ?? null;
  const failOn = options.failOn ?? null;
  const passed = options.passed ?? (maxScore === null || result.score <= maxScore);
  const fields = {
    score: result.score,
    label: result.label,
    maxScore,
    maxFindings,
    maxWarnings,
    failOn,
    passed,
    base: result.base,
    baseMissing: result.mode === 'branch' ? result.baseMissing ?? false : undefined,
    range: result.range,
    mode: result.mode,
    files: result.files,
    skippedLarge: result.skippedLarge ?? 0,
    skippedBinary: result.skippedBinary ?? 0,
    suppressedFiles: result.suppressedFiles ?? 0,
    baselined: result.baselined,
    staleBaseline: result.staleBaseline,
    suppressed: result.suppressed ?? 0,
    unusedIgnores: result.unusedIgnores,
    addedLines: result.addedLines,
    findings: result.findings.map(({ custom, ...finding }) => ({ ...finding, severity: severityOf(finding) })),
    stats: options.stats ? summarize(result.findings) : undefined,
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

export function formatJson(result, options = {}) {
  return `${JSON.stringify(jsonFields(result, options), null, 2)}\n`;
}

// GitHub rejects comments over 65536 characters.
const MAX_REPORT_LENGTH = 60000;

// A fence longer than any backtick run in the text, so file names cannot close it.
export function codeFence(text) {
  let longest = 0;
  for (const run of text.match(/`+/g) || []) {
    longest = Math.max(longest, run.length);
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

function defaultFindingRow(finding) {
  const place = finding.cell ? ` cell ${finding.cell}, line ${finding.line}` : (Number.isInteger(finding.line) ? `:${finding.line}` : '');
  const location = finding.file ? `${finding.file}${place}` : (finding.heading || `commit ${finding.commit}`);
  const prefix = finding.level === 'warn' ? '[warn] ' : '';
  return `${location}  ${finding.rule}  ${prefix}${finding.message}${messageLocation(finding)}`;
}

function shortenReport(result, fullReport, {
  limit = MAX_REPORT_LENGTH, size = (text) => text.length, countOmitted = false, rowFor = null,
} = {}) {
  const { findings } = result;
  function footer(shown) {
    const omitted = findings.length - shown;
    const count = countOmitted ? `${omitted} ${omitted === 1 ? 'finding' : 'findings'} not shown; ` : '';
    return `... report cut short; ${count}see the full report ${fullReport}.`;
  }
  const lines = [scopeLine(result, rowFor), '', countBySeverity(findings), ...reportNotes(result)];
  // This list can be long too, so a shortened report only counts it.
  const unused = result.unusedIgnores?.length ?? 0;
  if (unused > 0) {
    lines.push(`${unused} unused slop-check-ignore ${unused === 1 ? 'marker' : 'markers'} not shown.`);
  }
  lines.push('');
  const footerSize = Math.max(size(footer(0)), size(footer(findings.length)));
  // Linked rows need a blank line before the footer to end the list.
  let remaining = limit - size(lines.join('\n')) - (rowFor ? 2 : 1) - footerSize;
  let shown = 0;
  for (const finding of [...findings].sort((a, b) => (a.level === 'warn') - (b.level === 'warn') || b.weight - a.weight)) {
    const row = rowFor ? rowFor(finding) : defaultFindingRow(finding);
    const rowSize = size(row) + 1;
    if (rowSize > remaining) {
      break;
    }
    lines.push(row);
    remaining -= rowSize;
    shown += 1;
  }
  if (rowFor) {
    lines.push('');
  }
  lines.push(footer(shown));
  return lines.join('\n');
}

function shortenStatsReport(result, fullReport, { limit = MAX_REPORT_LENGTH, size = (text) => text.length } = {}) {
  const lines = [scopeLine(result), '', countBySeverity(result.findings), ...reportNotes(result), ''];
  const footer = `... report cut short; see the full report ${fullReport}.`;
  let remaining = limit - size([...lines, footer].join('\n'));
  // Keep complete table rows rather than switching back to individual findings.
  for (const row of formatStats(result.findings, 80)) {
    const rowSize = size(row) + 1;
    if (rowSize > remaining) break;
    lines.push(row);
    remaining -= rowSize;
  }
  lines.push(footer);
  return lines.join('\n');
}

function escapeLinkText(value) {
  return String(value)
    .replace(/[\r\n]+/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/`/g, '&#96;')
    .replace(/\[/g, '&#91;')
    .replace(/\]/g, '&#93;')
    .replace(/[\\*_~]/g, '\\$&');
}

// GitHub looks for `@name`, `#12`, `:smile:`, `$x$` and addresses after it decodes entities, so
// `&#64;name` still notifies people. It also drops empty comments when the page has a formula.
// Only an element around the first sign keeps these as plain text.
function escapeText(value) {
  return escapeLinkText(value)
    .replace(/@(?=\w)|(?<!&)#(?=\d)|\bGH-(?=\d)|:(?=\S)|\$|\bwww\./gi, '<span>$&</span>');
}

// The Action's hidden marker identifies a check to GitHub. Show the inputs to readers too.
export function checkedInputs({ paths, workingDirectory, config }) {
  const details = [];
  if (workingDirectory) details.push(`folder: ${workingDirectory}`);
  if (config) details.push(`config: ${config}`);
  if (!paths.length && !details.length) return '';
  const scope = paths.join(', ');
  const extra = details.join(', ');
  const label = scope && extra ? `${scope} (${extra})` : scope || extra;
  return `Checked: ${escapeText(cutLabel(label))}`;
}

function findingLink(linkBase, finding) {
  const base = linkBase.endsWith('/') ? linkBase : `${linkBase}/`;
  const path = finding.file
    .split('/')
    .map((part) => encodeURIComponent(part).replace(/[()]/g, (ch) => (ch === '(' ? '%28' : '%29')))
    .join('/');
  // A cell line is not a line of the .ipynb file, so the link has no line.
  const anchor = finding.cell ? '' : `#L${finding.line}`;
  const plain = /\.(?:md|markdown|mdx)$/i.test(finding.file) ? '?plain=1' : '';
  return `${base}${path}${plain}${anchor}`;
}

function linkedFindingRow(finding, linkBase) {
  const warn = finding.level === 'warn' ? '[warn] ' : '';
  const message = escapeText(finding.message);
  if (!finding.file) {
    return `- ${finding.heading || `commit ${finding.commit}`}: ${finding.rule}: ${warn}${message}${messageLocation(finding, true)}`;
  }
  // A finding without a line can name a deleted file, and a link to that file would be broken.
  if (!Number.isInteger(finding.line)) {
    return `- ${escapeText(finding.file)} ${finding.rule}: ${warn}${message}`;
  }
  const place = finding.cell ? ` cell ${finding.cell}, line ${finding.line}` : `:${finding.line}`;
  return `- [${escapeLinkText(`${finding.file}${place}`)}](${findingLink(linkBase, finding)}) ${finding.rule}: ${warn}${message}`;
}

function linkedFindingLines(findings, rowFor) {
  const fileFindings = findings.filter((finding) => finding.file);
  fileFindings.sort(byFileThenLine);
  const lines = fileFindings.map(rowFor);
  for (const finding of findings.filter((item) => item.commit || item.heading)) {
    lines.push(rowFor(finding));
  }
  return lines;
}

function ruleDocLinks(findings, docsUrl) {
  const rules = [...new Set(findings.map((finding) => finding.rule))];
  return rules
    .map((rule) => (RULES_BY_ID.has(rule) ? `[\`${rule}\`](${docsUrl}#${encodeURIComponent(rule)})` : `\`${rule}\``))
    .join(', ');
}

function renderMarkdown(result, text, options, fence) {
  const version = options.version;
  const docsUrl = options.docsUrl ?? (version ? `${REPO_URL}/blob/v${version}/docs/rules.md` : `${REPO_URL}/blob/main/docs/rules.md`);
  const lines = [];
  if (options.marker) {
    lines.push(options.marker);
    if (options.scoreMarker) {
      lines.push(options.scoreMarker);
    }
  }
  const previous = options.previousScore;
  const was = Number.isInteger(previous) && previous >= 0 && previous <= 100 && previous !== result.score
    ? `, was ${previous}`
    : '';
  lines.push(`### Slop score: ${result.score}/100 (${result.label})${was}`, '');
  if (options.checked) lines.push(options.checked, '');
  const failed = [];
  if (options.scoreLimitHit) failed.push(`\`max-score ${options.maxScore}\``);
  if (options.findingsLimitHit) failed.push(`\`max-findings ${options.maxFindings}\``);
  if (options.warningsLimitHit) failed.push(`\`max-warnings ${options.maxWarnings}\``);
  if (options.failOnHit) failed.push(`\`fail-on ${options.failOn}\``);
  if (options.unusedIgnoresHit) failed.push('`fail-on-unused-ignores`');
  if (failed.length) lines.push(`Failed ${failed.join(', ').replace(/, (?=[^,]*$)/, ' and ')}.`, '');
  if (options.configChanged) lines.push('This pull request changes the slop-check config.', '');
  if (options.baselineChanged) lines.push('This pull request adds entries to the slop-check baseline.', '');
  if (fence) {
    lines.push(`${fence}text`, text.trimEnd(), fence, '');
  } else {
    lines.push(text.trimEnd(), '');
  }
  if (result.findings.length > 0) {
    lines.push(`Rules: ${ruleDocLinks(result.findings, docsUrl)}`, '');
  }
  lines.push(badgeMarkdown(result.score, result.color), '');
  return lines.join('\n');
}

// The PR comment and `--format markdown` keep their character limit. The
// Action's job summary instead has a byte limit for the whole Markdown report.
export function formatMarkdown(fullResult, options = {}) {
  // The Action's `Checked:` line already names the paths, so the header leaves them out there.
  const result = options.checked ? { ...fullResult, paths: [] } : fullResult;
  const fullReport = options.fullReport ?? 'in the text output';
  // Links do not work inside a code block, so a report with links has no fence.
  const rowFor = !options.stats && options.linkBase && result.findings.length > 0
    ? (finding) => linkedFindingRow(finding, options.linkBase)
    : null;
  const fullText = formatText(result, { color: false, allHint: false, badgeHint: false, rowFor, stats: options.stats });
  const shorten = options.stats ? shortenStatsReport : shortenReport;
  const render = (text, fenceText = text) => renderMarkdown(result, text, options, rowFor ? '' : codeFence(fenceText));
  if (options.maxBytes !== undefined) {
    const full = render(fullText);
    if (Buffer.byteLength(full) <= options.maxBytes) return full;
    // The fence for the full text is at least as long as the shortened one.
    // Reserve its size and the other Markdown parts before selecting rows.
    const overhead = Buffer.byteLength(render('', fullText));
    const text = shorten(result, fullReport, {
      limit: options.maxBytes - overhead, size: Buffer.byteLength, countOmitted: true, rowFor,
    });
    return render(text);
  }

  if (options.stats) {
    const full = render(fullText);
    if (full.length <= MAX_REPORT_LENGTH) return full;
    return render(shorten(result, fullReport, { limit: MAX_REPORT_LENGTH - render('', fullText).length }));
  }
  const text = fullText.length > MAX_REPORT_LENGTH ? shorten(result, fullReport, { rowFor }) : fullText;
  return render(text);
}
