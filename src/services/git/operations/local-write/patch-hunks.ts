/**
 * @fileoverview Reads the hunks of a unified diff by their text. `git apply` trusts the line
 * counts in each `@@` header and skips anything it can't place, so a patch can apply cleanly
 * with some of its changes left out; this finds those changes, and marks where each hunk
 * ends so `git apply --recount` counts all of it.
 * @module services/git/operations/local-write/patch-hunks
 */

/** A hunk header as `git apply` reads it. An omitted count means 1. */
const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

/** A line between the one that opens a file's section and its first hunk, blank ones included. */
const FILE_HEADER =
  /^(?:index |--- |\+\+\+ |(?:old|new) mode |(?:deleted|new) file mode |(?:dis)?similarity index |(?:rename|copy) (?:from|to) |\r?$)/;

/** Ends a hunk for `--recount`, and is no file header to git. */
const HUNK_END = 'diff (end of hunk)';

/** Why `git apply` would skip changes while still accepting the patch. */
export interface Omission {
  /** `short-count` is the one that counting the hunk again repairs. */
  cause: 'short-count' | 'unprefixed-line' | 'unreadable-header' | 'combined-diff';
  /** 1-based line of the patch to correct. */
  line: number;
  /**
   * 1-based line where a finished hunk is followed by lines that may be text: a list under
   * a blank line, or a `-- ` that ends the patch. They are changes only if they match.
   */
  setApart?: number;
}

interface Hunk {
  /** Index of the first line past its text. */
  end: number;
  omission?: Omission;
  /** Index of the first line in it with no diff prefix, which `--recount` can't count past. */
  unprefixed?: number;
}

const isHunkLine = (line: string): boolean => /^(?:[ +\-\\]|$)/.test(line);
const isChange = (line: string): boolean => /^[+-]/.test(line);

/**
 * Whether a hunk header or a file's header lines start at `index`. A `diff ` line with the
 * body of a hunk right below it is a context line that lost its space, not a file header.
 */
function startsSection(lines: readonly string[], index: number): boolean {
  const line = lines[index] ?? '';
  const next = lines[index + 1] ?? '';
  return (
    line.startsWith('@@') ||
    (line.startsWith('diff ') && !/^(?:[ +\\]|-(?!-- ))/.test(next)) ||
    (line.startsWith('--- ') &&
      next.startsWith('+++ ') &&
      (lines[index + 2] ?? '').startsWith('@@ -'))
  );
}

/**
 * Whether the `-- ` line and version that `git format-patch` ends a patch with start at
 * `index`. Followed by anything a diff can hold, the same line deletes `- `.
 */
function startsSignature(lines: readonly string[], index: number): boolean {
  return (
    /^-- ?\r?$/.test(lines[index] ?? '') &&
    !isHunkLine(lines[index + 1] ?? '') &&
    !startsSection(lines, index + 1)
  );
}

/** Whether the line at `index` is a `-- ` with only blank lines below it, up to the next section or the end. */
function isLoneSignature(lines: readonly string[], index: number): boolean {
  if (!/^-- ?\r?$/.test(lines[index] ?? '')) return false;
  let next = index + 1;
  while (next < lines.length && /^\r?$/.test(lines[next] ?? '')) next++;
  return next >= lines.length || startsSection(lines, next);
}

/**
 * Reads the hunk headed at `header`. Its text runs on past its counts for as long as the
 * lines look like a diff. A line with no prefix may be a context line missing its space, so
 * it belongs too, up to the next blank line, unless a blank line sets it apart as prose.
 */
