// The whole check in one call. The CLI and the GitHub Action both start here.

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { openBaseline, openRepoBaseline } from './baseline.js';
import { attachLineText, checkCommit, checkFile, findUnusedIgnores, ignoredRulesForFile, knownIdsFor, markerContext, MAX_LINE_LENGTH } from './check.js';
import { tracksMultilineStrings } from './comments.js';
import { customRulesOf, enabledRules, findingSettings, globMatches, isIgnored, loadConfig } from './config.js';
import { parseDiffWithBinary, parseStagedDiff } from './diff.js';
import { isGeneratedFile } from './generated.js';
import { commitSha, defaultBaseRef, findBase, findBaseFromSha, findRepoRoot, getAllFiles, getBranchPaths, getCommentPrefix, getCommitFiles, getCommits, getDiffText, getStagedPaths, getUntrackedFiles, isOverSizeLimit, linguistIgnoredPaths, MAX_READ_BYTES, parseRange, readCommitMessage, readFilesAtRevision, readFirstLine, readFirstLineAtRevision, readSourceLines, refExists, requireCommits, SlopCheckError, trackedPaths } from './git.js';
import { getExtension, getLanguage, getRuleExtension, isExampleFile, isExtensionlessPath, isFixtureFile, isTestFile } from './languages.js';
import { changedCells, readNotebook } from './notebooks.js';
import { createNpmScriptReader, isChangelogFile } from './npm-scripts.js';
import { RULES, fileStem, isMarkdownFile, isTestDeclaration, sourceStemOfTest } from './rules.js';
import { scoreFindings } from './score.js';
import { hasStringBlocks } from './string-blocks.js';

// Enough for a licence block and a `//go:build` line ahead of the marker.
const HEADER_LINES = 40;

export function emptyRangeMessage({ base, head }) {
  return `"${head}" holds no commits that "${base}" lacks. Is the range in the right order?`;
}

// `settings` comes from `findingSettings()`.
export function applySettings(findings, settings) {
  if (settings.size === 0) {
    return findings;
  }
  return findings.map((finding) => (settings.has(finding.rule) ? attachLineText({ ...finding, ...settings.get(finding.rule) }, finding.lineText, finding.hasSecret) : finding));
}

// The added lines at the top of the file. A hunk further down says nothing about the header.
function topLines(lines) {
  const gap = lines.findIndex((line, index) => line.number !== index + 1);
  return gap === -1 ? lines : lines.slice(0, gap);
}

// The lines to look for a generated-code header in. A file a change modifies keeps its
// header above the diff, so it is read from the working tree; a file that is gone from it
// still has the lines the diff added.
function headerLines(root, file) {
  try {
    return readFileSync(join(root, file.path), 'utf8').split('\n', HEADER_LINES);
  } catch {
    return topLines(file.lines);
  }
}

function readFromDisk(root, paths, scanStats, sparse, binary) {
  const files = readFilesAtRevision(root, ':0', paths.filter((path) => sparse.has(path)), { stats: scanStats, binary });
  for (const path of paths) {
    if (sparse.has(path)) continue;
    const lines = readSourceLines(root, path);
    if (lines) {
      files.set(path, lines);
    } else if (isOverSizeLimit(root, path)) {
      scanStats.skippedLarge += 1;
    } else if (binary && existsSync(join(root, path))) {
      binary.push(path);
    }
  }
  return files;
}

function countScannedLines(files) {
  let count = 0;
  for (const file of files) {
    for (const line of file.lines) {
      if (line.text.trim() !== '' && line.text.length <= MAX_LINE_LENGTH) {
        count += 1;
      }
    }
  }
  return count;
}

function countTestDeclarations(lines) {
  let count = 0;
  for (const line of lines) {
    const text = typeof line === 'string' ? line : line.text;
    if (isTestDeclaration(text)) {
      count += 1;
    }
  }
  return count;
}

