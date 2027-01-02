// Says why a file is checked or left out, for `--print-config`. The answers come from the same
// functions a real run uses.

import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { ignoredRulesForFile, knownIdsFor, markerContext, ruleRunsOn } from './check.js';
import { allRules, customRulesOf, DEFAULT_IGNORE, findIgnorePattern, ruleSettings } from './config.js';
import { isGeneratedFile } from './generated.js';
import { isGitIgnored, isOverSizeLimit, linguistIgnoredPaths, readFilesAtRevision, readSourceLines, SlopCheckError, trackedPaths } from './git.js';
import { getExtension, getLanguage, getRuleExtension, isExtensionlessPath } from './languages.js';
import { readNotebook } from './notebooks.js';

// The settings of all config files are merged, the one that wins last.
function ignoreSource(index, config) {
  let place = index - DEFAULT_IGNORE.length;
  if (place < 0) {
    return `"${DEFAULT_IGNORE[index]}" in the built-in ignore list`;
  }
  for (const { name, ignore } of config.parts) {
    if (place < ignore.length) {
      return `"${ignore[place]}" in ignore of ${name}`;
    }
    place -= ignore.length;
  }
  return `"${config.ignore[index - DEFAULT_IGNORE.length]}" given with --ignore`;
}

function ruleSource(id, from, config) {
  if (from === null) {
    return '';
  }
  if (from === 'customRules') {
    const part = config.parts.findLast(({ customRules }) => customRules?.some((rule) => rule.id === id));
    return part ? `customRules of ${part.name}` : 'customRules';
  }
  if (from === 'rules') {
    const part = config.parts.findLast(({ rules }) => Object.hasOwn(rules, id));
    return `rules of ${part.name}`;
  }
  const part = config.parts.find(({ overrides }) => overrides.includes(from));
  return `overrides for ${from.files.map((pattern) => `"${pattern}"`).join(', ')} of ${part.name}`;
}

function statOf(root, path) {
  try {
    return lstatSync(join(root, path), { throwIfNoEntry: false });
  } catch (error) {
    // `a.js/b.js`, where `a.js` is a file.
    if (error.code === 'ENOTDIR') return undefined;
    throw error;
  }
}

function isInOtherRepository(root, path) {
  const folders = path.split('/').slice(0, -1);
  return folders.some((_, index) => statOf(root, [...folders.slice(0, index + 1), '.git'].join('/')) !== undefined);
}

function fileSource(root, path, stats) {
  if (stats) {
    const lines = readSourceLines(root, path);
    if (lines) return { lines, exists: true };
    if (isOverSizeLimit(root, path)) return { reason: 'it is over 1 MiB' };
    return { reason: stats.isFile() ? 'it is a binary file' : 'it is not a regular file' };
  }
  if (!trackedPaths(root, path).sparse.has(path)) return { lines: [], exists: false };
  const indexStats = { skippedLarge: 0 };
  const lines = readFilesAtRevision(root, ':0', [path], { stats: indexStats }).get(path);
  if (lines) return { lines, exists: true };
  return { reason: indexStats.skippedLarge ? 'it is over 1 MiB' : 'it is a binary file' };
}

function contentReason(root, path, lines, languages) {
  if (isInOtherRepository(root, path)) {
    return 'it belongs to a submodule or to another repository inside this one';
  }
  if (isGitIgnored(root, path)) {
    return 'Git ignores it and does not track it';
  }
  const attribute = linguistIgnoredPaths(root, [path], null).get(path);
  if (attribute) {
    return `${attribute} in the Git attributes`;
  }
  return isGeneratedFile(path, lines, languages) ? 'it has a generated-code header' : null;
}

