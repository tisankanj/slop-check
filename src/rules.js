// Every rule slop-check knows. Each rule looks at one added line (or one line of a
// commit message) and answers yes or no. Weights: high 5, medium 3, low 1.

import { findStop, isRegexStart, newLineMemory, skipJsxExpression, skipRegexLiteral } from './comments.js';
import { SETTINGS_EXTENSIONS } from './languages.js';
import { hasMissingNpmScript, isChangelogFile } from './npm-scripts.js';

export const EM_DASH = String.fromCharCode(0x2014);

const HIGH = 5;
const MEDIUM = 3;
const LOW = 1;

const TYPESCRIPT_EXTENSIONS = ['ts', 'tsx', 'mts', 'cts'];
const JAVASCRIPT_EXTENSIONS = ['js', 'jsx', 'mjs', 'cjs', ...TYPESCRIPT_EXTENSIONS, 'vue', 'svelte', 'astro'];

// A test that cannot fail tests nothing (#186). The assertions name the literal
// `true`; `expect(result).toBe(true)` and `assert result` compare a real value
// and stay clean, and `it.todo` is Jest's own way to list a planned test.
// A quoted name may hold escapes, but the two alternatives must not both eat a
// backslash or a long escaped name backtracks exponentially (codex P1 on #199).
const PLACEHOLDER_TEST_ASSERTIONS = [
  // The matcher argument has to be the whole `true` literal: `true?` also matched a
  // variable named `tru`, which can be false (codex P2 on #199). Both sides of an
  // equality have to be the same literal: strings are replaced with `""`, so
  // `expect('a').toBe('b')` would otherwise look equal.
  /\b(?:expect|assert)\s*\(\s*(-?\d+(?:\.\d+)?|true|false)\s*\)\.(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)/,
  /\b(?:expect|assert)\s*\(\s*true\s*\)\.toBeTruthy\s*\(\s*true\s*\)/,
  /\bexpect\s*\(\s*true\s*\)\.toBeTruthy\s*\(\s*\)/,
  /\bexpect\s*\(\s*false\s*\)\.toBeFalsy\s*\(\s*\)/,
  /\bexpect\s*\(\s*true\s*\)\.to\.be\.true(?![\w$])/,
  /\bexpect\s*\(\s*(-?\d+(?:\.\d+)?|true|false)\s*\)\.to\.equal\s*\(\s*\1\s*\)/,
  /\bassert\.(?:strictEqual|equal|deepStrictEqual|deepEqual)\s*\(\s*(-?\d+(?:\.\d+)?|true|false)\s*,\s*\1\s*\)/,
  /\bassert(?:\.(?:ok|isTrue))?\s*\(\s*true\s*\)/,
  /\bassertTrue\s*\(\s*true\s*\)/,
  /\bAssert\.(?:True|IsTrue)\s*\(\s*true\s*\)/,
  /\b(?:assert|require)\.True\s*\(\s*[A-Za-z_$][\w$]*\s*,\s*true\s*\)/,
  /\bassert!\s*\(\s*true\s*\)/,
  /\bXCTAssertTrue\s*\(\s*true\s*\)/,
  /\bassertEquals\s*\(\s*(-?\d+(?:\.\d+)?|true|false)\s*,\s*\1\s*\)/,
  /\bassert_eq!\s*\(\s*(-?\d+(?:\.\d+)?|true|false)\s*,\s*\1\s*\)/,
];

// The tracked code view replaces string titles with `""`; a template title with `${...}`
// keeps interpolation tokens after that placeholder until the closing `}`. Bound the
// title scan so it cannot cross the separator into the test body (codex P2 on #199).
// A callback with a parameter is empty too (#487): `({ page }) => {}` and `t => {}` check
// nothing. A `done` or `cb` parameter is the exception, because the test waits for it.
const EMPTY_TEST_CALLBACK = /^\s*(?:async\s*)?(?:\(([^()]*)\)\s*=>|([A-Za-z_$][\w$]*)\s*=>|function\s*\(([^()]*)\))\s*\{\s*\}\s*,?\s*\)/;
const DONE_PARAMETER = /\b_*(?:done|cb|callback)\b/;

