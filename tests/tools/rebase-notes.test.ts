/**
 * @fileoverview Real-git contract tests for what a `git_rebase` tells git about
 * the commits it replaced: the notes `notes.rewriteRef` carries over and the
 * input of the `post-rewrite` hook. `git rebase -i` over the same plan is the
 * reference throughout.
 * @module tests/tools/rebase-notes.test
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { gitRebaseTool } from '@/mcp-server/tools/definitions/git-rebase.tool.js';
import { initGitRunner } from '@/services/git/git-runner.js';
import {
  type RebasePlanEntry,
  rebaseOperation,
} from '@/services/git/operations/sequencer/rebase-operation.js';
import { resetWorkingDirectory } from '@/services/git/working-directory.js';
import {
  createTempGitRepo,
  isolatedGitEnv,
  type TempGitRepo,
  toResolvedRepo,
} from '../helpers/git-test-repo.js';
import { type ContractResult, structuredOf as structured } from '../helpers/tool-result.js';

/** What a rebase left: each new commit's note, oldest first, and the commit each old one became. */
interface Rewrites {
  notes: Array<string | null>;
  /** `post-rewrite rebase` input as `<old letter>-><index of the new commit>`, or `gone` for a commit not on the branch. */
  record: string[];
}

describe('notes and post-rewrite through a rebase (real git)', () => {
  let repo: TempGitRepo;
  let commits: Record<string, string>;
  let tip: string;
  let notesTip: string;

  beforeAll(async () => {
    await initGitRunner();
  });

  beforeEach(async () => {
    vi.stubEnv('GIT_SIGN_COMMITS', 'false');
    resetServerConfig();
    resetWorkingDirectory();
    repo = await createTempGitRepo({ initialCommit: false });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetServerConfig();
    resetWorkingDirectory();
    await repo.cleanup();
  });

  const gitPath = (...parts: string[]): string => path.join(repo.dir, '.git', ...parts);

  const hook = async (name: string, body: string): Promise<void> => {
    await fs.writeFile(gitPath('hooks', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  };

  /**
   * Commits one file per letter on `main`, each with a note, for a rebase onto
   * `onto`: the commit they start from, or (`moved`) another one beside them.
   * `conflicting` letters change a file that `onto` changes too.
   */
  async function buildStack(
    letters: string,
    { moved = true, conflicting = '' }: { conflicting?: string; moved?: boolean } = {},
  ): Promise<void> {
    const data = (text: string): string => `data ${text.length}\n${text}\n`;
    const commit = (ref: string, mark: number, message: string, change: string): string =>
      `commit ${ref}\nmark :${mark}\ncommitter T <t@example.com> ${1_700_000_000 + mark} +0000\n${data(message)}${change}`;
    const change = (file: string, text: string): string =>
      `M 100644 inline ${file}\n${data(`${text}\n`)}`;
    const marks = gitPath('marks');
    const entries = [...letters];
    execFileSync('git', ['fast-import', '--quiet', `--export-marks=${marks}`], {
      cwd: repo.dir,
      env: isolatedGitEnv(),
      input: [
        commit('refs/heads/main', 1, 'base', change('s', 'base')),
        'reset refs/heads/start\nfrom :1\n\n',
        moved
          ? commit('refs/heads/onto', 2, 'onto', `from :1\n${change('s', 'onto')}`)
          : 'reset refs/heads/onto\nfrom :1\n\n',
        ...entries.map((letter, idx) =>
          commit(
            'refs/heads/main',
            10 + idx,
            letter,
            change(conflicting.includes(letter) ? 's' : letter, letter),
          ),
        ),
        commit(
          'refs/notes/commits',
          3,
          'notes',
          entries
            .map((letter, idx) => `N inline :${10 + idx}\n${data(`note-${letter}\n`)}`)
            .join(''),
        ),
      ].join(''),
    });
    const shaOf = new Map(
      (await fs.readFile(marks, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => line.split(' ') as [string, string]),
    );
    commits = Object.fromEntries(
      entries.map((letter, idx) => [letter, shaOf.get(`:${10 + idx}`) as string]),
    );
    tip = shaOf.get(`:${9 + entries.length}`) as string;
    notesTip = shaOf.get(':3') as string;
    repo.git(['reset', '-q', '--hard']);
    await fs.appendFile(gitPath('config'), '[notes]\n\trewriteRef = refs/notes/commits\n');
    await hook('post-rewrite', '[ "$1" != rebase ] || cat > "$(git rev-parse --git-dir)/record"');
  }

  async function readRewrites(): Promise<Rewrites> {
    const log = repo.git(['log', '--reverse', '--notes', '--format=%H%x00%N%x00', 'onto..HEAD']);
    const fields = log.split('\0').slice(0, -1);
    const created = fields.filter((_, idx) => idx % 2 === 0).map((sha) => sha.trim());
    const notes = fields.filter((_, idx) => idx % 2 === 1).map((note) => note.trimEnd() || null);
    const letterOf = new Map(Object.entries(commits).map(([letter, sha]) => [sha, letter]));
    const record = (await fs.readFile(gitPath('record'), 'utf8')).trim().split('\n');
    return {
      notes,
      record: record.map((line) => {
        const [old = '', now = ''] = line.split(' ');
        const index = created.indexOf(now);
        return `${letterOf.get(old)}->${index === -1 ? 'gone' : index}`;
      }),
    };
  }

  /** Reads `a squash:b fixup:c` as plan entries; `!` gives a reword or squash a message. */
  const parsePlan = (plan: string): RebasePlanEntry[] =>
    plan.split(' ').map((entry) => {
      const [action = '', letter = ''] = entry.includes(':') ? entry.split(':') : ['pick', entry];
      return {
        action: action.replaceAll('!', '') as RebasePlanEntry['action'],
        commit: commits[letter] as string,
        ...(action.endsWith('!') ? { message: `#1 planned ${letter}` } : {}),
      };
    });

  const rebase = (args: Record<string, unknown>): Promise<ContractResult> =>
    runToolContract(gitRebaseTool, { path: repo.dir, ...args });

  const startPlan = (plan: string): Promise<ContractResult> =>
    rebase({ upstream: 'start', onto: 'onto', plan: parsePlan(plan) });

  async function resolve(): Promise<void> {
    await repo.writeFile('s', 'resolved\n');
    repo.git(['add', 's']);
  }

  /**
   * Puts the branch and its notes back, runs the same plan through
   * `git rebase -i`, taking `then` at each stop, and reads what it left.
   */
  async function rewritesOfGit(
    plan: string,
    then: Array<'--continue' | '--skip'> = [],
  ): Promise<Rewrites> {
    repo.git(['reset', '-q', '--hard', tip]);
    repo.git(['update-ref', 'refs/notes/commits', notesTip]);
    await fs.rm(gitPath('record'), { force: true });
    const todo = parsePlan(plan).map(({ action, commit }) => `${action} ${commit}\n`);
    await fs.writeFile(gitPath('planned-todo'), todo.join(''));
    const env = { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: `cp '${gitPath('planned-todo')}'` };
    const steps = [['-i', '--onto', 'onto', 'start'], ...then.map((step) => [step])];
    for (const [idx, step] of steps.entries()) {
      if (idx < then.length) {
        expect(() => repo.git(['rebase', ...step], env)).toThrow();
        if (then[idx] === '--continue') await resolve();
      } else {
        repo.git(['rebase', ...step], env);
      }
    }
    return await readRewrites();
  }

  const FOLDED = 'note-a\n\nnote-b';

  describe.each([
    ['an unchanged base', false],
    ['a moved base', true],
  ])('a plan on %s', (_label, moved) => {
    it.each<[string, Rewrites]>([
      ['a squash:b c', { notes: [FOLDED, 'note-c'], record: ['a->0', 'b->0', 'c->1'] }],
      ['a squash!:b c', { notes: [FOLDED, 'note-c'], record: ['a->0', 'b->0', 'c->1'] }],
      ['a squash:b squash:c', { notes: [`${FOLDED}\n\nnote-c`], record: ['a->0', 'b->0', 'c->0'] }],
      [
        'a squash!:b squash!:c',
        { notes: [`${FOLDED}\n\nnote-c`], record: ['a->0', 'b->0', 'c->0'] },
      ],
      ['a squash:b fixup:c', { notes: [`${FOLDED}\n\nnote-c`], record: ['a->0', 'b->0', 'c->0'] }],
      ['a fixup:b squash:c', { notes: [`${FOLDED}\n\nnote-c`], record: ['a->0', 'b->0', 'c->0'] }],
      ['a fixup:b c', { notes: [FOLDED, 'note-c'], record: ['a->0', 'b->0', 'c->1'] }],
      [
        'reword!:a b c',
        { notes: ['note-a', 'note-b', 'note-c'], record: ['a->0', 'b->1', 'c->2'] },
      ],
      ['reword!:a squash:b c', { notes: [FOLDED, 'note-c'], record: ['a->0', 'b->0', 'c->1'] }],
      ['reword!:a fixup:b c', { notes: [FOLDED, 'note-c'], record: ['a->0', 'b->0', 'c->1'] }],
      ['a squash:b reword!:c', { notes: [FOLDED, 'note-c'], record: ['a->0', 'b->0', 'c->1'] }],
      ['a drop:b squash:c', { notes: ['note-a\n\nnote-c'], record: ['a->0', 'c->0'] }],
      ['c squash:a b', { notes: ['note-c\n\nnote-a', 'note-b'], record: ['c->0', 'a->0', 'b->1'] }],
    ])('carries every note and commit over: %s', async (plan, expected) => {
      await buildStack('abc', { moved });
      const res = await startPlan(plan);
      expect(structured(res)).toMatchObject({
        result: 'rebased',
        rewritten: expected.notes.length,
      });
      expect(await readRewrites()).toEqual(expected);
      expect(await rewritesOfGit(plan)).toEqual(expected);
    });

    it('lists a pick ahead of a reword only when git replays it', async () => {
      await buildStack('abcd', { moved });
      await startPlan('a b reword!:c d');
      const expected = {
        notes: ['note-a', 'note-b', 'note-c', 'note-d'],
        // git fast-forwards over the first picks of an unchanged base and lists none.
        record: [...(moved ? ['a->0', 'b->1'] : []), 'c->2', 'd->3'],
      };
      expect(await readRewrites()).toEqual(expected);
      expect(await rewritesOfGit('a b reword!:c d')).toEqual(expected);
    });
  });

  it('keeps separate fold groups apart, past the first one', async () => {
    await buildStack('abcdef');
    const plan = 'a squash:b reword!:c squash!:d fixup:e f';
    expect(structured(await startPlan(plan))).toMatchObject({ result: 'rebased', rewritten: 3 });
    expect(await readRewrites()).toEqual({
      notes: [FOLDED, 'note-c\n\nnote-d\n\nnote-e', 'note-f'],
      record: ['a->0', 'b->0', 'c->1', 'd->1', 'e->1', 'f->2'],
    });
  });

  describe('the notes settings keep the effect they have under git rebase -i', () => {
    it.each<[string, string[][], boolean, Array<string | null>]>([
      ['overwrite', [['notes.rewriteMode', 'overwrite']], true, ['note-b', 'note-c']],
      ['ignore', [['notes.rewriteMode', 'ignore']], true, ['note-a', 'note-c']],
      [
        'cat_sort_uniq',
        [['notes.rewriteMode', 'cat_sort_uniq']],
        true,
        ['note-a\nnote-b', 'note-c'],
      ],
      ['rebase=false', [['notes.rewrite.rebase', 'false']], true, [null, null]],
      [
        'rebase=false, base unchanged',
        [['notes.rewrite.rebase', 'false']],
        false,
        ['note-a', null],
      ],
      ['amend=false', [['notes.rewrite.amend', 'false']], true, [FOLDED, 'note-c']],
      [
        'amend=false, base unchanged',
        [['notes.rewrite.amend', 'false']],
        false,
        [FOLDED, 'note-c'],
      ],
      ['a globbed ref', [['notes.rewriteRef', 'refs/notes/*']], true, [FOLDED, 'note-c']],
    ])('%s', async (_label, settings, moved, notes) => {
      await buildStack('abc', { moved });
      for (const [key = '', value = ''] of settings) repo.git(['config', key, value]);
      await startPlan('a squash:b c');
      const record = ['a->0', 'b->0', 'c->1'];
      expect(await readRewrites()).toEqual({ notes, record });
      expect(await rewritesOfGit('a squash:b c')).toEqual({ notes, record });
    });

    it('two rewrite refs', async () => {
      await buildStack('ab');
      for (const letter of 'ab') {
        repo.git(['notes', '--ref=review', 'add', '-m', `ok-${letter}`, commits[letter] as string]);
      }
      repo.git(['config', '--add', 'notes.rewriteRef', 'refs/notes/review']);
      await startPlan('a squash:b');
      expect((await readRewrites()).notes).toEqual([FOLDED]);
      expect(repo.git(['notes', '--ref=review', 'show', 'HEAD']).trimEnd()).toBe('ok-a\n\nok-b');
    });

    it('leaves notes alone when no rewrite ref is set, and still tells the hook', async () => {
      await buildStack('ab');
      repo.git(['config', '--unset-all', 'notes.rewriteRef']);
      await startPlan('a squash:b');
      expect(await readRewrites()).toEqual({ notes: [null], record: ['a->0', 'b->0'] });
    });
  });

  describe('across a stop inside the plan', () => {
    /** Makes `prepare-commit-msg` fail once, on a commit with nothing staged beyond the one it replaces. */
    const refuseNextAmend = async (): Promise<void> => {
      await fs.writeFile(gitPath('refuse'), '');
      await hook(
        'prepare-commit-msg',
        `[ -e '${gitPath('refuse')}' ] && git diff --cached --quiet || exit 0\nrm '${gitPath('refuse')}'\nexit 1`,
      );
    };

    const subjects = (): string[] =>
      repo.git(['log', '--reverse', '--format=%s', 'onto..']).trim().split('\n');

    it.each<[string, string, 'continue' | 'skip', Rewrites]>([
      [
        'b',
        'a squash:b c',
        'continue',
        { notes: [FOLDED, 'note-c'], record: ['a->0', 'b->0', 'c->1'] },
      ],
      [
        'b',
        'a squash!:b c',
        'continue',
        { notes: [FOLDED, 'note-c'], record: ['a->0', 'b->0', 'c->1'] },
      ],
      [
        'b',
        'a squash!:b squash!:c',
        'continue',
        { notes: [`${FOLDED}\n\nnote-c`], record: ['a->0', 'b->0', 'c->0'] },
      ],
      [
        'b',
        'a reword!:b c',
        'continue',
        { notes: ['note-a', 'note-b', 'note-c'], record: ['a->0', 'b->1', 'c->2'] },
      ],
      [
        'c',
        'a squash:b fixup:c',
        'continue',
        { notes: [`${FOLDED}\n\nnote-c`], record: ['a->0', 'b->0', 'c->0'] },
      ],
      // git maps a skipped commit to the one before it, and its note goes there too.
      [
        'b',
        'a squash:b c',
        'skip',
        { notes: [FOLDED, 'note-c'], record: ['a->0', 'b->0', 'c->1'] },
      ],
      [
        'b',
        'a squash!:b squash!:c',
        'skip',
        { notes: [`${FOLDED}\n\nnote-c`], record: ['a->0', 'b->0', 'c->0'] },
      ],
      [
        'b',
        'a reword!:b c',
        'skip',
        { notes: [FOLDED, 'note-c'], record: ['a->0', 'b->0', 'c->1'] },
      ],
      [
        'c',
        'a squash:b fixup:c',
        'skip',
        { notes: [`${FOLDED}\n\nnote-c`], record: ['a->0', 'b->0', 'c->0'] },
      ],
    ])('stops at %s in %s, then %s', async (conflicting, plan, mode, expected) => {
      await buildStack('abc', { conflicting });
      expect(structured(await startPlan(plan))).toMatchObject({ result: 'conflicts' });
      if (mode === 'continue') await resolve();
      const res = await rebase({ mode });
      expect(structured(res)).toMatchObject({
        result: mode === 'continue' ? 'continued' : 'skipped',
      });
      expect(await readRewrites()).toEqual(expected);
      expect(await rewritesOfGit(plan, [`--${mode}`])).toEqual(expected);
    });

    it('follows a squash the caller concluded with an amend of its own', async () => {
      await buildStack('abc', { conflicting: 'b' });
      await startPlan('a squash:b c');
      await resolve();
      repo.git(['commit', '-q', '--amend', '-m', 'by hand']);
      expect(structured(await rebase({ mode: 'continue' }))).toMatchObject({ result: 'continued' });
      expect(await readRewrites()).toEqual({
        notes: [FOLDED, 'note-c'],
        record: ['a->0', 'b->0', 'c->1'],
      });
      expect(repo.git(['log', '-1', '--format=%s', 'HEAD~1']).trim()).toBe('by hand');
    });

    it('follows a planned amend a hook refused, once the hook lets it through', async () => {
      await buildStack('abc');
      await refuseNextAmend();
      const stopped = await startPlan('a squash:b c');
      expect(structured(stopped).error).toMatchObject({ data: { reason: 'hook_rejected' } });
      expect(structured(await rebase({ mode: 'continue' }))).toMatchObject({ result: 'continued' });
      expect(await readRewrites()).toEqual({
        notes: [FOLDED, 'note-c'],
        record: ['a->0', 'b->0', 'c->1'],
      });
    });

    it.each([true, false])(
      'still rewords a commit whose amend a hook refused (moved: %s)',
      async (moved) => {
        await buildStack('abc', { moved });
        await refuseNextAmend();
        const stopped = await startPlan('a reword!:b c');
        expect(structured(stopped).error).toMatchObject({ data: { reason: 'hook_rejected' } });
        expect(structured(await rebase({ mode: 'continue' }))).toMatchObject({
          result: 'continued',
        });
        expect(subjects()).toEqual(['a', '#1 planned b', 'c']);
        expect(await readRewrites()).toEqual({
          notes: ['note-a', 'note-b', 'note-c'],
          record: [...(moved ? ['a->0'] : []), 'b->1', 'c->2'],
        });
      },
    );

    it('leaves a reword a hook refused undone when it is skipped', async () => {
      await buildStack('abc');
      await refuseNextAmend();
      const stopped = await startPlan('a reword!:b c');
      expect(structured(stopped).error).toMatchObject({ data: { reason: 'hook_rejected' } });
      expect(structured(await rebase({ mode: 'skip' }))).toMatchObject({ result: 'skipped' });
      expect(subjects()).toEqual(['a', 'b', 'c']);
    });

    it('keeps the message a caller gave a commit whose planned reword was refused', async () => {
      await buildStack('abc');
      await refuseNextAmend();
      await startPlan('a reword!:b c');
      repo.git(['commit', '-q', '--amend', '-m', 'by hand']);
      expect(structured(await rebase({ mode: 'continue' }))).toMatchObject({ result: 'continued' });
      expect(repo.git(['log', '-1', '--format=%s', 'HEAD~1']).trim()).toBe('by hand');
      expect((await readRewrites()).record).toEqual(['a->0', 'b->1', 'c->2']);
    });
  });

  it('finishes a plan cut off in an amend, right after HEAD moved', async () => {
    await buildStack('abc');
    // The third commit made is the amend of the squash. Its hook hangs until the call is cancelled.
    const count = gitPath('hook-count');
    const hanging = gitPath('hanging');
    await hook(
      'post-commit',
      `echo x >> '${count}'\n[ $(wc -l < '${count}') -ne 3 ] || { echo > '${hanging}'; exec sleep 60; }`,
    );
    const controller = new AbortController();
    const start = rebaseOperation(
      toResolvedRepo(repo),
      {
        mode: 'start',
        upstream: 'start',
        onto: 'onto',
        plan: parsePlan('a squash!:b reword!:c'),
      },
      createMockContext({ signal: controller.signal }),
    ).then(
      () => 'finished',
      (error: Error) => error.message,
    );
    // The test's own limit is the only one: how long the hook takes to be reached says nothing.
    const reached = vi.waitFor(() => fs.access(hanging), { timeout: 60_000 }).then(() => 'reached');
    expect(await Promise.race([start, reached])).toBe('reached');
    controller.abort();
    expect(await start).toContain('cancelled');
    await fs.rm(gitPath('hooks', 'post-commit'));

    expect(structured(await rebase({ mode: 'continue' }))).toMatchObject({ result: 'continued' });
    expect(repo.git(['log', '--reverse', '--format=%s', 'onto..']).trim().split('\n')).toEqual([
      '#1 planned b',
      '#1 planned c',
    ]);
    expect(await readRewrites()).toEqual({
      notes: [FOLDED, 'note-c'],
      record: ['a->0', 'b->0', 'c->1'],
    });
  });

  it('works when the paths of the repository hold a space and a quote', async () => {
    const outer = repo;
    repo = await createTempGitRepo({
      parentDir: outer.dir,
      prefix: "it's a repo ",
      initialCommit: false,
    });
    await buildStack('ab');
    expect(structured(await startPlan('a squash:b'))).toMatchObject({ result: 'rebased' });
    expect(await readRewrites()).toEqual({ notes: [FOLDED], record: ['a->0', 'b->0'] });
    await outer.cleanup();
  });

  describe('characterization: rebases git records itself', () => {
    it('a plain rebase continued by the server', async () => {
      await buildStack('abc', { conflicting: 'b' });
      expect(structured(await rebase({ upstream: 'start', onto: 'onto' }))).toMatchObject({
        result: 'conflicts',
      });
      await resolve();
      await rebase({ mode: 'continue' });
      const expected = {
        notes: ['note-a', 'note-b', 'note-c'],
        record: ['a->0', 'b->1', 'c->2'],
      };
      expect(await readRewrites()).toEqual(expected);
      expect(await rewritesOfGit('a b c', ['--continue'])).toEqual(expected);
    });

    it('an autosquash', async () => {
      await buildStack('a');
      for (const [letter, subject] of [
        ['b', 'squash! a'],
        ['c', 'fixup! a'],
      ] as const) {
        commits[letter] = await repo.commitFile(letter, `${letter}\n`, subject);
        repo.git(['notes', 'add', '-m', `note-${letter}`, commits[letter]]);
      }
      await rebase({ upstream: 'start', onto: 'onto', autosquash: true });
      expect(await readRewrites()).toEqual({
        notes: [`${FOLDED}\n\nnote-c`],
        record: ['a->0', 'b->0', 'c->0'],
      });
    });
  });
});