function fileHidesRemovedTest(root, path, revision, sparse, isStdin, knownRuleIds) {
  if (isStdin) {
    return false;
  }
  const lines = sparse.has(path) || revision
    ? readFilesAtRevision(root, revision || ':0', [path]).get(path)
    : readSourceLines(root, path);
  if (!lines) {
    return false;
  }
  const ignored = ignoredRulesForFile(markerContext(path, lines).lines, knownRuleIds);
  return ignored === 'all' || ignored?.has('removed-test');
}

// A change that drops more tests than it adds. `--all` reads current files, so it
// has no removed lines to count (#926).
function findRemovedTestFindings({
  mode, fileChanges, files, config, languages, isSelected, root, revision, sparse, isStdin, knownRuleIds,
}) {
  if (mode === 'all' || mode === 'stdin-file' || mode === 'commit-msg') {
    return [];
  }
  const counts = new Map();
  // By name only, since `cart.test.js` can test `cart.ts` and can sit in another folder.
  const deletedSources = new Set(fileChanges
    .filter((file) => file.deleted && !isTestFile(file.path, languages) && getLanguage(file.path, '', languages) !== null)
    .map((file) => fileStem(file.path)));
  const addCount = (path, added, removed, deleted) => {
    if (!isSelected(path) || !isTestFile(path, languages) || isFixtureFile(path) || isExampleFile(path)) {
      return;
    }
    if (getLanguage(path, '', languages) === null) {
      return;
    }
    const current = counts.get(path) || { added: 0, removed: 0, deleted: false };
    current.added += added;
    current.removed += removed;
    current.deleted ||= deleted;
    counts.set(path, current);
  };
  for (const file of fileChanges) {
    addCount(file.path, countTestDeclarations(file.lines), countTestDeclarations(file.removedLines), file.deleted);
  }
  const inDiff = new Set(fileChanges.map((file) => file.path));
  for (const file of files) {
    if (!inDiff.has(file.path)) {
      addCount(file.path, countTestDeclarations(file.lines), 0, false);
    }
  }

  let added = 0;
  let removed = 0;
  const lost = [];
  for (const [path, count] of counts) {
    if (count.deleted && deletedSources.has(sourceStemOfTest(path))) {
      continue;
    }
    added += count.added;
    removed += count.removed;
    if (count.removed > count.added) {
      lost.push(path);
    }
  }
  if (removed <= added) {
    return [];
  }

  const rule = RULES.find(({ id }) => id === 'removed-test');
  const findings = [];
  for (const path of lost.sort()) {
    const fileEnabled = enabledRules(config, path);
    if (!fileEnabled.has('removed-test')) {
      continue;
    }
    if (fileHidesRemovedTest(root, path, revision, sparse, isStdin, knownRuleIds)) {
      continue;
    }
    findings.push({ rule: rule.id, weight: rule.weight, message: rule.message, file: path, ...findingSettings(config, path).get(rule.id) });
  }
  return findings;
}

function runCommitMessageCheck(options) {
  if (!options.commitMsg) {
    throw new SlopCheckError('--commit-msg needs a commit message file');
  }
  let config = options.config;
  if (!config) {
    try {
      config = loadConfig(findRepoRoot(options.cwd));
    } catch {
      config = loadConfig(options.cwd);
    }
  }
  const customRules = customRulesOf(config);
  const enabled = enabledRules(config);
  const settings = findingSettings(config);
  const commentPrefix = getCommentPrefix(options.cwd);
  const message = readCommitMessage(resolve(options.cwd, options.commitMsg), options.commitMsg, commentPrefix);
  const stats = { suppressed: 0 };
  const findings = applySettings(checkCommit({ sha: 'message', message }, enabled, stats, customRules), settings);
  const addedLines = message.split('\n').filter((line) => line.trim() !== '').length;
  const score = scoreFindings(findings, addedLines);
  return {
    base: null,
    baseMissing: false,
    mode: 'commit-msg',
    files: 0,
    addedLines,
    findings,
    suppressed: stats.suppressed,
    suppressedFiles: 0,
    score: score.score,
    label: score.label,
    color: score.color,
  };
}