function hasPlaceholderTestCall(code) {
  for (const match of code.matchAll(/\b(?:it|test|specify)\s*\(\s*/g)) {
    const start = match.index + match[0].length;
    if (!code.startsWith('""', start)) {
      continue;
    }
    let depth = 0;
    let separator = -1;
    for (let i = start + 2; i < code.length; i += 1) {
      const char = code[i];
      if (char === '"' && code[i + 1] === '"') {
        i += 1;
        continue;
      }
      if (char === '(' || char === '[' || char === '{') {
        depth += 1;
      } else if (char === ')' || char === ']' || char === '}') {
        if (depth === 0) {
          if (char === ')') {
            break;
          }
          continue;
        }
        depth -= 1;
      } else if (char === ',' && depth === 0) {
        separator = i;
        break;
      }
    }
    const callback = separator === -1 ? null : EMPTY_TEST_CALLBACK.exec(code.slice(separator + 1));
    if (callback && !DONE_PARAMETER.test(callback[1] ?? callback[2] ?? callback[3])) {
      return true;
    }
  }
  return false;
}

// Python: a `def test_...` whose whole body is `assert True` (#186). One line cannot tell
// a test body from a helper, a fixture string or a test of a test runner, so the line
// above the comments and docstring must start a test, with no more code below. A one-line
// `def test_x(): pass` counts only at module or top-level class depth: deeper ones are
// usually fixtures inside a test of unittest or pytest themselves. A `pass` body on its
// own line is not read: skipped tests and abstract hooks are written that way by hand.
const PYTHON_TEST_HEADER = /^(\s*)(?:async\s+)?def\s+test_\w*\s*\((?:[^()]|\([^()]*\))*\)\s*(?:->\s*[^:]+)?:\s*$/;
const PYTHON_SHORT_DOCSTRING = /^\s*[rRuU]?(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/;
const PYTHON_ONE_LINE_PASS = /^(\s*)(?:async\s+)?def\s+test_\w*\s*\([^)]*\)\s*(?:->\s*[^:]+)?:\s*pass\s*$/;
const PYTHON_ONLY_STATEMENT = /^\s*(?:assert True|self\.assertTrue\(\s*True\s*\))\s*$/;
const MAX_ONE_LINE_TEST_INDENT = 4;

function indentOf(text) {
  return text.length - text.trimStart().length;
}

function pythonTestHeader(ctx) {
  const parts = [];
  for (const line of ctx.codeAbove?.() ?? [ctx.previous]) {
    if (line.isDocstring || line.isDoc) {
      // A second statement on the closing line still counts.
      if (/(?:"{3}|'{3})\s*;\s*[^\s#]/.test(line.text)) return null;
      continue;
    }
    if (line.isCommentLine) continue;
    const part = codeBeforeComment(line.text, '#').trimEnd();
    if (parts.length === 0 && PYTHON_SHORT_DOCSTRING.test(part)) continue;
    if (parts.length === 0 && !part.endsWith(':')) return null;
    parts.push(part);
    if (/^\s*(?:async\s+)?def\b/.test(part)) {
      return PYTHON_TEST_HEADER.exec(parts.reverse().join(' '));
    }
  }
  return null;
}

function isPlaceholderPythonTest(ctx) {
  if (ctx.startsInString || ctx.isStringLine) return false;
  const code = codeBeforeComment(ctx.text, '#');
  const oneLine = PYTHON_ONE_LINE_PASS.exec(code);
  if (oneLine) {
    return oneLine[1].length <= MAX_ONE_LINE_TEST_INDENT;
  }
  if (!PYTHON_ONLY_STATEMENT.test(code) || !ctx.previous) {
    return false;
  }
  const header = pythonTestHeader(ctx);
  if (!header || indentOf(ctx.text) <= header[1].length) {
    return false;
  }
  const below = (ctx.codeBelow?.() ?? ctx.lookahead).find((line) => line.text.trim() !== '' && !line.isCommentLine);
  return !below || indentOf(below.text) <= header[1].length;
}

// Edit blocks and unresolved Git conflicts left in a file. `=======` alone is not
// flagged: it is also a Markdown heading underline, and the other markers are enough.
const EDIT_MARKER = /^(?:(?:<{7}|>{7}) \w|\*\*\* (?:Begin Patch|End Patch)(?:\s|$)|\*\*\* (?:Update|Add|Delete) File: )/;

// What a tool prints in place of the lines it left out, on a line of its own.
const TRUNCATION_NOTICE = /^(?:\[(?:\.{3}|…) ?\d[\d,]* lines? (?:omitted|truncated) ?(?:\.{3}|…)\]|(?:\.{3}|…) \+\d[\d,]* lines?(?: \([^()]*\))?|\[output truncated\])$/;

function isTruncationNotice(ctx) {
  if (ctx.isMarkup || ctx.isDocstring || ctx.isDoc || ctx.startsInString || ctx.isStringLine || inMarkdownExample(ctx)) {
    return false;
  }
  // Without an indent, since `[truncated]` can be an array in code and `<truncated>` an element.
  const line = ctx.text.trimEnd();
  if (line === '<truncated>') return true;
  // In a settings file it is the header of a section.
  if (line === '[truncated]') return !CONFIG_EXTENSIONS.includes(ctx.file.extension);
  if (isYamlBlockText(ctx) || (ctx.file.style === 'text' && /^(?: {4}|\t)/.test(line))) return false;
  return TRUNCATION_NOTICE.test(line.trimStart());
}

// Citation markers copied from a chat window. They mean nothing outside the chat.
const CHAT_CITATIONS = [
  /\boai(?:cite|_citation)\b/i,
  /【\d+(?::\d+)?†/,
  /\b(?:filecite|navlist|cite|i)?(?:turn\d+(?:search|view|news|file|image)\d+)+\b/i,
];

// A Python slice can look the same, so code files are only read in comments.
const GEMINI_CITATION = /\[cite(?:_start|_end|:\s*\d+(?:\s*,\s*\d+)*)\]/;

function hasGeminiCitation(ctx) {
  const text = ctx.file.style === 'text' ? chatText(ctx) : ctx.comment ?? '';
  return GEMINI_CITATION.test(chatProse(ctx, text));
}

function inMarkdownExample(ctx) {
  return (ctx.inFence || ctx.fenceKnown === false) && isMarkdownFile(ctx.file);
}

function chatText(ctx) {
  if (inMarkdownExample(ctx)) return '';
  // The page text of an HTML file is content, so only its comments are read.
  return ctx.isMarkup ? ctx.comment ?? '' : ctx.text;
}

function chatProse(ctx, text = chatText(ctx)) {
  if (ctx.file.style !== 'text' || ctx.isDoc || !text.includes('`')) return text;

  // Only equal runs of backticks pair. Remember the last of each length so an
  // unmatched opener neither hides the rest of the line nor makes us rescan it.
  const runs = [...text.matchAll(/`+/g)];
  const last = new Map(runs.map((run) => [run[0], run.index]));
  let open = null;
  let start = 0;
  let prose = '';
  for (const run of runs) {
    const ticks = run[0];
    if (open === ticks) {
      start = run.index + ticks.length;
      open = null;
    } else if (open === null && run.index < last.get(ticks)) {
      let before = run.index;
      while (text[before - 1] === '\\') before -= 1;
      if ((run.index - before) % 2 === 1) continue;
      prose += text.slice(start, run.index) + ' ';
      open = ticks;
    }
  }
  return prose + text.slice(start);
}

// Model control tags and special tokens left behind when an agent writes output directly to a file.
const THINKING_TAG = /^<\/?thinking>$/;
const THINK_END = '</think>';
const TOOL_CALL_END = /^<\/(?:invoke|parameter)>$/;
const MODEL_CONTROL_TAG = /^(?:<\/?thinking>|<\/think>|<antArtifact(?:\s[^<>]*)?>|<\/antArtifact>|<\/(?:function_calls|invoke|parameter)>|<\|im_start\|>(?:system|user|assistant)?|<\|(?:im_end|endoftext|eot_id)\|>)$/;
export const PAIRED_END = /^\s*<\/(?:think|invoke|parameter)>\s*$/;
const PAIRED_TAG = /(?:<(\/)|(?<![\w$])<)(think|invoke|parameter)(?=[\s/>]|$)([^>]*)/g;

// The lines with nothing but a closing tag that belongs to a tag opened further up. Such a file uses
// the tags itself, as a prompt or an XML format does, so the closing tag is not a leftover.
export function findPairedEnds(lines, fenced = null) {
  const paired = new Set();
  const open = { think: 0, invoke: 0, parameter: 0 };
  for (const line of lines) {
    if (fenced?.has(line.number) || !line.text.includes('<')) {
      continue;
    }
    const text = line.text.replace(/`[^`]*`/g, '');
    for (const [, slash, name, rest] of text.matchAll(PAIRED_TAG)) {
      if (!slash) {
        open[name] += rest.endsWith('/') ? 0 : 1;
      } else if (open[name] > 0) {
        open[name] -= 1;
        if (PAIRED_END.test(text)) {
          paired.add(line.number);
        }
      }
    }
  }
  return paired;
}

// An indented line in YAML is text of a block value, such as the chat template of a model.
function isYamlBlockText(ctx) {
  return ['yml', 'yaml'].includes(ctx.file.extension) && /^\s/.test(ctx.text);
}

function isSourceCodeFence(ctx) {
  if (!ctx.isFileBoundary || isYamlBlockText(ctx)) return false;
  // Only the opening fence can carry a title, file name or line range.
  if (ctx.isFirstNonBlank) {
    return /^\s*(?:`{3,}[^`]*|~{3,}[\w.+#-]*(?:[:\s].*)?)$/.test(ctx.text);
  }
  return /^\s*(?:`{3,}[\w.+#-]*|~{3,})\s*$/.test(ctx.text);
}

function isModelControlTag(ctx) {
  if (ctx.isMarkup || ctx.isCommentLine || ctx.isDocstring || ctx.isDoc || ctx.startsInString || ctx.isStringLine) {
    return false;
  }
  if (inMarkdownExample(ctx)) {
    return false;
  }
  const trimmed = ctx.text.trim();
  if (trimmed[0] !== '<' || !MODEL_CONTROL_TAG.test(trimmed)) {
    return false;
  }
  if (isYamlBlockText(ctx)) {
    return false;
  }
  if (ctx.file.style === 'text' && THINKING_TAG.test(trimmed)) {
    if (ctx.fenceKnown === false || ctx.hasPairedThinking) {
      return false;
    }
  }
  if (TOOL_CALL_END.test(trimmed) || (ctx.file.style === 'text' && trimmed === THINK_END)) {
    return ctx.fenceKnown !== false && !ctx.isPairedEnd;
  }
  return true;
}

// Links and paths into a chat code sandbox (ChatGPT /mnt/data, Claude /mnt/user-data/outputs).
// Pasted into a project, the link is dead and the path does not exist.
// `computer:/mnt/` with one slash is a folder on a host of that name, as in scp.
const SANDBOX_LINK = /\b(?:sandbox:\/(?:\/\/)?|computer:\/\/\/)mnt\//i;
// A container volume such as `/mnt/data/pg:/var/lib/data` names a real folder.
const SANDBOX_PATH_PREFIX = /^\/mnt\/(?:data|user-data\/outputs)\/(?!.*:\/)/;
const QUOTE_PREFIX = /(?:^|[^\w$])(?:[rRbBuUfFeEnN]|[rR][bBfFuU]|[bBfFuU][rR])$/;

function hasQuotedSandboxPath(text) {
  if (!text.includes('/mnt/')) {
    return false;
  }
  for (let i = 0; i < text.length; i += 1) {
    const quote = text[i];
    if (quote !== '\'' && quote !== '"' && quote !== '`') {
      continue;
    }
    // An apostrophe in prose (`don't`, `users'`) does not open a quoted path.
    if (quote === '\'' && i > 0 && /[A-Za-z]/.test(text[i - 1]) && !QUOTE_PREFIX.test(text.slice(0, i))) {
      continue;
    }
    let openLen = 1;
    if ((quote === '"' || quote === '\'') && text.startsWith(quote.repeat(3), i)) {
      openLen = 3;
    } else if (quote === '`') {
      while (text[i + openLen] === '`') {
        openLen += 1;
      }
    }
    const delimiter = quote.repeat(openLen);
    let j = i + openLen;
    let closed = false;
    while (j < text.length) {
      if (quote !== '`' && openLen === 1 && text[j] === '\\') {
        j += 2;
        continue;
      }
      if (text.startsWith(delimiter, j)) {
        closed = true;
        break;
      }
      j += 1;
    }
    if (!closed) {
      continue;
    }
    const inner = text.slice(i + openLen, j);
    if (SANDBOX_PATH_PREFIX.test(inner) || hasQuotedSandboxPath(inner)) {
      return true;
    }
    i = j + openLen - 1;
  }
  return false;
}

function hasSandboxPath(ctx) {
  const text = chatText(ctx);
  if (!text.includes('/mnt/')) {
    return false;
  }
  // Backticks can quote a file path even when a link in inline code is just an example.
  return SANDBOX_LINK.test(chatProse(ctx, text)) || hasQuotedSandboxPath(text);
}

// Absolute paths into one person's home folder fail on other machines and expose a user name.
// Service, CI, container and built-in account names are excluded because configs use them on purpose.
const HOME_PATH_SERVICE_USERS = new Set([
  'runner', 'runneradmin', 'node', 'app', 'appuser', 'ubuntu', 'user', 'shared',
  'root', 'admin', 'administrator', 'default', 'public', 'guest', 'nobody', 'nonroot',
  'www-data', 'nginx', 'apache', 'postgres', 'mysql', 'redis', 'docker', 'vscode',
  'codespace', 'devcontainer', 'gitpod', 'circleci', 'jenkins', 'gitlab-runner',
  'appveyor', 'travis', 'vsts',
  'ec2-user', 'azureuser', 'debian', 'alpine', 'centos', 'fedora', 'linuxbrew',
  'vagrant', 'builder', 'build', 'ci', 'deploy', 'dev', 'test', 'worker', 'service',
  'system', 'username', 'yourname', 'your-name', 'your_name', 'example',
  'me', 'you', 'foo', 'youruser', 'yourusername', 'your-username', 'xxx',
  'default user', 'all users', 'your name', 'user name', 'your user name', 'first last', 'public documents', 'shared files',
]);
const FILE_URL_PREFIX = /^file:\/\/(?:localhost)?/i;
const FILE_URL_TOKEN = /\bfile:\/\/(?:localhost)?[^\s"'`<>()[\]{};,]+/gi;
const MACOS_HOME_PATH = /^\/Users\/([A-Za-z][A-Za-z0-9._-]{0,31})\//;
// Windows profile folders can contain spaces, such as "John Doe", so the name may be several words.
const WINDOWS_HOME_PATH = /^[A-Za-z]:(?:\\\\|\\|\/)[Uu]sers(?:\\\\|\\|\/)([A-Za-z][A-Za-z0-9._-]{0,31}(?: [A-Za-z][A-Za-z0-9._-]{0,31}){0,3})(?:\\\\|\\|\/)/;
const LINUX_HOME_PATH = /^\/home\/([A-Za-z][A-Za-z0-9._-]{0,31})\/(.+)$/;
const HOME_FILE_WITH_EXT = /^[^\s.?*<>|:"'\\][^?\r\n<>|:"'\\]*\.[A-Za-z][A-Za-z0-9]{0,9}$/;
const HOME_CODE_END = /[;)\]{},]/;

function mayHaveHomePath(text) {
  return text.includes('/home/')
    || text.includes('/Users/')
    || ((text.includes(':\\') || text.includes(':/')) && /users/i.test(text));
}

function isPersonalHomePath(path) {
  let raw = path;
  if (FILE_URL_PREFIX.test(raw)) {
    raw = raw.replace(FILE_URL_PREFIX, '');
    if (/^\/[A-Za-z]:/.test(raw)) {
      raw = raw.slice(1);
    }
  }
  const mac = MACOS_HOME_PATH.exec(raw);
  if (mac) {
    return !HOME_PATH_SERVICE_USERS.has(mac[1].toLowerCase());
  }
  const win = WINDOWS_HOME_PATH.exec(raw);
  if (win) {
    return !HOME_PATH_SERVICE_USERS.has(win[1].toLowerCase());
  }
  const linux = LINUX_HOME_PATH.exec(raw);
  if (!linux || HOME_PATH_SERVICE_USERS.has(linux[1].toLowerCase())) {
    return false;
  }
  const rest = linux[2];
  if (rest.includes('\n') || rest.includes('\r')) {
    return false;
  }
  const lastSlash = rest.lastIndexOf('/');
  const base = lastSlash === -1 ? rest : rest.slice(lastSlash + 1);
  return HOME_FILE_WITH_EXT.test(base);
}

function findQuotedEnd(text, start, quote, openLen, verbatim) {
  const delimiter = quote.repeat(openLen);
  let j = start + openLen;
  while (j < text.length) {
    if (verbatim && text[j] === '"' && text[j + 1] === '"') {
      j += 2;
      continue;
    }
    if (!verbatim && quote !== '`' && openLen === 1 && text[j] === '\\') {
      j += 2;
      continue;
    }
    if (text.startsWith(delimiter, j)) {
      return j;
    }
    j += 1;
  }
  return -1;
}

function stripTrailingComments(text, style, extension) {
  const hasSlash = style === 'slash' || extension === 'tf' || extension === 'tfvars' || extension === 'hcl'
    || (style !== 'hash' && style !== 'dash' && style !== 'css' && style !== 'text');
  const hasBlock = hasSlash || style === 'css' || extension === 'sql';
  const hasHash = style === 'hash' || extension === 'php' || extension === 'phtml' || extension === 'blade.php';
  const hasDash = style === 'dash';
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\'' || ch === '"' || ch === '`') {
      const prev = i > 0 ? text[i - 1] : '';
      if (ch === '\'' && /[A-Za-z0-9_&<]/.test(prev) && !QUOTE_PREFIX.test(text.slice(0, i))) {
        out += ch;
        continue;
      }
      const verbatim = ch === '"' && prev === '@';
      const openLen = (ch === '"' || ch === '\'') && text.startsWith(ch.repeat(3), i) ? 3 : 1;
      const end = findQuotedEnd(text, i, ch, openLen, verbatim);
      if (end !== -1) {
        out += text.slice(i, end + openLen);
        i = end + openLen - 1;
        continue;
      }
    }
    if (hasSlash && ch === '/' && text[i + 1] === '/') {
      const prev = i > 0 ? text[i - 1] : '';
      if (i === 0 || /\s/.test(prev) || HOME_CODE_END.test(prev)) {
        break;
      }
    }
    if (hasBlock && ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close === -1) {
        break;
      }
      out += ' ';
      i = close + 1;
      continue;
    }
    if (hasHash && ch === '#' && !((extension === 'php' || extension === 'phtml' || extension === 'blade.php') && text[i + 1] === '[')) {
      break;
    }
    if (hasDash && ch === '-' && text[i + 1] === '-') {
      break;
    }
    out += ch;
  }
  return out;
}

function hasQuotedHomePath(text) {
  if (!mayHaveHomePath(text)) {
    return false;
  }
  for (let i = 0; i < text.length; i += 1) {
    const quote = text[i];
    if (quote !== '\'' && quote !== '"' && quote !== '`') {
      continue;
    }
    if (quote === '\'' && i > 0 && /[A-Za-z]/.test(text[i - 1]) && !QUOTE_PREFIX.test(text.slice(0, i))) {
      continue;
    }
    const verbatim = quote === '"' && i > 0 && text[i - 1] === '@';
    let openLen = 1;
    if (!verbatim && (quote === '"' || quote === '\'') && text.startsWith(quote.repeat(3), i)) {
      openLen = 3;
    } else if (quote === '`') {
      while (text[i + openLen] === '`') {
        openLen += 1;
      }
    }
    const end = findQuotedEnd(text, i, quote, openLen, verbatim);
    if (end === -1) {
      continue;
    }
    const inner = text.slice(i + openLen, end);
    if (isPersonalHomePath(inner) || hasQuotedHomePath(inner)) {
      return true;
    }
    i = end + openLen - 1;
  }
  return false;
}

function hasHomePath(ctx) {
  if (ctx.isCommentLine || ctx.isDocstring || ctx.isMarkup || !mayHaveHomePath(ctx.text)) {
    return false;
  }
  const code = ctx.comment !== null
    ? stripTrailingComments(ctx.text, ctx.file.style, ctx.blockExtension || ctx.file.extension)
    : ctx.text;
  if (!mayHaveHomePath(code)) {
    return false;
  }
  if (hasQuotedHomePath(code)) {
    return true;
  }
  if (code.includes('://')) {
    for (const match of code.matchAll(FILE_URL_TOKEN)) {
      if (isPersonalHomePath(match[0])) {
        return true;
      }
    }
  }
  return false;
}

// The tag must follow a link, so `?utm_source=openai` on its own stays quiet. The value must be whole,
// so `openai-blog` and `chatgpt.com.example` do not count.
const CHAT_TRACKING_TAG = /[^\s`'"(](?:[?&]|&amp;)utm_source=(?:chatgpt\.com|openai|copilot\.com|perplexity)(?![\w%+-]|\.[\w-])/i;

const PLACEHOLDER_CODE = [
  /^(?:\.{3}|…)\s*[([]?\s*(?:(?:the\s+)?rest of|keep (?:the )?rest)\b/i,
  /^(?:\.{3}|…)\s*[([]?\s*(?:(?:your|the|all)\s+)?(?:existing|remaining|other|previous|unchanged|more)\s+(?:code|methods?|functions?|fields?|properties|props|imports?|exports?|styles?|routes?|handlers?|tests?|cases?|steps?|items?|options?|config|configuration|setup|logic|implementation|helpers?|components?|modules?|classes?|types?|interfaces?|endpoints?|rules?|lines?|statements?|checks?|validators?|middleware|hooks?|reducers?|actions?|selectors?|columns?|rows?|tables?|queries|schemas?|models?|views?|templates?|blocks?|sections?|branches?|args?|arguments?|params?|parameters?|vars?|variables?|constants?|definitions?|declarations?|members?|attributes?|entries|values?|keys?|elements?|nodes?|tokens?|patterns?|callbacks?|listeners?|events?|commands?|tasks?|jobs?|stages?|targets?|deps|dependencies|plugins?|presets?|scripts?|files?|paths?|headers?|body|content|markup|html|css|jsx|tsx|stuff)(?:,?\s*[([]?(?:(?:remains?|stays?|is|are|goes)\s+)?(?:the same|unchanged|as[- ]is|here|above|below))?\s*[)\]]?\s*(?:\.{1,3}|…)?$/i,
  // Only the word, as in "... unchanged", or a note between two ellipses, as in "... existing user code ...".
  /^(?:\.{3}|…)\s*[([]?\s*(?:existing|unchanged)\s*[)\]]?$/i,
  /^(?:\.{3}|…)\s*[([]?\s*(?:existing|remaining|other|previous|unchanged)\b[^.…]{0,60}(?:\.{3}|…)\s*[)\]]?$/i,
  // The same leftover worded as a sentence or a bracketed tag (#36). The sentence must end
  // after "the same" or "unchanged", or end with an ellipsis, so "rest of the code runs after login" stays quiet.
  /^(?:the\s+)?rest of (?:the|this|your)\s+(?:code|file|component|function|implementation|class|module|method|logic|body|script|page|template)(?:\s+(?:remains|stays|is|are)\s+(?:the same|unchanged|as[- ]is|as before)\s*[.)]?|\s*(?:\.{3}|…))$/i,
  /^[([]\s*(?:(?:\.{3}|…)\s*)?(?:existing|previous|unchanged|other|remaining) code\s*(?:(?:\.{3}|…)\s*)?[)\]]$/i,
  /^todo:?\s*implement(?:\s+(?:this|me|it|here))?\s*\.?$/i,
  /\byour code (?:goes )?here\b/i,
  /\bimplementation goes here\b/i,
];

// Documentation examples often leave out details deliberately.
const OMITTED_CODE = [
  /\b(?:omitted|truncated|shortened|removed|elided)\s+for\s+(?:brevity|clarity)\b/i,
  /^(?:\.{3}|…)?\s*[([]?\s*(?:(?:all\s+)?(?:remaining|other)\s+(?:code|methods?|functions?|implementation|logic)|rest)\s+(?:unchanged|(?:remains?|stays?|is|are)\s+(?:the same|unchanged)|same as (?:above|before))\s*[)\]]?\s*(?:\.{1,3}|…)?$/i,
  // Without `rest` or `other`, `function is the same` can be the second line of a longer sentence.
  /^(?:\.{3}|…)?\s*[([]?\s*(?:code|function|method|implementation|logic|imports)\s+(?:unchanged|remains the same|same as (?:above|before))\s*[)\]]?\s*(?:\.{1,3}|…)?$/i,
  /^(?:\.{3}|…)\s*[([]?\s*(?:code|function|method|implementation|logic|imports)\s+(?:remains?|stays?|is|are)\s+(?:the same|unchanged)\s*[)\]]?\s*(?:\.{1,3}|…)?$/i,
  /^(?:\.{3}|…)\s*same as before\s*(?:\.{3}|…)$/i,
];

// Kotlin's TODO("...") call. A declaration (fun TODO, class TODO), an annotation (@TODO) and a
// member access (helper.TODO()) are not calls to it.
const KOTLIN_TODO_CALL = /(?<!\b(?:fun|class|object|interface|typealias)\s+)(?<![\w$.@])\bTODO\s*\(/;

const PLACEHOLDER_STUB_BY_EXTENSION = {
  kt: KOTLIN_TODO_CALL,
  kts: KOTLIN_TODO_CALL,
  rs: /(?<!\p{ID_Continue})todo\s*!\s*\(/u,
  cs: /\bthrow\s+new\s+(?:(?:global::)?System\.)?NotImplementedException\s*\(/,
};

// Go stub messages an editor or coding tool leaves behind (#652). Only these two
// narrow forms count: `panic("unimplemented")` and `panic("not implemented")` are
// often written on purpose for methods that must never run.
const GO_PLACEHOLDER_PANIC_MESSAGES = new Set(['implement me', 'todo: implement']);

// Plain print calls whose first string starts with a debugging word. For `debug`
// and `here`, only a string that is just the word (`"here"`, `"HERE 2"`,
// `"debug {}"`) or the word followed by `:` or `=` (`"debug: " + user`) counts,
// so `"Run the test suite here"` stays clean. `test` and `testing` count only on
// their own (`"testing"`, `"test 2"`): test runners print `"Testing {}"` and
// `"test {} ... "` as real output.
const DEBUG_PRINT_CALLS = {
  java: String.raw`System\.(?:out|err)\.print(?:ln|f)?`,
  kt: String.raw`(?:System\.(?:out|err)\.)?print(?:ln)?`,
  go: String.raw`(?:(?:fmt|log)\.Print(?:ln|f)?|println|print)`,
  cs: String.raw`Console\.(?:Error\.)?Write(?:Line)?`,
  rb: String.raw`(?:puts|print|pp?)`,
  rs: String.raw`e?print(?:ln)?!`,
  php: String.raw`(?:echo|print|printf|error_log)`,
  swift: String.raw`(?:print|debugPrint|NSLog)`,
  dart: String.raw`(?:print|debugPrint)`,
  // The string can be interpolated, as in `println(s"debug: $user")`.
  scala: String.raw`println(?:\s*\(\s*(?:s|f|raw)(?="))?`,
  ps1: String.raw`Write-(?:Host|Debug)`,
  psm1: String.raw`Write-(?:Host|Debug)`,
};
const DEBUG_PRINT_TEXT = String.raw`[$@]*(["'` + '`' + String.raw`])\s*(?:>>>|(?:debug|here)\b(?:\s*[:=]|(?:\\.|[^A-Za-z\\"'` + '`' + String.raw`])*\1)|(?:testing|test)\b(?:\s*\d+)?[!.]*(?:\\n)?\1)`;
const DEBUG_PRINT_BY_EXTENSION = Object.fromEntries(
  Object.entries(DEBUG_PRINT_CALLS).map(([extension, calls]) => [
    extension,
    new RegExp(String.raw`(?<![\w$.>:])(?:${calls})\s*\(?\s*${DEBUG_PRINT_TEXT}`, 'i'),
  ]),
);
const DEBUG_CONSOLE_LOG = new RegExp(String.raw`\bconsole\.log\s*\(\s*${DEBUG_PRINT_TEXT}`, 'gi');
const DEBUG_PYTHON_PRINT = new RegExp(
  String.raw`\bprint\s*\(\s*(?:f["'][^"']*\{[A-Za-z_][\w.]*(?:![rs])?\s*=\s*(?::[^}]*)?\}|f?${DEBUG_PRINT_TEXT})`,
  'i',
);

// They take arguments, as in `ipdb.set_trace(context=5)`.
const PYTHON_DEBUGGER_CALL = /\b(?:ipdb|pudb|wdb)\.set_trace\(/;

const DEBUG_OUTPUT_CODE_ONLY = {
  js: [/^\s*debugger\s*;?\s*$/, /\bconsole\.debug\(/],
  py: [/(?<!\bdef\s+)(?<![\w.])(?:builtins\.)?breakpoint\(\)/, /\bpdb\.set_trace\(\)/,
    /\bIPython\.embed\(/, /\bdebugpy\.breakpoint\(/],
};
// Other files, such as the script in an HTML page, have no reader for these calls yet.
const DEBUG_OUTPUT_RAW = [...DEBUG_OUTPUT_CODE_ONLY.js, /\bbreakpoint\(\)/, /\bpdb\.set_trace\(\)/];
const DEBUG_OUTPUT_TEXT = [
  /\bconsole\.log\(\s*(['"`])[A-Za-z]\w*:\s*\1\s*,/g,
  DEBUG_CONSOLE_LOG,
];

const CONSOLE_LOG_CALL = /\bconsole\.log\s*\(/i;

export function needsLogColumns(text, extension) {
  return CONSOLE_LOG_CALL.test(text) && (extension === 'py' || JAVASCRIPT_EXTENSIONS.includes(extension));
}

function hasDebugLog({ text, codeColumns }) {
  if (!codeColumns && !CONSOLE_LOG_CALL.test(text)) return false;
  for (const pattern of DEBUG_OUTPUT_TEXT) {
    for (const match of text.matchAll(pattern)) {
      if (!codeColumns || codeColumns[match.index]) return true;
    }
  }
  return false;
}

// The text that closes a multi-line string, for the languages where string state is tracked
// but the string is not blanked. A PowerShell here-string closes with `"@` at the start of a line.
const MULTILINE_STRING_CLOSERS = {
  kt: /"""/,
  kts: /"""/,
  java: /"""/,
  go: /`/,
  ps1: /^["']@/,
  psm1: /^["']@/,
};

// The code after the closing quotes of a multi-line string, or null when the string goes on.
function textAfterMultilineString(text, extension) {
  const match = MULTILINE_STRING_CLOSERS[extension].exec(text);
  return match ? text.slice(match.index + match[0].length) : null;
}

const POWERSHELL_DEBUGGER = /(?:^|[;|{])\s*(?:Wait-Debugger|Set-PSBreakpoint)(?=\s|[;|}]|$)/i;
// PHP class names are case-insensitive. A name after `new` (including a
// namespace) is a constructor, not a debug function. Capture the function name
// so the same-name wrapper check can still distinguish it (#31).
const PHP_DEBUG_CALL = /(?<!\bfunction\s+)(?<!\bnew\s+\\?(?:[\w\x80-\uffff]+\\)*)(?<![\w$>:])\b(var_dump|dd|dump)\s*\(/gi;
const DEBUG_BY_EXTENSION = {
  cs: /\bDebugger\.(?:Break|Launch)\s*\(\s*\)/,
  go: /\bruntime\.Breakpoint\s*\(\s*\)/,
  dart: /^\s*debugger\s*\(\s*\)\s*;?\s*$/,
  ps1: POWERSHELL_DEBUGGER,
  psm1: POWERSHELL_DEBUGGER,
  // Python debug prints live inside string literals: the f-string `=` form
  // (`f"{x=}"`) and words such as `here` or `debug` in the printed text.
  py: DEBUG_PYTHON_PRINT,
  rs: /\bdbg!\s*[(\[{]/,
  // `binding.break(do: 'info')` runs a debugger command there.
  rb: /(?:^|[;\s])(?:(?:binding\.(?:pry|irb|break|b)|byebug)(?=\s*(?:$|;|#|if\b|unless\b))|binding\.(?:break|b)\()/,
  php: new RegExp(PHP_DEBUG_CALL.source, 'i'),
};

// `any` before a plain word is prose ("any other day"), unless that word can follow a type.
const TYPESCRIPT_ESCAPES = [
  /(?:\bas any\b|:\s*any\b(?![\w$.]|\s*\())(?!\s+(?!(?:as|extends|instanceof|satisfies)\b|in\s+[\w$.]+\s*(?:[;,)\]}[({&|?=]|$))[A-Za-z])/,
  /\bas\s+unknown\s+as\b/,
  // `any` as a type argument: `Promise<any>`, `Record<string, any>`, `Array<any[]>`. After `extends` it
  // is a constraint, such as `<T extends Schema<any>>`, where often no other type fits.
  /^(?!.*\bextends\b).*<(?:(?:[\w$.[\]'"` ]|\{[^{}]*\}|\([^()]*\)\s*=>)*[,|&])*\s*any(?:\[\])*\s*(?:[,>]|\|(?!\|)|&(?!&))/,
];

const LINT_ESCAPE_EXTENSIONS = [
  ...JAVASCRIPT_EXTENSIONS, 'py', 'go', 'java', 'kt', 'kts', 'cs', 'rb', 'swift', 'rs', 'php',
];
const PHP_BLANKET_IGNORE = /^(?:phpcs:(?:disable|ignore)(?:\s+--.*)?$|phpcs:ignoreFile\b|@phpstan-ignore-(?:next-)?line\b)/;
const OTHER_BARE_DISABLE = /^(?:biome-ignore(?:-all|-start)?\s+lint\s*:|oxlint-disable(?:-(?:next-)?line)?(?:\s+--.*)?$|deno-lint-ignore(?:-file)?\s*$)/;
const ESLINT_BARE_DISABLE = /^eslint-disable(?:-(?:next-)?line)?(?:\s+--.*)?$/;
const PYTHON_BARE_LINT_DISABLE = /^(?:noqa(?:\s*:)?\s*$|pylint:\s*(?:disable(?:-next)?\s*=\s*all|skip-file)(?:\s|$|,))/i;
const PYTHON_FILE_NOQA = /^\s*#\s*(?:flake8|ruff):\s*noqa\s*$/i;
const MYPY_IGNORE_ERRORS = /^\s*#\s*mypy:\s*ignore-errors(?:\s*=\s*true)?\s*$/i;
const RUBOCOP_DISABLE_ALL = /^rubocop\s*:\s*disable\s+all(?:\s+--.*)?$/;
const SWIFTLINT_DISABLE_ALL = /^swiftlint:disable(?::(?:next|this|previous))?\s+all$/;
// The blanket lint may sit anywhere in the list. A list with a `reason = "..."` does not match.
const RUST_ALLOW_ALL = /^\s*#!?\s*\[\s*allow\s*\((?=(?:[^)]*,)?\s*(?:warnings|clippy::all)\s*[,)])[\w:\s,]*\)\s*\]/;
const PYTHON_DIRECTIVES = [
  /^(?:type|pyright|ty):\s*ignore(?:\s*\[[\w,\s-]+\])?$/,
  /^noqa(?:\s*:\s*(?:[a-z]+\d+(?:[,\s]+[a-z]+\d+)*)?)?$/i,
  /^pylint:\s*(?:disable(?:-next)?\s*=\s*[\w-]+(?:\s*,\s*[\w-]+)*|skip-file)$/i,
];
const GO_BARE_NOLINT = /^nolint(?::all)?(?:\s*\/\/.*)?$/;
const KOTLIN_SUPPRESS_ALL = /@(?:file:)?Suppress\s*\(\s*(?:"[^"]*"\s*,\s*)*"ALL"\s*[,)]/;
const JVM_SUPPRESS_ALL = /@SuppressWarnings\s*\(\s*(?:value\s*=\s*)?\{?\s*"all"\s*\}?\s*\)/i;
const CSHARP_BARE_PRAGMA = /^\s*#pragma\s+warning\s+disable\s*$/;

const HISTORY_CHANGE = /^(?:updated|changed|modified|refactored|replaced)\s+(?:to|from)\b/i;
// A past participle also describes the state of a value ("Converted to UTC before we compare"),
// so these three count as an edit only when they name what the edit is for.
const HISTORY_SWAP = /^(?:switched|moved|converted)\s+(?:to|from)\s+(?:use|using|the new)\b/i;
const HISTORY_VERB = /^(?:updated|changed|modified|added|removed|replaced|refactored|fixed)\s+([a-z]\S*)(?:\s+(\S+))?/i;
const HISTORY_NEXT_WORDS = [
  'the', 'a', 'an', 'this', 'that', 'support', 'proper', 'missing', 'new', 'unused', 'extra',
  'redundant', 'old',
];
const HISTORY_ACTION_NOUNS = ['handling', 'logging', 'checking', 'caching', 'parsing', 'rendering', 'tracking', 'limiting', 'testing'];
const HISTORY_ADDED_OR_REMOVED = /^(?:added|removed)\s+(?:[a-z][\w-]*\s+)?(?:checks?|validation|guards?|try\/catch|fallbacks?)(?:\s*[.)!]?\s*$|\s+for\b)/i;

// Pointer comments copied from a chat answer mark which line to edit (#746).
// ASCII arrows require whitespace before the keyword so channel receives such as `<-updated` stay quiet.
const POINTER_COMMENT = /^(?:<-+\s+|(?:\u2190|\u{1F448}[\u{1F3FB}-\u{1F3FF}]?)\s*)(?:add|added|new|change|changed|fix|fixed|update|updated|modified)\b/iu;

const NARRATION_PAST_VERBS = 'added|updated|fixed|removed|changed|implemented|created|refactored|modified|replaced|moved|adjusted|ensured|handled|wrapped|extracted|simplified|cleaned|restored|rewritten|switched|introduced|made|renamed|converted|included|optimized|corrected|improved';
const NARRATION_FUTURE_VERBS = 'add|update|fix|remove|change|implement|create|refactor|modify|replace|move|adjust|ensure|handle|wrap|extract|simplify|clean|restore|rewrite|switch|introduce|make|rename|convert|include|optimize|correct|improve';
// The assistant often puts a word such as "also" or "now" before the verb.
const NARRATION_FILLER = String.raw`(?:(?:also|now|just|gone ahead and)\s+)?`;
// Only "Note:" may come before the chat text (#708). Other labels such as "Warning:" do not.
const NARRATION_NOTE_LABEL = String.raw`(?:note:\s*)?`;
// Chat-answer openers are kept narrow: "here's the updated function" is narration,
// but "here's the thing ..." and "here is the complete description" are ordinary
// writing. "Sure," alone also starts a wrapped line such as "(make) sure, ...".
const NARRATION = new RegExp(
  String.raw`^${NARRATION_NOTE_LABEL}(?:let me\b|now let[’']s|as requested|as you requested|you[’']re absolutely right\b|great (?:catch|question)!|absolutely!|of course!\s*here\b|(?:i[’']ve|i have)\s+${NARRATION_FILLER}(?:${NARRATION_PAST_VERBS})\b|i[’']ll\s+${NARRATION_FILLER}(?:${NARRATION_FUTURE_VERBS})\b|here(?:[’']s| is) (?:the|your|an?) (?:updated|fixed|corrected|complete|full|final|refactored|modified|improved) (?:code|version|function|file|implementation|component|class|method|script|snippet)\b|sure(?:!|,\s+here\b)|certainly[!,]|hope this helps\b|feel free to (?:modify|adjust|change)\b)`,
  'i',
);

// Read whole lines in Markdown and commit messages. Both can start with
// ordinary prose such as "Let me" or "I've added".
const CHAT_REPLY = new RegExp(
  String.raw`^(?:certainly!|absolutely!|sure! here\b|sure, here(?:[’']s|\s+is) (?:the |your )?(?:updated|revised|complete|improved|polished) (?:version|readme|file|code|document|draft)\b|of course! here(?:[’']s|\s+is) (?:the |your )?(?:updated|revised|complete|improved|polished) (?:version|readme|file|code|document|draft)\b|here(?:[’']s the|\s+is the|[’']s your) (?:updated|revised|complete|improved|polished) (?:version|readme|file|code|document|draft)\b|i hope this helps\b|let me know if you(?:[’']d| would) like (?:me to|any)\b|as an ai (?:language )?model\b)`,
  'i',
);

// `**Certainly!** Here is ...` is the same reply with the opener in bold. Without `Here` it can be
// the answer in an FAQ, as in `**Absolutely!** We welcome beginners.`
function withoutBoldOpener(text) {
  return text.replace(/^(\*\*|__)([^*_]+)\1(?=\s+here\b)/i, '$2');
}

// After `Sure,` it is always a reply. Without it, the words have to end the line or lead to a colon,
// so `Here is the commit message parser` is prose.
const COMMIT_MESSAGE_INTRO = /^(?:sure[,!]\s+here(?:[’']s| is) (?:the|a) commit message\b|here(?:[’']s| is) (?:the|a) commit message(?:\s*$|\b[^.:]*:))/i;
const SUGGESTED_COMMIT = /^(?:based on the changes,\s+)?here(?:[’']s| is) (?:(?:a|the) (?:concise |suggested )?|your )commit message(?:\s*$|\s*:)/i;
const PR_INTRO = /^(?:sure[,!]\s+)?here(?:[’']s| is) (?:the|a) (?:pull request|PR) (?:title and )?description(?:\s*$|\s*:)/i;

const DISCLAIMERS = [
  /\bin a real(?:[- ]world)? (?:app|application|project|scenario|system|implementation)\b/i,
  /\bfor (?:demo|demonstration|illustration|illustrative|example) purposes\b/i,
  /\bthis is a (?:simplified|basic|simple|naive) (?:version(?! file\b)|implementation|example)\b/i,
  /\byou (?:may|might) want to (?:add|harden|replace)\b/i,
  /\bin (?:a )?production(?: (?:app|application|environment))?,? you(?:['\u2019]d| (?:would|should|might)|(?:['\u2019]ll| will)(?!\s+(?:see|get|find|notice)\b))\b/i,
];
// A test file labels its fake with these words, which is why the rule skips them there.
// In the middle of a sentence they can describe real behavior, e.g. "if this is a mock location".
// Rust and Doxygen documentation comments can retain the ! from //! or /*!.
// "TODO(bob):", "@todo", "For now," and the like may come first.
const NOTE_START = String.raw`(?:(?:@?[a-z]+(?: ?[([][^)\]]*[)\]])?:|@[a-z]+|(?:todo|fixme|hack|note|for now|currently)\b)[\s,:*)\]-]*)`;
const TEST_DISCLAIMERS = [new RegExp(String.raw`^[\s!*([-]*${NOTE_START}{0,3}this is a (?:mock|placeholder)\b`, 'i')];
// A fake answer where a real call was asked for (#901). The nouns are a closed list, because with any
// noun these verbs mostly describe mocking libraries. NOTE_START is left out: it also takes a tag, so
// `@param mock API response to check` would count.
const STAND_INS = [new RegExp(
  String.raw`^[\s!*([-]*(?:(?:simulate|simulating|mock|fake) (?:an? )?(?:api (?:call|request|response)|network (?:delay|latency)|database call)\b|mock data for now\b|replace with actual api call\b)`,
  'i',
)];

const PLACEHOLDER_VALUES = [
  /your[-_ ]?(?:api[-_ ]?key|secret|token|password)[-_ ]?here/gi,
  /(?<![A-Za-z0-9])(?:INSERT|ENTER|PUT|ADD)[-_][A-Z_-]*(?:KEY|TOKEN|SECRET|PASSWORD)[-_]HERE(?![A-Za-z0-9_])/g,
  // A verb a screen uses before YOUR_ makes a translation key such as `CHANGE_YOUR_PASSWORD`, not
  // a blank (#459). `sk_live_YOUR_KEY` and `PASTE_YOUR_TOKEN` are still blanks.
  /(?<![A-Za-z0-9])(?<!(?:CHANGE|CHECK|CHOOSE|CONFIRM|CREATE|DELETE|EDIT|FORGET|FORGOT|LOST|MANAGE|RECOVER|REMOVE|RESET|SAVE|SELECT|SHARE|SHOW|UPDATE|VERIFY|VIEW)[-_])YOUR[-_][A-Z_-]*(?:KEY|TOKEN|SECRET|PASSWORD|ID|URL)(?:[-_]HERE)?(?![A-Za-z0-9_])/g,
  /(['"`])<your[-_ ][^>]+>\1/gi,
  /\bREPLACE_ME\b/g,
  /(['"`])changeme\1/gi,
];

// YAML plain mapping values need neither quotes nor an equals sign. The whole scalar must match;
// a hash inside the scalar is not a comment unless a space separates it.
const YAML_PLACEHOLDER_VALUE = /^[ \t]*(?:-[ \t]+)?(?:[\w.-]+(?:[ \t]+[\w.-]+)*|'[^']+'|"[^"]+")[ \t]*:[ \t]+(?:changeme|<your[-_ ][^>\r\n#]+>)(?:[ \t]+#.*)?[ \t]*$/i;

// A placeholder is a value someone was meant to replace: "your-api-key-here",
// `Bearer YOUR_API_KEY`, 'changeme'. Only the words written with spaces, such as
// placeholder="Paste in your API key here", can be a sentence the user reads.
// They are copy when another word comes right before them.
const ASSIGNED = /[=:(\[,]\s*$/;
const PROSE_BEFORE = /[A-Za-z]{2,}[.!?,]?\s+$/;

const MARKDOWN_EXTENSIONS = ['md', 'mdx'];

const MARKDOWN_PLACEHOLDER_VALUES = [
  /\b(?:github|gitlab)\.com[/:]your-?username\//i,
  // A bracket right after a word or a ] is a Mermaid node label (G[insert row]) or a
  // reference link, not a blank.
  /(?<![\w\]])\[\s*(?:your\s+(?:name|email|company)|project\s+name|insert\s+[^\]\n]+)\]/i,
  // An address in quotes or after mailto: sits in a code sample, where the reader fills it in.
  /(?<!mailto:)(?<!['"`])\byour-?email@example\.com\b/i,
  /<(?:repository-url|your-repo-url)>/i,
];

// Pull request templates also ask for an issue number and a description. Not after a word or
// a #, so "C#(issue)" and "## (issue)" stay quiet.
export const PULL_REQUEST_PLACEHOLDER_VALUES = [
  ...MARKDOWN_PLACEHOLDER_VALUES,
  /(?<![\w#&])#[ \t]?\(issue(?: number)?\)/i,
  /(?<![\w\]])\[describe your changes here\]/i,
];

// A Markdown line that tells the reader to replace a template value is an instruction,
// not a blank left behind.
const REPLACE_BEFORE = /\b(?:replac(?:e|ing)|substitut(?:e|ing)|instead of)\b/i;
const REPLACE_AFTER = /\b(?:should|must|to|can|needs?\s+to)\s+be\s+(?:replaced|substituted|changed)\b/i;

export function isMarkdownFile(file) {
  return MARKDOWN_EXTENSIONS.includes(file.extension);
}

// Issue and pull request templates, and any file named template, hold blanks on purpose.
function isTemplateFile(file) {
  return /(?:^|[/_.-])templates?(?:[/_.-]|$)/.test(file.path.toLowerCase());
}

function isContributingFile(file) {
  const name = file.path.split('/').pop().toLowerCase();
  return /^contributing(?:\.|$)/.test(name);
}

export function isMarkdownPlaceholderValue(text, patterns = MARKDOWN_PLACEHOLDER_VALUES) {
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match === null) {
      continue;
    }
    const before = text.slice(0, match.index);
    const after = text.slice(match.index + match[0].length);
    if (!REPLACE_BEFORE.test(before) && !REPLACE_AFTER.test(after)) {
      return true;
    }
  }
  return false;
}

// `if (secret === 'changeme')` rejects the template value, so it is a guard and not a blank (#645).
const COMPARED_BEFORE = /[=!]==?\s*[A-Za-z]{0,2}$/;
const COMPARED_AFTER = /^\s*[=!]==?/;

// The comparison sits next to the whole string, not next to the words found inside it.
function isCompared(text, match) {
  let start = match.index;
  let end = start + match[0].length;
  for (const quoted of text.matchAll(QUOTED)) {
    const quotedEnd = quoted.index + quoted[0].length;
    if (quoted.index <= start && quotedEnd >= end) {
      start = quoted.index;
      end = quotedEnd;
      break;
    }
  }
  return COMPARED_BEFORE.test(text.slice(0, start)) || COMPARED_AFTER.test(text.slice(end));
}

function isPlaceholderValue(text) {
  for (const pattern of PLACEHOLDER_VALUES) {
    for (const match of text.matchAll(pattern)) {
      const before = text.slice(0, match.index);
      const inSentence = match[0].includes(' ') && !ASSIGNED.test(before) && PROSE_BEFORE.test(before);
      if (!inSentence && !isCompared(text, match)) {
        return true;
      }
    }
  }
  return false;
}

// A secret read from the environment with a literal fallback. The app then starts without the
// variable and signs with a word that is in the repository. TOKEN_TTL does not end in a secret word.
const SECRET_NAME = '[A-Z0-9_]*(?:SECRET|PASSWORD|TOKEN|API_KEY|PRIVATE_KEY|SECRET_KEY)';
const QUOTED_SECRET_NAME = `\\s*['"]${SECRET_NAME}['"]\\s*`;
// A string that starts with an interpolation, such as `${config.secret}`, is not written in the code.
const NON_EMPTY_STRING = '(?:\'[^\']|"(?!#\\{)[^"]|`(?!\\$\\{)[^`])';
const PYTHON_NON_EMPTY_STRING = `(?:[bB][rR]?|[rR][bB]?|[uU])?${NON_EMPTY_STRING}`;
// Vite, Astro, Next.js, Create React App, Expo and Nuxt put these names in client code,
// so their values are public by design.
const PUBLIC_ENV_PREFIX = '(?!(?:NEXT_PUBLIC|REACT_APP|EXPO_PUBLIC|NUXT_PUBLIC|VITE|PUBLIC)_)';
const PRIVATE_META_NAME = `${PUBLIC_ENV_PREFIX}${SECRET_NAME}`;
const QUOTED_PRIVATE_NAME = `\\s*['"]${PRIVATE_META_NAME}['"]\\s*`;
const JS_ENV_SECRET = `(?:\\b(?:process|Bun)\\.env(?:\\??\\.${PRIVATE_META_NAME}|(?:\\?\\.)?\\[${QUOTED_PRIVATE_NAME}\\])|\\bimport\\.meta\\.env(?:\\??\\.${PRIVATE_META_NAME}|(?:\\?\\.)?\\[\\s*['"]${PRIVATE_META_NAME}['"]\\s*\\]))!?`;
const SECRET_FALLBACKS = [
  // JavaScript / TypeScript: process.env.NAME || 'x', Bun.env.NAME || 'x', import.meta.env.NAME || 'x'
  new RegExp(`${JS_ENV_SECRET}(?:\\s+(?:as|[|&])\\s*[^\\s,|&;()]+)*\\s*(?:\\|\\||\\?\\?)=?\\s*${NON_EMPTY_STRING}`, 'g'),
  // Parenthesized TypeScript cast: (process.env.NAME as string) || 'x', (<string>process.env.NAME) || 'x'
  new RegExp(`(?<![\\w$.\\])]|[^=]>)\\(\\s*(?:<[^<>()\\n]+>\\s*)?${JS_ENV_SECRET}(?:\\s+as\\s+[^()\\n]+)?\\)!?\\s*(?:\\|\\||\\?\\?)=?\\s*${NON_EMPTY_STRING}`, 'g'),
  // Unparenthesized TypeScript prefix cast: <string>process.env.NAME || 'x'
  new RegExp(`(?<![\\w$.])<[^<>()\\n]+>\\s*${JS_ENV_SECRET}\\s*(?:\\|\\||\\?\\?)=?\\s*${NON_EMPTY_STRING}`, 'g'),
  // Deno: Deno.env.get('NAME') ?? 'x'
  new RegExp(`\\bDeno\\.env\\.get\\(${QUOTED_SECRET_NAME}\\)\\s*(?:\\|\\||\\?\\?)\\s*${NON_EMPTY_STRING}`, 'g'),
  // Python: os.getenv('NAME', 'x'), os.getenv('NAME', b'x'), os.environ.get('NAME') or 'x'
  new RegExp(`\\b(?:environ\\.get|getenv)\\(${QUOTED_SECRET_NAME}(?:,\\s*(?:default\\s*=\\s*)?|\\)\\s*or\\s+)${PYTHON_NON_EMPTY_STRING}`, 'g'),
  // Ruby: ENV.fetch('NAME', 'x'), ENV.fetch('NAME') { 'x' }, ENV['NAME'] || 'x'
  new RegExp(`\\bENV\\.fetch\\(?${QUOTED_SECRET_NAME}(?:,\\s*|\\)\\s*\\{\\s*)${NON_EMPTY_STRING}`, 'g'),
  new RegExp(`\\bENV\\[${QUOTED_SECRET_NAME}\\]\\s*\\|\\|=?\\s*${NON_EMPTY_STRING}`, 'g'),
];
// Python django-environ and python-decouple: require default= so unrelated config() calls stay quiet.
const PYTHON_SECRET_FALLBACK = new RegExp(
  `\\b(?:env(?:\\.str)?|config)\\(${QUOTED_SECRET_NAME}(?:,[^,\\n)]+)*,\\s*default\\s*=\\s*${PYTHON_NON_EMPTY_STRING}`,
  'g',
);
// PHP: env('NAME', 'x'), getenv('NAME') ?: 'x', $_ENV['NAME'] ?? 'x', $_SERVER['NAME'] ?? 'x'.
// Backticks run a command there, and the second argument of getenv() is not a default. getenv() gives
// false for a missing name, so `??` after it never uses the fallback. HTTP_ names are request headers.
const PHP_NON_EMPTY_STRING = '(?:\'[^\']|"(?!\\$|\\{\\$)[^"])';
const PHP_ENV_CALL = `(?<![\\w$>:])env\\(${QUOTED_SECRET_NAME}`;
const PHP_ENV_ARRAY = `\\$_(?:ENV|SERVER)\\[\\s*['"](?!HTTP_)${SECRET_NAME}['"]\\s*\\]`;
const PHP_SECRET_FALLBACKS = [
  new RegExp(`${PHP_ENV_CALL},\\s*${PHP_NON_EMPTY_STRING}`, 'g'),
  new RegExp(`(?:${PHP_ENV_CALL}\\)|${PHP_ENV_ARRAY})\\s*(?:\\?:|\\?\\?=?)\\s*${PHP_NON_EMPTY_STRING}`, 'g'),
  new RegExp(`(?<![\\w$>:])getenv\\(${QUOTED_SECRET_NAME}(?:,\\s*\\w+\\s*)?\\)\\s*\\?:\\s*${PHP_NON_EMPTY_STRING}`, 'g'),
];
// `} = process.env`, but not a property of it, such as `} = process.env.config`.
const ENV_DESTRUCTURE_TARGET = /\}\s*=\s*(?:process|Bun)\??\.env\b(?!\s*(?:\?\.|[.[]))/g;
const DESTRUCTURED_SECRET_BINDING = new RegExp(
  `^(?:${PRIVATE_META_NAME}|\\[${QUOTED_PRIVATE_NAME}\\])(?:\\s*:\\s*[A-Za-z_$][\\w$]*)?\\s*=\\s*${NON_EMPTY_STRING}`,
);
// Most lines do not read the environment. This check first keeps the rule fast.
const READS_ENVIRONMENT = /(?:process|Bun|import\.meta|Deno)\??\.env|environ|getenv|ENV|_SERVER|\b(?:env(?:\.str)?|config)\(/;
// A formatter can break a fallback before or after its operator (#734).
const ENDS_WITH_FALLBACK_OPERATOR = /(?:\|\||\?\?|\?:)=?\s*$/;
const STARTS_WITH_FALLBACK_OPERATOR = /^\s*(?:\|\||\?\?|\?:)/;
const SECRET_FALLBACK_EXTENSIONS = ['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'vue', 'svelte', 'astro', 'erb', 'ejs', 'py', 'rb', 'php'];
const SHELL_SECRET_FALLBACK_EXTENSIONS = ['sh', 'bash', 'zsh', 'yml', 'yaml', 'dockerfile', 'containerfile'];
const SHELL_SECRET_FALLBACK = new RegExp(`\\$\\{${SECRET_NAME}:?-(?:[^}\\s"'\`$]+|"[^"$\`]+"|'[^']+')\\}`, 'y');

function isDockerfilePath(path = '') {
  const name = path.split(/[/\\]/).pop() || '';
  return /^(?:Dockerfile|Containerfile)(?:\.|$)/i.test(name);
}

function isShellSecretFile(file) {
  return SHELL_SECRET_FALLBACK_EXTENSIONS.includes(file.extension) || isDockerfilePath(file.path);
}

// Shell leaves `${...}` alone between single quotes and after a `#` that starts a comment.
function hasShellSecretFallback(text, isYaml) {
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quote === "'") {
      if (char === "'") quote = null;
    } else if (char === '\\') {
      i += 1;
    } else if (char === '$') {
      SHELL_SECRET_FALLBACK.lastIndex = i;
      if (SHELL_SECRET_FALLBACK.test(text)) return true;
    } else if (quote) {
      if (char === quote) quote = null;
    } else if (char === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      return false;
    } else if (char === '"') {
      quote = char;
    } else if (char === "'" && !(isYaml && /(?:^|[:-]\s+)$/.test(text.slice(0, i)))) {
      // The quotes around a whole YAML value belong to YAML, and Compose still fills in the variable.
      quote = char;
    }
  }
  return false;
}

// False when `index` is in a comment or in the text of a string, so a message that only names the
// code does not count. Code inside `${...}` or `#{...}` does. Scanning left to right keeps
// multi-match lines linear. `commentStart` is a sticky pattern.
function createCodeReader(text, commentStart, startsInString) {
  // The quotes and interpolations open at the current character, the innermost last.
  const open = startsInString ? ['`'] : [];
  let i = 0;
  let closedByComment = false;

  return (index) => {
    if (closedByComment) {
      return false;
    }
    while (i < index) {
      const inner = open.at(-1);
      if (inner && inner !== '}') {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === inner) {
          open.pop();
        } else if (inner !== "'" && text.startsWith(inner === '`' ? '${' : '#{', i)) {
          open.push('}');
          i += 2;
          continue;
        }
      } else if (text[i] === inner) {
        open.pop();
      } else if (/['"`]/.test(text[i])) {
        open.push(text[i]);
      } else if (text.startsWith('/*', i)) {
        const end = text.indexOf('*/', i + 2);
        if (end === -1) {
          closedByComment = true;
          return false;
        }
        if (end > index) {
          return false;
        }
        i = end + 2;
        continue;
      } else {
        commentStart.lastIndex = i;
        if (commentStart.test(text)) {
          closedByComment = true;
          return false;
        }
      }
      i += 1;
    }
    return open.length === 0 || open.at(-1) === '}';
  };
}

// Keeps code and string literals on a line while stripping inline and trailing comments,
// so custom rules with `in: "code"` do not trigger on comment text.
export function codeWithoutComments(text, style, startsInString = false) {
  const marker = style === 'slash' ? '//' : style === 'hash' ? '#' : style === 'dash' ? '--' : null;
  const hasBlock = style === 'slash' || style === 'css';
  if (!marker && !hasBlock) {
    return text;
  }
  const open = startsInString ? ['`'] : [];
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const inner = open.at(-1);
    if (inner && inner !== '}') {
      if (text[i] === '\\' && i + 1 < text.length) {
        out += text.slice(i, i + 2);
        i += 1;
        continue;
      }
      if (text[i] === inner) {
        open.pop();
      } else if (inner !== "'" && text.startsWith(inner === '`' ? '${' : '#{', i)) {
        open.push('}');
        out += text.slice(i, i + 2);
        i += 1;
        continue;
      }
      out += text[i];
      continue;
    }
    if (text[i] === inner) {
      open.pop();
    } else if (/['"`]/.test(text[i])) {
      open.push(text[i]);
    } else if (hasBlock && text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) {
        break;
      }
      out += ' ';
      i = end + 1;
      continue;
    } else if (marker && text.startsWith(marker, i)) {
      break;
    }
    out += text[i];
  }
  return out;
}

function hasSecretDefaultInObjectPattern(slice) {
  let depth = 0;
  let quote = null;
  let entryStart = 0;
  for (let i = 0; i <= slice.length; i += 1) {
    const ch = slice[i];
    if (i === slice.length) {
      if (DESTRUCTURED_SECRET_BINDING.test(slice.slice(entryStart).trimStart())) {
        return true;
      }
      break;
    }
    if (quote) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (slice.startsWith('/*', i)) {
      const end = slice.indexOf('*/', i + 2);
      if (end === -1) {
        break;
      }
      i = end + 1;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
    } else if (ch === ',' && depth === 0) {
      if (DESTRUCTURED_SECRET_BINDING.test(slice.slice(entryStart, i).trimStart())) {
        return true;
      }
      entryStart = i + 1;
    }
  }
  return false;
}

function hasDestructuredSecretFallback(text, startsInString) {
  const targets = new Set();
  for (const match of text.matchAll(ENV_DESTRUCTURE_TARGET)) {
    targets.add(match.index);
  }
  if (targets.size === 0) {
    return false;
  }
  const open = startsInString ? ['`'] : [];
  const braceStack = [];
  for (let i = 0; i < text.length; i += 1) {
    const inner = open.at(-1);
    if (inner && inner !== '}') {
      if (text[i] === '\\') {
        i += 1;
      } else if (text[i] === inner) {
        open.pop();
      } else if (inner !== "'" && text.startsWith('${', i)) {
        open.push('}');
        i += 1;
      }
      continue;
    }
    if (text[i] === inner) {
      open.pop();
    } else if (/['"`]/.test(text[i])) {
      open.push(text[i]);
    } else if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) {
        break;
      }
      i = end + 1;
    } else if (text.startsWith('//', i)) {
      break;
    } else if (text[i] === '{') {
      braceStack.push(i);
    } else if (text[i] === '}' && braceStack.length > 0) {
      const openIndex = braceStack.pop();
      if (targets.has(i) && hasSecretDefaultInObjectPattern(text.slice(openIndex + 1, i))) {
        return true;
      }
    }
  }
  return false;
}

function secretFallbackPatterns(extension) {
  if (extension === 'php') {
    return PHP_SECRET_FALLBACKS;
  }
  return extension === 'py' ? [...SECRET_FALLBACKS, PYTHON_SECRET_FALLBACK] : SECRET_FALLBACKS;
}

// PHP has both markers, and `#[` starts an attribute there.
function commentStartPattern(extension) {
  if (extension === 'php') {
    return /\/\/|#(?!\[)/y;
  }
  return JAVASCRIPT_EXTENSIONS.includes(extension) ? /\/\//y : /#/y;
}

function hasSecretFallback(ctx) {
  if (isShellSecretFile(ctx.file)) {
    return hasShellSecretFallback(ctx.text, ['yml', 'yaml'].includes(ctx.file.extension));
  }
  if (!READS_ENVIRONMENT.test(ctx.text)) {
    return false;
  }
  const extension = ctx.blockExtension || ctx.file.extension;
  const isJs = JAVASCRIPT_EXTENSIONS.includes(extension);
  for (const pattern of secretFallbackPatterns(extension)) {
    const isCodeAt = createCodeReader(ctx.text, commentStartPattern(extension), ctx.startsInString);
    for (const match of ctx.text.matchAll(pattern)) {
      if (isCodeAt(match.index)) {
        return true;
      }
    }
  }
  return (isJs && hasDestructuredSecretFallback(ctx.text, ctx.startsInString)) || isWrappedSecretFallback(ctx);
}

// True when a formatter put the fallback of a secret on a line below. The lines are read as one, so
// the same patterns decide. Python can put the name and the default on two lines.
function isWrappedSecretFallback(ctx) {
  if (!ctx.next) {
    return false;
  }
  const extension = ctx.blockExtension || ctx.file.extension;
  const isPy = extension === 'py';
  if (isPy) {
    if (!/[(,]\s*$/.test(ctx.text) || ctx.next.isCommentLine) {
      return false;
    }
  } else if ((extension !== 'php' && !JAVASCRIPT_EXTENSIONS.includes(extension))
    || (!ENDS_WITH_FALLBACK_OPERATOR.test(ctx.text) && !STARTS_WITH_FALLBACK_OPERATOR.test(ctx.next.text))) {
    return false;
  }
  const parts = [ctx.text, ctx.next.text];
  const third = ctx.lookahead?.[1];
  if (isPy && /,\s*$/.test(ctx.next.text) && third && !third.isCommentLine) {
    parts.push(third.text);
  }
  const joined = parts.join(' ');
  const isCodeAt = createCodeReader(joined, commentStartPattern(extension), ctx.startsInString);
  return secretFallbackPatterns(extension).some((pattern) => [...joined.matchAll(pattern)].some((match) => (
    match.index < ctx.text.length && match.index + match[0].length > ctx.text.length && isCodeAt(match.index)
  )));
}

// Text symbols count only when explicitly followed by the emoji variation selector.
const EMOJI = /(?:\p{Emoji_Presentation}|\p{Emoji}\uFE0F)/u;
const EMOJI_AT_START = new RegExp(`^${EMOJI.source}`, 'u');
const LOG_CALL = /\b(?:console\.(?:log|info|warn|error|debug)\s*\(|_?(?:logger|logging|log)\.\w+\s*\(|Console\.Write(?:Line)?\s*\(|fmt\.Print\w*\s*\(|e?println!\s*\(|println\s*\(|print\s*\(|System\.out\.printf\s*\()/gi;
// Ruby and PHP print without parentheses. `echo` counts only in PHP: a shell script talks to the
// person who runs it, and there an emoji is not a log line.
const LOG_STATEMENT_BY_EXTENSION = {
  dart: /\bdebugPrint\s*\(/g,
  swift: /\b(?:NSLog|os_log)\s*\(/g,
  m: /\b(?:NSLog|os_log)\s*\(/g,
  mm: /\b(?:NSLog|os_log)\s*\(/g,
  cs: /\bDebug\.(?:Log\w*|WriteLine)\s*\(/g,
  rb: /\b(?:puts(?:\s*\(|\s+['"`])|logger\.\w+\s+['"`])/g,
  php: /\b(?:echo(?:\s*\(|\s+['"`])|error_log\s*\()/gi,
  rs: /\b(?:trace|debug|info|warn|error)!\s*\(/g,
  go: /\bslog\.(?:Debug|Info|Warn|Error)(?:Context)?\s*\(/g,
};

function logArgumentEnd(code, start, parenthesized) {
  if (!parenthesized) {
    const semicolon = code.indexOf(';', start);
    return semicolon === -1 ? code.length : semicolon;
  }
  let depth = 1;
  for (let i = start; i < code.length; i += 1) {
    if (code[i] === '(') depth += 1;
    if (code[i] === ')') depth -= 1;
    if (depth === 0) return i;
  }
  return code.length;
}

// Match the original text for Ruby and PHP's opening quote, but use the masked
// line to find the matching parenthesis or semicolon outside string literals.
function hasLogEmoji(text, extension) {
  const code = maskStrings(text);
  const statement = LOG_STATEMENT_BY_EXTENSION[extension];
  for (const pattern of statement ? [LOG_CALL, statement] : [LOG_CALL]) {
    let checked = 0;
    for (const match of text.matchAll(pattern)) {
      if (match.index < checked || code[match.index] === ' ') {
        continue;
      }
      const start = match.index + match[0].length;
      const end = logArgumentEnd(code, start, match[0].endsWith('('));
      if (EMOJI.test(text.slice(start, end))) {
        return true;
      }
      checked = end;
    }
  }
  return false;
}

const CONFIG_EXTENSIONS = ['yml', 'yaml', 'toml', ...SETTINGS_EXTENSIONS];

const BUZZWORDS = [
  /\bdelv(?:e|es|ed|ing) into\b/i,
  /\btapestry\b/i,
  /\bit[’']s worth noting\b/i,
  /\bin today[’']s fast[- ]paced\b/i,
  /\bgame[- ]changer\b/i,
  /\bunleash(?:es|ed|ing)? the\b/i,
  /\belevate your\b/i,
  /\bembark(?:s|ed|ing)? on\b/i,
  /\btestament to\b/i,
  /\bever[- ]evolving\b/i,
  /\bcutting[- ]edge\b/i,
  /\bsupercharg(?:e|es|ed|ing)\b/i,
  /\bnavigat(?:e|ing) the complexities\b/i,
];

const BUZZWORD_NAME_SEGMENT = '[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*';
const BUZZWORD_LINK_NAME = new RegExp(
  `\\[@?${BUZZWORD_NAME_SEGMENT}(?:\\/${BUZZWORD_NAME_SEGMENT})+\\]\\((?:https?:\\/\\/|www\\.)[^\\s)>\\]]+\\)`,
  'gi',
);
const BUZZWORD_BACKTICK_NAME = new RegExp(
  `\`@?${BUZZWORD_NAME_SEGMENT}(?:\\/${BUZZWORD_NAME_SEGMENT})+\``,
  'g',
);
const BUZZWORD_URL = /(?:https?:\/\/|www\.)[^\s)>\]]+/gi;
const BUZZWORD_SLASH_NAME = new RegExp(
  `(?<![\\w.-])@?${BUZZWORD_NAME_SEGMENT}(?:\\/${BUZZWORD_NAME_SEGMENT})+`,
  'g',
);
const PLAIN_PROSE_PAIR = /^[A-Za-z]+\/[A-Za-z]+$/;
const HYPHENATED_BUZZWORD = /^(?:game-changer|ever-evolving|cutting-edge)$/i;

function stripBuzzwordAddressesAndNames(text) {
  return text
    .replace(BUZZWORD_LINK_NAME, ' ')
    .replace(BUZZWORD_BACKTICK_NAME, ' ')
    .replace(BUZZWORD_URL, ' ')
    .replace(BUZZWORD_SLASH_NAME, (token) => {
      if (token.startsWith('@') || token.indexOf('/') !== token.lastIndexOf('/')) {
        return ' ';
      }
      if (PLAIN_PROSE_PAIR.test(token)) {
        return token;
      }
      const [left, right] = token.split('/');
      if (HYPHENATED_BUZZWORD.test(left) || HYPHENATED_BUZZWORD.test(right)) {
        return token;
      }
      return ' ';
    });
}

// In JavaScript, a catch without a binding can discard the error on purpose.
const EMPTY_CATCH_SAME_LINE = /(?<!\.\s*)\bcatch\s*\(([^)]*)\)\s*\{\s*\}/;
const CATCH_OPENS_BLOCK = /(?<!\.\s*)\bcatch\s*\(([^)]*)\)\s*\{\s*$/;
const POWERSHELL_BROAD_CATCH = /(?:^|\})\s*catch\s*(?=\{|$)/i;
const SWIFT_BROAD_CATCH = /(?:^|\})\s*catch(?:\s+let\s+[A-Za-z_]\w*)?\s*(?=\{|$)/;
const CATCH_NO_BRACE = /(?<!\.\s*)\bcatch\s*\(([^)]*)\)\s*$/;
const PROMISE_CATCH_OPENS = String.raw`(?:\)\s*\??|^\s*)\.\s*catch\s*\(\s*(?:async\s*)?(?:(?:\([^()]*\)|[A-Za-z_$][\w$]*)\s*=>|function(?:\s+[A-Za-z_$][\w$]*)?\s*\([^()]*\))\s*\{`;
const EMPTY_PROMISE_CATCH = new RegExp(String.raw`${PROMISE_CATCH_OPENS}\s*\}\s*,?\s*\)`);
const PROMISE_CATCH_OPENS_BLOCK = new RegExp(String.raw`${PROMISE_CATCH_OPENS}\s*$`);
const PROMISE_CATCH_CLOSES_BLOCK = /^\}\s*,?\s*\)/;
const PROMISE_RESULT_USED = /^\s*(?:return|yield)\b|[^=!<>]=(?![=>])|=>/;
const JS_COMMENT_MARKER = /\/\/|\/\*/;
// `if err != nil {`, also after `err := f();`, `n, err := f();` or `s.conn, err = f();`.
const GO_ERR_CHECK = String.raw`\bif\s+(?:(?:[\w.]+\s*,\s*)*err\s*(?::=|=)[^;]+;\s*)?err\s*!=\s*nil\s*\{`;
const GO_EMPTY_ERR_SAME_LINE = new RegExp(String.raw`${GO_ERR_CHECK}\s*\}`);
const GO_ERR_OPENS_BLOCK = new RegExp(String.raw`${GO_ERR_CHECK}\s*$`);
const BROAD_CLASS = String.raw`(?:Base)?Exception`;
const EXCEPTION_NAME = String.raw`\w+(?:\.\w+)*`;
const BROAD_TUPLE = String.raw`\(\s*(?:${EXCEPTION_NAME}\s*,\s*)*${BROAD_CLASS}(?:\s*,\s*${EXCEPTION_NAME})*\s*,?\s*\)`;
const BROAD_EXCEPT = String.raw`except(?:(?:\s+${BROAD_CLASS}|\s*${BROAD_TUPLE})(?:\s+as\s+\w+)?)?`;
const PYTHON_EXCEPT_PASS = new RegExp(String.raw`^\s*${BROAD_EXCEPT}\s*:\s*pass\s*$`);
const PYTHON_BROAD_EXCEPT_OPENS = new RegExp(String.raw`^\s*${BROAD_EXCEPT}\s*:\s*$`);
const PYTHON_EXCEPT_OPENS = /^\s*except\b([^:]*):\s*$/;

// Ruby `rescue` with no class, or only StandardError or Exception, catches every
// error. A named class such as `rescue LoadError` is a deliberate choice, like
// `except ImportError: pass`. `x rescue nil` is not a block, `rescue => @error`
// saves the error on the object, and a comment explains why it is dropped.
const RUBY_BROAD_RESCUE = String.raw`rescue(?:\s+(?:::)?(?:StandardError|Exception))?(?:\s*=>\s*\w+)?`;
const RUBY_RESCUE_OPENS = new RegExp(String.raw`^\s*${RUBY_BROAD_RESCUE}\s*$`);
const RUBY_RESCUE_SAME_LINE = new RegExp(String.raw`(?:^|[\s;])${RUBY_BROAD_RESCUE}\s*;\s*end\b`);
const RUBY_END_LINE = /^end\s*(?:#.*)?$/;

const RETHROW_SAME_LINE = /\bcatch\s*(?:\(([^)]*)\)\s*)?\{\s*(throw(?:\s+(?:\$_\b|\$?\w+))?\s*;?)\s*\}/;
const RETHROW_BARE_SAME_LINE = /\bcatch\s*\([^)]*\)\s*\{\s*throw\s*;\s*\}/;
const RETHROW_DART_SAME_LINE = /\bcatch\s*\([^)]*\)\s*\{\s*rethrow\s*;\s*\}/;
const CATCH_NAME_OPENS = /\bcatch\s*(?:\(([^)]*)\)\s*)?\{\s*$/;
const CATCH_NAME_NO_BRACE = /\bcatch\s*(?:\(([^)]*)\)\s*)?$/;
const NEXT_CATCH_LINE = /^\}?\s*catch\b/;
const NEXT_CATCH_SAME_LINE = /\{\s*throw\b[^}]*\}\s*catch\b/;
// Dart also starts a clause with its type, as in `} on Exception {`.
const NEXT_DART_CATCH_LINE = /^(?:\}\s*)?(?:catch\b|on\s+[A-Za-z_$])/;
const NEXT_DART_CATCH_SAME_LINE = /\{\s*(?:re)?throw\b[^}]*\}\s*(?:catch\b|on\s+[A-Za-z_$])/;

// The whole name must be the tool with its product, model and version words, so `Claude Opus 4.5`
// is a tool and `Claude Martin` is a person.
const AI_TOOL_NAME = String.raw`(?:github copilot|claude|copilot|cursor|chatgpt|openai|gemini|codeium|windsurf|devin(?: ai|-ai-integration))`;
const AI_MODEL_WORDS = String.raw`(?:\s+(?:code|codex|agent|ai|assist|chat|autofix|fable|opus|sonnet|haiku|instant|pro|flash|v?\d+(?:\.\d+)*o?))*(?:\s+powered by ai)?(?:\s+\((?:anthropic|openai|[\d.]+[km] context)\))?`;
const AI_ATTRIBUTION = [
  new RegExp(String.raw`^(?:co-authored-by|assisted-by):\s*${AI_TOOL_NAME}(?::[\w.-]+|${AI_MODEL_WORDS})\s*(?:<|$)`, 'i'),
  // `Claude:model` can only be a tool, so other tools may follow it. `Claude (model)` has to end the line,
  // because a person can have a word in brackets before the address.
  new RegExp(String.raw`^assisted-by:\s*(?:${AI_TOOL_NAME}|aider|amp|warp|oz)\s*:\s*[\w.-]+(?=\s|<|$)`, 'i'),
  new RegExp(String.raw`^assisted-by:\s*${AI_TOOL_NAME}\s+\([\w.-]+\)\s*$`, 'i'),
  /^(?:co-authored-by|assisted-by):[^<]*<(?:no-?reply@(?:anthropic|openai|cursor|codeium|windsurf)\.(?:com|ai)|cursoragent@cursor\.com|codex@openai\.com|aider@aider\.chat|amp@ampcode\.com|(?:oz-)?agent@warp\.dev)>/i,
  /^(?:co-authored-by|assisted-by):[^<]*\b(?:claude|copilot|cursor|chatgpt|openai|codex|gemini|codeium|windsurf|devin|google-labs-jules)(?:-[\w-]{0,40})?\[bot\]/i,
  /\bgenerated (?:with|by) \[?(?:claude|chatgpt|copilot|cursor|gemini|codex|windsurf)/i,
  /^(?:created|written|authored|powered) (?:with|by) \[?(?:claude|chatgpt|copilot|cursor|gemini|codex)/i,
];

const STOP_WORDS = ['the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'then', 'all', 'was'];
// Comments holding code (commented-out lines, examples) are not prose.
const CODE_IN_COMMENT = /[=(){}[\];`]/;
// Section banners such as `# ---- USERS ----` label a block, they do not restate a line.
const BANNER = /[─-╿]|[-=*#~_]{3,}|^[-=*#~_]{2,}.*[-=*#~_]{2,}$/;
// Numbered steps copied from a spec (WHATWG, RFC) match the code line by line on purpose.
const STEP_COMMENT = /^(?:\d+(?:\.\d+)*[.)]|step\s+\d+(?:\.\d+)*\s*:)/i;
const SCRIPT_FOLDERS = ['scripts', 'script', 'bin', 'tools', 'cli'];

// Code says some verbs with symbols, so `// increment the counter` matches `counter++`.
const SYMBOL_WORDS = [
  [/\+\+/, 'increment'],
  [/--/, 'decrement'],
  [/\bif\s*\(/, 'check'],
  [/[^=!<>]=[^=>]/, 'set'],
  [/\bnew\s/, 'create'],
];

function matchesAny(text, patterns) {
  for (const pattern of patterns) {
    if (pattern.test(text)) {
      return true;
    }
  }
  return false;
}

function isCodeFile(file) {
  return file.style !== 'text';
}

// The catch and debug rules were written for other languages, so only the comment rules matter
// here (#395).
const COMMENT_RULES_ONLY = ['fs', 'fsx', 'fsi', 'glsl', 'hlsl', 'wgsl', 'metal', 'nim', 'cr', 'gd', 'fish'];

function hasCatchAndDebugRules(file) {
  return isCodeFile(file) && !COMMENT_RULES_ONLY.includes(file.extension);
}

// Command line scripts print on purpose.
function isScriptFile(file) {
  const folders = file.path.split('/').slice(0, -1);
  return folders.some((folder) => SCRIPT_FOLDERS.includes(folder));
}

// Blank out string contents so `'pick: any'` is not read as a type.
function withoutStrings(text) {
  return text.replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, '""');
}

const JSX_EXTENSIONS = ['js', 'jsx', 'tsx'];
const JSX_TAG_START = /[A-Za-z/>]/;
const JSX_NOT_A_TAG_CLOSER = new Set(['=', '-', '!', '<', '>']);
// The `>` that closes a tag, and the operators that no tag holds outside braces and quotes.
const JSX_TAG_STOPS = new Set(['>', '&', '|', '?', ';', '%']);

// Reads a JSX opening or closing tag at `open`; returns null for comparisons, type arguments,
// and other `<` operators.
function readJsxTag(line, open) {
  const { text } = line;
  if (text[open] !== '<' || open > line.lastTagEnd) {
    return null;
  }
  const next = text[open + 1] ?? '';
  if (!JSX_TAG_START.test(next)) {
    return null;
  }
  if (next !== '/' && open > 0 && /[\w$]/.test(text[open - 1])) {
    return null;
  }
  const stop = findStop(line, open, JSX_TAG_STOPS, line.tagStops);
  if (text[stop] !== '>' || JSX_NOT_A_TAG_CLOSER.has(text[stop - 1])) {
    return null;
  }
  return { end: stop, closing: next === '/', selfClosing: text[stop - 1] === '/' };
}

// JSX text renders to the user rather than executing, so a placeholder shown as text is
// not a test that cannot fail. `{...}` expressions stay executable and are kept.
// Preserve the open-element depth across source lines so multiline JSX is elided too.
export function withoutJsxTextLines(codes, extension) {
  if (!JSX_EXTENSIONS.includes(extension)) {
    return codes;
  }
  let open = 0;
  return codes.map((code) => {
    const line = newLineMemory(code);
    let out = '';
    let i = 0;
    while (i < code.length) {
      const tag = readJsxTag(line, i);
      if (tag) {
        out += code.slice(i, tag.end + 1);
        i = tag.end + 1;
        if (tag.closing) {
          open = Math.max(0, open - 1);
        } else if (!tag.selfClosing) {
          open += 1;
        }
        continue;
      }
      if (open > 0) {
        if (code[i] === '{') {
          const end = skipJsxExpression(line, i);
          out += code.slice(i, end);
          i = end;
          continue;
        }
        out += ' ';
        i += 1;
        continue;
      }
      // A regex literal such as `/<div>/g` is code, not a tag, so its `<` opens no element.
      if (code[i] === '/' && code[i + 1] !== '/' && code[i + 1] !== '*' && isRegexStart(code, i)) {
        const end = skipRegexLiteral(line, i);
        if (end !== -1) {
          out += code.slice(i, end + 1);
          i = end + 1;
          continue;
        }
      }
      out += code[i];
      i += 1;
    }
    return out;
  });
}

function withoutJsxText(code, extension) {
  return withoutJsxTextLines([code], extension)[0];
}

// Blank out string contents without moving columns, so a match index still lines up
// with the wrapper bodies check.js finds.
function maskStrings(text) {
  return text.replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, (literal) => ' '.repeat(literal.length));
}

// A wrapper only hides a call of its own name. `var_dump` and a call to the other
// helper inside it are still debug output.
function isPhpDebugCallOutsideWrapper(code, wrappers) {
  for (const match of code.matchAll(PHP_DEBUG_CALL)) {
    const name = match[1].toLowerCase();
    if (name === 'var_dump') {
      return true;
    }
    const covered = wrappers?.some((wrapper) => wrapper.name === name
      && match.index >= wrapper.start && match.index < wrapper.end);
    if (!covered) {
      return true;
    }
  }
  return false;
}

// Cuts off a trailing comment but keeps string contents, so `"debug: #{x}"` in
// Ruby is not read as the start of a comment.
function codeBeforeComment(text, marker) {
  const blanked = text.replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, (literal) => literal[0].repeat(literal.length));
  const index = blanked.indexOf(marker);
  return index === -1 ? text : text.slice(0, index);
}

function isHistoryComment(ctx) {
  const { comment } = ctx;
  // A docstring may record API history on purpose, such as the text under a
  // Sphinx `.. versionchanged::` line.
  if (comment === null || ctx.isDocstring) {
    return false;
  }
  if (ctx.previousIsComment) {
    // A bare opener starts no sentence, so use the same edit phrases as for a line comment.
    const opener = ctx.previous?.text.trim();
    if (opener !== '/**' && opener !== '/*') {
      return false;
    }
  }
  // A URL directly after "from" credits the source of the code. From one URL to another is an edit.
  if (/^(?:modified|changed|replaced)\s+from:?\s+<?https?:\/\/[^\s/]\S*(?!\S)(?!\s+to\s+<?https?:)/i.test(comment)) {
    return false;
  }
  if (/^new:/i.test(comment) || HISTORY_CHANGE.test(comment) || HISTORY_SWAP.test(comment) || HISTORY_ADDED_OR_REMOVED.test(comment)) {
    return true;
  }
  const match = HISTORY_VERB.exec(comment);
  if (!match) {
    return false;
  }
  const nextWords = [match[1], match[2] || ''].map((word) => word.toLowerCase());
  if (HISTORY_NEXT_WORDS.includes(nextWords[0])) {
    return true;
  }
  return HISTORY_ACTION_NOUNS.includes(nextWords[1]);
}

// True when only blank lines sit between `rescue` and `end`. A comment or any
// expression (such as `nil`) means the rescue explains or returns something.
function rubyBodyIsEmpty(lookahead) {
  for (const line of lookahead) {
    const text = line.text.trim();
    if (RUBY_END_LINE.test(text)) {
      return true;
    }
    if (text !== '') {
      return false;
    }
  }
  return false;
}

function isEmptyRubyRescue(ctx, code) {
  if (RUBY_RESCUE_SAME_LINE.test(code)) {
    return true;
  }
  return RUBY_RESCUE_OPENS.test(code) && rubyBodyIsEmpty(ctx.lookahead || []);
}

function promiseResultIsUsed(code) {
  const catchAt = code.search(/\.\s*catch\s*\(/);
  return catchAt >= 0 && PROMISE_RESULT_USED.test(code.slice(0, catchAt));
}

const CPP_EXTS = new Set(['cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx', 'h']);

// Empties each template or generic argument list to `<>`, so a comma and its space
// inside `<...>` do not read as a second token (#149). Nesting is kept track of. When
// the brackets do not balance, as with a shift in `Error<1 << 2> e`, the text is kept.
function withoutGenericArguments(text) {
  let out = '';
  let depth = 0;
  for (const ch of text) {
    if (ch === '<') {
      if (depth === 0) {
        out += ch;
      }
      depth += 1;
    } else if (ch === '>' && depth > 0) {
      depth -= 1;
      if (depth === 0) {
        out += ch;
      }
    } else if (depth === 0) {
      out += ch;
    }
  }
  return depth === 0 ? out : text;
}

// A name right after the closing `>`, as in `std::pair<int, int>e`, still names the error.
const NAME_AFTER_GENERIC = />\w/;

function isTypeOnlyCatch(error, ext) {
  if (ext === 'php') {
    return !error.includes('$');
  }
  if (ext === 'cs') {
    const type = withoutGenericArguments(error);
    return !/\s/.test(type) && !NAME_AFTER_GENERIC.test(type);
  }
  if (CPP_EXTS.has(ext)) {
    // `std::exception&e` names its error even without a space after the & or * (#144).
    const type = withoutGenericArguments(error.replace(/^const\s+/, ''));
    return error === '...' || /[&*]$/.test(error) || (!/[\s&*]/.test(type) && !NAME_AFTER_GENERIC.test(type));
  }
  return false;
}

// A catch that names its error `_`, `_error`, `ignore` or `ignored` says the same thing as
// `catch {}`: the error is dropped on purpose. Java writes the type first (`IOException ignored`)
// and Kotlin writes the type after a colon (`_: IOException`).
function isDeliberateCatchName(params, ext) {
  // Dart can also name the stack trace (`catch (e, stack)`), and the error is
  // the first name, so read that one instead of the last. Only Dart has a second
  // name; elsewhere a comma sits inside a type such as `std::pair<int, int>` (#141).
  const error = (ext === 'dart' ? params.split(',')[0] : params).trim();
  if (error === '' || isTypeOnlyCatch(error, ext)) {
    return true;
  }
  const name = catchBindingName(error);
  return name === 'ignore' || name === 'ignored' || name.startsWith('_');
}

// The name a catch binds: `e` in `e: IOException` (Kotlin, TypeScript) or `IOException e`
// (Java), and `e` in `Exception $e` (PHP). Empty when the catch binds no name.
function catchBindingName(params) {
  const withoutType = params.split(/(?<!:):(?!:)/)[0].trim();
  const tokens = withoutType.split(/\s+/);
  return tokens[tokens.length - 1].replace(/^[$&*]+/, '');
}

// `fail()`, `$this->fail()`, `self::fail()` or `Assert.fail()`, but not `job.fail()`.
const TEST_FAIL_CALL = /^\s*(?:this\.|\$this->|[\w\\]+::|(?:\w+\.)*[A-Z]\w*\.)?fail\s*\(/;

// A test can call `fail()` at the end of the `try`, so reaching the empty catch is the passing case (#666).
function isExpectedException(ctx, params, extension) {
  if (!ctx.file.isTest || (extension !== 'java' && extension !== 'php')) {
    return false;
  }
  const { previous } = ctx;
  return catchBindingName(params) === 'expected'
    || Boolean(previous && !previous.isCommentLine && TEST_FAIL_CALL.test(previous.text));
}

function emptyBroadCatch(ctx, code, pattern) {
  const header = pattern.exec(code);
  if (!header || ctx.startsInString || ctx.comment != null) return false;
  // Keep comments in the body: even an otherwise empty handler can explain itself.
  const body = [code.slice(header.index + header[0].length), ...ctx.lookahead.map((line) => line.text)];
  return /^\s*\{\s*\}/.test(body.join('\n'));
}

// The comment must come right after a closing brace: in `} finally { // close it` it is about the finally block.
function hasCommentAfterBrace(text, comment) {
  return /\}\s*(?:\/\/|\/\*|#)/.test(text) && typeof comment === 'string' && comment.trim() !== ''
    && !/\bslop-check-ignore(?![\w-])/.test(comment);
}

function isEmptyCatch(ctx) {
  if (ctx.isCommentLine || ctx.isStringLine || ctx.isMarkup) {
    return false;
  }
  const extension = ctx.blockExtension || ctx.file.extension;
  const code = withoutStrings(ctx.text);
  // Blank lines are not a body, so the block is read without them.
  const nonBlank = ctx.lookahead.filter((line) => line.text.trim() !== '');
  const [nextObj, afterNextObj] = nonBlank;
  const nextLine = nextObj?.text.trim() ?? '';
  const lineAfterNext = afterNextObj?.text.trim() ?? '';
  if (extension === 'ps1' || extension === 'psm1') {
    return emptyBroadCatch(ctx, code, POWERSHELL_BROAD_CATCH);
  }
  if (extension === 'swift') {
    return emptyBroadCatch(ctx, code, SWIFT_BROAD_CATCH);
  }
  if (extension === 'py') {
    return PYTHON_EXCEPT_PASS.test(code) || (PYTHON_BROAD_EXCEPT_OPENS.test(code) && nextLine === 'pass');
  }
  if (extension === 'go') {
    return (GO_EMPTY_ERR_SAME_LINE.test(code) && !hasCommentAfterBrace(code, ctx.comment))
      || (GO_ERR_OPENS_BLOCK.test(code) && nextLine === '}');
  }
  if (extension === 'rb') {
    return isEmptyRubyRescue(ctx, code);
  }
  if (JAVASCRIPT_EXTENSIONS.includes(extension) && !ctx.previousIsComment && !ctx.previous?.isCommentLine && !JS_COMMENT_MARKER.test(code) &&
      !promiseResultIsUsed(code)) {
    if (EMPTY_PROMISE_CATCH.test(code) || (PROMISE_CATCH_OPENS_BLOCK.test(code) &&
        PROMISE_CATCH_CLOSES_BLOCK.test(nextLine) && !JS_COMMENT_MARKER.test(withoutStrings(nextLine)))) {
      return true;
    }
  }
  const isAllowed = (params) => isDeliberateCatchName(params, extension) || isExpectedException(ctx, params, extension);
  const sameLine = EMPTY_CATCH_SAME_LINE.exec(code);
  if (sameLine && !isAllowed(sameLine[1]) && !hasCommentAfterBrace(code, ctx.comment)) {
    return true;
  }
  const opensBlock = CATCH_OPENS_BLOCK.exec(code);
  if (opensBlock !== null && !isAllowed(opensBlock[1]) && nextLine.startsWith('}') && !hasCommentAfterBrace(nextLine, nextObj?.comment)) {
    return true;
  }
  // Allman style: `catch (...)` with `{` on the next line.
  const noBrace = CATCH_NO_BRACE.exec(code);
  if (noBrace !== null && !isAllowed(noBrace[1])) {
    return nextLine === '{' && lineAfterNext.startsWith('}') && !hasCommentAfterBrace(lineAfterNext, afterNextObj?.comment);
  }
  return false;
}

function isCatchRethrow(ctx) {
  if (ctx.isCommentLine || ctx.isStringLine) {
    return false;
  }
  const code = withoutStrings(ctx.text);
  const nextLine = ctx.next ? ctx.next.text.trim() : (ctx.lookahead?.[0]?.text.trim() ?? '');
  if (ctx.file.extension === 'py') {
    const opens = PYTHON_EXCEPT_OPENS.exec(code);
    if (!opens) {
      return false;
    }
    // A re-raise before a sibling except lets that error skip the broader handler.
    const following = (ctx.codeBelow?.() ?? ctx.lookahead ?? []).slice(1).find((line) => line.text.trim() && !line.isCommentLine);
    const sameIndent = following && following.text.search(/\S/) === ctx.text.search(/\S/);
    if (sameIndent && /^except\b/.test(following.text.trimStart())) {
      return false;
    }
    const name = /\bas\s+(\w+)\s*$/.exec(opens[1]);
    return nextLine === 'raise' || (name !== null && nextLine === `raise ${name[1]}`);
  }
  // PowerShell keywords can be written in any case.
  const isPowerShell = ['ps1', 'psm1', 'psd1'].includes(ctx.file.extension);
  if (!(isPowerShell ? rethrowsTheSameError(ctx, code.toLowerCase(), nextLine.toLowerCase()) : rethrowsTheSameError(ctx, code, nextLine))) {
    return false;
  }
  // A catch that only rethrows still matters when another catch follows it:
  // it lets this error type skip the broader handler below.
  return !anotherCatchFollows(ctx, code);
}

function rethrowsTheSameError(ctx, code, nextLine) {
  if (RETHROW_BARE_SAME_LINE.test(code)) {
    return true;
  }
  // Dart throws the same error again with `rethrow;`.
  if ((ctx.blockExtension || ctx.file.extension) === 'dart' && RETHROW_DART_SAME_LINE.test(code)) {
    return true;
  }
  const ext = ctx.blockExtension || ctx.file.extension;
  const sameLine = RETHROW_SAME_LINE.exec(code);
  if (sameLine) {
    // Java writes `Type name` with a space and no `:` or `$`. Leave that same-line form alone.
    if (sameLine[1] !== undefined && /\s/.test(sameLine[1].trim()) && !/[:$]/.test(sameLine[1])) {
      return false;
    }
    return isRethrowOf(sameLine[2].trim(), sameLine[1], ext);
  }
  const opens = CATCH_NAME_OPENS.exec(code);
  if (opens !== null) {
    return isRethrowOf(nextLine, opens[1], ext);
  }
  const allman = CATCH_NAME_NO_BRACE.exec(code);
  const following = ctx.lookahead || [];
  if (allman !== null && nextLine === '{' && following[1]) {
    return isRethrowOf(following[1].text.trim(), allman[1], ext);
  }
  return false;
}

function isBareRethrow(ext, line) {
  if (ext === 'cs' || ext === 'csx') return line === 'throw;';
  if (ext === 'dart') return line === 'rethrow;';
  if (ext === 'ps1' || ext === 'psm1' || ext === 'psd1') return /^throw(?:\s+\$_)?\s*;?$/i.test(line);
  if (ext === 'swift') return line === 'throw error';
  return false;
}

// `params` is the text between the catch brackets (undefined for bare catch). PHP writes the name as `$e` in both places.
function isRethrowOf(line, params, ext) {
  if (params === undefined) {
    return isBareRethrow(ext, line);
  }
  if (line === 'throw;') {
    return true;
  }
  if (ext === 'dart' && line === 'rethrow;') {
    return true;
  }
  const name = catchBindingName(params);
  if (name === '') {
    return false;
  }
  const thrown = /^throw\s+([$\w]+)\s*;?$/.exec(line);
  return thrown !== null && thrown[1] === (params.includes(`$${name}`) ? `$${name}` : name);
}

function anotherCatchFollows(ctx, code) {
  const isDart = ctx.file.extension === 'dart';
  if ((isDart ? NEXT_DART_CATCH_SAME_LINE : NEXT_CATCH_SAME_LINE).test(code)) {
    return true;
  }
  const nextCatch = isDart ? NEXT_DART_CATCH_LINE : NEXT_CATCH_LINE;
  const following = ctx.codeBelow?.() ?? ctx.lookahead ?? [];
  // A handler with less indent belongs to an outer `try`.
  return following.some((line) => nextCatch.test(line.text.trim()) && indentOf(line.text) >= indentOf(ctx.text));
}

function commentWords(comment) {
  const words = comment.toLowerCase().split(/[^a-z]+/);
  return words.filter((word) => word.length >= 3 && !STOP_WORDS.includes(word));
}

function codeWords(code) {
  const words = new Set();
  const identifiers = code.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/);
  for (const word of identifiers) {
    words.add(word);
  }
  for (const [pattern, word] of SYMBOL_WORDS) {
    if (pattern.test(code)) {
      words.add(word);
    }
  }
  return words;
}

// RDoc and YARD read the comment above a declaration.
function isRubyDocComment(ctx) {
  return ctx.file.extension === 'rb' && /^\s*(?:(?:private|public|protected|module_function|private_class_method)\s+)?(?:def|class|module|attr_reader|attr_writer|attr_accessor)\b/.test(ctx.next.text);
}

// Go requires doc comments to start with the name they describe.
function isGoDocComment(ctx) {
  if (ctx.file.extension !== 'go') {
    return false;
  }
  const firstWord = ctx.comment.split(/\s+/)[0].replace(/\W/g, '');
  return firstWord !== '' && new RegExp(`\\b${firstWord}\\b`).test(ctx.next.text);
}

// The languages the commented-out-code rule reads. Settings files are left out: people switch their
// lines on and off on purpose.
const STATEMENT_EXTENSIONS = [
  ...JAVASCRIPT_EXTENSIONS, 'java', 'kt', 'scala', 'go', 'rs', 'swift', 'dart', 'cs', 'php',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hh', 'hpp', 'hxx', 'm', 'mm', 'py',
];
// In these a statement ends with `;`, so a line without one is a note such as `f(x) = g(x)`.
const NO_SEMICOLON_EXTENSIONS = [...JAVASCRIPT_EXTENSIONS, 'kt', 'scala', 'go', 'swift', 'py'];
const NAME = String.raw`[$&*]*[A-Za-z_][\w$]*(?:(?:\??\.|->|::)[$\w]+|\[[^\]]*\])*`;
const DECLARED = String.raw`(?:(?:export|const|let|var|val|static|final|mut|auto|public|private|protected|readonly)\s+)*`;
const ASSIGN = String.raw`\s*(?:[-+*/%|&^]|\|\||&&|\?\?|:)?=(?![=>])`;
// Lines that only close or continue code. They fit in a block and prove nothing on their own.
const CODE_FILLER = /^(?:[\])};,\s]+|\}?\s*(?:else|finally|try|do)\s*[{:]?|.*[,([{]|(?:\?\.|\.|\|\||&&|[?:+])\s*[\w$('"`].*)$/;
const CODE_BLOCKS = [
  /^\}?\s*(?:else\s+)?(?:if|for|while|switch|catch|foreach)\s*\(.*(?:[{;]|\))$/,
  /^\}?\s*(?:else\s+)?(?:if|for|while|switch|match|guard|select)\s.*\{$/,
  /^(?:async|func|fn|fun|function|pub|public|private|protected|static|export|override|final|class)\b.*\{$/,
];
// These start like a sentence, so two plain words in a row are enough to make them one.
const PYTHON_HEADER = /^(?:(?:if|while|elif|with|except|def|class|async)\b.*|for\s.*\sin\s.*):$/;
const KEYWORD_STATEMENT = /^(?:return|throw|break|continue|import|using)\b.*;$/;
const STATEMENTS = [
  // `test('name', () => {` or `app.use({`
  new RegExp(String.raw`^(?:(?:await|return|throw|new)\s+)*${NAME}\((?:.*[\s,(])?[{[(]$`),
  // `const a = b;` or `a.b += 1;`
  new RegExp(String.raw`^${DECLARED}${NAME}(?:\s*:\s*[\w<>[\],.|?]+)?${ASSIGN}.*;$`),
  // `Foo<Bar> baz = qux();`
  new RegExp(String.raw`^(?:[\w<>[\],?*&:]+\s+){1,3}${NAME}${ASSIGN}.*;$`),
];
const ASSIGNED_CALL = new RegExp(String.raw`^${DECLARED}${NAME}(?:\s*:\s*[\w<>[\],.|?]+)?${ASSIGN}\s*(?:await\s+)?${NAME}\(.*\)$`);
// `foo.bar(a, b);` or `return run().then(b);` with `@` in the place of each pair of brackets.
const CALL = new RegExp(String.raw`^(?:(?:await|return|raise|throw|new|yield|defer|go|echo|try)\s+)*${NAME}!?@[\w$.?!@[\]>-]*(?:;|$)`);

// `TODO(url)` and a signature such as `add(name, ..., value)` have the shape of a call.
const NOT_A_CALL = /^(?:TODO|FIXME|XXX|HACK|NOTE)\b|\.\.\.\s*[,)]/;
// A setting such as `# CACHE_URL = env("CACHE_URL")`, which people switch on and off.
const PYTHON_SETTING = /^[A-Z][A-Z0-9_]*\s*=/;

// A longer comment line is text or data.
const MAX_CODE_COMMENT = 300;
const QUOTED = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g;
// Words that stand next to each other in code.
const CODE_WORDS = new Set([
  'abstract', 'and', 'as', 'async', 'await', 'case', 'catch', 'char', 'class', 'const', 'def', 'defer', 'double', 'elif',
  'else', 'enum', 'except', 'export', 'extends', 'final', 'float', 'for', 'from', 'func', 'function', 'go', 'if',
  'implements', 'import', 'in', 'instanceof', 'int', 'interface', 'is', 'lambda', 'let', 'long', 'mut', 'namespace', 'new',
  'not', 'of', 'or', 'override', 'private', 'protected', 'pub', 'public', 'raise', 'range', 'readonly', 'return', 'short',
  'static', 'struct', 'super', 'throw', 'throws', 'try', 'type', 'typeof', 'unsafe', 'unsigned', 'using', 'val', 'var',
  'void', 'while', 'with', 'yield',
]);

// The most plain words in a row, such as 4 in `if you need a timeout:`.
function plainWordsInARow(code) {
  let most = 0;
  let count = 0;
  for (const word of code.split(' ')) {
    const isPlain = /^[A-Za-z]+(?:'[a-z]+)?[.,;:?]?$/.test(word) && !CODE_WORDS.has(word);
    count = isPlain ? count + 1 : 0;
    most = Math.max(most, count);
  }
  return most;
}

function isCall(code, extension) {
  if (!code.endsWith(';') && !NO_SEMICOLON_EXTENSIONS.includes(extension)) {
    return false;
  }
  let short = code.replaceAll('@', '#');
  let previous;
  do {
    previous = short;
    short = short.replace(/\([^()]*\)/g, '@');
  } while (short !== previous);
  return CALL.test(short);
}

// 'code', 'filler' for a line that only fits between code, or 'text'.
function commentKind(comment, extension) {
  if (comment.length > MAX_CODE_COMMENT || NOT_A_CALL.test(comment) || (extension === 'py' && PYTHON_SETTING.test(comment))) {
    return 'text';
  }
  const code = comment.replace(QUOTED, '""');
  const words = plainWordsInARow(code);
  if (words >= 3) {
    return 'text';
  }
  if ((extension === 'py' && PYTHON_HEADER.test(code)) || KEYWORD_STATEMENT.test(code)) {
    return words < 2 ? 'code' : 'text';
  }
  if (matchesAny(code, CODE_BLOCKS) || matchesAny(code, STATEMENTS) || isCall(code, extension)
      || (NO_SEMICOLON_EXTENSIONS.includes(extension) && ASSIGNED_CALL.test(code))) {
    return 'code';
  }
  return CODE_FILLER.test(code) ? 'filler' : 'text';
}

function isBlockOfCode(texts, extension) {
  const lines = texts.map((comment) => comment.trim()).filter((comment) => comment !== '');
  // PHP ports of C code keep the C lines above their own. PHP code has a `$` somewhere.
  if (extension === 'php' && !lines.some((comment) => comment.includes('$'))) {
    return false;
  }
  const kinds = lines.map((comment) => commentKind(comment, extension));
  return !kinds.includes('text') && kinds.filter((kind) => kind === 'code').length >= 2;
}

// Two or more comment lines in a row that are all code. One line of prose means the code around it is
// an example or an explanation.
function isCommentedOutCode(ctx) {
  if (!ctx.isCommentLine || ctx.previousIsComment || !ctx.next?.isCommentLine || ctx.isDocComment || ctx.isDocstring) {
    return false;
  }
  const { extension } = ctx.file;
  const block = ctx.commentBlock();
  return block !== null && isBlockOfCode(block.texts, extension)
    // Blank lines inside code that was commented out do not start a new finding.
    && !(block.above !== null && isBlockOfCode(block.above, extension));
}

function isRestatingComment(ctx) {
  if (!ctx.isCommentLine || ctx.previousIsComment || ctx.next === null || ctx.next.isCommentLine) {
    return false;
  }
  // A Python docstring documents the function's API, so a short one such as
  // """Set spans.""" above `self._spans = spans` is expected, not a restatement.
  // A doc comment such as `/** The package name. */` or `/// The number of minutes.`
  // is API documentation too, not a comment repeating the line below.
  if (ctx.isDocstring || ctx.isDocComment || isRubyDocComment(ctx)
      || (ctx.file.extension === 'py' && ctx.text.trimStart().startsWith('#:'))) {
    return false;
  }
  if (STEP_COMMENT.test(ctx.comment) || CODE_IN_COMMENT.test(ctx.comment) || BANNER.test(ctx.comment) || isGoDocComment(ctx)) {
    return false;
  }
  // Single-word section labels such as `// render` are a common human habit.
  const words = commentWords(ctx.comment);
  if (words.length < 2 || words.length > 6) {
    return false;
  }
  const code = codeWords(withoutStrings(ctx.next.text));
  let matched = 0;
  for (const word of words) {
    if (code.has(word) || code.has(word.replace(/s$/, ''))) {
      matched += 1;
    }
  }
  return matched / words.length >= 0.75;
}

function isPlaceholderComment(ctx) {
  if (ctx.comment === null) return false;
  if (matchesAny(ctx.comment, PLACEHOLDER_CODE)) return true;
  return !ctx.isDocComment && !ctx.isDocstring && matchesAny(ctx.comment, OMITTED_CODE);
}

// A Go `panic("implement me")` stub (#652). The message is inside a string, so
// this reads the line instead of stripping strings first: a panic mentioned in a
// comment or another string is not a stub, and neither is a member call such as
// `helper.panic("implement me")`.
function isGoPlaceholderPanic(text) {
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '/' && next === '/') {
      return false;
    }
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) return false;
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === '`' || ch === "'") {
      i += 1;
      while (i < text.length && text[i] !== ch) {
        i += ch !== '`' && text[i] === '\\' ? 2 : 1;
      }
      i += 1;
      continue;
    }
    const call = /^panic\s*\(\s*(["`])/.exec(text.slice(i));
    if (call && !/[\w$.]/.test(text[i - 1] || '')) {
      const quote = call[1];
      let j = i + call[0].length;
      let message = '';
      while (j < text.length && text[j] !== quote) {
        if (quote !== '`' && text[j] === '\\' && j + 1 < text.length) {
          message += text[j + 1];
          j += 2;
        } else {
          message += text[j];
          j += 1;
        }
      }
      if (text[j] === quote && /^\s*\)/.test(text.slice(j + 1))
        && GO_PLACEHOLDER_PANIC_MESSAGES.has(message.toLowerCase())) {
        return true;
      }
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return false;
}

function isPlaceholderStub(ctx) {
  // Test fakes often stub uncalled interface methods with NotImplementedException or TODO().
  // A line inside a multi-line string is text, not code.
  if (ctx.isCommentLine || ctx.startsInString || ctx.file.isTest) {
    return false;
  }
  if (ctx.file.extension === 'go') {
    return isGoPlaceholderPanic(ctx.text);
  }
  const pattern = PLACEHOLDER_STUB_BY_EXTENSION[ctx.file.extension];
  if (!pattern) {
    return false;
  }
  const code = withoutStrings(ctx.text).replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '').split('//')[0];
  return pattern.test(code);
}

function hasPythonSuppression(ctx, pattern) {
  if (ctx.comment === null || ctx.isDocstring) {
    return false;
  }
  for (const part of ctx.comment.split(/\s#/)) {
    const directive = part.trim();
    if (pattern.test(directive)) {
      return true;
    }
    // A trailing explanation can mention another directive without applying it.
    if (!matchesAny(directive, PYTHON_DIRECTIVES)) {
      break;
    }
  }
  return false;
}

function isLintEscape(ctx) {
  const ext = ctx.file.extension;
  if (ext === 'php') {
    return ctx.comment !== null && PHP_BLANKET_IGNORE.test(ctx.comment);
  }
  if (JAVASCRIPT_EXTENSIONS.includes(ext)) {
    return ctx.comment !== null && (ESLINT_BARE_DISABLE.test(ctx.comment) || OTHER_BARE_DISABLE.test(ctx.comment));
  }
  if (ext === 'py') {
    return hasPythonSuppression(ctx, PYTHON_BARE_LINT_DISABLE)
      || (ctx.isCommentLine && !ctx.isDocstring
        && (PYTHON_FILE_NOQA.test(ctx.text) || MYPY_IGNORE_ERRORS.test(ctx.text)));
  }
  if (ext === 'rb') {
    return ctx.comment !== null && !ctx.text.trimStart().startsWith('##')
      && RUBOCOP_DISABLE_ALL.test(ctx.comment);
  }
  if (ext === 'swift') {
    return ctx.comment !== null && !ctx.text.trimStart().startsWith('///')
      && SWIFTLINT_DISABLE_ALL.test(ctx.comment);
  }
  if (ext === 'rs') {
    return !ctx.isCommentLine && !ctx.startsInString && RUST_ALLOW_ALL.test(ctx.text);
  }
  if (ext === 'go') {
    return ctx.comment !== null && GO_BARE_NOLINT.test(ctx.comment);
  }
  if (ctx.isCommentLine) {
    return false;
  }
  const code = codeBeforeComment(ctx.text, '//').replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '');
  if (ext === 'cs') {
    return CSHARP_BARE_PRAGMA.test(code);
  }
  if ((ext === 'kt' || ext === 'kts') && !ctx.startsInString && KOTLIN_SUPPRESS_ALL.test(code)) {
    return true;
  }
  return JVM_SUPPRESS_ALL.test(code);
}

const FOCUSED_CALL = /(?<![\p{ID_Continue}$\u200c\u200d])(?:(?:Deno\s*\.\s*test|test\s*\.\s*describe|describe|it|test|context|suite|specify)(?:\s*\.\s*(?:concurrent|serial|parallel))*\s*\.\s*only(?:\s*\.\s*each)?|(fit|fdescribe))\s*\(/gu;
// `{ only: true }` as the first argument or right after the name of the test, so an object in the
// test body does not count.
const FOCUSED_OPTION = /(?<![\p{ID_Continue}$\u200c\u200d.#])(?:Deno\s*\.\s*test|it|test|describe|suite)\s*\(\s*(?:(?:""|[\w$.]+)\s*,\s*)?\{[^{}]*\bonly\s*:\s*true\b/u;

// Jasmine's fit('name', fn) is a statement that opens with a quoted name. A test of a
// library that exports its own fit(), such as `const scale = fit(box)`, is not a focus.
function isJasmineFocus(code, match) {
  const before = code.slice(0, match.index).trimEnd();
  const after = code.slice(match.index + match[0].length).trimStart();
  const startsStatement = before === '' || /[;{}]$/.test(before);
  return startsStatement && (after === '' || after.startsWith('""'));
}

const RSPEC_FOCUSED = /^\s*(?:RSpec\.)?f(?:it|describe|context|specify|example|feature|scenario)(?=\s|\(|\{)(?!\s*=)/;
const RSPEC_EXAMPLE = /^\s*(?:RSpec\.)?(?:it|describe|context|specify|example|feature|scenario)(?=\s|\()(?!\s*=)/;
const RSPEC_FOCUS_TAG = /(?:^|[,(])\s*(?::focus(?:\s*=>\s*true)?|focus:\s*true)\s*(?=[,)]|$)/;
const GINKGO_FOCUSED = /(?:^|(?<!:)=|[,;{(])\s*(?:ginkgo\.)?F(?:It|Describe|Context|When|Specify|Entry|DescribeTable)\s*\(/;

function isRSpecFocus(code) {
  // Only the metadata before the block can focus the example.
  const block = code.search(/\s+do\b|\{/);
  if (RSPEC_FOCUSED.test(code)) {
    return block !== -1;
  }
  const call = block === -1 ? code : code.slice(0, block);
  return RSPEC_EXAMPLE.test(call) && RSPEC_FOCUS_TAG.test(call.replace(RSPEC_EXAMPLE, ''));
}

function isFocusedTest({ code, file }) {
  if (file.extension === 'rb') {
    return isRSpecFocus(code);
  }
  if (file.extension === 'go') {
    return GINKGO_FOCUSED.test(code);
  }
  for (const match of code.matchAll(FOCUSED_CALL)) {
    const before = code.slice(0, match.index).trimEnd();
    if (before.endsWith('.') || before.endsWith('#')) {
      continue;
    }
    if (match[1] && !isJasmineFocus(code, match)) {
      continue;
    }
    return true;
  }
  return FOCUSED_OPTION.test(code);
}

export const RULES = [
  {
    id: 'empty-catch',
    weight: HIGH,
    defaultOn: true,
    scope: 'line',
    message: 'Error swallowed. Log it, handle it, or let it throw.',
    appliesTo: hasCatchAndDebugRules,
    check: isEmptyCatch,
  },
  {
    id: 'focused-test',
    weight: HIGH,
    defaultOn: true,
    scope: 'line',
    needsCode: true,
    message: 'Remove the test focus so the other tests run too.',
    appliesTo: (file) => isCodeFile(file) && file.isTest && !file.isFixture
      && (JAVASCRIPT_EXTENSIONS.includes(file.extension) || file.extension === 'rb' || (file.extension === 'go' && file.path.endsWith('_test.go'))),
    check: isFocusedTest,
  },
  {
    id: 'placeholder-code',
    weight: HIGH,
    defaultOn: true,
    scope: 'line',
    message: 'Unfinished code pasted from a chat.',
    appliesTo: isCodeFile,
    check: (ctx) => isPlaceholderComment(ctx) || isPlaceholderStub(ctx),
  },
  {
    id: 'edit-marker',
    weight: HIGH,
    defaultOn: true,
    scope: 'line',
    message: 'Edit or conflict marker left in the file.',
    appliesTo: (file) => isCodeFile(file) && !file.isTest && !file.isFixture,
    check: (ctx) => !ctx.isMarkup && (
      EDIT_MARKER.test(ctx.text) ||
      ctx.text === '+++++++ REPLACE' ||
      (ctx.text === '------- SEARCH' && ctx.file.style !== 'dash')
    ),
  },
  {
    id: 'truncation-notice',
    weight: HIGH,
    defaultOn: true,
    scope: 'line',
    message: 'A tool left lines out here. Put the real lines back.',
    appliesTo: (file) => !file.isTest && !file.isFixture && !file.isExample,
    check: isTruncationNotice,
  },
  {
    id: 'source-code-fence',
    weight: HIGH,
    defaultOn: true,
    scope: 'line',
    message: 'Remove the Markdown code fence left in the source file.',
    appliesTo: (file) => isCodeFile(file) && !file.isFixture,
    check: isSourceCodeFence,
  },
  {
    id: 'chat-citation',
    weight: HIGH,
    defaultOn: true,
    scope: 'line',
    message: 'Citation marker pasted from a chat.',
    appliesTo: (file) => !file.isTest && !file.isFixture,
    check: (ctx) => matchesAny(chatProse(ctx), CHAT_CITATIONS) || hasGeminiCitation(ctx),
  },
  {
    id: 'chat-tracking-link',
    weight: HIGH,
    defaultOn: true,
    scope: 'line',
    message: 'Remove the chat tool tracking tag from the link.',
    appliesTo: (file) => !file.isTest && !file.isFixture,
    check: (ctx) => CHAT_TRACKING_TAG.test(chatProse(ctx)),
  },
  {
    id: 'model-control-tag',
    weight: HIGH,
    defaultOn: true,
    scope: 'line',
    message: 'Model control tag left in the file.',
    appliesTo: (file) => !file.isTest && !file.isFixture,
    check: isModelControlTag,
  },
  {
    id: 'placeholder-test',
    weight: MEDIUM,
    defaultOn: true,
    scope: 'line',
    needsCode: true,
    message: 'This test cannot fail, so it checks nothing.',
    appliesTo: (file) => file.isTest && !file.isFixture
      && (JAVASCRIPT_EXTENSIONS.includes(file.extension) || ['py', 'java', 'kt', 'kts', 'cs', 'go', 'rs', 'swift'].includes(file.extension)),
    check: (ctx) => {
      if (ctx.isCommentLine && !JAVASCRIPT_EXTENSIONS.includes(ctx.file.extension)) {
        return false;
      }
      if (ctx.file.extension === 'py') {
        // A trailing `# smoke test` annotation must not hide the placeholder
        // (codex P2 on #199).
        return isPlaceholderPythonTest(ctx);
      }
      // A fixture string or a trailing comment can hold the same text, and neither
      // is a test that cannot fail (codex P2 on #199). The tracked JavaScript code
      // view also elides lines inside a multiline template fixture, not just
      // same-line strings (codex P2 on #199). Leading block comments can also leave
      // executable code on the same line, so inspect the tracked view there too
      // (codex P2 on #199).
      const code = ctx.jsxCode ?? withoutJsxText(ctx.code ?? codeBeforeComment(ctx.text, '//'), ctx.file.extension);
      if (matchesAny(withoutStrings(code), PLACEHOLDER_TEST_ASSERTIONS)) {
        return true;
      }
      return JAVASCRIPT_EXTENSIONS.includes(ctx.file.extension) && hasPlaceholderTestCall(code);
    },
  },
  {
    id: 'removed-test',
    weight: LOW,
    defaultOn: true,
    scope: 'diff',
    message: 'Restore the deleted test, or remove the code it covered.',
    appliesTo: (file) => file.isTest && !file.isFixture,
    check: () => false,
  },
  {
    id: 'catch-rethrow',
    weight: MEDIUM,
    defaultOn: true,
    scope: 'line',
    message: 'This try/catch does nothing. Remove it.',
    appliesTo: hasCatchAndDebugRules,
    check: isCatchRethrow,
  },
  {
    id: 'debug-leftover',
    weight: MEDIUM,
    defaultOn: true,
    scope: 'line',
    needsCode: /\bdebugger\b|\bbreakpoint\(|\bset_trace\(|\bIPython\.embed\(|\bconsole\.(?:debug|log)\s*\(/i,
    message: 'Debug output left behind.',
    // An example prints to show its output, so its `console.log` is the point (#73).
    appliesTo: (file) => hasCatchAndDebugRules(file) && !file.isTest && !file.isExample && !isScriptFile(file),
    check: (rawCtx) => {
      if (rawCtx.isStringLine || rawCtx.isMarkup) {
        return false;
      }
      if (rawCtx.isCommentLine) {
        // A call can follow the end of a block comment on the same line.
        return Boolean(rawCtx.codeColumns && hasDebugLog(rawCtx));
      }
      let ctx = rawCtx;
      // A line that starts inside a string only runs what follows its closing quotes (#699).
      if (ctx.startsInString && MULTILINE_STRING_CLOSERS[ctx.file.extension]) {
        const tail = textAfterMultilineString(ctx.text, ctx.file.extension);
        if (tail === null) {
          return false;
        }
        ctx = { ...ctx, text: tail, code: undefined, startsInString: false };
      }
      if (hasDebugLog(ctx)) {
        return true;
      }
      const extension = ctx.blockExtension || ctx.file.extension;
      const isPython = extension === 'py';
      if (isPython || JAVASCRIPT_EXTENSIONS.includes(extension)) {
        const code = codeBeforeComment(ctx.code ?? withoutStrings(ctx.text), isPython ? '#' : '//')
          .replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '');
        if (matchesAny(code, isPython ? DEBUG_OUTPUT_CODE_ONLY.py : DEBUG_OUTPUT_CODE_ONLY.js)) {
          return true;
        }
      } else if (matchesAny(ctx.text, DEBUG_OUTPUT_RAW)) {
        return true;
      }
      const marker = ['rb', 'ps1', 'psm1'].includes(extension) ? '#' : '//';
      const printCall = DEBUG_PRINT_BY_EXTENSION[extension];
      if (printCall && printCall.test(codeBeforeComment(ctx.text, marker))) {
        return true;
      }
      const pattern = DEBUG_BY_EXTENSION[extension];
      if (!pattern) {
        return false;
      }
      // Keep string contents for print(f"{x=}") and print("here"), but blank them
      // for debugger calls so a quoted example stays quiet.
      if (extension === 'py') {
        const code = codeBeforeComment(ctx.text, '#');
        return pattern.test(code) || (!ctx.startsInString && PYTHON_DEBUGGER_CALL.test(withoutStrings(code)));
      }
      if (ctx.startsInString && ['rb', 'cs', 'go', 'dart', 'ps1', 'psm1'].includes(extension)) {
        return false;
      }
      const code = extension === 'php'
        ? maskStrings(ctx.text).replace(/\/\*[\s\S]*?(?:\*\/|$)/g, (comment) => ' '.repeat(comment.length)).split(marker)[0]
        : withoutStrings(ctx.text).split(marker)[0];
      const source = ['cs', 'go', 'dart'].includes(extension)
        ? code.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' ')
        : code;
      if (!pattern.test(source)) {
        return false;
      }
      return extension !== 'php' || isPhpDebugCallOutsideWrapper(code, ctx.debugWrappers);
    },
  },
  {
    id: 'type-escape',
    weight: MEDIUM,
    defaultOn: true,
    scope: 'line',
    needsCode: /\bany\b|\bunknown\b/,
    message: 'The type checker was silenced instead of satisfied.',
    appliesTo: (file) => !file.isTest && (TYPESCRIPT_EXTENSIONS.includes(file.extension) || file.extension === 'py' || file.extension === 'vue' || file.extension === 'svelte' || file.extension === 'astro'),
    check: (ctx) => {
      if (ctx.file.extension === 'py') {
        return hasPythonSuppression(ctx, /^(?:type|pyright|ty):\s*ignore$/);
      }
      if ((ctx.file.extension === 'vue' || ctx.file.extension === 'svelte' || ctx.file.extension === 'astro') && !TYPESCRIPT_EXTENSIONS.includes(ctx.blockExtension)) {
        return false;
      }
      if (ctx.comment !== null && /^@ts-(?:ignore|nocheck)\b/.test(ctx.comment)) {
        return true;
      }
      return !ctx.isCommentLine && matchesAny(ctx.code ?? withoutStrings(ctx.text), TYPESCRIPT_ESCAPES);
    },
  },
  {
    id: 'lint-escape',
    weight: LOW,
    defaultOn: true,
    scope: 'line',
    message: 'Linter silenced without naming a rule. Name the rule or fix the warning.',
    appliesTo: (file) => !file.isTest && LINT_ESCAPE_EXTENSIONS.includes(file.extension),
    check: isLintEscape,
  },
  {
    id: 'unexplained-ignore',
    weight: LOW,
    defaultOn: false,
    scope: 'line',
    message: 'Give this ignore marker a reason after two dashes.',
    appliesTo: (file) => file.path !== '',
    // `checkFile()` reads the markers, since none of them may hide this rule.
    check: () => false,
  },
  {
    id: 'change-history-comment',
    weight: MEDIUM,
    defaultOn: true,
    scope: 'line',
    message: 'Comments describe the code, not your edit. Put history in the commit.',
    appliesTo: isCodeFile,
    check: isHistoryComment,
  },
  {
    id: 'pointer-comment',
    weight: MEDIUM,
    defaultOn: true,
    scope: 'line',
    message: 'Remove the pointer comment marking an edit from a chat answer.',
    appliesTo: isCodeFile,
    check: (ctx) => ctx.comment !== null && !ctx.isDocstring && POINTER_COMMENT.test(ctx.comment),
  },
  {
    id: 'filepath-comment',
    weight: MEDIUM,
    defaultOn: true,
    scope: 'line',
    message: 'Remove the pasted filepath header comment.',
    appliesTo: (file) => isCodeFile(file) && !file.isFixture,
    check: (ctx) => ctx.isCommentLine && ctx.comment !== null && !ctx.isDocstring
      && /^filepath:\s+(?:[A-Za-z]:[\\/]|[.~]?[\\/])?[^\s:*?"<>|]+\.[A-Za-z][A-Za-z0-9]{0,9}$/.test(ctx.comment.trim()),
  },
  {
    id: 'narration-comment',
    weight: MEDIUM,
    defaultOn: true,
    scope: 'line',
    message: 'The AI is talking to you, not to the next reader.',
    appliesTo: isCodeFile,
    check: (ctx) => ctx.comment !== null && NARRATION.test(ctx.comment),
  },
  {
    id: 'chat-reply-markdown',
    weight: MEDIUM,
    defaultOn: true,
    scope: 'line',
    message: 'A chat reply was pasted into the docs.',
    appliesTo: (file) => isMarkdownFile(file) && !file.isTest && !file.isExample,
    // check.js marks lines inside a code fence; a sample there is not the assistant talking.
    // With --stdin the fences above a diff are unknown, so the rule stays silent there.
    check: (ctx) => ctx.fenceKnown !== false && !ctx.inFence && CHAT_REPLY.test(withoutBoldOpener(ctx.text.trimStart())),
  },
  {
    id: 'missing-npm-script',
    weight: MEDIUM,
    defaultOn: true,
    scope: 'line',
    message: 'This npm script is not in package.json. Add it or fix the command.',
    appliesTo: (file) => isMarkdownFile(file) && !file.isTest && !file.isFixture && !file.isExample && !isChangelogFile(file),
    check: hasMissingNpmScript,
  },
  {
    id: 'sandbox-path',
    weight: MEDIUM,
    defaultOn: true,
    scope: 'line',
    message: 'Link or path into a chat sandbox.',
    appliesTo: (file) => !file.isTest && !file.isFixture,
    check: hasSandboxPath,
  },
  {
    id: 'home-path',
    weight: MEDIUM,
    defaultOn: true,
    scope: 'line',
    message: 'Path into a local home folder. Use a relative path or an environment variable.',
    appliesTo: (file) => isCodeFile(file) && !file.isTest && !file.isFixture,
    check: hasHomePath,
  },
  {
    id: 'disclaimer-comment',
    weight: MEDIUM,
    defaultOn: true,
    scope: 'line',
    message: 'If it matters in production, do it now or open an issue.',
    appliesTo: (file) => isCodeFile(file) && !file.isExample,
    check: (ctx) => ctx.comment !== null && (matchesAny(ctx.comment, DISCLAIMERS)
      || (!ctx.file.isTest && matchesAny(ctx.comment, TEST_DISCLAIMERS))
      || (!ctx.file.isTest && !ctx.file.isFixture && matchesAny(ctx.comment, STAND_INS))),
  },
  {
    id: 'placeholder-value',
    weight: MEDIUM,
    defaultOn: true,
    scope: 'line',
    message: 'Placeholder value left in real code.',
    messageFor: (file) => (isMarkdownFile(file) ? 'Template blank left in the docs.' : null),
    appliesTo: (file) => !file.isTest && !file.isExample
      && (isCodeFile(file) || (isMarkdownFile(file) && !isContributingFile(file) && !isTemplateFile(file))),
    check: (ctx) => {
      if (isMarkdownFile(ctx.file)) {
        return isMarkdownPlaceholderValue(ctx.text);
      }
      return !ctx.isCommentLine && (isPlaceholderValue(ctx.text)
        || (['yml', 'yaml'].includes(ctx.file.extension) && YAML_PLACEHOLDER_VALUE.test(ctx.text)));
    },
  },
  {
    id: 'secret-fallback',
    weight: MEDIUM,
    defaultOn: true,
    scope: 'line',
    message: 'Secret with a public fallback. Stop when the variable is missing.',
    appliesTo: (file) => (SECRET_FALLBACK_EXTENSIONS.includes(file.extension) || isShellSecretFile(file)) && !file.isTest && !file.isExample,
    check: (ctx) => {
      if (['vue', 'svelte', 'astro', 'erb', 'ejs'].includes(ctx.file.extension)
        && (ctx.isMarkup || !SECRET_FALLBACK_EXTENSIONS.includes(ctx.blockExtension))) {
        return false;
      }
      if (ctx.isCommentLine || !hasSecretFallback(ctx)) {
        return false;
      }
      // `placeholder-value` reports a template value, also one that sits on the next line.
      return !isPlaceholderValue(ctx.text) && !(isWrappedSecretFallback(ctx) && isPlaceholderValue(ctx.next.text));
    },
  },
  {
    id: 'restating-comment',
    weight: LOW,
    defaultOn: true,
    scope: 'line',
    message: 'Comment repeats the next line. Say why, or delete it.',
    // In a settings file `# Google Sheets` above `GOOGLE_SHEET_ID=` is the heading of a group.
    appliesTo: (file) => isCodeFile(file) && file.extension !== 'proto' && !SETTINGS_EXTENSIONS.includes(file.extension),
    check: isRestatingComment,
  },
  {
    id: 'commented-out-code',
    weight: LOW,
    defaultOn: true,
    scope: 'line',
    message: 'Commented-out code. Delete it, Git keeps the old version.',
    appliesTo: (file) => STATEMENT_EXTENSIONS.includes(file.extension) && !file.isExample,
    check: isCommentedOutCode,
  },
  {
    id: 'emoji-in-code',
    weight: LOW,
    defaultOn: true,
    scope: 'line',
    message: 'Emoji in code or logs.',
    appliesTo: (file) => isCodeFile(file) && !file.isTest && !CONFIG_EXTENSIONS.includes(file.extension),
    check: (ctx) => {
      if (ctx.comment !== null && EMOJI_AT_START.test(ctx.comment)) {
        return true;
      }
      if (ctx.isCommentLine || !EMOJI.test(ctx.text)) {
        return false;
      }
      const extension = ctx.blockExtension || ctx.file.extension;
      return hasLogEmoji(stripTrailingComments(ctx.text, ctx.file.style, extension), extension);
    },
  },
  {
    id: 'em-dash',
    weight: LOW,
    defaultOn: false,
    scope: 'line',
    message: 'The em dash is the best-known sign of unedited AI text.',
    appliesTo: () => true,
    check: (ctx) => ctx.text.includes(EM_DASH),
  },
  {
    id: 'buzzword',
    weight: LOW,
    defaultOn: true,
    scope: 'line',
    message: 'Marketing words where plain words would do.',
    appliesTo: () => true,
    check: (ctx) => {
      const text = ctx.file.style === 'text' ? ctx.text : ctx.comment;
      return text !== null && matchesAny(text, BUZZWORDS) && matchesAny(stripBuzzwordAddressesAndNames(text), BUZZWORDS);
    },
  },
  {
    id: 'chat-reply-commit',
    weight: MEDIUM,
    defaultOn: true,
    scope: 'commit',
    message: 'Remove the pasted chat reply from the commit message.',
    appliesTo: () => false,
    check: (ctx) => {
      const line = ctx.text.trimStart();
      return CHAT_REPLY.test(withoutBoldOpener(line)) || COMMIT_MESSAGE_INTRO.test(line) || SUGGESTED_COMMIT.test(line) || PR_INTRO.test(line);
    },
  },
  {
    id: 'ai-attribution',
    weight: HIGH,
    defaultOn: false,
    scope: 'commit',
    message: 'Tool credit in the commit message.',
    appliesTo: () => false,
    check: (ctx) => matchesAny(ctx.text.trim(), AI_ATTRIBUTION),
  },
];

// Lines the `removed-test` rule counts in a diff (#926). Only at the start of a line, so a comment or a
// call such as `pattern.test(value)` is not a test.
const TEST_DECLARATION = /^\s*(?:(?:await\s+)?(?:it|test)(?:\.(?:concurrent|each|fails|failing|fixme|for|only|sequential|serial|skip|todo))*\s*[(`]|(?:async\s+)?def test_)/;

export function isTestDeclaration(text) {
  return TEST_DECLARATION.test(text);
}

// The name, without its extension, of the product file a test belongs to: `cart` for cart.test.js,
// test_cart.py and __tests__/cart.js.
export function sourceStemOfTest(path) {
  return fileStem(path).replace(/[._](?:test|spec)(?:-d)?$/, '').replace(/^test_/, '');
}

export function fileStem(path) {
  return path.split('/').pop().replace(/\.[^.]+$/, '');
}
