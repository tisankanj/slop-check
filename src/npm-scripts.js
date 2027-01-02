// Checks literal `npm run <script>` commands in Markdown against applicable package.json manifests.

import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { git, readFilesAtRevision } from './git.js';

// Matches the 1 MiB source-file limit in src/git.js.
const MAX_MANIFEST_BYTES = 1024 * 1024;
const GIT_PATH_CHUNK = 200;

const MISSING = { status: 'missing' };
const UNSAFE = { status: 'unsafe' };

// npm synthesizes `env`, `restart`, and `start` (when server.js exists); stay quiet on all three.
const IMPLICIT_NPM_SCRIPTS = new Set(['env', 'restart', 'start']);

// Generic example names used in docs even inside code blocks or inline code.
const PLACEHOLDER_SCRIPTS = new Set(
  'script script-name script_name scriptname my-script my_script your-script your_script command command-name task task-name name foo bar baz qux foobar example sample demo placeholder etc'.split(' '),
);

// Unquoted prose only checks names with a colon, so words such as `npm run again` and
// `npm run end-to-end tests` stay quiet.
const PROSE_SCRIPT_SHAPE = /:/;
// No setup step is this long, and the patterns below are not meant for such a line.
const MAX_LINE_LENGTH = 1000;

const SHELL_OR_PLAIN_FENCES = new Set(
  ' sh bash zsh shell console terminal shellsession powershell pwsh ps1 cmd bat dos fish ksh dash ash text txt plain'.split(' '),
);
const DISQUALIFYING_FLAGS = new Set([
  '-w', '-ws', '--workspace', '--workspaces', '--include-workspace-root',
  '-C', '--prefix', '-g', '--global', '--if-present', '-h', '--help', '-v', '--version', '-?',
]);
const DISQUALIFYING_PREFIXES = ['-w=', '-C=', '--workspace=', '--workspaces=', '--prefix=', '--if-present='];
const BENIGN_BOOL_FLAGS = new Set([
  '-s', '--silent', '-q', '--quiet', '-d', '-dd', '-ddd', '--verbose', '--silly',
  '--color', '--no-color', '--foreground-scripts', '--no-foreground-scripts',
]);
const BENIGN_VALUE_FLAGS = new Set(['--loglevel', '--script-shell', '--userconfig']);
const BENIGN_INLINE_FLAG = /^--(?:loglevel|script-shell|userconfig|color)=/;
const COMMAND_PREFIXES = new Set(['env', 'cross-env', 'sudo', 'time', 'command', 'then', 'do', 'else', '!']);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

