/** Options for check(). Omitting mode checks the current branch. */
export type CheckOptions = {
  /** A folder in the repository. Defaults to the current folder. */
  cwd?: string;
  /** Files or folders to include, as with --path. */
  paths?: readonly string[];
  /** Globs to skip on top of the config, as with --ignore. */
  ignore?: readonly string[];
  /** The only rules to run, as with --rule. An empty list runs the rules of the config. */
  rules?: readonly string[];
  /** Rules to turn off, as with --skip-rule. */
  skipRules?: readonly string[];
  /** A config file to read instead of .slopcheckrc.json in the root. Read from cwd. */
  config?: string;
  /** A whole number from 0 to 100. Replaces maxScore of the config. */
  maxScore?: number;
  /** A whole number, 0 or more. Replaces maxFindings of the config. */
  maxFindings?: number;
  /** A whole number, 0 or more. Replaces maxWarnings of the config. */
  maxWarnings?: number;
  /** Replaces failOn of the config. */
  failOn?: Severity;
} & (
  | { mode?: 'branch'; base?: string; diffText?: never }
  | { mode: 'staged' | 'all'; base?: never; diffText?: never }
  | { mode: 'stdin'; base?: never; diffText: string }
);

type Severity = 'low' | 'medium' | 'high';

export type Finding = {
  rule: string;
  weight: number;
  severity: Severity;
  message: string;
  level?: 'warn';
} & (
  | { file: string; line?: number; cell?: number }
  | { commit: string }
);

export interface CheckResult {
  score: number;
  label: string;
  maxScore: number | null;
  maxFindings: number | null;
  maxWarnings: number | null;
  failOn: Severity | null;
  passed: boolean;
  base: string | null;
  baseMissing?: boolean;
  range?: string;
  mode: NonNullable<CheckOptions['mode']>;
  files: number;
  skippedLarge: number;
  skippedBinary: number;
  suppressedFiles: number;
  baselined?: number;
  staleBaseline?: number;
  suppressed: number;
  addedLines: number;
  findings: Finding[];
  warnings: string[];
}

export class SlopCheckError extends Error {}

/** Run a synchronous check. Invalid options, config or Git input throw SlopCheckError. */
export function check(options?: CheckOptions): CheckResult;
