import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, normalize, relative, resolve, sep } from 'node:path';
import { git, SlopCheckError } from './git.js';

const HEX64 = /^[a-f0-9]{64}$/;

function hash(...parts) {
  // Keep source text out of the file and leave line numbers free to change.
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function isBaselinePath(file) {
  if (typeof file !== 'string' || !file.trim() || isAbsolute(file)) return false;
  const path = normalize(file);
  return path !== '..' && !path.startsWith(`..${sep}`);
}

// A checked-in config can name a symlink. Keep repository settings inside the
// checkout without changing where an explicit CLI flag can point.
export function openRepoBaseline(root, file) {
  if (!isBaselinePath(file)) {
    throw new SlopCheckError('baseline must be a relative path inside the repository');
  }
  let path;
  try {
    path = realpathSync(resolve(root, file));
    if (!isBaselinePath(relative(realpathSync(root), path)) || !statSync(path).isFile()) {
      throw new SlopCheckError('baseline must be a file inside the repository');
    }
  } catch (error) {
    throw new SlopCheckError(`Cannot read baseline ${file}: ${error.message}`);
  }
  return openBaseline({ cwd: root, mode: 'all', baseline: path });
}

// Whether the baseline in use has entries it did not have at `revision`. `changed` holds the paths
// that differ. Fewer entries hide less, so a baseline that only loses some has not grown.
export function baselineGrew(root, file, revision, changed) {
  const path = realpathSync(resolve(root, file));
  const gitPath = (name) => normalize(name).split(sep).join('/');
  const target = gitPath(relative(realpathSync(root), path));
  // Git lists a link by its own name, and the file behind it by another.
  const link = gitPath(file);
  if (link !== target && changed.has(link)) return true;
  if (!changed.has(target)) return false;
  const current = readBaseline(path, false);
  let previous;
  try {
    previous = parseBaseline(JSON.parse(git(['show', `${revision}:${target}`], root)), target);
  } catch {
    // No valid baseline to read there, so every entry is new.
    return current.entries.length > 0;
  }

  // Version 1 stored only ids. On upgrade, the file and rename key are new even for old findings.
  const upgrading = previous.version === 1 && current.version === 2;
  const keyOf = (entry) => upgrading ? entry.id : JSON.stringify([entry.id, entry.file, entry.key]);
  const left = new Map();
  for (const entry of previous.entries) {
    const key = keyOf(entry);
    left.set(key, (left.get(key) || 0) + 1);
  }
  return current.entries.some((entry) => {
    const key = keyOf(entry);
    const count = left.get(key) || 0;
    left.set(key, count - 1);
    return count <= 0;
  });
}

function isV2Entry(entry) {
  return Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry)
    && Object.keys(entry).length === 3
    && typeof entry.id === 'string' && HEX64.test(entry.id)
    && typeof entry.file === 'string' && entry.file.length > 0
    && typeof entry.key === 'string' && HEX64.test(entry.key);
}

function readBaseline(path, updating) {
  let data;
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (updating && error.code === 'ENOENT') return { version: 2, entries: [] };
    if (error instanceof SyntaxError) {
      throw new SlopCheckError(`Invalid JSON in baseline ${path}. Choose a file made with --update-baseline.`);
    }
    throw new SlopCheckError(`Cannot read baseline ${path}: ${error.message}`);
  }
  return parseBaseline(data, path);
}

function parseBaseline(data, path) {
  if (data?.version === 1 && Object.keys(data).length === 2 && Array.isArray(data.findings)
      && data.findings.every((id) => typeof id === 'string' && HEX64.test(id))) {
    return { version: 1, entries: data.findings.map((id) => ({ id })) };
  }
  if (data?.version === 2 && Object.keys(data).length === 2 && Array.isArray(data.findings)
      && data.findings.every(isV2Entry)) {
    return { version: 2, entries: data.findings };
  }
  throw new SlopCheckError(`Invalid baseline ${path}. Choose a file made with --update-baseline.`);
}