// Matches the fence grammar in src/check.js so block boundaries agree with ignore markers.
const MARKDOWN_FENCE = /^(?:[\s>]|[-*+]\s|\d{1,9}[.)]\s)*(`{3,}|~{3,})(.*)$/;
const ATX_HEADING = /^ {0,3}#{1,6}(?:\s|$)/;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)\s*$/;
const INDENTED_CODE = /^(?: {4}|\t)/;
const LIST_OR_QUOTE = /^\s*(?:>|[-*+]\s|\d{1,9}[.)]\s)/;
const SHELL_PROMPT = /^\s*(?:PS(?:\s[^>\r\n]*)?>|\$|>|%)\s+/;
// Lowercase `cd`/`pushd` avoids matching prose acronyms such as `CI/CD`.
const FOLDER_CHANGE_PROSE = /(?:^|[\s`'"(;>&|])(?:(?:cd|pushd)\s+(?:["'][^"']+["']|[^\s;|&)`'"]+)|[Ss]et-[Ll]ocation\s+(?:["'][^"']+["']|[^\s;|&)`'"]+))/;
const WORKING_DIR_LINE = /^\s*(?:-\s+)?working-directory\s*:/i;
const LITERAL_SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9:._-]*$/;
const FOLDER_HINT_PREP = /(?:^|[\s([,;:-])(?:in|inside|from|under|within)(?:\s+the)?\s+\[?$/i;
const FOLDER_HINT_NOUN = /^\s+(?:directory|dir|folder|subfolder|subdirectory|workspace|package)\b/i;
const FOLDER_SEGMENT = /^(?:\.\.|(?:@?[A-Za-z0-9]|[._][A-Za-z0-9])[A-Za-z0-9._-]*)$/;
const FILE_EXT_ENDING = /\.[A-Za-z][A-Za-z0-9]{0,9}$/;
const ACRONYM_PAIR = /^[A-Z]{2,}\/[A-Z]{2,}$/;

export function isChangelogFile(file) {
  return /^changelog(?:\.|$)/.test(file.path.split('/').pop().toLowerCase());
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function physicalPath(path) {
  try { return realpathSync.native(path); } catch { return null; }
}

function isWithinRoot(realRoot, target) {
  if (!realRoot || !target) return false;
  const rel = relative(realRoot, target);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function ancestorDirs(filePath) {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0')
      || filePath.startsWith('/') || /^[A-Za-z]:/.test(filePath)) {
    return null;
  }
  const parts = filePath.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return null;
  return parts.map((_, i) => parts.slice(0, parts.length - 1 - i).join('/'));
}

function manifestPathFor(dir) {
  return dir ? `${dir}/package.json` : 'package.json';
}

function parseManifestText(text) {
  let data;
  try { data = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return UNSAFE; }
  if (!isPlainObject(data)) return UNSAFE;
  if (data.scripts === undefined) return { status: 'ok', scripts: new Set() };
  if (!isPlainObject(data.scripts) || !Object.values(data.scripts).every((v) => typeof v === 'string')) {
    return UNSAFE;
  }
  return { status: 'ok', scripts: new Set(Object.keys(data.scripts)) };
}

function parseManifestBuffer(buffer) {
  if (buffer.length > MAX_MANIFEST_BYTES || buffer.subarray(0, 8000).includes(0)) return UNSAFE;
  return parseManifestText(buffer.toString('utf8'));
}

// Reads manifests from index (:0) or a commit revision in batches, reusing readFilesAtRevision.
// Git failures and non-regular entries (symlinks, directories, conflicts) degrade quietly to UNSAFE.
function loadRevisionManifests(root, revision, paths, cache, counter) {
  const pending = paths.filter((path) => !cache.has(path));
  if (pending.length === 0) return;

  const isIndex = revision === ':0';
  const regular = [];
  for (let start = 0; start < pending.length; start += GIT_PATH_CHUNK) {
    const chunk = pending.slice(start, start + GIT_PATH_CHUNK);
    let output;
    try {
      const args = isIndex
        ? ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', ...chunk]
        : ['--literal-pathspecs', 'ls-tree', '-z', revision, '--', ...chunk];
      output = git(args, root);
    } catch {
      chunk.forEach((path) => cache.set(path, UNSAFE));
      continue;
    }
    const wanted = new Set(chunk);
    const seen = new Set();
    for (const entry of output.split('\0')) {
      const tab = entry.indexOf('\t');
      if (tab === -1) continue;
      const path = entry.slice(tab + 1);
      if (isIndex && !wanted.has(path)) {
        // A nested index entry means a candidate manifest path is a directory, not a file.
        const dirManifest = chunk.find((candidate) => path.startsWith(`${candidate}/`));
        if (dirManifest) { cache.set(dirManifest, UNSAFE); seen.add(dirManifest); }
        continue;
      }
      const [mode, second, third] = entry.slice(0, tab).split(' ');
      const ok = (mode === '100644' || mode === '100755') && (isIndex ? third === '0' && !seen.has(path) : second === 'blob');
      if (ok) regular.push(path);
      else cache.set(path, UNSAFE);
      seen.add(path);
    }
    for (const path of chunk) {
      if (!seen.has(path) && !cache.has(path)) cache.set(path, MISSING);
    }
  }

  const toRead = regular.filter((path) => !cache.has(path));
  if (toRead.length === 0) return;
  let loaded;
  try {
    loaded = readFilesAtRevision(root, revision, toRead, {
      read: (_, lines) => {
        counter.reads += 1;
        return parseManifestText(lines.map((line) => line.text).join('\n'));
      },
    });
  } catch {
    toRead.forEach((path) => cache.set(path, UNSAFE));
    return;
  }
  for (const path of toRead) {
    // Regular blobs omitted by readFilesAtRevision were over the size limit or binary.
    cache.set(path, loaded.get(path) ?? UNSAFE);
  }
}

// Lists every package.json of the snapshot. Without a revision that is the working tree.
function listManifests(root, revision) {
  try {
    if (revision && revision !== ':0') {
      return git(['ls-tree', '-r', '-z', '--name-only', revision], root).split('\0')
        .filter((path) => path === 'package.json' || path.endsWith('/package.json'));
    }
    const untracked = revision ? [] : ['--others', '--exclude-standard'];
    return git(['ls-files', '-z', '--cached', ...untracked, '--', ':(glob)**/package.json'], root).split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

// Reads each applicable package.json at most once per run, respecting source snapshot,
// repository boundary, symlinks and the 1 MiB file size limit.
export function createNpmScriptReader({ root, revision = null, sparse = new Set() }) {
  const realRoot = revision ? null : physicalPath(root);
  const manifestCache = new Map();
  const dirCache = new Map([['', 'ok']]);
  const resolvedByDir = new Map();
  const belowByDir = new Map();
  let allManifests = null;
  const counter = { reads: 0 };

  function dirStatusOnDisk(dir) {
    if (dirCache.has(dir)) return dirCache.get(dir);
    const slash = dir.lastIndexOf('/');
    const parent = dirStatusOnDisk(slash === -1 ? '' : dir.slice(0, slash));
    if (parent !== 'ok') { dirCache.set(dir, parent); return parent; }
    const fullDir = join(root, dir);
    let status;
    try {
      const stats = lstatSync(fullDir);
      // Never walk through symlinked folders or out of the repository boundary.
      status = !stats.isSymbolicLink() && stats.isDirectory() && isWithinRoot(realRoot, physicalPath(fullDir)) ? 'ok' : 'unsafe';
    } catch (error) {
      status = error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'missing' : 'unsafe';
    }
    dirCache.set(dir, status);
    return status;
  }

  function readDiskManifest(manifestPath) {
    if (manifestCache.has(manifestPath)) return manifestCache.get(manifestPath);
    const fullPath = join(root, manifestPath);
    let entry = UNSAFE;
    let fd;
    try {
      const stats = lstatSync(fullPath);
      if (!stats.isSymbolicLink() && stats.isFile() && stats.size <= MAX_MANIFEST_BYTES
          && isWithinRoot(realRoot, physicalPath(fullPath))) {
        fd = openSync(fullPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
        const fstats = fstatSync(fd);
        if (fstats.isFile() && fstats.size <= MAX_MANIFEST_BYTES) {
          counter.reads += 1;
          entry = parseManifestBuffer(readFileSync(fd));
        }
      }
    } catch (error) {
      entry = fd === undefined && (error.code === 'ENOENT' || error.code === 'ENOTDIR') ? MISSING : UNSAFE;
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* Ignore close errors on a read-only descriptor. */ }
      }
    }
    manifestCache.set(manifestPath, entry);
    return entry;
  }

  function preload(filePaths) {
    const paths = new Set();
    for (const filePath of filePaths) {
      const dirs = ancestorDirs(filePath);
      if (dirs) dirs.forEach((dir) => paths.add(manifestPathFor(dir)));
    }
    if (paths.size === 0) return;
    if (revision) {
      loadRevisionManifests(root, revision, [...paths], manifestCache, counter);
    } else if (sparse.size > 0) {
      const sparsePaths = [...paths].filter((path) => sparse.has(path));
      if (sparsePaths.length > 0) loadRevisionManifests(root, ':0', sparsePaths, manifestCache, counter);
    }
  }

  function readManifest(dir) {
    const manifestPath = manifestPathFor(dir);
    if (manifestCache.has(manifestPath)) return manifestCache.get(manifestPath);
    if (revision || sparse.has(manifestPath)) {
      loadRevisionManifests(root, revision || ':0', [manifestPath], manifestCache, counter);
      return manifestCache.get(manifestPath) || MISSING;
    }
    const dirStatus = dirStatusOnDisk(dir);
    return dirStatus === 'ok' ? readDiskManifest(manifestPath) : (dirStatus === 'unsafe' ? UNSAFE : MISSING);
  }

  // Scripts of the packages below a folder. A README often names one with "in the client folder",
  // in more wordings than can be listed.
  function scriptsBelow(dir) {
    if (belowByDir.has(dir)) return belowByDir.get(dir);
    allManifests ??= listManifests(root, revision);
    const paths = allManifests.filter((path) => path.startsWith(dir ? `${dir}/` : ''));
    const fromGit = revision ? paths : paths.filter((path) => sparse.has(path));
    loadRevisionManifests(root, revision || ':0', fromGit, manifestCache, counter);
    const scripts = new Set();
    for (const path of paths) {
      const entry = readManifest(path.slice(0, -'/package.json'.length));
      entry.scripts?.forEach((name) => scripts.add(name));
    }
    belowByDir.set(dir, scripts);
    return scripts;
  }

  function scriptsFor(filePath) {
    const dirs = ancestorDirs(filePath);
    if (!dirs) return null;
    const key = dirs[0];
    if (resolvedByDir.has(key)) return resolvedByDir.get(key);
    if (!revision && dirStatusOnDisk(key) === 'unsafe') { resolvedByDir.set(key, null); return null; }
    const valid = [];
    for (const dir of dirs) {
      const entry = readManifest(dir);
      if (entry.status === 'unsafe') { resolvedByDir.set(key, null); return null; }
      if (entry.status === 'ok') valid.push(entry.scripts);
    }
    const has = (name) => valid.some((scripts) => scripts.has(name)) || scriptsBelow(key).has(name);
    const combined = valid.length === 0 ? null : { has };
    resolvedByDir.set(key, combined);
    return combined;
  }

  return { preload, scriptsFor, get readCount() { return counter.reads; } };
}

function countQuotes(text) {
  return /^[\s>]*/.exec(text)[0].split('>').length - 1;
}

function stripQuotes(text, count) {
  let out = text;
  for (let i = 0; i < count; i += 1) out = out.replace(/^\s*>\s?/, '');
  return out;
}

function fenceLanguage(info) {
  const trimmed = info.trim();
  if (!trimmed) return '';
  const body = trimmed.startsWith('{') ? trimmed.slice(1).trimStart() : trimmed;
  return (body.split(/[\s},=]/, 1)[0] || '').replace(/^\./, '').toLowerCase();
}

// Single-pass shell command lexer: strips trailing `#` comments, splits on unquoted `;|&()`,
// preserves `$(...)` substitutions, and returns null on unclosed quotes or subshells.
function parseShellCommands(input) {
  const text = input.replace(SHELL_PROMPT, '');
  const commands = [];
  let tokens = [];
  let i = 0;
  let subDepth = 0;

  const endCommand = () => {
    if (tokens.length > 0) { commands.push(tokens); tokens = []; }
  };

  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i += 1;
    if (i >= text.length) break;
    if (text[i] === '#') break;
    if (';|&()'.includes(text[i])) {
      endCommand();
      if ((text[i] === '&' || text[i] === '|') && text[i + 1] === text[i]) i += 1;
      i += 1;
      continue;
    }
    const rawStart = i;
    let value = '';
    let quoted = false;
    let hasExpansion = false;
    let quote = null;
    while (i < text.length) {
      const ch = text[i];
      if (quote === '\'') {
        if (ch === '\'') quote = null;
        else value += ch;
        i += 1;
      } else if (quote === '"') {
        if (ch === '"') { quote = null; i += 1; }
        else if (ch === '\\' && i + 1 < text.length) { value += text[i + 1]; i += 2; }
        else { if (ch === '$' || ch === '`') hasExpansion = true; value += ch; i += 1; }
      } else if (subDepth > 0) {
        if (ch === '(') subDepth += 1;
        else if (ch === ')') subDepth -= 1;
        value += ch;
        i += 1;
      } else if (/\s/.test(ch) || ';|&()'.includes(ch)) {
        break;
      } else if (ch === '\'' || ch === '"') {
        quote = ch;
        quoted = true;
        i += 1;
      } else if (ch === '\\') {
        if (i + 1 >= text.length) { i += 1; break; }
        value += text[i + 1];
        i += 2;
      } else if (ch === '$' && text[i + 1] === '(') {
        // Consume the `$(` opener once so nested paren tracking does not double-count `(`.
        subDepth += 1;
        hasExpansion = true;
        value += '$(';
        i += 2;
      } else {
        if (ch === '$' || ch === '`') hasExpansion = true;
        value += ch;
        i += 1;
      }
    }
    if (quote !== null || subDepth !== 0) return null;
    if (i > rawStart && !(value === '' && !quoted)) {
      tokens.push({ raw: text.slice(rawStart, i), text: value, quoted, hasExpansion });
    }
  }
  endCommand();
  return commands;
}

function commandHeadIndex(tokens) {
  let i = 0;
  while (i < tokens.length && !tokens[i].quoted
    && (COMMAND_PREFIXES.has(tokens[i].text) || ENV_ASSIGNMENT.test(tokens[i].text))) {
    i += 1;
  }
  return i;
}

function isFolderChangeCommands(commands) {
  return commands.some((tokens) => {
    const head = tokens[commandHeadIndex(tokens)];
    return head && !head.quoted && (head.text === 'cd' || head.text === 'pushd' || /^set-location$/i.test(head.text));
  });
}

function hasFolderChangeInCode(text) {
  if (WORKING_DIR_LINE.test(text)) return true;
  const commands = parseShellCommands(text);
  return commands !== null && isFolderChangeCommands(commands);
}

// Splits a non-fenced Markdown line into inline code spans and outside prose while skipping
// HTML comments (`<!-- ... -->`) outside code spans.
function scanMarkdownLine(text, state) {
  const parts = [];
  let proseStart = 0;
  let i = 0;
  const flush = (end) => { if (end > proseStart) parts.push({ kind: 'prose', text: text.slice(proseStart, end) }); };
  while (i < text.length) {
    if (state.inHtmlComment) {
      const close = text.indexOf('-->', i);
      if (close === -1) return parts;
      state.inHtmlComment = false;
      i = close + 3;
      proseStart = i;
    } else if (text[i] === '\\' && text[i + 1] === '`') {
      i += 2;
    } else if (text[i] === '`') {
      let ticks = 1;
      while (text[i + ticks] === '`') ticks += 1;
      let j = i + ticks;
      let close = -1;
      while (j < text.length) {
        if (text[j] === '`') {
          let run = 1;
          while (text[j + run] === '`') run += 1;
          if (run === ticks) { close = j; break; }
          j += run;
        } else {
          j += 1;
        }
      }
      if (close !== -1) {
        flush(i);
        parts.push({ kind: 'code', text: text.slice(i + ticks, close) });
        i = close + ticks;
        proseStart = i;
      } else {
        i += ticks;
      }
    } else if (text.startsWith('<!--', i)) {
      flush(i);
      const close = text.indexOf('-->', i + 4);
      if (close === -1) { state.inHtmlComment = true; return parts; }
      i = close + 3;
      proseStart = i;
    } else {
      i += 1;
    }
  }
  if (!state.inHtmlComment) flush(text.length);
  return parts;
}

// Walks the whole Markdown file once to record fence languages, HTML comments, and section-scoped
// folder changes (a `cd` in a shell block or non-table line applies until the next heading).
export function buildMarkdownNpmContext(lines) {
  const result = new Map();
  let open = null;
  let quotes = 0;
  let isIndented = false;
  let skipFence = false;
  let sectionFolderChange = false;
  let continuationFolderChange = false;
  let prevWasProse = false;
  const htmlState = { inHtmlComment: false };

  for (const { number, text } of lines) {
    const line = { number, text: text.length > MAX_LINE_LENGTH ? '' : text };
    const match = MARKDOWN_FENCE.exec(line.text);
    const isClosing = open !== null && match !== null && match[1][0] === open[0]
      && match[1].length >= open.length && match[2].trim() === '';
    if (open !== null && (countQuotes(line.text) < quotes || (isIndented && !isClosing && /^\S/.test(line.text)))) {
      open = null;
      skipFence = false;
    }
    if (open !== null) {
      prevWasProse = false;
      if (isClosing) {
        open = null;
        skipFence = false;
        result.set(line.number, { skip: true });
      } else if (skipFence || sectionFolderChange) {
        result.set(line.number, { skip: true });
      } else {
        const codeText = stripQuotes(line.text, quotes);
        if (hasFolderChangeInCode(codeText)) {
          sectionFolderChange = true;
          result.set(line.number, { skip: true });
        } else {
          result.set(line.number, { skip: false, inCodeBlock: true, codeText });
        }
      }
      continue;
    }

    if (!htmlState.inHtmlComment && match && !(match[1][0] === '`' && match[2].includes('`'))) {
      open = match[1];
      quotes = countQuotes(line.text);
      isIndented = INDENTED_CODE.test(line.text);
      skipFence = !SHELL_OR_PLAIN_FENCES.has(fenceLanguage(match[2]));
      continuationFolderChange = false;
      prevWasProse = false;
      result.set(line.number, { skip: true });
      continue;
    }

    const parts = scanMarkdownLine(line.text, htmlState);
    if (parts.length === 0) {
      prevWasProse = false;
      result.set(line.number, { skip: true });
      continue;
    }

    const visible = parts.map((part) => part.text).join(' ');
    const continues = /\\\s*$/.test(visible);
    const isUnderline = prevWasProse && SETEXT_UNDERLINE.test(visible);
    if (isUnderline || ATX_HEADING.test(visible)) {
      sectionFolderChange = false;
      continuationFolderChange = false;
    }
    if (isUnderline) {
      prevWasProse = false;
      result.set(line.number, { skip: true });
      continue;
    }
    if (continuationFolderChange) {
      continuationFolderChange = continues;
      prevWasProse = false;
      result.set(line.number, { skip: true });
      continue;
    }
    if (visible.trim() === '') {
      prevWasProse = false;
      result.set(line.number, { skip: true });
      continue;
    }

    const isRawIndented = INDENTED_CODE.test(line.text) && !LIST_OR_QUOTE.test(line.text) && parts.every((p) => p.kind === 'prose');
    if (isRawIndented) {
      prevWasProse = false;
      if (sectionFolderChange || hasFolderChangeInCode(visible)) {
        sectionFolderChange = true;
        continuationFolderChange = continues;
        result.set(line.number, { skip: true });
      } else {
        result.set(line.number, { skip: false, inCodeBlock: true, codeText: visible });
      }
      continue;
    }

    prevWasProse = true;
    const isTableRow = splitTableCells(parts).length > 1;
    if (sectionFolderChange) {
      result.set(line.number, { skip: true });
    } else if (!isTableRow && hasCellFolderChange(parts)) {
      sectionFolderChange = true;
      continuationFolderChange = continues;
      result.set(line.number, { skip: true });
    } else {
      result.set(line.number, { skip: false, inCodeBlock: false, parts });
    }
  }
  return result;
}

function isDisqualifyingFlag(flag) {
  return DISQUALIFYING_FLAGS.has(flag) || DISQUALIFYING_PREFIXES.some((prefix) => flag.startsWith(prefix));
}

function stepBenignFlag(flag) {
  if (BENIGN_BOOL_FLAGS.has(flag) || BENIGN_INLINE_FLAG.test(flag)) return 1;
  return BENIGN_VALUE_FLAGS.has(flag) ? 2 : 0;
}

function isLiteralScriptName(name) {
  return Boolean(name) && name.length <= 200 && LITERAL_SCRIPT_NAME.test(name)
    && !name.includes('..') && !name.endsWith('.') && !name.endsWith(':');
}

function parseNpmRunTokens(tokens, start, isProse) {
  const cleanFlag = (text) => (isProse ? text.replace(/[.,;:!?)}\]]+$/, '') : text);
  let i = start;
  let foundRun = false;
  while (i < tokens.length) {
    const { raw, text, hasExpansion } = tokens[i];
    if (text === 'run' && raw === 'run') { foundRun = true; i += 1; break; }
    if (hasExpansion) return null;
    const flag = cleanFlag(text);
    const step = isDisqualifyingFlag(flag) ? 0 : stepBenignFlag(flag);
    if (!step) return null;
    i += step;
  }
  if (!foundRun) return null;

  let scriptToken = null;
  while (i < tokens.length) {
    const token = tokens[i];
    const flag = cleanFlag(token.text);
    if (flag === '--' || isDisqualifyingFlag(flag) || token.hasExpansion) return null;
    const step = stepBenignFlag(flag);
    if (step) { i += step; continue; }
    if (token.text.startsWith('-')) return null;
    scriptToken = token;
    i += 1;
    break;
  }
  if (!scriptToken) return null;

  const endedProse = isProse && !scriptToken.quoted && /[.,;:!?)}\]]$/.test(scriptToken.text);
  while (!endedProse && i < tokens.length) {
    const { text } = tokens[i];
    const flag = cleanFlag(text);
    if (flag === '--') break;
    if (isDisqualifyingFlag(flag)) return null;
    if (isProse && !text.startsWith('-')) break;
    i += BENIGN_VALUE_FLAGS.has(flag) ? 2 : 1;
  }

  const name = isProse && !scriptToken.quoted ? cleanFlag(scriptToken.text) : scriptToken.text;
  if (!isLiteralScriptName(name)) return null;
  if (PLACEHOLDER_SCRIPTS.has(name.toLowerCase()) || (isProse && !scriptToken.quoted && !PROSE_SCRIPT_SHAPE.test(name))) {
    return null;
  }
  return name;
}