// git reports the repository root with symlinks resolved, so the working folder is resolved
// the same way before the two are compared (macOS keeps temp folders behind `/var`). The native
// call also gives one spelling for `RUNNER~1` on Windows and for another letter case.
function physicalPath(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

// A glob or a deleted file cannot be resolved as a whole. Keep that suffix and resolve
// the existing prefix so a symlink to the checkout has the same spelling as Git's root.
function physicalPrefix(path, prefix = path) {
  while (!existsSync(prefix) && dirname(prefix) !== prefix) {
    prefix = dirname(prefix);
  }
  return join(physicalPath(prefix), path.slice(prefix.length));
}

// Git gives the real folder of a checkout that is reached through a symlink. Inside the checkout nothing is
// resolved, because Git lists a symlink there under its own name.
function pathInCheckout(path, root) {
  if (path === root || path.startsWith(root + sep)) return path;
  let checkout = null;
  for (let folder = path; dirname(folder) !== folder; folder = dirname(folder)) {
    if (physicalPath(folder) === root) checkout = folder;
  }
  return checkout === null ? null : join(root, path.slice(checkout.length));
}

// The path from the repository root, so `ignore` and `overrides` match an absolute name, `./a.js` and a
// name typed in a subfolder. The file may not exist yet, so its folder is what gets resolved.
export function repoPathOf(name, root, cwd, flag) {
  const target = resolve(physicalPath(cwd), name);
  const path = relative(physicalPath(root), physicalPrefix(target, dirname(target)));
  if (path === '' || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) {
    throw new SlopCheckError(`${flag} "${name}" must be a file inside the repository`);
  }
  return path.split(sep).join('/');
}

// `--path` values are read from the folder the command runs in. Scopes and file names are both
// made absolute, so `--path ..` covers the checkout and a `*` in an ancestor folder, such as
// `--path '../*/src'`, can match it. A value keeps the file it names and every file in the
// folder it names. `*` and `**` work as in `ignore`, through the same matcher.
export function makePathFilter(root, cwd, paths = []) {
  if (paths.length === 0) return () => true;
  const base = resolve(physicalPath(root));
  const folder = physicalPath(cwd);
  const patterns = paths.map((value) => {
    const path = resolve(folder, value);
    const inside = pathInCheckout(path, base);
    if (inside !== null) return inside.split(sep).join('/');
    const wildcard = path.search(/[*?]/);
    const prefix = wildcard === -1 ? path : dirname(path.slice(0, wildcard + 1));
    return physicalPrefix(path, prefix).split(sep).join('/');
  });
  // The root of a drive on Windows is `C:/`.
  if (patterns.some((pattern) => /^(?:[A-Za-z]:)?\/$/.test(pattern))) return () => true;
  return (path) => {
    const file = resolve(base, path);
    const target = (pathInCheckout(file, base) ?? physicalPrefix(file)).split(sep).join('/');
    return patterns.some((pattern) => globMatches(pattern, target) || globMatches(`${pattern}/**`, target));
  };
}

// The `--path` values for the report header. They start at the repository root, like every file name in
// the report, so `--path .` in two packages gives two different headers.
function pathsFromRoot(root, cwd, paths) {
  const base = resolve(physicalPath(root));
  const names = paths.map((value) => {
    const inside = pathInCheckout(resolve(physicalPath(cwd), value), base);
    return inside === null ? value : relative(base, inside).split(sep).join('/');
  });
  // The root itself leaves nothing out.
  return names.includes('') ? [] : names;
}

export function runCheck(options) {
  let baseline = openBaseline(options);
  if (options.mode === 'commit-msg') {
    return runCommitMessageCheck(options);
  }
  const isStdin = options.mode === 'stdin';
  const isStdinFile = options.mode === 'stdin-file';
  // A stdin diff names files relative to the repository root. Resolve `--path` from the
  // working folder against that same root, so running from a package subfolder still
  // selects its files; outside a repository the working folder is the best root we have.
  let scopeRoot = isStdin || isStdinFile ? options.cwd : findRepoRoot(options.cwd);
  let inRepo = true;
  if (isStdin || isStdinFile) {
    try {
      scopeRoot = findRepoRoot(options.cwd);
    } catch {
      inRepo = false;
    }
  }
  const root = isStdin ? options.cwd : scopeRoot;
  const config = options.config || loadConfig(root);
  // A report from any mode could replace the configured baseline (#720).
  if (options.output !== undefined && config.baseline
      && physicalPath(resolve(options.cwd, options.output)) === physicalPath(resolve(scopeRoot, config.baseline))) {
    throw new SlopCheckError('--output and the baseline must be two different files');
  }
  if (!baseline && (options.mode === 'all' || isStdinFile) && config.baseline) {
    baseline = openRepoBaseline(scopeRoot, config.baseline);
  }
  const enabled = enabledRules(config);
  const range = options.mode === 'branch' ? parseRange(options.ref) : null;
  let head = 'HEAD';
  let revision = null;
  if (options.mode === 'staged') {
    revision = ':0';
  } else if (options.committedOnly && options.mode === 'branch') {
    revision = 'HEAD';
  }
  let sparse = new Set();
  const firstLineCache = new Map();
  const firstLineOf = (path, fileLines = null) => {
    if (!isExtensionlessPath(path)) return '';
    if (firstLineCache.has(path)) return firstLineCache.get(path);
    let line = '';
    if (fileLines?.[0]?.number === 1) {
      line = fileLines[0].text;
    } else if (!isStdin && !isStdinFile) {
      const source = sparse.has(path) ? ':0' : revision;
      line = source ? readFirstLineAtRevision(root, source, path) : readFirstLine(root, path);
    }
    firstLineCache.set(path, line);
    return line;
  };
  const inPaths = makePathFilter(scopeRoot, options.cwd, options.paths);
  const readsNotebooks = options.notebooks && ['all', 'staged', 'branch', 'stdin-file'].includes(options.mode);
  const { languages } = config;
  const isNotebook = (path) => readsNotebooks && getExtension(path, languages) === 'ipynb';
  const isSelected = (path) => inPaths(path) && !isIgnored(path, config);
  const isChecked = (path, fileLines = null) => isSelected(path)
    && (getLanguage(path, firstLineOf(path, fileLines), languages) !== null || isNotebook(path));

  let base = null;
  let baseMissing = false;
  let emptyRange = null;
  let files;
  let commits = [];
  const scanStats = { skippedLarge: 0 };
  let binaryPaths = [];
  let fileChanges = [];

  if (isStdinFile) {
    const text = options.stdinText || '';
    const path = repoPathOf(options.stdinFilename, scopeRoot, options.cwd, '--stdin-filename');
    const lines = text.split('\n').map((line, index) => ({ number: index + 1, text: line.replace(/\r$/, '') }));
    files = isChecked(path, lines) ? [{ path, lines, firstLine: firstLineOf(path, lines) }] : [];
  } else if (isStdin) {
    const diffText = options.diffText || '';
    // Plain `diff -r` names a binary file on a line of its own, with no hunk.
    if (diffText.trim() !== '' && !/^(?:diff --git |@@ |Binary files .* differ$|GIT binary patch$)/m.test(diffText)) {
      throw new SlopCheckError('--stdin input is not a unified diff');
    }
    const parsed = parseDiffWithBinary(diffText);
    fileChanges = parsed.fileChanges;
    files = parsed.files
      .filter((file) => isChecked(file.path, file.lines))
      .map((file) => (isExtensionlessPath(file.path) ? { ...file, firstLine: firstLineOf(file.path, file.lines) } : file));
    binaryPaths = parsed.binaryPaths.filter((path) => isChecked(path));
  } else if (options.mode === 'all') {
    const tracked = trackedPaths(root);
    sparse = tracked.sparse;
    files = getAllFiles(root, tracked, isChecked, scanStats)
      .map((file) => (isExtensionlessPath(file.path) ? { ...file, firstLine: firstLineOf(file.path, file.lines) } : file));
  } else if (options.mode === 'staged') {
    const { files: staged, binaryPaths: stagedBinary, merging, fileChanges: stagedChanges } = parseStagedDiff(root, options.ignoreWhitespace);
    // A merge brings in tests that the other branch removed, and nobody here deleted those.
    fileChanges = merging ? [] : stagedChanges;
    files = staged
      .filter((file) => !isNotebook(file.path) && isChecked(file.path, file.lines))
      .map((file) => (isExtensionlessPath(file.path) ? { ...file, firstLine: firstLineOf(file.path, file.lines) } : file));
    binaryPaths = stagedBinary.filter((path) => !isNotebook(path) && isChecked(path));
    if (readsNotebooks) {
      const candidates = merging ? staged.map((file) => file.path) : getStagedPaths(root);
      const paths = candidates.filter((path) => isNotebook(path) && isChecked(path));
      const notebookBinary = [];
      for (const [path, lines] of readFilesAtRevision(root, ':0', paths, { stats: scanStats, binary: notebookBinary })) {
        files.push({ path, lines });
      }
      binaryPaths.push(...notebookBinary);
    }
  } else {
    // A range names both ends, so it also works on a new branch without commits.
    if (!range) requireCommits(root);
    if (options.baseSha) {
      base = findBaseFromSha(root, options.baseSha, options.headSha);
    } else if (range) {
      base = findBase(root, range.base, range.head);
      if (base === null) {
        emptyRange = { base: range.base, head: range.head };
      }
      head = commitSha(root, range.head);
      revision = head;
    } else if (options.ref) {
      base = findBase(root, options.ref);
    } else if (config.base) {
      const candidate = refExists(root, config.base)
        ? config.base
        : !config.base.startsWith('origin/') && refExists(root, `origin/${config.base}`)
          ? `origin/${config.base}`
          : config.base;
      try {
        base = findBase(root, candidate);
      } catch (error) {
        if (error instanceof SlopCheckError && error.message.startsWith(`unknown base "${candidate}"`)) {
          const configFile = config.files?.[config.files.length - 1];
          const source = configFile ? ` (from "base" in ${configFile})` : ' (from "base" in config)';
          error.message = `${error.message}${source}`;
        }
        throw error;
      }
    } else {
      const detected = defaultBaseRef(root);
      if (detected === null) {
        baseMissing = true;
      } else {
        base = findBase(root, detected);
      }
    }
    const diffText = getDiffText(root, {
      mode: 'branch',
      base: base ? base.sha : null,
      head: range ? head : undefined,
      committedOnly: options.committedOnly,
      ignoreWhitespace: options.ignoreWhitespace,
    });
    const parsed = parseDiffWithBinary(diffText);
    fileChanges = parsed.fileChanges;
    // A package.json outside a sparse checkout is only in the index, so a file with an npm command needs the list too.
    if (!revision && parsed.files.some((file) => !existsSync(join(root, file.path)) || file.lines.some((line) => line.text.includes('npm run')))) {
      sparse = trackedPaths(root).sparse;
    }
    files = parsed.files.filter((file) => !isNotebook(file.path) && isChecked(file.path, file.lines))
      .map((file) => (isExtensionlessPath(file.path) ? { ...file, firstLine: firstLineOf(file.path, file.lines) } : file));
    binaryPaths = parsed.binaryPaths.filter((path) => !isNotebook(path) && isChecked(path));
    if (readsNotebooks) {
      const baseSha = base ? base.sha : null;
      const revision = range ? head : options.committedOnly ? 'HEAD' : null;
      const notebooks = getBranchPaths(root, baseSha, revision).filter(({ path }) => isNotebook(path) && isChecked(path));
      const notebookBinary = [];
      const heads = revision
        ? readFilesAtRevision(root, revision, notebooks.map(({ path }) => path), { stats: scanStats, binary: notebookBinary })
        : readFromDisk(root, notebooks.map(({ path }) => path), scanStats, sparse, notebookBinary);
      binaryPaths.push(...notebookBinary);
      const basePaths = notebooks.filter(({ path, basePath }) => basePath && heads.has(path)).map(({ basePath }) => basePath);
      // The base copy is only compared, and it can be over the limit when this change cleared its outputs.
      const bases = readFilesAtRevision(root, baseSha || 'HEAD', basePaths, {
        maxBytes: MAX_READ_BYTES,
        read: (path, lines) => readNotebook(path, lines).files,
      });
      for (const { path, basePath } of notebooks) {
        if (!heads.has(path)) continue;
        files.push({ path, lines: heads.get(path), baseCells: bases.get(basePath) || [] });
      }
    }
    // A branch run reads the diff, so a file that was never added was not checked at all.
    // Only the CLI asks for this: in the Action an untracked file was made by an earlier
    // workflow step, not written in the pull request. A range compares committed history only.
    if (options.untracked && !range) {
      const seen = new Set(files.map((file) => file.path));
      // A report from the previous run must not change the score on the next one.
      const output = options.output ? physicalPath(resolve(options.cwd, options.output)) : null;
      const keep = (path) => !seen.has(path) && (!output || resolve(root, path) !== output) && isChecked(path);
      files = [...files, ...getUntrackedFiles(root, keep, scanStats)];
    }
    commits = base && options.commits !== false ? getCommits(root, base.sha, head) : [];
  }

  // A staged check scores the index and the Action or a range scores commits, so those copies
  // are read and not the files on disk. Both the header check and the rules need the text.
  const checkedPaths = new Set(files.map((file) => file.path));
  binaryPaths = [...new Set(binaryPaths)].filter((path) => !checkedPaths.has(path));
  const markedBinary = isStdin || binaryPaths.length === 0 ? new Map() : linguistIgnoredPaths(root, binaryPaths, revision);
  const skippedBinary = binaryPaths.filter((path) => !markedBinary.has(path)).length;
  const marked = isStdin || !inRepo ? new Map() : linguistIgnoredPaths(scopeRoot, files.map(file => file.path), revision);
  files = files.filter(file => !marked.has(file.path));
  const sourcePaths = files.map((file) => file.path).filter((path) =>
    !isNotebook(path) && (revision || (options.mode === 'branch' && sparse.has(path))));
  const sources = readFilesAtRevision(root, revision || ':0', sourcePaths);

  // Many generated files are named by a comment line, not by their path, so the skip comes after
  // the paths are known and the header has been read (#152, #262).
  files = files.filter((file) => {
    // A Markdown heading starts with `#` too, and prose has no generated-code marker.
    if (getLanguage(file.path, file.firstLine, languages)?.style === 'text') {
      return true;
    }
    let lines = topLines(file.lines);
    if (revision || sparse.has(file.path)) {
      lines = (sources.get(file.path) || lines).slice(0, HEADER_LINES);
    } else if (options.mode !== 'all' && !isStdin && !isStdinFile) {
      lines = headerLines(root, file);
    }
    return !isGeneratedFile(file.path, lines, languages);
  });

  const customRules = customRulesOf(config);
  const knownRuleIds = knownIdsFor(customRules);
  const hasOverrides = Boolean(config.overrides?.length);
  const settings = findingSettings(config);
  const canCheckNpm = !isStdin && !isStdinFile && (hasOverrides || enabled.has('missing-npm-script'));
  const npmReader = canCheckNpm ? createNpmScriptReader({ root, revision, sparse }) : null;
  const isNpmCandidate = (path, lines, firstLine = '') => npmReader !== null
    && (isNotebook(path) || isMarkdownFile({ extension: getRuleExtension(path, firstLine, languages) }))
    // Their code examples are not Markdown fences, so a command in a JSON example would count.
    && !['rst', 'adoc'].includes(getExtension(path, languages))
    && !isTestFile(path, languages) && !isFixtureFile(path) && !isExampleFile(path)
    && !isChangelogFile({ path })
    && lines.some((line) => line.text.includes('npm'));
  if (npmReader) {
    const manifestUsers = [];
    for (const file of files) {
      if (!isNpmCandidate(file.path, file.lines, file.firstLine)) continue;
      const fileEnabled = hasOverrides ? enabledRules(config, file.path) : enabled;
      if (fileEnabled.has('missing-npm-script')) manifestUsers.push(file.path);
    }
    if (manifestUsers.length > 0) npmReader.preload(manifestUsers);
  }
  const unusedIgnores = options.reportUnusedIgnores ? [] : null;
  const collectUnusedIgnores = (path, parts) => {
    const rules = hasOverrides ? enabledRules(config, path) : enabled;
    unusedIgnores.push(...findUnusedIgnores(parts, rules, customRules).map((marker) => ({ file: path, ...marker })));
  };
  let findings = [];
  const checkedFiles = [];
  const notebookWarnings = [];
  const stats = { suppressed: 0 };
  let ignoredFiles = marked.size;
  let suppressedFiles = 0;
  for (const file of files) {
    if (isNotebook(file.path)) {
      const notebook = readNotebook(file.path, file.lines);
      if (notebook.warning) {
        notebookWarnings.push(notebook.warning);
        continue;
      }
      const fileEnabled = hasOverrides ? enabledRules(config, file.path) : enabled;
      const fileSettings = hasOverrides ? findingSettings(config, file.path) : settings;
      const npmScripts = fileEnabled.has('missing-npm-script') && isNpmCandidate(file.path, file.lines)
        ? npmReader.scriptsFor(file.path)
        : null;
      const notebookParts = npmScripts
        ? notebook.files.map((cell) => (cell.type === 'markdown' ? { ...cell, npmScripts } : cell))
        : notebook.files;
      if (unusedIgnores) collectUnusedIgnores(file.path, notebookParts);
      const allLines = notebook.files.flatMap((cell) => markerContext(cell.path, cell.lines).lines);
      // A file marker in one cell counts for the whole notebook, as it does for a source file.
      const ignored = ignoredRulesForFile(allLines, knownRuleIds);
      const isSkipped = ignored === 'all';
      if (isSkipped) {
        ignoredFiles += 1;
        suppressedFiles += 1;
        if (!fileEnabled.has('unexplained-ignore')) continue;
      }
      const cells = file.baseCells ? changedCells(notebookParts, file.baseCells) : notebookParts;
      if (file.baseCells && cells.length === 0) continue;
      if (!isSkipped) checkedFiles.push({ path: file.path, lines: cells.flatMap((cell) => cell.lines) });
      for (const cell of cells) {
        for (const finding of checkFile({ ...cell, fileIgnored: ignored }, fileEnabled, baseline, file.path, stats, customRules)) {
          findings.push(attachLineText({
            ...finding,
            file: file.path,
            cell: cell.cell,
            ...fileSettings.get(finding.rule),
          }, finding.lineText, finding.hasSecret));
        }
      }
      continue;
    }
    // The whole file is read for the markers, so a marker on an unchanged line counts. Only
    // languages that track multi-line strings pass it on as comment context.
    let wholeFile = null;
    if (isStdinFile) {
      wholeFile = file.lines;
    } else if (options.mode !== 'all' && !isStdin) {
      // Only context for the changed lines: without it they are read on their own.
      wholeFile = revision || sparse.has(file.path) ? sources.get(file.path) ?? null : readSourceLines(root, file.path);
    }
    const ruleExtension = getRuleExtension(file.path, file.firstLine, languages);
    const fileEnabled = hasOverrides ? enabledRules(config, file.path) : enabled;
    const npmScripts = fileEnabled.has('missing-npm-script') && isNpmCandidate(file.path, file.lines, file.firstLine)
      ? npmReader.scriptsFor(file.path)
      : null;
    if (unusedIgnores) collectUnusedIgnores(file.path, [{ ...file, languages, fenceKnown: true, npmScripts }]);
    // Without the whole file (--stdin) a fence opened above the diff is unseen, so Markdown fences are unknown.
    const fenceKnown = wholeFile !== null || options.mode === 'all';
    const markers = markerContext(file.path, wholeFile || file.lines, fenceKnown, languages);
    const isSkipped = ignoredRulesForFile(markers.lines, knownRuleIds) === 'all';
    if (isSkipped) {
      ignoredFiles += 1;
      suppressedFiles += 1;
      // No marker hides this rule, so the lines of a skipped file are read for it alone.
      if (!fileEnabled.has('unexplained-ignore')) continue;
    }
    const sourceLines = tracksMultilineStrings(ruleExtension) || hasStringBlocks(ruleExtension) ? wholeFile : null;
    const fileSettings = hasOverrides ? findingSettings(config, file.path) : settings;
    if (!isSkipped) checkedFiles.push(file);
    findings.push(...applySettings(
      checkFile({ ...file, languages, sourceLines, markerLines: wholeFile, markerContext: markers, fenceKnown, npmScripts }, fileEnabled, baseline, file.path, stats, customRules),
      fileSettings,
    ));
  }
  // A commit outside the selected paths is not this package's business: its message is
  // scored only when it touched a selected file.
  const hasPaths = (options.paths || []).length > 0;
  const filesByCommit = hasPaths && base ? getCommitFiles(root, base.sha, head) : null;
  for (const commit of commits) {
    if (filesByCommit && !(filesByCommit.get(commit.sha) || []).some(inPaths)) {
      continue;
    }
    findings.push(...applySettings(checkCommit(commit, enabled, stats, customRules), settings));
  }
  findings.push(...findRemovedTestFindings({
    mode: options.mode,
    fileChanges,
    files: checkedFiles,
    config,
    languages,
    isSelected,
    root,
    revision,
    sparse,
    isStdin,
    knownRuleIds,
  }));

  const addedLines = countScannedLines(checkedFiles);
  baseline?.save(checkedFiles.length, isSelected);
  const readsBaseline = baseline && options.updateBaseline === undefined;
  if (readsBaseline) {
    const checkedPaths = new Set(checkedFiles.map((file) => file.path));
    findings = baseline.hideRenamed(findings, (path) => checkedPaths.has(path) || existsSync(join(scopeRoot, path)));
  }
  // An entry for a file or a rule this run left out looks stale and is not.
  const checksAll = options.mode === 'all' && !hasPaths && !options.extraIgnores && !config.onlyRules
    && !config.skipRules?.length && options.notebooks && !scanStats.skippedLarge && !scanStats.missing && notebookWarnings.length === 0;
  if (readsBaseline) {
    baseline.prune(checksAll);
  }
  const score = scoreFindings(findings, addedLines);
  return {
    base: base ? base.name : null,
    ...(range && { range: range.raw }),
    ...(emptyRange && { emptyRange }),
    baseMissing,
    mode: options.mode,
    ...(hasPaths && { paths: pathsFromRoot(scopeRoot, options.cwd, options.paths) }),
    files: checkedFiles.length,
    skippedLarge: scanStats.skippedLarge,
    skippedBinary,
    suppressedFiles,
    ...(readsBaseline && { baselined: baseline.hidden }),
    ...(readsBaseline && checksAll && { staleBaseline: baseline.countStale() }),
    ...(options.pruneBaseline !== undefined && !checksAll && { pruneSkipped: true }),
    suppressed: stats.suppressed,
    ...(unusedIgnores && { unusedIgnores }),
    ignoredFiles,
    notebookWarnings,
    addedLines,
    findings,
    ...(config.customRules && { customRules: config.customRules }),
    score: score.score,
    label: score.label,
    color: score.color,
  };
}