// `rulePaths` names the languages of a notebook's cells. The settings match the path of the notebook.
function ruleRows(path, rulePaths, config, ignoredByMarker, firstLine = '') {
  const settings = ruleSettings(config, path);
  const rules = allRules(config);
  const width = rules.reduce((size, rule) => Math.max(size, rule.id.length + 1), 24);
  return rules.map((rule) => {
    const { value, from } = settings.get(rule.id);
    const notes = [ruleSource(rule.id, from, config)];
    if (ignoredByMarker?.has(rule.id) && rule.id !== 'unexplained-ignore') {
      notes.push('slop-check-ignore-file in the file hides it');
    } else if (value !== 'off' && rule.scope === 'commit') {
      notes.push('reads commit messages only');
    } else if (value !== 'off' && rule.scope === 'diff' && !rulePaths.some((rulePath) => ruleRunsOn(rule, rulePath, firstLine, config.languages))) {
      notes.push('does not run on this kind of file');
    } else if (value !== 'off' && rule.scope === 'diff') {
      notes.push('reads the diff');
    } else if (value !== 'off' && !rulePaths.some((rulePath) => ruleRunsOn(rule, rulePath, firstLine, config.languages))) {
      notes.push('does not run on this kind of file');
    }
    return `${value.padEnd(7)}${rule.id.padEnd(width)}${notes.filter(Boolean).join('; ')}`.trimEnd();
  });
}

// `path` is relative to the repository root. The rules do not run.
// The settings that decide the exit code and the base. JSON keeps a value with a line break on one line.
function settingRows(config) {
  return ['maxScore', 'maxFindings', 'maxWarnings', 'failOn', 'base', 'baseline'].map((key) => {
    const part = config.parts.findLast((item) => (item[key] ?? null) !== null);
    return part ? `${key} ${JSON.stringify(part[key])} from ${part.name}` : `${key} not set`;
  });
}

export function describeFile(root, path, config) {
  const stats = statOf(root, path);
  if (stats?.isDirectory()) {
    throw new SlopCheckError(`--print-config "${path}" is a folder. Give it a file.`);
  }
  const notChecked = (reason) => `${[`${path} is not checked: ${reason}`, ...settingRows(config)].join('\n')}\n`;
  const ignoredBy = findIgnorePattern(path, config);
  if (ignoredBy !== -1) return notChecked(ignoreSource(ignoredBy, config));
  const checkShebang = isExtensionlessPath(path);
  const isNotebook = getExtension(path, config.languages) === 'ipynb';
  const unsupported = 'slop-check does not read this type of file';
  if (!checkShebang && !isNotebook && getLanguage(path, '', config.languages) === null) return notChecked(unsupported);

  const { lines, exists, reason } = fileSource(root, path, stats);
  if (reason) return notChecked(reason);
  const firstLine = checkShebang ? lines[0]?.text ?? '' : '';
  if (checkShebang && getLanguage(path, firstLine, config.languages) === null) return notChecked(unsupported);
  const skipped = contentReason(root, path, lines, config.languages);
  if (skipped) return notChecked(skipped);
  // The code cells of a notebook are checked as files of the notebook's language.
  // A notebook that is not there yet is read as Python, the language of one that names none.
  const cellPath = isNotebook ? `${path}.py` : path;
  let parts = [{ path: cellPath, lines }];
  let rulePaths = [cellPath];
  if (exists && isNotebook) {
    const notebook = readNotebook(path, lines);
    if (notebook.warning) {
      return notChecked(notebook.warning.slice(`${path}: `.length));
    }
    parts = notebook.files;
    rulePaths = parts.some((part) => part.type === 'code') ? [notebook.path] : [];
    const markdown = parts.find((part) => part.type === 'markdown');
    if (markdown) rulePaths.push(markdown.path);
  }
  const knownRuleIds = knownIdsFor(customRulesOf(config));
  const ignored = ignoredRulesForFile(parts.flatMap((part) => markerContext(part.path, part.lines, true, config.languages).lines), knownRuleIds);
  if (ignored === 'all') {
    const isRead = ruleSettings(config, path).get('unexplained-ignore').value !== 'off';
    return notChecked(`slop-check-ignore-file in the file${isRead ? ', only unexplained-ignore reads it' : ''}`);
  }
  if (parts.length === 0) {
    return notChecked('the notebook has no code or Markdown cells');
  }
  const languages = rulePaths.map((name) => getRuleExtension(name, firstLine, config.languages) || 'dockerfile');
  const heading = `${path} is checked as ${languages.join(', ')}${exists ? '' : ' (there is no such file, so only its path was read)'}`;
  return `${[heading, ...settingRows(config), ...ruleRows(path, rulePaths, config, ignored, firstLine)].join('\n')}\n`;
}