function extractScriptsFromCode(codeText) {
  if (!codeText.includes('npm')) return [];
  const trimmed = codeText.trim();
  if (trimmed.startsWith('{') && trimmed.includes('":')) return [];
  const commands = parseShellCommands(trimmed);
  if (!commands || isFolderChangeCommands(commands)) return [];
  const scripts = [];
  for (const tokens of commands) {
    const head = commandHeadIndex(tokens);
    if (head < tokens.length && tokens[head].raw === 'npm') {
      const script = parseNpmRunTokens(tokens, head + 1, false);
      if (script) scripts.push(script);
    }
  }
  return scripts;
}

function extractScriptsFromProse(proseText) {
  if (!proseText.includes('npm')) return [];
  const scripts = [];
  let plain = '';
  for (let i = 0; i < proseText.length; i += 1) {
    const ch = proseText[i];
    if ((ch === '"' || ch === '\'') && (i === 0 || !/[A-Za-z0-9]/.test(proseText[i - 1]))) {
      const close = proseText.indexOf(ch, i + 1);
      if (close !== -1 && proseText.slice(i + 1, close).includes('npm')) {
        // Skip JSON-style `"key": "npm run ..."` values even outside a JSON fence.
        if (!/:\s*$/.test(proseText.slice(0, i))) scripts.push(...extractScriptsFromCode(proseText.slice(i + 1, close)));
        plain += ';';
        i = close;
        continue;
      }
    }
    plain += ch;
  }
  const normalized = plain.replace(/^(?:\s*(?:>|[-*+]|\d{1,9}[.)])\s+)+/, '');
  for (const chunk of normalized.split(/(?:&&|\|\||[;|])/)) {
    if (!chunk.includes('npm')) continue;
    for (const match of chunk.matchAll(/(?<![\w./-])npm(?=\s)/g)) {
      const tokens = chunk.slice(match.index).trim().split(/\s+/).map((word) => {
        const single = word.length >= 2 && word.startsWith('\'') && word.endsWith('\'');
        const dbl = word.length >= 2 && word.startsWith('"') && word.endsWith('"');
        const text = single || dbl ? word.slice(1, -1) : word;
        return { raw: word, text, quoted: single || dbl, hasExpansion: !single && (text.includes('$') || text.includes('`')) };
      });
      const script = parseNpmRunTokens(tokens, 1, true);
      if (script) scripts.push(script);
    }
  }
  return scripts;
}

