/**
 * @fileoverview Real-git tests that a tool's result, and the refs and files it
 * changes, follow the call's inputs and not the user's git config: untracked
 * files, root commits, rename following, ref names, text encoding, submodule
 * diffs, color, patch whitespace, merge fast-forward policy, a branch's merge options,
 * pruning, tag publishing, stacked-branch updates, submodule recursion, and ignored
 * submodule changes.
 * @module tests/tools/user-git-config.test
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { gitAddTool } from '@/mcp-server/tools/definitions/git-add.tool.js';
import { gitCommitTool } from '@/mcp-server/tools/definitions/git-commit.tool.js';
import { gitDiffTool } from '@/mcp-server/tools/definitions/git-diff.tool.js';
import { gitFetchTool } from '@/mcp-server/tools/definitions/git-fetch.tool.js';
import { gitLogTool } from '@/mcp-server/tools/definitions/git-log.tool.js';
import { gitMergeTool } from '@/mcp-server/tools/definitions/git-merge.tool.js';
import { gitPullTool } from '@/mcp-server/tools/definitions/git-pull.tool.js';
import { gitPushTool } from '@/mcp-server/tools/definitions/git-push.tool.js';
import { gitRebaseTool } from '@/mcp-server/tools/definitions/git-rebase.tool.js';
import { gitResetTool } from '@/mcp-server/tools/definitions/git-reset.tool.js';
import { gitRestoreTool } from '@/mcp-server/tools/definitions/git-restore.tool.js';
import { gitShowTool } from '@/mcp-server/tools/definitions/git-show.tool.js';
import { gitStashTool } from '@/mcp-server/tools/definitions/git-stash.tool.js';
import { gitStatusTool } from '@/mcp-server/tools/definitions/git-status.tool.js';
import { gitSwitchTool } from '@/mcp-server/tools/definitions/git-switch.tool.js';
import { gitWorktreeTool } from '@/mcp-server/tools/definitions/git-worktree.tool.js';
import { initGitRunner } from '@/services/git/git-runner.js';
import { resetWorkingDirectory } from '@/services/git/working-directory.js';
import { createTempDir, createTempGitRepo, type TempGitRepo } from '../helpers/git-test-repo.js';
import {
  type ContractResult,
  errorOf,
  successOf as output,
  textOf,
} from '../helpers/tool-result.js';

const refNames = (repo: TempGitRepo, pattern: string): string[] =>
  repo
    .git(['for-each-ref', '--format=%(refname)', pattern])
    .split('\n')
    .filter((name) => name.length > 0 && !name.endsWith('/HEAD'));

describe("tool results follow the call, not the user's git config (real git)", () => {
  let repo: TempGitRepo;
  const cleanups: Array<() => Promise<void>> = [];

  const track = async <T extends { cleanup: () => Promise<void> }>(created: Promise<T>) => {
    const value = await created;
    cleanups.push(value.cleanup);
    return value;
  };

  beforeAll(async () => {
    await initGitRunner();
  });

  beforeEach(async () => {
    vi.stubEnv('GIT_SIGN_COMMITS', 'false');
    resetServerConfig();
    resetWorkingDirectory();
    repo = await track(createTempGitRepo());
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetServerConfig();
    resetWorkingDirectory();
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  /** Adds a bare `origin` (or another remote) and pushes `main` to it. */
  const addRemote = async (name = 'origin'): Promise<TempGitRepo> => {
    const remote = await track(createTempGitRepo({ bare: true }));
    repo.git(['remote', 'add', name, remote.dir]);
    repo.git(['push', '-u', name, 'main']);
    return remote;
  };

  /** Clones `remote` into a second working repository that moves it ahead. */
  const cloneOf = async (remote: TempGitRepo): Promise<TempGitRepo> => {
    const other = await track(createTempGitRepo({ initialCommit: false }));
    other.git(['remote', 'add', 'origin', remote.dir]);
    other.git(['fetch', 'origin']);
    other.git(['reset', '--hard', 'origin/main']);
    return other;
  };

  describe('reads', () => {
    it('counts untracked files under status.showUntrackedFiles=no, and still omits them on request', async () => {
      repo.git(['config', 'status.showUntrackedFiles', 'no']);
      await repo.writeFile('new.txt', 'n\n');
      await repo.writeFile('dir/inner.txt', 'i\n');

      const status = await runToolContract(gitStatusTool, { path: repo.dir });
      expect(output(status)).toMatchObject({ isClean: false, untracked: ['dir/', 'new.txt'] });
      expect(textOf(status)).toContain('new.txt');
      expect(
        output(await runToolContract(gitStatusTool, { path: repo.dir, includeUntracked: false })),
      ).toMatchObject({ untracked: [] });
    });

    it('collapses untracked directories under status.showUntrackedFiles=all, as by default', async () => {
      repo.git(['config', 'status.showUntrackedFiles', 'all']);
      await repo.writeFile('dir/inner.txt', 'i\n');
      expect(output(await runToolContract(gitStatusTool, { path: repo.dir }))).toMatchObject({
        untracked: ['dir/'],
      });
    });

    it("reports a root commit's files in show, log, and commit under log.showRoot=false", async () => {
      repo.git(['config', 'log.showRoot', 'false']);
      const rootFile = { path: 'README.md', change: 'added', insertions: 1 };

      expect(
        output(
          await runToolContract(gitShowTool, { path: repo.dir, ref: 'HEAD', detail: 'patch' }),
        ),
      ).toMatchObject({
        files: [rootFile],
        patch: expect.stringContaining('+# Test Repo'),
      });
      expect(
        output(await runToolContract(gitLogTool, { path: repo.dir, detail: 'stat' })),
      ).toMatchObject({ commits: [{ stat: [rootFile] }] });

      const unborn = await track(createTempGitRepo({ initialCommit: false }));
      unborn.git(['config', 'log.showRoot', 'false']);
      await unborn.writeFile('first.txt', 'one\n');
      unborn.git(['add', 'first.txt']);
      expect(
        output(await runToolContract(gitCommitTool, { path: unborn.dir, message: 'feat: first' })),
      ).toMatchObject({ files: [{ path: 'first.txt', change: 'added' }] });
    });

    it.each(['off', 'combined'])(
      "shows a merge's first-parent changes under log.diffMerges=%s",
      async (value) => {
        repo.git(['switch', '-c', 'side']);
        await repo.commitFile('side.txt', 's\n', 'feat: side');
        repo.git(['switch', 'main']);
        repo.git(['merge', '--no-ff', '--no-edit', 'side']);
        repo.git(['config', 'log.diffMerges', value]);
        expect(
          output(await runToolContract(gitShowTool, { path: repo.dir, detail: 'patch' })),
        ).toMatchObject({
          files: [{ path: 'side.txt', change: 'added', insertions: 1 }],
          patch: expect.stringContaining('+s'),
        });
      },
    );

    it('reads commits under i18n.logOutputEncoding=UTF-16', async () => {
      await repo.commitFile('a.txt', 'a\n', 'feat: café');
      repo.git(['config', 'i18n.logOutputEncoding', 'UTF-16']);
      expect(output(await runToolContract(gitLogTool, { path: repo.dir }))).toMatchObject({
        commits: [{ subject: 'feat: café' }, { subject: 'chore: initial commit' }],
      });
    });

    it('follows renames only when asked under log.follow=true', async () => {
      await repo.commitFile('old.txt', 'a\nb\nc\n', 'feat: old');
      repo.git(['mv', 'old.txt', 'new.txt']);
      repo.git(['commit', '--no-gpg-sign', '-m', 'refactor: rename']);
      repo.git(['config', 'log.follow', 'true']);
      const subjects = async (follow: boolean) => {
        const log = await runToolContract(gitLogTool, {
          path: repo.dir,
          paths: ['new.txt'],
          follow,
        });
        return (output(log).commits as Array<{ subject: string }>).map((c) => c.subject);
      };

      expect(await subjects(false)).toEqual(['refactor: rename']);
      expect(await subjects(true)).toEqual(['refactor: rename', 'feat: old']);
    });

    it('names refs in git_show as git_log does under log.decorate=full', async () => {
      repo.git(['config', 'log.decorate', 'full']);
      expect(
        output(await runToolContract(gitShowTool, { path: repo.dir, ref: 'HEAD' })),
      ).toMatchObject({ commit: { refs: ['HEAD -> main'] } });
    });

    it.each(['log', 'diff'])(
      'returns a submodule change as a patch git_add stages under diff.submodule=%s',
      async (format) => {
        const oldPin = '1'.repeat(40);
        const newPin = '2'.repeat(40);
        repo.git(['update-index', '--add', '--cacheinfo', `160000,${oldPin},sm`]);
        repo.git(['commit', '--no-gpg-sign', '-m', 'chore: pin']);
        repo.git(['update-index', '--cacheinfo', `160000,${newPin},sm`]);
        repo.git(['config', 'diff.submodule', format]);

        const diff = output(
          await runToolContract(gitDiffTool, { path: repo.dir, staged: true, paths: ['sm'] }),
        );
        expect(diff.patch).toContain(`+Subproject commit ${newPin}`);
        repo.git(['reset', '-q']);
        output(await runToolContract(gitAddTool, { path: repo.dir, patch: diff.patch }));
        expect(repo.git(['ls-files', '--stage', 'sm'])).toContain(newPin);
      },
    );
  });

  describe('local writes', () => {
    it.each(['error', 'error-all', 'fix'])(
      'stages exactly the patch content under apply.whitespace=%s',
      async (mode) => {
        await repo.commitFile('f.txt', 'one\ntwo\n', 'feat: f');
        await repo.writeFile('f.txt', 'one\ntwo trailing  \n');
        const patch = repo.git(['diff', 'f.txt']);
        repo.git(['config', 'apply.whitespace', mode]);

        output(await runToolContract(gitAddTool, { path: repo.dir, patch }));
        expect(repo.git(['show', ':f.txt'])).toBe('one\ntwo trailing  \n');
      },
    );

    it('commits a non-ASCII message intact under i18n.commitEncoding=ISO-8859-1', async () => {
      await repo.writeFile('a.txt', 'a\n');
      repo.git(['add', 'a.txt']);
      repo.git(['config', 'i18n.commitEncoding', 'ISO-8859-1']);
      expect(
        output(await runToolContract(gitCommitTool, { path: repo.dir, message: 'feat: café' })),
      ).toMatchObject({ commit: { subject: 'feat: café' } });
      expect(repo.git(['log', '-1', '--encoding=utf-8', '--format=%s'])).toBe('feat: café\n');
    });

    it('refuses a plain worktree remove over untracked files under status.showUntrackedFiles=no', async () => {
      const parent = await track(createTempDir());
      const worktree = path.join(parent.dir, 'wt');
      repo.git(['worktree', 'add', '-b', 'side', worktree]);
      repo.git(['config', 'status.showUntrackedFiles', 'no']);
      await fs.writeFile(path.join(worktree, 'notes.txt'), 'keep me\n');

      const removed = await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'remove',
        worktreePath: worktree,
      });
      expect(removed.isError).toBe(true);
      expect(await fs.readFile(path.join(worktree, 'notes.txt'), 'utf8')).toBe('keep me\n');
    });

    it('leaves a stacked branch in place on rebase under rebase.updateRefs=true', async () => {
      repo.git(['switch', '-c', 'topic']);
      await repo.commitFile('t1.txt', '1\n', 'feat: t1');
      repo.git(['branch', 'stacked']);
      const stackedTip = repo.git(['rev-parse', 'stacked']);
      await repo.commitFile('t2.txt', '2\n', 'feat: t2');
      repo.git(['switch', 'main']);
      await repo.commitFile('m.txt', 'm\n', 'feat: main');
      repo.git(['switch', 'topic']);
      repo.git(['config', 'rebase.updateRefs', 'true']);

      expect(
        output(
          await runToolContract(gitRebaseTool, {
            path: repo.dir,
            mode: 'start',
            upstream: 'main',
          }),
        ),
      ).toMatchObject({ result: 'rebased' });
      expect(repo.git(['rev-parse', 'stacked'])).toBe(stackedTip);
    });
  });

  describe('git_fetch and git_pull', () => {
    /** One local-only tag plus a tracking ref whose remote branch is gone. */
    const staleRefs = async (remoteName = 'origin') => {
      const remote = await addRemote(remoteName);
      repo.git(['push', remoteName, 'main:gone']);
      repo.git(['fetch', remoteName]);
      remote.git(['branch', '-D', 'gone']);
      repo.git(['tag', 'localonly']);
      return remote;
    };

    const pruneSettings = [
      ['general', 'fetch.prune', 'fetch.pruneTags'],
      ['per-remote', 'remote.origin.prune', 'remote.origin.pruneTags'],
    ] as const;

    it.each(pruneSettings)(
      'prunes nothing it was not asked to with %s prune settings on',
      async (_, prune, pruneTags) => {
        await staleRefs();
        repo.git(['config', prune, 'true']);
        repo.git(['config', pruneTags, 'true']);

        for (const input of [{}, { all: true }, { branch: 'main' }, { tags: true }]) {
          const fetched = await runToolContract(gitFetchTool, { path: repo.dir, ...input });
          expect(output(fetched).updated, JSON.stringify(input)).toEqual([]);
        }
        output(await runToolContract(gitPullTool, { path: repo.dir }));
        expect(refNames(repo, 'refs/remotes')).toEqual([
          'refs/remotes/origin/gone',
          'refs/remotes/origin/main',
        ]);
        expect(refNames(repo, 'refs/tags')).toEqual(['refs/tags/localonly']);

        // prune: true still removes the stale tracking ref, and only that.
        const pruned = await runToolContract(gitFetchTool, { path: repo.dir, prune: true });
        expect(output(pruned).updated).toMatchObject([
          { ref: 'refs/remotes/origin/gone', change: 'deleted' },
        ]);
        expect(refNames(repo, 'refs/tags')).toEqual(['refs/tags/localonly']);
      },
    );

    it('keeps every remote unpruned on all: true, and prunes only tracking refs when asked', async () => {
      await staleRefs('origin');
      await staleRefs('backup').catch(() => undefined);
      for (const name of ['origin', 'backup']) {
        repo.git(['config', `remote.${name}.prune`, 'true']);
        repo.git(['config', `remote.${name}.pruneTags`, 'true']);
      }
      const stale = ['refs/remotes/backup/gone', 'refs/remotes/origin/gone'];

      output(await runToolContract(gitFetchTool, { path: repo.dir, all: true }));
      expect(refNames(repo, 'refs/remotes')).toEqual(expect.arrayContaining(stale));

      const pruned = await runToolContract(gitFetchTool, {
        path: repo.dir,
        all: true,
        prune: true,
      });
      expect(output(pruned).updated).toMatchObject(
        stale.map((ref) => ({ ref, change: 'deleted' })),
      );
      expect(refNames(repo, 'refs/tags')).toEqual(['refs/tags/localonly']);
    });

    it.each(['only', 'false'])('merges diverged histories under merge.ff=%s', async (ff) => {
      const other = await cloneOf(await addRemote());
      await other.commitFile('theirs.txt', 't\n', 'feat: theirs');
      other.git(['push', 'origin', 'main']);
      await repo.commitFile('ours.txt', 'o\n', 'feat: ours');
      repo.git(['config', 'merge.ff', ff]);

      expect(
        output(await runToolContract(gitPullTool, { path: repo.dir, strategy: 'merge' })),
      ).toMatchObject({ result: 'merged', files: ['theirs.txt'] });
      expect(repo.git(['rev-list', '--parents', '-1', 'HEAD']).trim().split(' ')).toHaveLength(3);
    });

    it('fast-forwards an ff-only pull under merge.ff=false', async () => {
      const other = await cloneOf(await addRemote());
      const tip = await other.commitFile('theirs.txt', 't\n', 'feat: theirs');
      other.git(['push', 'origin', 'main']);
      repo.git(['config', 'merge.ff', 'false']);
      expect(output(await runToolContract(gitPullTool, { path: repo.dir }))).toMatchObject({
        result: 'fast-forward',
        head: tip,
      });
    });
  });

  describe('git_merge and git_pull under branch.<name>.mergeOptions', () => {
    const head = (format = '%s'): string => repo.git(['log', '-1', `--format=${format}`]).trim();
    const parents = (): number => head('%p').split(' ').length;
    const porcelain = (): string => repo.git(['status', '--porcelain']);

    /** `origin/main` one commit ahead of `main`, which `isDiverged` gives a commit of its own. */
    const setup = async (options: string, isDiverged = true): Promise<void> => {
      await addRemote();
      await repo.commitFile('theirs.txt', 't\n', 'feat: theirs');
      repo.git(['push', '-q', 'origin', 'main']);
      repo.git(['reset', '-q', '--hard', 'HEAD~1']);
      if (isDiverged) await repo.commitFile('ours.txt', 'o\n', 'feat: ours');
      repo.git(['config', 'branch.main.mergeOptions', options]);
    };
    const merge = (args: Record<string, unknown> = {}) =>
      runToolContract(gitMergeTool, { path: repo.dir, ref: 'origin/main', ...args });
    const pull = (strategy: 'ff-only' | 'merge') =>
      runToolContract(gitPullTool, { path: repo.dir, strategy });

    it.each(['--squash', '--no-commit', '--no-commit --no-ff', '--squash --ff-only'])(
      'both record the merge commit under %s',
      async (options) => {
        await setup(options);
        const start = repo.git(['rev-parse', 'HEAD']).trim();
        for (const [name, run] of [
          ['git_merge', () => merge()],
          ['git_pull', () => pull('merge')],
        ] as const) {
          expect(output(await run()), name).toMatchObject({ result: 'merged', head: head('%H') });
          expect(parents(), name).toBe(2);
          expect(porcelain(), name).toBe('');
          repo.git(['reset', '-q', '--hard', start]);
        }
      },
    );

    it('both fast-forward under --squash, and git_merge still makes a merge commit when asked', async () => {
      await setup('--squash', false);
      const start = repo.git(['rev-parse', 'HEAD']).trim();
      for (const run of [() => merge(), () => pull('ff-only')]) {
        expect(output(await run())).toMatchObject({ result: 'fast-forward' });
        expect(head()).toBe('feat: theirs');
        expect(porcelain()).toBe('');
        repo.git(['reset', '-q', '--hard', start]);
      }
      expect(output(await merge({ fastForward: 'never' }))).toMatchObject({ result: 'merged' });
      expect(parents()).toBe(2);
    });

    it.each(['--commit', '--no-ff', '--commit --no-ff', '--no-commit', '--squash'])(
      'git_merge with squash: true squashes under %s',
      async (options) => {
        await setup(options);
        expect(output(await merge({ squash: true }))).toMatchObject({
          result: 'squashed',
          files: [{ path: 'theirs.txt', change: 'added' }],
        });
        expect(head()).toBe('feat: ours');
        expect(porcelain()).toBe('A  theirs.txt\n');
      },
    );

    it.each(['-s ours', '-sours', '--strategy=ours', '--strategy ours', '-s resolve -s ours'])(
      'git_merge merges by the strategy it is given under %s, and keeps the other options',
      async (options) => {
        await setup(`--strategy-option=theirs ${options} --signoff`);
        expect(output(await merge({ strategy: 'ort' }))).toMatchObject({
          result: 'merged',
          files: [{ path: 'theirs.txt', change: 'added' }],
        });
        expect(head('%B')).toContain('Signed-off-by: Test User <test@example.com>');
      },
    );

    it('both keep the other options: a strategy, a sign-off, and a log', async () => {
      await setup('--no-commit -s ours --signoff --log');
      const start = repo.git(['rev-parse', 'HEAD']).trim();
      for (const run of [() => merge(), () => pull('merge')]) {
        expect(output(await run())).toMatchObject({ result: 'merged', files: [] });
        expect(head('%B')).toContain('Signed-off-by: Test User <test@example.com>');
        expect(head('%B')).toContain('feat: theirs');
        repo.git(['reset', '-q', '--hard', start]);
      }
    });
  });

  describe('changes git sets aside under merge.autoStash and rebase.autoStash', () => {
    const stashedFile = (): string => repo.git(['show', 'refs/stash:f.txt']);
    const porcelain = (): string => repo.git(['status', '--porcelain']);

    /**
     * `theirs`, the upstream of `main`, changes the middle line of `f.txt`, and
     * with `ours` the two also add different `ours.txt` files. `isDiverged` gives
     * `main` a commit of its own. The working tree then changes `edited`: the
     * same line of `f.txt`, or `other.txt`, which nothing else touches.
     */
    const setup = async (
      history: 'conflicting' | 'diverged' | 'linear',
      edited: 'f.txt' | 'other.txt' = 'f.txt',
    ): Promise<void> => {
      await repo.writeFile('other.txt', 'other\n');
      repo.git(['add', 'other.txt']);
      await repo.commitFile('f.txt', '1\n2\n3\n', 'feat: base');
      repo.git(['switch', '-q', '-c', 'theirs']);
      if (history === 'conflicting') {
        await repo.writeFile('ours.txt', 'theirs\n');
        repo.git(['add', 'ours.txt']);
      }
      await repo.commitFile('f.txt', '1\ntheirs\n3\n', 'feat: theirs');
      repo.git(['switch', '-q', 'main']);
      if (history !== 'linear') await repo.commitFile('ours.txt', 'o\n', 'feat: ours');
      await fs.appendFile(
        path.join(repo.dir, '.git', 'config'),
        [
          '[merge]\n\tautoStash = true',
          '[rebase]\n\tautoStash = true',
          '[remote "origin"]\n\turl = .\n\tfetch = +refs/heads/*:refs/remotes/origin/*',
          '[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/theirs\n',
        ].join('\n'),
      );
      await repo.writeFile(edited, '1\nmine\n3\n');
    };
    const merge = (args: Record<string, unknown> = {}) =>
      runToolContract(gitMergeTool, { path: repo.dir, ref: 'theirs', ...args });
    const pull = (strategy: 'ff-only' | 'merge' | 'rebase') =>
      runToolContract(gitPullTool, { path: repo.dir, strategy });

    /** Stops a merge or rebase on `ours.txt`, with the edit to `f.txt` set aside, and resolves the stop. */
    const stopAndResolve = async (command: 'merge' | 'rebase'): Promise<void> => {
      await setup('conflicting');
      expect(() => repo.git([command, 'theirs'])).toThrow();
      await repo.writeFile('ours.txt', 'resolved\n');
      repo.git(['add', 'ours.txt']);
    };

    const calls: Record<string, { result: string; run: () => Promise<ContractResult> }> = {
      'a fast-forward by git_merge': {
        result: 'fast-forward',
        run: async () => {
          await setup('linear');
          return merge();
        },
      },
      'a merge by git_merge': {
        result: 'merged',
        run: async () => {
          await setup('diverged');
          return merge();
        },
      },
      'a squash by git_merge': {
        result: 'squashed',
        run: async () => {
          await setup('linear');
          return merge({ squash: true });
        },
      },
      'a merge git_merge continues': {
        result: 'continued',
        run: async () => {
          await stopAndResolve('merge');
          return runToolContract(gitMergeTool, { path: repo.dir, mode: 'continue' });
        },
      },
      'a fast-forward by git_pull': {
        result: 'fast-forward',
        run: async () => {
          await setup('linear');
          return pull('ff-only');
        },
      },
      'a merge by git_pull': {
        result: 'merged',
        run: async () => {
          await setup('diverged');
          return pull('merge');
        },
      },
      'a rebase by git_pull': {
        result: 'rebased',
        run: async () => {
          await setup('diverged');
          return pull('rebase');
        },
      },
      'a rebase git_rebase continues': {
        result: 'continued',
        run: async () => {
          await stopAndResolve('rebase');
          return runToolContract(gitRebaseTool, { path: repo.dir, mode: 'continue' });
        },
      },
      'a rebase git_rebase skips to the end of': {
        result: 'skipped',
        run: async () => {
          await stopAndResolve('rebase');
          return runToolContract(gitRebaseTool, { path: repo.dir, mode: 'skip' });
        },
      },
    };

    it.each(Object.keys(calls))('%s says they conflict, and where they are kept', async (name) => {
      const call = calls[name] as (typeof calls)[string];
      const res = await call.run();
      expect(output(res)).toMatchObject({
        result: call.result,
        conflicts: [{ path: 'f.txt', kind: 'both-modified' }],
        notice: expect.stringMatching(/uncommitted changes.*conflict.*stash@\{0\}/),
      });
      expect(textOf(res)).toContain('stash@{0}');
      expect(textOf(res)).toMatch(/\*\*Conflicts \(1\):\*\*\n- `both-modified` `f\.txt`/);
      expect(stashedFile()).toBe('1\nmine\n3\n');

      // The steps the result names leave the changes in place and nothing in the stash.
      const { nextToolSuggestions } = output(res) as {
        nextToolSuggestions: Array<{ args: Record<string, unknown>; toolName: string }>;
      };
      const add = nextToolSuggestions.find(({ toolName }) => toolName === 'git_add');
      await repo.writeFile('f.txt', '1\nboth\n3\n');
      output(await runToolContract(gitAddTool, { path: repo.dir, ...add?.args } as never));
      output(await runToolContract(gitStashTool, { path: repo.dir, mode: 'drop' }));
      expect(porcelain()).toMatch(/^M {2}f\.txt$/m);
      expect(repo.git(['for-each-ref', 'refs/stash'])).toBe('');
    });

    it('git_commit says so when it concludes the merge', async () => {
      await stopAndResolve('merge');
      const res = await runToolContract(gitCommitTool, { path: repo.dir, message: 'Merge theirs' });
      expect(output(res)).toMatchObject({
        commit: { subject: 'Merge theirs' },
        notice: expect.stringMatching(/uncommitted changes.*conflict.*stash@\{0\}/),
      });
      expect(textOf(res)).toContain('stash@{0}');
      expect(porcelain()).toBe('UU f.txt\n');
      expect(stashedFile()).toBe('1\nmine\n3\n');
    });

    it.each<[string, () => Promise<ContractResult>, string, string]>([
      ['git_merge', () => merge(), 'merged', ' M other.txt\n'],
      ['git_pull', () => pull('merge'), 'merged', ' M other.txt\n'],
      ['git_pull', () => pull('rebase'), 'rebased', ' M other.txt\n'],
    ])('%s reports nothing about changes git put back (%#)', async (_tool, run, result, status) => {
      await setup('diverged', 'other.txt');
      const res = output(await run());
      expect(res).toMatchObject({ result });
      expect(res).not.toHaveProperty('conflicts');
      expect(res).not.toHaveProperty('notice');
      expect(porcelain()).toBe(status);
    });

    it.each<[string, () => Promise<ContractResult>, Record<string, unknown>, string]>([
      ['git_merge', () => merge(), { tool: gitMergeTool, mode: 'abort' }, ' M f.txt\n'],
      ['git_merge', () => merge(), { tool: gitMergeTool, mode: 'continue' }, 'UU f.txt\n'],
      ['git_pull', () => pull('merge'), { tool: gitMergeTool, mode: 'abort' }, ' M f.txt\n'],
      ['git_pull', () => pull('rebase'), { tool: gitRebaseTool, mode: 'abort' }, ' M f.txt\n'],
    ])(
      '%s says when they come back if it stops on conflicts (%#)',
      async (_tool, run, end, status) => {
        await setup('conflicting');
        const res = await run();
        expect(output(res)).toMatchObject({
          result: 'conflicts',
          notice: expect.stringMatching(
            /uncommitted changes aside.*puts them back when the (?:merge|rebase)/,
          ),
        });
        expect(textOf(res)).toContain('uncommitted changes aside');
        expect(await fs.readFile(path.join(repo.dir, 'f.txt'), 'utf8')).not.toContain('mine');

        await repo.writeFile('ours.txt', 'resolved\n');
        repo.git(['add', 'ours.txt']);
        const { tool, mode } = end as { mode: string; tool: typeof gitMergeTool };
        output(await runToolContract(tool, { path: repo.dir, mode } as never));
        expect(porcelain()).toBe(status);
      },
    );

    it('git_merge says a squash holds them until the commit, and git_commit puts them back', async () => {
      await setup('diverged', 'other.txt');
      const res = output(await merge({ squash: true }));
      expect(res).toMatchObject({
        result: 'squashed',
        notice: expect.stringMatching(/uncommitted changes aside.*when git_commit records/),
      });
      expect(res).not.toHaveProperty('conflicts');
      expect(porcelain()).toBe('M  f.txt\n');

      const args = { path: repo.dir, message: 'feat: squashed' };
      const committed = output(await runToolContract(gitCommitTool, args));
      expect(committed).toMatchObject({ status: { unstagedCount: 1 } });
      expect(committed).not.toHaveProperty('notice');
      expect(porcelain()).toBe(' M other.txt\n');
    });

    it.each<[string, () => Promise<ContractResult>, string]>([
      [
        'git_reset',
        () => runToolContract(gitResetTool, { path: repo.dir, mode: 'merge' }),
        'stash@{0}: autostash\n',
      ],
      [
        'git_switch',
        () => runToolContract(gitSwitchTool, { path: repo.dir, target: 'fresh', create: true }),
        'stash@{0}: autostash\n',
      ],
      [
        'git_stash push',
        () => runToolContract(gitStashTool, { path: repo.dir, mode: 'push', message: 'squash' }),
        'stash@{0}: autostash\nstash@{1}: On main: squash\n',
      ],
    ])('%s says it moved what a squash held to the stash', async (tool, run, stashes) => {
      await setup('diverged', 'other.txt');
      expect(output(await merge({ squash: true })).notice).toContain('moves them to stash@{0}');
      const res = await run();
      expect(repo.git(['stash', 'list'])).toBe(stashes);
      const pop = 'git_stash { mode: "pop", stash: "stash@{0}" }';
      expect(output(res).notice).toContain(pop);
      expect(textOf(res)).toContain('stash@{0}');
      if (tool === 'git_stash push') {
        expect(output(res)).toMatchObject({
          stash: { message: 'squash', selector: 'stash@{1}' },
        });
      }

      repo.git(['reset', '-q', '--hard']);
      const args = { path: repo.dir, mode: 'pop' as const, stash: 'stash@{0}' };
      output(await runToolContract(gitStashTool, args));
      expect(porcelain()).toBe(' M other.txt\n');
    });

    describe('while a squash holds them', () => {
      /** Squashes `theirs` with the edit to `other.txt` set aside; `next` adds `next.txt` on `base`. */
      const squash = async (base: string): Promise<void> => {
        await setup('diverged', 'other.txt');
        repo.git(['restore', 'other.txt']);
        repo.git(['switch', '-q', '-c', 'next', base]);
        await repo.commitFile('next.txt', 'next\n', 'feat: next');
        repo.git(['switch', '-q', 'main']);
        await repo.writeFile('other.txt', 'mine\n');
        output(await merge({ squash: true }));
        expect(porcelain()).toBe('M  f.txt\n');
      };
      const nextCalls: Record<string, () => Promise<ContractResult>> = {
        'git_merge a fast-forward': () => merge({ ref: 'next' }),
        'git_merge a merge': () => merge({ ref: 'next' }),
        'git_merge a squash': () => merge({ ref: 'next', squash: true }),
        'git_pull ff-only': () =>
          runToolContract(gitPullTool, { path: repo.dir, branch: 'next', strategy: 'ff-only' }),
        'git_pull merge': () =>
          runToolContract(gitPullTool, { path: repo.dir, branch: 'next', strategy: 'merge' }),
        'git_pull a rebase that only fast-forwards': () =>
          runToolContract(gitPullTool, { path: repo.dir, branch: 'next', strategy: 'rebase' }),
      };

      it.each(Object.entries(nextCalls))('%s is refused, and they stay held', async (name, run) => {
        await squash(/fast-forward|ff-only/.test(name) ? 'main' : 'main~1');
        const held = repo.git(['rev-parse', 'MERGE_AUTOSTASH']);
        const res = await run();
        const { data } = errorOf(res);
        expect(data?.reason).toBe('local_changes_conflict');
        expect(data?.recovery?.hint).toContain('git_commit');
        expect(data?.recovery?.hint).toContain("git_reset { mode: 'merge' }");
        expect(textOf(res)).toContain('git_commit');
        expect(repo.git(['rev-parse', 'MERGE_AUTOSTASH'])).toBe(held);
        expect(repo.git(['show', 'MERGE_AUTOSTASH:other.txt'])).toBe('mine\n');
        expect(porcelain()).toBe('M  f.txt\n');
      });

      it('both ways on that the refusal names keep them', async () => {
        await squash('main~1');
        expect(errorOf(await merge({ ref: 'next' })).data?.reason).toBe('local_changes_conflict');
        const args = { path: repo.dir, message: 'feat: squashed' };
        output(await runToolContract(gitCommitTool, args));
        expect(porcelain()).toBe(' M other.txt\n');
        expect(output(await merge({ ref: 'next' })).result).toBe('merged');
        expect(porcelain()).toBe(' M other.txt\n');

        repo.git(['reset', '-q', '--hard', 'main~2']);
        await repo.writeFile('other.txt', 'mine\n');
        output(await merge({ squash: true }));
        expect(errorOf(await merge({ ref: 'next' })).data?.reason).toBe('local_changes_conflict');
        output(await runToolContract(gitResetTool, { path: repo.dir, mode: 'merge' }));
        expect(output(await merge({ ref: 'next' })).result).toBe('merged');
        output(await runToolContract(gitStashTool, { path: repo.dir, mode: 'pop' }));
        expect(porcelain()).toBe(' M other.txt\n');
      });

      it('goes ahead where git sets nothing more aside', async () => {
        await squash('main');
        expect(output(await merge({ ref: 'main' })).result).toBe('up-to-date');
        repo.git(['config', 'merge.autoStash', 'false']);
        expect(output(await merge({ ref: 'next' })).result).toBe('fast-forward');
      });

      it('goes ahead over a clean working tree, and git puts them back', async () => {
        await squash('main~1');
        repo.git(['restore', '--staged', '--worktree', 'f.txt']);
        expect(output(await merge({ ref: 'next' })).result).toBe('merged');
        expect(porcelain()).toBe(' M other.txt\n');
      });
    });

    it('git_reset says it moved what a stopped merge held to the stash', async () => {
      await setup('conflicting');
      await merge();
      const reset = await runToolContract(gitResetTool, { path: repo.dir, mode: 'hard' });
      expect(output(reset).notice).toMatch(/moved them to stash@\{0\}/);
      expect(stashedFile()).toBe('1\nmine\n3\n');
    });

    it('git_merge abort says where they are when a later edit kept git from putting them back', async () => {
      await setup('conflicting', 'other.txt');
      await merge();
      await repo.writeFile('other.txt', '1\nlater\n3\n');
      const res = await runToolContract(gitMergeTool, { path: repo.dir, mode: 'abort' });
      expect(output(res)).toMatchObject({
        result: 'aborted',
        notice: expect.stringMatching(/could not put them back.*stash@\{0\}/),
      });
      expect(porcelain()).toBe(' M other.txt\n');
      expect(repo.git(['show', 'refs/stash:other.txt'])).toBe('1\nmine\n3\n');
    });

    it('takes no word for it from a hook that prints what git does', async () => {
      await setup('diverged', 'other.txt');
      repo.git(['stash', 'push', '-q', '-m', 'older work']);
      await fs.writeFile(
        path.join(repo.dir, '.git', 'hooks', 'post-merge'),
        '#!/bin/sh\necho "Your changes are safe in the stash."\n',
        { mode: 0o755 },
      );
      const res = output(await merge());
      expect(res).toMatchObject({ result: 'merged' });
      expect(res).not.toHaveProperty('notice');
    });

    it('says where they are when something else in the way kept git from putting them back', async () => {
      await setup('diverged', 'other.txt');
      await fs.writeFile(
        path.join(repo.dir, '.git', 'hooks', 'post-merge'),
        '#!/bin/sh\necho generated > other.txt\n',
        { mode: 0o755 },
      );
      const res = output(await merge());
      expect(res).toMatchObject({
        result: 'merged',
        notice: expect.stringMatching(/uncommitted changes.*could not put them back.*stash@\{0\}/),
      });
      expect(res).not.toHaveProperty('conflicts');
      expect(repo.git(['show', 'refs/stash:other.txt'])).toBe('1\nmine\n3\n');

      repo.git(['checkout', '--', 'other.txt']);
      output(await runToolContract(gitStashTool, { path: repo.dir, mode: 'pop' }));
      expect(porcelain()).toBe(' M other.txt\n');
    });

    it('a fast-forward that leaves message unused says that too', async () => {
      await setup('linear');
      expect(output(await merge({ message: 'Merge theirs' })).notice).toMatch(
        /message was not used.*stash@\{0\}/s,
      );
    });
  });

  describe("the user's hooks see the user's own settings", () => {
    /** Writes a hook that fails unless `check` holds. */
    const addHook = (name: string, check: string) =>
      fs.writeFile(path.join(repo.dir, '.git/hooks', name), `#!/bin/sh\n${check}\n`, {
        mode: 0o755,
      });
    const CLEAN_TREE = '[ -z "$(git status --porcelain | grep -v "^A ")" ]';

    it('git_commit and git_push pass a clean-tree hook that status.showUntrackedFiles=no satisfies', async () => {
      const remote = await addRemote();
      repo.git(['config', 'status.showUntrackedFiles', 'no']);
      await repo.writeFile('untracked.txt', 'u\n');
      await repo.writeFile('a.txt', 'a\n');
      repo.git(['add', 'a.txt']);
      await addHook('pre-commit', CLEAN_TREE);
      await addHook('pre-push', CLEAN_TREE);

      output(await runToolContract(gitCommitTool, { path: repo.dir, message: 'feat: a' }));
      output(await runToolContract(gitPushTool, { path: repo.dir }));
      expect(remote.git(['rev-parse', 'main'])).toBe(repo.git(['rev-parse', 'HEAD']));
    });

    it('a clean-tree hook of git_commit and git_merge passes on the diff.ignoreSubmodules it relies on', async () => {
      const sub = await track(createTempGitRepo());
      repo.git(['clone', '-q', sub.dir, 'sm']);
      repo.git(['-c', 'advice.addEmbeddedRepo=false', 'add', 'sm']);
      repo.git(['commit', '--no-gpg-sign', '-qm', 'chore: add sm']);
      repo.git(['branch', 'topic']);
      await repo.writeFile('sm/README.md', 'edited\n');
      repo.git(['config', 'diff.ignoreSubmodules', 'dirty']);
      for (const name of ['pre-commit', 'pre-merge-commit']) {
        await repo.writeFile(`.git/hooks/${name}`, '#!/bin/sh\ngit diff --quiet\n');
        await fs.chmod(path.join(repo.dir, '.git/hooks', name), 0o755);
      }
      await repo.writeFile('b.txt', 'b\n');
      output(
        await runToolContract(gitCommitTool, {
          path: repo.dir,
          message: 'feat: b',
          filesToStage: ['b.txt'],
        }),
      );
      repo.git(['switch', '-q', 'topic']);
      expect(
        output(
          await runToolContract(gitMergeTool, {
            path: repo.dir,
            ref: 'main',
            fastForward: 'never',
          }),
        ),
      ).toMatchObject({ result: 'merged' });
    });

    it('a hook of git_commit that pushes, fetches, rebases, or applies a patch does so by them', async () => {
      const settings = [
        ['push.followTags', 'true'],
        ['fetch.prune', 'true'],
        ['fetch.pruneTags', 'true'],
        ['rebase.updateRefs', 'true'],
        ['apply.whitespace', 'error'],
      ] as const;
      for (const [key, value] of settings) repo.git(['config', key, value]);
      await repo.writeFile('a.txt', 'a\n');
      repo.git(['add', 'a.txt']);
      await addHook(
        'pre-commit',
        settings.map(([key, value]) => `[ "$(git config ${key})" = ${value} ]`).join(' && '),
      );
      output(await runToolContract(gitCommitTool, { path: repo.dir, message: 'feat: a' }));
    });
  });

  it('publishes no tag with tags: none under push.followTags=true, and still follows on request', async () => {
    const remote = await addRemote();
    await repo.commitFile('a.txt', 'a\n', 'feat: a');
    repo.git(['tag', '-a', 'v1', '-m', 'one']);
    repo.git(['config', 'push.followTags', 'true']);

    expect(output(await runToolContract(gitPushTool, { path: repo.dir })).updates).toMatchObject([
      { remoteRef: 'refs/heads/main', result: 'fast-forward' },
    ]);
    expect(refNames(remote, 'refs/tags')).toEqual([]);

    output(await runToolContract(gitPushTool, { path: repo.dir, tags: 'follow' }));
    expect(refNames(remote, 'refs/tags')).toEqual(['refs/tags/v1']);
  });

  it.each(['color.ui', 'color.remote', 'color.advice'])(
    'returns remote messages and git hints without escape codes under %s=always',
    async (key) => {
      const remote = await addRemote();
      await fs.writeFile(
        path.join(remote.dir, 'hooks/pre-receive'),
        '#!/bin/sh\necho "error: policy says no" >&2\nexit 1\n',
        { mode: 0o755 },
      );
      await repo.commitFile('.gitignore', '*.log\n', 'chore: ignore');
      await repo.writeFile('a.log', 'l\n');
      repo.git(['config', key, 'always']);

      const pushed = await runToolContract(gitPushTool, { path: repo.dir });
      expect(pushed.structuredContent).toMatchObject({
        error: { data: { remoteMessages: ['error: policy says no'] } },
      });
      const added = await runToolContract(gitAddTool, { path: repo.dir, paths: ['a.log'] });
      expect(added.isError).toBe(true);
      expect(textOf(added)).toContain('hint: ');
      expect(textOf(added)).not.toContain('\u001b');
    },
  );

  describe('submodules', () => {
    /** Superproject with submodule `sm` checked out on `main`, both with bare remotes. */
    const withSubmodule = async () => {
      const subRemote = await track(createTempGitRepo({ bare: true }));
      const subSeed = await track(createTempGitRepo());
      subSeed.git(['push', subRemote.dir, 'main']);
      repo.git(['-c', 'protocol.file.allow=always', 'submodule', 'add', subRemote.dir, 'sm']);
      repo.git(['commit', '--no-gpg-sign', '-m', 'chore: add submodule']);
      const remote = await addRemote();
      const inSub = (args: readonly string[]) =>
        repo.git(['-C', 'sm', '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args]);
      return { inSub, remote, subRemote, subSeed };
    };

    /** Moves the submodule remote ahead and publishes a superproject commit pinning it. */
    const publishSubmoduleBump = async (
      { remote, subRemote, subSeed }: Awaited<ReturnType<typeof withSubmodule>>,
      message = 'chore: bump submodule',
    ): Promise<string> => {
      const subTip = await subSeed.commitFile('next.txt', `${message}\n`, 'feat: next');
      subSeed.git(['push', subRemote.dir, 'main']);
      const other = await cloneOf(remote);
      other.git(['update-index', '--cacheinfo', `160000,${subTip},sm`]);
      other.git(['commit', '--no-gpg-sign', '-m', message]);
      other.git(['push', 'origin', 'main']);
      return subTip;
    };

    const hasCommit = (inSub: (args: readonly string[]) => string, sha: string): boolean => {
      try {
        inSub(['cat-file', '-e', `${sha}^{commit}`]);
        return true;
      } catch {
        return false;
      }
    };

    it.each([
      ['git_fetch', gitFetchTool],
      ['git_pull', gitPullTool],
    ] as const)(
      '%s fetches a new submodule commit by default and under submodule.recurse=true, and not under fetch.recurseSubmodules=false',
      async (_, tool) => {
        const fixture = await withSubmodule();
        const fetchBump = async (message: string) => {
          const tip = await publishSubmoduleBump(fixture, message);
          output(await runToolContract(tool, { path: repo.dir }));
          return hasCommit(fixture.inSub, tip);
        };
        const checkedOut = fixture.inSub(['rev-parse', 'HEAD']);

        expect(await fetchBump('default')).toBe(true);
        repo.git(['config', 'submodule.recurse', 'true']);
        expect(await fetchBump('recurse')).toBe(true);
        repo.git(['config', 'fetch.recurseSubmodules', 'false']);
        expect(await fetchBump('off')).toBe(false);
        // Fetching never moves the submodule's checkout.
        expect(fixture.inSub(['rev-parse', 'HEAD'])).toBe(checkedOut);
      },
    );

    it('git_pull leaves the submodule checkout alone on every strategy under submodule.recurse=true', async () => {
      const fixture = await withSubmodule();
      repo.git(['config', 'submodule.recurse', 'true']);
      const checkedOut = fixture.inSub(['rev-parse', 'HEAD']);

      for (const strategy of ['ff-only', 'merge', 'rebase'] as const) {
        await publishSubmoduleBump(fixture, `bump for ${strategy}`);
        if (strategy !== 'ff-only') await repo.commitFile(`${strategy}.txt`, 'l\n', 'feat: local');
        output(await runToolContract(gitPullTool, { path: repo.dir, strategy }));
        expect(fixture.inSub(['rev-parse', 'HEAD']), strategy).toBe(checkedOut);
        repo.git(['push', 'origin', 'main']);
      }
    });

    it('reset, restore, and switch keep edits inside a submodule under submodule.recurse=true', async () => {
      const { inSub } = await withSubmodule();
      repo.git(['branch', 'before', 'HEAD~1']);
      inSub(['commit', '--no-gpg-sign', '--allow-empty', '-m', 'feat: sub']);
      repo.git(['commit', '--no-gpg-sign', '-am', 'chore: bump submodule']);
      repo.git(['config', 'submodule.recurse', 'true']);
      await repo.writeFile('sm/README.md', 'edited\n');
      const edited = () => fs.readFile(path.join(repo.dir, 'sm/README.md'), 'utf8');
      const subHead = inSub(['rev-parse', 'HEAD']);

      output(await runToolContract(gitResetTool, { path: repo.dir, mode: 'hard' }));
      expect(await edited(), 'reset --hard').toBe('edited\n');
      output(
        await runToolContract(gitResetTool, { path: repo.dir, mode: 'hard', target: 'HEAD~1' }),
      );
      expect(await edited(), 'reset --hard HEAD~1').toBe('edited\n');
      output(
        await runToolContract(gitRestoreTool, {
          path: repo.dir,
          paths: ['.'],
          target: 'worktree',
        }),
      );
      expect(await edited(), 'restore').toBe('edited\n');
      await runToolContract(gitSwitchTool, { path: repo.dir, target: 'before' });
      expect(await edited(), 'switch').toBe('edited\n');
      expect(inSub(['rev-parse', 'HEAD'])).toBe(subHead);
    });

    describe('diff.ignoreSubmodules', () => {
      /**
       * One submodule per kind of change, named for it, plus two whose own
       * `ignore` in `.gitmodules` outranks the setting: `muted` never shows, and
       * `loud` shows its untracked file even in a diff.
       */
      const withChangedSubmodules = async (value: string | undefined): Promise<void> => {
        const source = await track(createTempGitRepo());
        const names = ['commit', 'edited', 'loud', 'muted', 'staged', 'untracked'];
        for (const name of names) repo.git(['clone', '-q', source.dir, name]);
        await repo.writeFile(
          '.gitmodules',
          names
            .map(
              (name) =>
                `[submodule "${name}"]\n\tpath = ${name}\n\turl = ./${name}\n${name === 'muted' ? '\tignore = all\n' : name === 'loud' ? '\tignore = none\n' : ''}`,
            )
            .join(''),
        );
        repo.git(['-c', 'advice.addEmbeddedRepo=false', 'add', '-f', '.gitmodules', ...names]);
        repo.git(['commit', '--no-gpg-sign', '-qm', 'chore: add submodules']);
        const next = source.git(['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'next']).trim();
        for (const name of ['commit', 'muted', 'staged']) {
          repo.git(['-C', name, 'fetch', '-q', source.dir, next]);
          repo.git(['-C', name, 'reset', '-q', '--hard', next]);
        }
        repo.git(['update-index', '--cacheinfo', `160000,${next},staged`]);
        await repo.writeFile('edited/README.md', 'edited\n');
        for (const name of ['loud', 'untracked']) await repo.writeFile(`${name}/new.txt`, 'n\n');
        if (value !== undefined) repo.git(['config', 'diff.ignoreSubmodules', value]);
      };
      const pathsOf = (files: unknown): string[] =>
        (files as Array<{ path: string }>).map(({ path: file }) => file).sort();

      it.each([undefined, 'all', 'dirty', 'untracked', 'none'])(
        'set to %s, git_status and git_diff list what they do when it is unset',
        async (value) => {
          await withChangedSubmodules(value);
          const status = output(await runToolContract(gitStatusTool, { path: repo.dir }));
          expect(status).toMatchObject({ isClean: false, staged: [{ path: 'staged' }] });
          expect(pathsOf(status.unstaged)).toEqual(['commit', 'edited', 'loud', 'untracked']);

          const diff = await runToolContract(gitDiffTool, { path: repo.dir });
          expect(pathsOf(output(diff).files)).toEqual(['commit', 'edited', 'loud']);
          expect(textOf(diff)).toMatch(/\+Subproject commit [0-9a-f]+-dirty/);
          const staged = await runToolContract(gitDiffTool, { path: repo.dir, staged: true });
          expect(pathsOf(output(staged).files)).toEqual(['staged']);
        },
      );

      it('set to all, git_commit, git_show, and git_log report a submodule bump', async () => {
        await withChangedSubmodules('all');
        const bump = { path: 'staged', change: 'modified', insertions: 1, deletions: 1 };
        expect(
          output(await runToolContract(gitCommitTool, { path: repo.dir, message: 'chore: bump' })),
        ).toMatchObject({ files: [bump], status: { isClean: false, unstagedCount: 4 } });
        expect(
          output(await runToolContract(gitShowTool, { path: repo.dir, ref: 'HEAD' })),
        ).toMatchObject({ files: [bump] });
        expect(
          output(await runToolContract(gitLogTool, { path: repo.dir, detail: 'stat', limit: 1 })),
        ).toMatchObject({ commits: [{ stat: [bump] }] });
      });

      it.each([undefined, 'all'])(
        'set to %s, git_rebase starts and continues over changed submodules, but not over a staged one',
        async (value) => {
          await withChangedSubmodules(value);
          const staged = await runToolContract(gitRebaseTool, { path: repo.dir, upstream: 'main' });
          expect(errorOf(staged).data?.reason).toBe('local_changes_conflict');
          repo.git(['commit', '--no-gpg-sign', '-qm', 'chore: bump']);

          repo.git(['switch', '-q', '-c', 'theirs']);
          await repo.commitFile('c.txt', 'theirs\n', 'feat: theirs');
          repo.git(['switch', '-q', 'main']);
          await repo.commitFile('c.txt', 'ours\n', 'feat: ours');
          const message = 'feat: ours\n\n# A heading\n';
          repo.git([
            'commit',
            '--no-gpg-sign',
            '-q',
            '--amend',
            '--cleanup=verbatim',
            '-m',
            message,
          ]);

          const rebase = (args: Record<string, unknown>) =>
            runToolContract(gitRebaseTool, { path: repo.dir, ...args });
          expect(output(await rebase({ upstream: 'theirs' }))).toMatchObject({
            result: 'conflicts',
            conflicts: [{ path: 'c.txt' }],
          });
          await repo.writeFile('c.txt', 'both\n');
          repo.git(['add', 'c.txt']);
          expect(output(await rebase({ mode: 'continue' }))).toMatchObject({ result: 'continued' });
          expect(repo.git(['log', '-1', '--format=%B'])).toContain('# A heading');
          const after = output(await runToolContract(gitStatusTool, { path: repo.dir }));
          expect(pathsOf(after.unstaged)).toEqual(['commit', 'edited', 'loud', 'untracked']);
          expect(await fs.readFile(path.join(repo.dir, 'edited/README.md'), 'utf8')).toBe(
            'edited\n',
          );
        },
      );

      describe('over a staged submodule, the only change there is', () => {
        /** `main` and `origin/main` have diverged, and a new commit of the submodule `sm` is staged. */
        const stageSubmodule = async (value?: string): Promise<void> => {
          const { inSub } = await withSubmodule();
          await repo.commitFile('theirs.txt', 't\n', 'feat: theirs');
          repo.git(['push', '-q', 'origin', 'main']);
          repo.git(['reset', '-q', '--hard', 'HEAD~1']);
          await repo.commitFile('ours.txt', 'o\n', 'feat: ours');
          inSub(['commit', '--no-gpg-sign', '--allow-empty', '-qm', 'feat: sub']);
          repo.git(['add', 'sm']);
          if (value !== undefined) repo.git(['config', 'diff.ignoreSubmodules', value]);
        };
        const merge = (args: Record<string, unknown> = {}) =>
          runToolContract(gitMergeTool, { path: repo.dir, ref: 'origin/main', ...args });
        const pull = (strategy: 'merge' | 'rebase') =>
          runToolContract(gitPullTool, { path: repo.dir, strategy });
        const state = () => [
          repo.git(['rev-parse', 'HEAD', ':sm']),
          repo.git(['-c', 'diff.ignoreSubmodules=none', 'status', '--porcelain']),
        ];

        it.each<[string, string | undefined, () => Promise<ContractResult>]>([
          ['git_merge', undefined, () => merge()],
          ['git_merge', 'all', () => merge()],
          ['git_merge squash', undefined, () => merge({ squash: true })],
          ['git_pull merge', undefined, () => pull('merge')],
          ['git_pull merge', 'all', () => pull('merge')],
          ['git_pull rebase', undefined, () => pull('rebase')],
          ['git_pull rebase', 'all', () => pull('rebase')],
        ])('%s refuses, set to %s, and leaves it staged', async (_tool, value, run) => {
          await stageSubmodule(value);
          const before = state();
          const refused = await run();
          expect(errorOf(refused).data).toMatchObject({
            reason: 'local_changes_conflict',
            paths: ['sm'],
          });
          expect(textOf(refused)).toContain('sm');
          expect(state()).toEqual(before);
          expect(before[1]).toBe('M  sm\n');

          const message = 'chore: bump sm';
          output(await runToolContract(gitCommitTool, { path: repo.dir, message }));
          expect(output(await run()).result).toMatch(/^(?:merged|squashed|rebased)$/);
        });

        it('git_merge goes ahead once it is unstaged, as the refusal suggests', async () => {
          await stageSubmodule();
          expect(errorOf(await merge()).data?.recovery?.hint).toContain("target: 'staged'");
          const args = { path: repo.dir, paths: ['sm'], target: 'staged' as const };
          output(await runToolContract(gitRestoreTool, args));
          expect(output(await merge()).result).toBe('merged');
        });

        it('git_merge squashes set to all, and fast-forwards, with it still staged', async () => {
          await stageSubmodule('all');
          expect(output(await merge({ squash: true })).result).toBe('squashed');
          expect(state()[1]).toBe('M  sm\nA  theirs.txt\n');

          repo.git(['rm', '-q', '-f', 'theirs.txt']);
          repo.git(['reset', '-q', '--soft', 'HEAD~1']);
          repo.git(['rm', '-q', '-f', 'ours.txt']);
          expect(output(await merge()).result).toBe('fast-forward');
          expect(state()[1]).toBe('M  sm\n');
        });
      });
    });

    describe('git_push', () => {
      /** A superproject commit pinning a submodule commit the submodule remote lacks. */
      const unpushedSubmodule = async () => {
        const fixture = await withSubmodule();
        fixture.inSub(['commit', '--no-gpg-sign', '--allow-empty', '-m', 'feat: sub']);
        const subTip = fixture.inSub(['rev-parse', 'HEAD']);
        repo.git(['commit', '--no-gpg-sign', '-am', 'chore: bump submodule']);
        const subRemoteHasTip = () => fixture.subRemote.git(['rev-parse', 'main']) === subTip;
        return { ...fixture, subRemoteHasTip };
      };

      it('pushes no submodule under submodule.recurse=true', async () => {
        const { remote, subRemoteHasTip } = await unpushedSubmodule();
        repo.git(['config', 'submodule.recurse', 'true']);

        output(await runToolContract(gitPushTool, { path: repo.dir }));
        expect(remote.git(['rev-parse', 'main'])).toBe(repo.git(['rev-parse', 'HEAD']));
        expect(subRemoteHasTip()).toBe(false);
      });

      it.each([
        ['alone', []],
        ['ahead of submodule.recurse=true', ['true']],
      ] as const)('applies push.recurseSubmodules set %s', async (_, recurse) => {
        const { remote, subRemoteHasTip } = await unpushedSubmodule();
        const before = remote.git(['rev-parse', 'main']);
        repo.git(['config', 'push.recurseSubmodules', 'check']);
        for (const value of recurse) repo.git(['config', 'submodule.recurse', value]);

        const refused = await runToolContract(gitPushTool, { path: repo.dir });
        expect(refused.isError).toBe(true);
        expect(remote.git(['rev-parse', 'main'])).toBe(before);

        repo.git(['config', 'push.recurseSubmodules', 'on-demand']);
        output(await runToolContract(gitPushTool, { path: repo.dir }));
        expect(subRemoteHasTip()).toBe(true);
      });

      it.each(['check', 'on-demand'])(
        'pushes this repository alone when submodule.recurse=false follows push.recurseSubmodules=%s, as git does',
        async (setting) => {
          const { remote, subRemoteHasTip } = await unpushedSubmodule();
          repo.git(['config', 'push.recurseSubmodules', setting]);
          repo.git(['config', 'submodule.recurse', 'false']);

          output(await runToolContract(gitPushTool, { path: repo.dir }));
          expect(remote.git(['rev-parse', 'main'])).toBe(repo.git(['rev-parse', 'HEAD']));
          expect(subRemoteHasTip()).toBe(false);
        },
      );
    });
  });
});