export function openBaseline({ cwd, mode, baseline, updateBaseline, pruneBaseline, paths, extraIgnores }) {
  const chosen = [baseline, updateBaseline, pruneBaseline].filter((value) => value !== undefined);
  if (chosen.length === 0) return null;
  if (chosen.length > 1) {
    throw new SlopCheckError(
      pruneBaseline === undefined
        ? 'use --baseline or --update-baseline, not both'
        : 'use only one of --baseline, --update-baseline or --prune-baseline',
    );
  }
  // A diff shows added lines only, so an old copy of a line cannot be told from a new one.
  if (mode !== 'all' && (updateBaseline !== undefined || pruneBaseline !== undefined)) {
    throw new SlopCheckError('--update-baseline and --prune-baseline only work with --all');
  }
  if (mode !== 'all' && mode !== 'stdin-file') {
    throw new SlopCheckError('--baseline only works with --all or --stdin-filename');
  }
  const path = resolve(cwd, baseline ?? updateBaseline ?? pruneBaseline);
  const updating = updateBaseline !== undefined;
  const pruning = pruneBaseline !== undefined;
  const remaining = new Map();
  const entriesById = new Map();
  // Validate an existing destination before replacing it, even on an update.
  const previous = readBaseline(path, updating);
  const filtered = Boolean(paths?.length || extraIgnores);
  if (updating && filtered && previous.version === 1) {
    throw new SlopCheckError(
      `baseline ${path} has no file names, so it cannot be updated for some files only. Run --update-baseline once without --path and --ignore.`,
    );
  }
  if (!updating) {
    for (const entry of previous.entries) {
      remaining.set(entry.id, (remaining.get(entry.id) || 0) + 1);
      entriesById.set(entry.id, entry);
    }
  }
  const findings = [];
  return {
    hidden: 0,
    hides(rule, file, text) {
      const id = hash(rule, file, text.trim());
      if (updating) {
        // The key has no path, so it still matches after a rename.
        findings.push({ id, file, key: hash(rule, text.trim()) });
        return false;
      }
      const count = remaining.get(id);
      if (!count) return false;
      remaining.set(id, count - 1);
      this.hidden += 1;
      return true;
    },
    // Hides the findings of a renamed file. This runs after every path match, so a copy cannot take
    // the entry of a file that is still there.
    hideRenamed(found, fileExists) {
      const gone = new Map();
      for (const [id, count] of remaining) {
        const entry = entriesById.get(id);
        if (count === 0 || !entry.key || fileExists(entry.file)) continue;
        const ids = gone.get(entry.key) ?? [];
        for (let i = 0; i < count; i += 1) ids.push(id);
        gone.set(entry.key, ids);
      }
      if (gone.size === 0) return found;
      return found.filter((finding) => {
        const id = finding.file && gone.get(hash(finding.rule, finding.lineText))?.pop();
        if (!id) return true;
        remaining.set(id, remaining.get(id) - 1);
        this.hidden += 1;
        return false;
      });
    },
    // Recorded findings that this run did not see. A line that comes back would be hidden again.
    countStale() {
      let count = 0;
      for (const left of remaining.values()) count += left;
      return count;
    },
    save(fileCount, isSelected) {
      if (!updating) return;
      // A typo in `--path` would otherwise empty a good baseline.
      if (fileCount === 0) {
        throw new SlopCheckError(`no files were checked, so baseline ${path} was not saved`);
      }
      // A file that is gone keeps its entry too, so a rename outside the selection still matches.
      const kept = filtered ? previous.entries.filter((entry) => !isSelected(entry.file)) : [];
      // A plain compare gives the same order on every machine, so the file has small diffs.
      const order = (entry) => `${entry.file}\n${entry.id}`;
      const sorted = [...kept, ...findings].sort((a, b) => (order(a) < order(b) ? -1 : 1));
      try {
        writeFileSync(path, JSON.stringify({ version: 2, findings: sorted }, null, 2) + '\n');
      } catch (error) {
        throw new SlopCheckError(`Cannot write baseline ${path}: ${error.message}`);
      }
    },
    prune(checksAll) {
      if (!pruning || !checksAll || this.countStale() === 0) return;
      const drop = new Map(remaining);
      const kept = [];
      for (const entry of previous.entries) {
        const left = drop.get(entry.id) || 0;
        if (left > 0) {
          drop.set(entry.id, left - 1);
          continue;
        }
        kept.push(entry);
      }
      const payload = previous.version === 1
        ? { version: 1, findings: kept.map((entry) => entry.id) }
        : { version: 2, findings: kept };
      try {
        writeFileSync(path, JSON.stringify(payload, null, 2) + '\n');
      } catch (error) {
        throw new SlopCheckError(`Cannot write baseline ${path}: ${error.message}`);
      }
      remaining.clear();
    },
  };
}