function isDifferentRelativeFolder(raw, hasDirNoun) {
  if (!raw || /[\s\\$*?<>[\]{}'",;|=:]/.test(raw) || raw.startsWith('/') || raw.startsWith('~')) {
    return false;
  }
  const trailingSlash = raw.endsWith('/');
  const normalized = raw.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!normalized || normalized === '.') return false;
  const segments = normalized.split('/');
  if (!segments.every((seg) => FOLDER_SEGMENT.test(seg) && (seg === '..' || !seg.includes('..')))) {
    return false;
  }
  if (trailingSlash) return true;
  const last = segments[segments.length - 1];
  if (FILE_EXT_ENDING.test(last)) return false;
  if (raw.includes('/')) return !ACRONYM_PAIR.test(normalized);
  return hasDirNoun && last.toLowerCase() !== 'root';
}

// Splits non-fenced parts on unescaped prose `|` (an even number of preceding backslashes)
// so table cells evaluate hints independently.
function splitTableCells(parts) {
  const cells = [[]];
  for (const part of parts) {
    if (part.kind === 'code' || !part.text.includes('|')) {
      cells[cells.length - 1].push(part);
      continue;
    }
    let start = 0;
    let backslashes = 0;
    for (let i = 0; i < part.text.length; i += 1) {
      const ch = part.text[i];
      if (ch === '\\') {
        backslashes += 1;
        continue;
      }
      if (ch === '|' && backslashes % 2 === 0) {
        if (i > start) cells[cells.length - 1].push({ kind: 'prose', text: part.text.slice(start, i) });
        cells.push([]);
        start = i + 1;
      }
      backslashes = 0;
    }
    if (start < part.text.length) {
      cells[cells.length - 1].push({ kind: 'prose', text: part.text.slice(start) });
    }
  }
  return cells;
}