function readHunk(lines: readonly string[], header: number): Hunk {
  const headerText = lines[header] ?? '';
  const counts = HUNK_HEADER.exec(headerText);
  // git skips a hunk whose header it can't read, which is to count none of its lines.
  let oldLeft = counts ? Number(counts[1] ?? 1) : 0;
  let newLeft = counts ? Number(counts[2] ?? 1) : 0;
  // Every hunk of a combined diff holds changes, marked in one column per parent.
  const isCombined = headerText.startsWith('@@@');
  let omitsChange = isCombined;
  let unprefixed: number | undefined;
  let hasBlankBelow = false;
  let setApart: number | undefined;

  let end = header + 1;
  for (; end < lines.length && !startsSection(lines, end); end++) {
    const line = lines[end] ?? '';
    if (oldLeft !== 0 || newLeft !== 0) {
      // git refuses this patch, but `--recount` ends the hunk at a line that starts with `diff `.
      if (!isHunkLine(line)) unprefixed ??= end;
      omitsChange ||= unprefixed !== undefined && isChange(line);
      if (/^(?:[ -]|$)/.test(line)) oldLeft--;
      if (/^(?:[ +]|$)/.test(line)) newLeft--;
    } else if (isHunkLine(line)) {
      if ((line === '' && unprefixed !== undefined) || startsSignature(lines, end)) break;
      hasBlankBelow ||= line === '';
      if (!omitsChange && isChange(line)) {
        omitsChange = true;
        if (hasBlankBelow || isLoneSignature(lines, end)) setApart = end + 1;
      }
    } else {
      if (lines[end - 1] === '') break;
      unprefixed ??= end;
    }
  }

  const hunk: Hunk = { end, ...(unprefixed !== undefined ? { unprefixed } : {}) };
  const omitting = (cause: Omission['cause'], index = header): Hunk => ({
    ...hunk,
    omission: { cause, line: index + 1 },
  });
  if (!omitsChange) return hunk;
  if (isCombined) return omitting('combined-diff');
  if (!counts) return omitting('unreadable-header');
  if (unprefixed !== undefined) return omitting('unprefixed-line', unprefixed);
  return {
    ...hunk,
    omission: {
      cause: 'short-count',
      line: header + 1,
      ...(setApart !== undefined ? { setApart } : {}),
    },
  };
}

/**
 * Every hunk in the patch, those under an `@@` line git can't read included. One belongs to a
 * file only below its header lines or another hunk: anywhere else, such as in the commit
 * message above a patch, git skips an `@@` line as text.
 */
function readHunks(lines: readonly string[]): Hunk[] {
  const hunks: Hunk[] = [];
  let isInFile = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? '';
    if (isInFile && line.startsWith('@@')) {
      const hunk = readHunk(lines, index);
      hunks.push(hunk);
      index = hunk.end - 1;
      // Text ended this one, so what comes after a blank line is no hunk of the file either.
      isInFile = hunk.unprefixed === undefined || lines[hunk.end] !== '';
    } else {
      isInFile = /^(?:diff |\+\+\+ )/.test(line) || (isInFile && FILE_HEADER.test(line));
    }
  }
  return hunks;
}

/**
 * Finds the changes `git apply` would leave out of this patch without failing, one per hunk;
 * empty when it reads every one. A cause that counting again can't repair comes first.
 */
export function findOmissions(patch: string): Omission[] {
  const omissions = readHunks(patch.split('\n')).flatMap((hunk) => hunk.omission ?? []);
  const isRepairable = ({ cause }: Omission) => cause === 'short-count';
  return [...omissions.filter((o) => !isRepairable(o)), ...omissions.filter(isRepairable)];
}

/**
 * The patch with each hunk ended where its text ends, for `git apply --recount`. It counts up
 * to the next `diff ` or `@@ ` line or the end, so blank lines there would become context the
 * file doesn't have, and a signature or a bare `---` file header would become changes.
 */
export function delimitHunks(patch: string): string {
  const lines = patch.split('\n');
  const ends = new Set<number>();
  for (const hunk of readHunks(lines)) if (hunk.unprefixed === undefined) ends.add(hunk.end);

  const kept: string[] = [];
  const endSection = () => {
    while (kept.at(-1) === '') kept.pop();
  };
  for (const [index, line] of lines.entries()) {
    const delimits = line.startsWith('diff ') || line.startsWith('@@ ');
    if (delimits || ends.has(index)) endSection();
    if (ends.has(index) && !delimits) kept.push(HUNK_END);
    kept.push(line);
  }
  endSection();
  return `${kept.join('\n')}\n`;
}
