/**
 * @fileoverview Real-git tests for `git_add { patch }`: a patch git reads whole
 * is applied as sent, one it cannot read or would only partly read is retried
 * with recomputed hunk counts, no change is ever left out of a success, and the
 * two failure reasons stay apart.
 * @module tests/tools/git-add-patch.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { gitAddTool } from '@/mcp-server/tools/definitions/git-add.tool.js';
import { gitDiffTool } from '@/mcp-server/tools/definitions/git-diff.tool.js';
import { initGitRunner } from '@/services/git/git-runner.js';
import { resetWorkingDirectory } from '@/services/git/working-directory.js';
import { createTempGitRepo, type TempGitRepo } from '../helpers/git-test-repo.js';

const FIVE = 'line 5';
const THIRTY = 'line 30';

/** 40 numbered lines with the named ones replaced. */
const fileWith = (changes: Record<string, string> = {}): string =>
  Array.from({ length: 40 }, (_, i) => `line ${i + 1}`)
    .map((line) => `${changes[line] ?? line}\n`)
    .join('');

const FIRST_HUNK_STAGED = fileWith({ [FIVE]: 'FIVE' });

describe('git_add patch reading (real git)', () => {
  let repo: TempGitRepo;
  /** `git_diff` output for `f.txt`: a header, a hunk at line 5, and a hunk at line 30. */
  let full: string;
  /** The header and first hunk, ending in a newline. */
  let firstHunk: string;

  beforeAll(async () => {
    await initGitRunner();
  });

  beforeEach(async () => {
    resetServerConfig();
    resetWorkingDirectory();
    repo = await createTempGitRepo();
    await repo.commitFile('f.txt', fileWith(), 'feat: f');
    await repo.commitFile('g.txt', 'a\nb\nc\n', 'feat: g');
    await repo.writeFile('f.txt', fileWith({ [FIVE]: 'FIVE', [THIRTY]: 'THIRTY' }));
    const diff = await runToolContract(gitDiffTool, { path: repo.dir });
    full = (diff.structuredContent as { patch: string }).patch;
    firstHunk = full.slice(0, full.indexOf('@@ -27'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetServerConfig();
    resetWorkingDirectory();
    await repo.cleanup();
  });

  const stage = (patch: string) => runToolContract(gitAddTool, { path: repo.dir, patch });
  const staged = (file = 'f.txt') => repo.git(['show', `:${file}`]);
  const expectStaged = async (patch: string, content: string) => {
    const result = await stage(patch);
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    expect(staged()).toBe(content);
    return result;
  };
  const expectRefused = async (patch: string, reason: string, code: JsonRpcErrorCode) => {
    const result = await stage(patch);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { code, data: { reason } } });
    expect(repo.git(['diff', '--cached', '--name-only'])).toBe('');
    return result;
  };

  /** Both working files changed, as one patch. */
  const twoFilePatch = async (): Promise<string> => {
    await repo.writeFile('g.txt', 'a\nB\nc\n');
    return repo.git(['diff']);
  };

  describe('stages a patch git cannot read as sent', () => {
    it('without its final newline', async () => {
      const result = await expectStaged(firstHunk.trimEnd(), FIRST_HUNK_STAGED);
      expect(result.structuredContent).toMatchObject({
        staged: [{ path: 'f.txt', change: 'modified' }],
        unstagedRemaining: 1,
      });
      expect(JSON.stringify(result.content)).toContain('f.txt');
    });

    it.each([
      ['too high', '-2,9 +2,9'],
      ['too low on one side', '-2,7 +2,6'],
      ['too low on both sides', '-2,3 +2,3'],
    ])('with hunk counts %s', async (_, header) => {
      const patch = firstHunk.replace('-2,7 +2,7', header);
      expect(patch).not.toBe(firstHunk);
      await expectStaged(patch, FIRST_HUNK_STAGED);
    });

    it('with wrong counts and no final newline, or an extra blank line at the end', async () => {
      const patch = firstHunk.replace('-2,7 +2,7', '-2,9 +2,9');
      await expectStaged(patch.trimEnd(), FIRST_HUNK_STAGED);
      repo.git(['reset', '-q']);
      await expectStaged(`${patch}\n`, FIRST_HUNK_STAGED);
    });

    it('with a line trimmed out of a hunk that is not the last', async () => {
      const everything = fileWith({ [FIVE]: 'FIVE', [THIRTY]: 'THIRTY' });
      await expectStaged(full.replace(' line 8\n', ''), everything);
      expect(repo.git(['diff', '--name-only'])).toBe('');
    });

    it('spanning files set apart by a blank line, with or without wrong counts', async () => {
      const patch = (await twoFilePatch()).replace('\ndiff --git a/g', '\n\ndiff --git a/g');
      expect(patch).toContain('\n\ndiff --git a/g');
      for (const broken of [patch.trimEnd(), patch.replace('-2,7 +2,7', '-2,9 +2,9')]) {
        await expectStaged(broken, fileWith({ [FIVE]: 'FIVE', [THIRTY]: 'THIRTY' }));
        expect(staged('g.txt')).toBe('a\nB\nc\n');
        repo.git(['reset', '-q']);
      }
    });

    it('that only changes a file mode, without its final newline', async () => {
      await expectStaged(
        'diff --git a/g.txt b/g.txt\nold mode 100644\nnew mode 100755',
        fileWith(),
      );
      expect(repo.git(['ls-files', '--stage', 'g.txt'])).toMatch(/^100755 /);
    });
  });

  describe('applies a patch git reads exactly as sent', () => {
    it('with trailing blank lines', async () => {
      await expectStaged(`${firstHunk}\n`, FIRST_HUNK_STAGED);
      repo.git(['reset', '-q']);
      await expectStaged(`${firstHunk}\n\n`, FIRST_HUNK_STAGED);
    });

    it('with a "\\ No newline at end of file" marker, ended by a newline or not', async () => {
      await repo.writeFile('g.txt', 'a\nb\nC');
      const patch = repo.git(['diff', 'g.txt']);
      expect(patch).toContain('\\ No newline at end of file');
      for (const sent of [patch, patch.trimEnd()]) {
        await expectStaged(sent, fileWith());
        expect(staged('g.txt')).toBe('a\nb\nC');
        repo.git(['reset', '-q']);
      }
    });

    it('with a format-patch signature, or text around its file sections', async () => {
      const everything = fileWith({ [FIVE]: 'FIVE', [THIRTY]: 'THIRTY' });
      const both = await twoFilePatch();
      const at = both.indexOf('diff --git a/g');
      const between = (text: string) => `${both.slice(0, at)}${text}${both.slice(at)}`;
      for (const patch of [
        `${both}-- \n2.47.3\n\n`,
        between('-- \n2.47.3\n\nFrom 1234 Mon Sep 17 00:00:00 2001\nSubject: g\n\n- one\n---\n'),
        between('\ncommit 1234\nAuthor: A\n\n    - indented bullet\n\n'),
        between('\nThe second file:\n- changes b\n\n'),
        between('Index: g.txt\n=====\n'),
        `Changes:\n- line 5\n+ line 30\n\n${both}\nDone.\n- nothing else\n`,
      ]) {
        await expectStaged(patch, everything);
        expect(staged('g.txt')).toBe('a\nB\nc\n');
        repo.git(['reset', '-q']);
      }
    });

    it.each([
      '@@count was reset twice:\n- once in init\n+ once in reset',
      '@@ headers with low counts\n\n- lost a change',
      '@@@ marks a merge\n- one column per parent',
    ])('from commits whose message has a line starting with @@: %j', async (body) => {
      const changed = fileWith({ [FIVE]: 'FIVE', [THIRTY]: 'THIRTY' });
      await repo.commitFile('f.txt', changed, `fix: first\n\n${body}`);
      await repo.commitFile('g.txt', 'a\nB\nc\n', `fix: second\n\n${body}`);
      const mails = repo.git(['format-patch', '--stdout', 'HEAD~2']);
      const log = repo.git(['log', '-p', '--reverse', '--format=%B', 'HEAD~2..HEAD']);
      repo.git(['reset', '-q', 'HEAD~2']);
      for (const patch of [mails, log]) {
        expect(patch.match(/^@@/gm)?.length).toBeGreaterThan(3);
        await expectStaged(patch, changed);
        expect(staged('g.txt')).toBe('a\nB\nc\n');
        repo.git(['reset', '-q']);
      }
    });

    it('with a header that leaves the count out', async () => {
      await repo.commitFile('one.txt', 'old\n', 'feat: one');
      const patch = '--- a/one.txt\n+++ b/one.txt\n@@ -1 +1 @@\n-old\n+new\n';
      await expectStaged(patch, fileWith());
      expect(staged('one.txt')).toBe('new\n');
    });

    it('whose last lines delete or add a dash', async () => {
      await repo.commitFile('dash.txt', 'a\n- \n', 'feat: dash');
      await repo.writeFile('dash.txt', 'a\n-\n');
      await repo.writeFile('g.txt', 'a\nB\nc\n');
      const patch = repo.git(['diff', 'dash.txt', 'g.txt']);
      expect(patch).toContain('\n-- \n+-\n');
      await expectStaged(patch, fileWith());
      expect(staged('dash.txt')).toBe('a\n-\n');
      expect(staged('g.txt')).toBe('a\nB\nc\n');
    });

    it('of a CRLF file, or of a binary one', async () => {
      await repo.commitFile('crlf.txt', 'a\r\n\r\nb\r\n', 'feat: crlf');
      await repo.writeFile('crlf.txt', 'a\r\n\r\nB\r\n');
      await repo.writeFile('bin', '\u0000\u0001binary');
      repo.git(['add', '-N', 'bin']);
      const patch = repo.git(['diff', '--binary', 'crlf.txt', 'bin']);
      expect(patch).toContain('GIT binary patch');
      repo.git(['reset', '-q']);
      await expectStaged(patch, fileWith());
      expect(staged('crlf.txt')).toBe('a\r\n\r\nB\r\n');
      expect(staged('bin')).toBe('\u0000\u0001binary');
    });

    it('spanning several files', async () => {
      await expectStaged(await twoFilePatch(), fileWith({ [FIVE]: 'FIVE', [THIRTY]: 'THIRTY' }));
      expect(staged('g.txt')).toBe('a\nB\nc\n');
    });
  });

  /**
   * `git apply` stops at the counts in the `@@` line and skips what follows without a word,
   * so each of these patches applies cleanly with fewer changes than it carries.
   */
  describe('never reports success with a change left out', () => {
    const TEN = 'line 10';
    const BOTH = fileWith({ [FIVE]: 'FIVE', [TEN]: 'TEN' });
    /** Lines 5 and 10 changed, in one hunk headed `@@ -2,12 +2,12 @@`. */
    let shared: string;

    beforeEach(async () => {
      await repo.writeFile('f.txt', BOTH);
      shared = repo.git(['diff', 'f.txt']);
      expect(shared).toContain('@@ -2,12 +2,12 @@');
    });

    const counted = (header: string, patch = shared) => patch.replace('-2,12 +2,12', header);
    const SIGNATURE = '-- \n2.47.3\n\n';
    /** A second file's section with no `diff --git` line. */
    const TRADITIONAL_G = '--- a/g.txt\n+++ b/g.txt\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n';
    const traditional = (patch: string) => patch.slice(patch.indexOf('--- a/f.txt'));

    it.each<[string, () => string]>([
      ['after the first change', () => counted('-2,7 +2,7')],
      ['soon after the first change', () => counted('-2,5 +2,5')],
      ['between the lines of the second change', () => counted('-2,9 +2,8')],
      ['early, with no final newline', () => counted('-2,7 +2,7').trimEnd()],
      ['early, with an extra blank line at the end', () => `${counted('-2,7 +2,7')}\n`],
      ['early, with a format-patch signature', () => `${counted('-2,7 +2,7')}${SIGNATURE}`],
      ['early, with prose set apart below', () => `${counted('-2,7 +2,7')}\nThat is it.\n`],
    ])('stages every change when the counts stop %s', async (_, build) => {
      const result = await expectStaged(build(), BOTH);
      expect(result.structuredContent).toMatchObject({
        staged: [{ path: 'f.txt', change: 'modified' }],
        unstagedRemaining: 0,
      });
    });

    it('counts a blank context line sent without its leading space', async () => {
      const spaced = fileWith({ 'line 7': '' });
      await repo.commitFile('f.txt', spaced, 'feat: blank line');
      const want = fileWith({ [FIVE]: 'FIVE', 'line 7': '', [TEN]: 'TEN' });
      await repo.writeFile('f.txt', want);
      const patch = repo.git(['diff', 'f.txt']).replace('\n \n', '\n\n');
      expect(patch).toContain(' line 6\n\n line 8\n');
      await expectStaged(patch, want);
      repo.git(['reset', '-q']);
      await expectStaged(counted('-2,6 +2,6', patch), want);
    });

    it('stages every file when a hunk other than the last is counted short', async () => {
      const g = await twoFilePatch();
      const second = g.slice(g.indexOf('diff --git a/g'));
      for (const patch of [
        `${counted('-2,7 +2,7')}${second}`,
        `${counted('-2,7 +2,7')}\nNow the other file:\n\n${second}`,
        `${traditional(counted('-2,7 +2,7'))}${TRADITIONAL_G}`,
      ]) {
        await expectStaged(patch, BOTH);
        expect(staged('g.txt')).toBe('a\nB\nc\n');
        repo.git(['reset', '-q']);
      }
    });

    it('refuses a short count whose whole hunk does not match, naming its header', async () => {
      const patch = counted('-2,7 +2,7').replace(' line 12', ' not line 12');
      const refused = await expectRefused(patch, 'patch_does_not_apply', JsonRpcErrorCode.Conflict);
      expect(JSON.stringify(refused.content)).toContain('line 5 of the patch');
    });

    it.each<[string, number, () => string]>([
      [
        'follows an @@ line with no line numbers',
        14,
        () => `${firstHunk}@@ function two()\n line 9\n-line 10\n+TEN\n line 11\n`,
      ],
      [
        'follows an @@ line with a stray space, below a blank line',
        15,
        () => `${firstHunk}\n@@ -9,3 + 9,3 @@\n line 9\n-line 10\n+TEN\n line 11\n`,
      ],
      [
        'follows an unreadable @@ line below a hunk counted wrong',
        14,
        () =>
          `${firstHunk.replace('-2,7 +2,7', '-2,9 +2,9')}@@ two\n line 9\n-line 10\n+TEN\n line 11\n`,
      ],
      [
        'follows a context line sent without its leading space, where the counts end',
        14,
        () => counted('-2,7 +2,7').replace('\n line 9', '\nline 9'),
      ],
      [
        'comes before a line with no prefix that recounting cannot pass',
        17,
        () => counted('-2,8 +2,8').replace('\n line 11', '\nline 11'),
      ],
    ])('refuses a change that %s', async (_, line, build) => {
      const refused = await expectRefused(
        build(),
        'patch_malformed',
        JsonRpcErrorCode.ValidationError,
      );
      expect(refused.structuredContent).toMatchObject({ error: { data: { line } } });
      expect(JSON.stringify(refused.content)).toContain(`line ${line}`);
    });

    it('refuses changes below a context line that lost its space and reads like a file header', async () => {
      const file = (ten: string) => fileWith({ 'line 9': 'diff -u old new', [TEN]: ten });
      await repo.commitFile('f.txt', file(TEN), 'feat: diff line');
      await repo.writeFile('f.txt', file('TEN'));
      const patch = repo.git(['diff', 'f.txt']).replace('\n diff -u', '\ndiff -u');
      expect(patch).toContain('@@ -7,7 +7,7 @@');
      for (const sent of [patch, patch.replace('-7,7 +7,7', '-7,2 +7,2')]) {
        const refused = await expectRefused(
          sent,
          'patch_malformed',
          JsonRpcErrorCode.ValidationError,
        );
        expect(refused.structuredContent).toMatchObject({ error: { data: { line: 8 } } });
      }
    });

    it('refuses git_diff output that holds a conflicted file, and stages the rest without it', async () => {
      repo.git(['checkout', '-q', '--', '.']);
      repo.git(['checkout', '-q', '-b', 'theirs']);
      await repo.commitFile('f.txt', fileWith({ [FIVE]: 'THEIRS' }), 'feat: theirs');
      repo.git(['checkout', '-q', 'main']);
      await repo.commitFile('f.txt', fileWith({ [FIVE]: 'OURS' }), 'feat: ours');
      expect(() => repo.git(['merge', '-q', 'theirs'])).toThrow();
      await repo.writeFile('g.txt', 'a\nB\nc\n');
      const diff = await runToolContract(gitDiffTool, { path: repo.dir });
      const { patch } = diff.structuredContent as { patch: string };
      expect(patch).toContain('@@@ ');

      const refused = await stage(patch);
      expect(refused.structuredContent).toMatchObject({
        error: { data: { reason: 'patch_malformed' } },
      });
      expect(JSON.stringify(refused.content)).toContain('combined diff');
      expect(staged('g.txt')).toBe('a\nb\nc\n');

      expect((await stage(patch.slice(patch.indexOf('diff --git')))).isError).not.toBe(true);
      expect(staged('g.txt')).toBe('a\nB\nc\n');
    });
  });

  describe('reads lines set apart from a finished hunk as text, and says so', () => {
    const bothStaged = fileWith({ [FIVE]: 'FIVE', [THIRTY]: 'THIRTY' });
    const expectNotice = async (patch: string, content: string, line: number) => {
      const result = await expectStaged(patch, content);
      const { notice } = result.structuredContent as { notice?: string };
      expect(notice).toContain(`line ${line} of the patch`);
      expect(JSON.stringify(result.content)).toContain(`line ${line} of the patch`);
    };

    it.each<[string, string, number]>([
      ['a list under a blank line', '\n- raises the limit\n+ and logs it\n', 15],
      ['a list whose items wrap', '\n- raises the\n  limit\n\n- logs it\n', 15],
      ['a signature with no version', '-- \n', 14],
      ['a signature with no version, and blank lines', '-- \n\n\n', 14],
    ])('%s', async (_, text, line) => {
      await expectNotice(`${firstHunk}${text}`, FIRST_HUNK_STAGED, line);
    });

    it('between file sections, and with no final newline', async () => {
      await repo.writeFile('g.txt', 'a\nB\nc\n');
      const diff = await repo.git(['diff']);
      const at = diff.indexOf('diff --git a/g.txt');
      const patch = `${diff.slice(0, at)}\n- next, g.txt\n\n${diff.slice(at)}`;
      await expectNotice(patch.trimEnd(), bothStaged, 24);
      expect(staged('g.txt')).toBe('a\nB\nc\n');
    });

    it('but as changes when they match the file', async () => {
      await repo.commitFile('h.txt', 'a\nb\n\n- \n', 'feat: h');
      await repo.writeFile('h.txt', 'A\nb\n\nz\n');
      const patch = '--- a/h.txt\n+++ b/h.txt\n@@ -1,2 +1,2 @@\n-a\n+A\n b\n\n-- \n+z\n';
      const result = await stage(patch);
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      expect(staged('h.txt')).toBe('A\nb\n\nz\n');
      expect(result.structuredContent).not.toHaveProperty('notice');
    });

    it.each<[string, string]>([
      ['directly under the hunk', '- raises the limit\n'],
      ['below a hunk whose counts are short as well', '\n- raises the limit\n'],
    ])('but refuses them %s', async (where, text) => {
      const patch = where.startsWith('below')
        ? full.replace('-2,7 +2,7', '-2,4 +2,4') + text
        : firstHunk + text;
      await expectRefused(patch, 'patch_does_not_apply', JsonRpcErrorCode.Conflict);
    });
  });

  it('refuses a readable patch whose context differs, with exact or wrong counts, as patch_does_not_apply', async () => {
    const mismatch = firstHunk.replace(' line 6', ' not line 6');
    for (const patch of [
      mismatch,
      mismatch.trimEnd(),
      mismatch.replace('-2,7 +2,7', '-2,9 +2,9'),
      firstHunk.replaceAll('f.txt', 'missing.txt'),
    ]) {
      const refused = await expectRefused(patch, 'patch_does_not_apply', JsonRpcErrorCode.Conflict);
      expect(JSON.stringify(refused.content)).toContain('match the content already in the index');
    }
  });

  it('keeps patch_does_not_apply for a patch git reads and refuses for its path', async () => {
    const outside =
      'diff --git a/../x b/../x\nnew file mode 100644\n--- /dev/null\n+++ b/../x\n@@ -0,0 +1 @@\n+x\n';
    await expectRefused(outside, 'patch_does_not_apply', JsonRpcErrorCode.Conflict);
  });

  it.each([
    ['prose', () => 'please stage the first hunk\n'],
    ['a header with no hunk', () => firstHunk.slice(0, firstHunk.indexOf('@@'))],
    ['a hunk with no header', () => firstHunk.slice(firstHunk.indexOf('@@'))],
    ['a context line without its leading space', () => firstHunk.replace('\n line 6', '\nline 6')],
  ])('refuses %s as patch_malformed', async (_, build) => {
    const refused = await expectRefused(
      build(),
      'patch_malformed',
      JsonRpcErrorCode.ValidationError,
    );
    const text = JSON.stringify(refused.content);
    expect(text).toContain('git cannot read the patch');
    expect(text).toContain('every line starts with a space');
  });
});