function hasCellFolderChange(cellParts) {
  return cellParts.some((part) => (part.kind === 'code'
    ? hasFolderChangeInCode(part.text)
    : FOLDER_CHANGE_PROSE.test(part.text)));
}

function hasProseFolderHint(cellParts) {
  for (let i = 1; i < cellParts.length; i += 1) {
    if (cellParts[i].kind !== 'code' || cellParts[i - 1].kind !== 'prose') continue;
    if (!FOLDER_HINT_PREP.test(cellParts[i - 1].text)) continue;
    const next = cellParts[i + 1];
    const hasDirNoun = Boolean(next && next.kind === 'prose' && FOLDER_HINT_NOUN.test(next.text));
    if (isDifferentRelativeFolder(cellParts[i].text, hasDirNoun)) return true;
  }
  return false;
}

export function hasMissingNpmScript(ctx) {
  if (!ctx.npmScripts || !ctx.npmLine || ctx.npmLine.skip || ctx.fenceKnown === false || !ctx.text.includes('npm')) {
    return false;
  }
  const scripts = ctx.npmLine.inCodeBlock
    ? extractScriptsFromCode(ctx.npmLine.codeText)
    : splitTableCells(ctx.npmLine.parts).flatMap((cell) => (hasProseFolderHint(cell) || hasCellFolderChange(cell)
      ? []
      : cell.flatMap((part) => (part.kind === 'code' ? extractScriptsFromCode(part.text) : extractScriptsFromProse(part.text)))));
  return scripts.some((name) => !IMPLICIT_NPM_SCRIPTS.has(name) && !ctx.npmScripts.has(name));
}
