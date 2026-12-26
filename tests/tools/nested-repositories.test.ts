/**
 * @fileoverview Real-git contract tests for nested repositories in the working
 * tree: every tool that captures before it rewrites files refuses with
 * `nested_repository` before changing anything, and registered submodules,
 * paths the target records as a submodule, and nested repositories the
 * operation leaves alone still pass.
 * @module tests/tools/nested-repositories.test
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { gitCherryPickTool } from '@/mcp-server/tools/definitions/git-cherry-pick.tool.js';
import { gitMergeTool } from '@/mcp-server/tools/definitions/git-merge.tool.js';
import { gitPullTool } from '@/mcp-server/tools/definitions/git-pull.tool.js';
import { gitRebaseTool } from '@/mcp-server/tools/definitions/git-rebase.tool.js';
import { gitResetTool } from '@/mcp-server/tools/definitions/git-reset.tool.js';
import { gitRestoreTool } from '@/mcp-server/tools/definitions/git-restore.tool.js';
import { gitRevertTool } from '@/mcp-server/tools/definitions/git-revert.tool.js';
import { gitStashTool } from '@/mcp-server/tools/definitions/git-stash.tool.js';
import { gitSwitchTool } from '@/mcp-server/tools/definitions/git-switch.tool.js';
import { gitWorktreeTool } from '@/mcp-server/tools/definitions/git-worktree.tool.js';
import { initGitRunner } from '@/services/git/git-runner.js';
import { resetWorkingDirectory } from '@/services/git/working-directory.js';
import {
  createTempDir,
  createTempGitRepo,
  runGitSync,
  type TempGitRepo,
} from '../helpers/git-test-repo.js';
import { type ContractResult, errorOf, structuredOf, textOf } from '../helpers/tool-result.js';

const IDENTITY = ['-c', 'user.name=Nested', '-c', 'user.email=nested@example.com'];

function getRecovery(
  result: ContractResult,
): Array<{ hash: string; kind: string; paths?: string[] }> {
  const { recovery } = structuredOf<{
    recovery?: Array<{ hash: string; kind: string; paths?: string[] }>;
  }>(result);
  return recovery ?? [];
}

describe('Nested repositories (real git)', () => {
  let repo: TempGitRepo;
  const cleanups: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    await initGitRunner();
  });

  beforeEach(async () => {
    vi.stubEnv('GIT_SIGN_COMMITS', 'false');
    resetServerConfig();
    resetWorkingDirectory();
    repo = await createTempGitRepo();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetServerConfig();
    resetWorkingDirectory();
    await repo.cleanup();
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  /** Creates a repository at `relPath` inside `root`, holding a committed `x` unless `commit` is false. */
  async function nest(relPath: string, options: { commit?: boolean; root?: string } = {}) {
    const dir = path.join(options.root ?? repo.dir, relPath);
    await fs.mkdir(dir, { recursive: true });
    runGitSync(dir, ['init', '-q', '-b', 'main']);
    await fs.writeFile(path.join(dir, 'x'), 'nested x\n');
    if (options.commit !== false) {
      runGitSync(dir, ['add', 'x']);
      runGitSync(dir, [...IDENTITY, 'commit', '-q', '--no-gpg-sign', '-m', 'nested']);
    }
    return dir;
  }

  /** Commits `files` on a new branch `name` from the current HEAD, then returns to `main`. */
  async function commitBranch(name: string, files: Record<string, string>): Promise<string> {
    repo.git(['checkout', '-q', '-b', name]);
    for (const [file, content] of Object.entries(files)) await repo.writeFile(file, content);
    repo.git(['--literal-pathspecs', 'add', '-f', '--', ...Object.keys(files)]);
    repo.git(['commit', '-q', '--no-gpg-sign', '-m', `feat: ${name}`]);
    const sha = repo.git(['rev-parse', 'HEAD']).trim();
    repo.git(['checkout', '-q', 'main']);
    return sha;
  }

  async function ignore(...patterns: string[]): Promise<void> {
    await fs.writeFile(path.join(repo.dir, '.git/info/exclude'), `${patterns.join('\n')}\n`);
  }

  /** Asserts the refusal, that no recovery ref was pinned, and that the nested repository survived. */
  async function expectRefused(
    result: ContractResult,
    nestedPaths: string[],
    root: string = repo.dir,
  ): Promise<void> {
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.Conflict,
      data: { reason: 'nested_repository', paths: nestedPaths },
    });
    expect(result.isError).toBe(true);
    for (const nested of nestedPaths) {
      expect(errorOf(result).message).toContain(nested);
      await expect(fs.lstat(path.join(root, nested, '.git'))).resolves.toBeDefined();
    }
    expect(repo.git(['for-each-ref', 'refs/git-mcp-server'])).toBe('');
  }

  describe('a directory the target replaces with a file', () => {
    it('refuses git_reset hard and git_restore from source, and succeeds once the repository moves', async () => {
      await commitBranch('t', { nested: 'a file\n' });
      const dir = await nest('nested');
      const head = repo.git(['rev-parse', 'HEAD']);

      const reset = await runToolContract(gitResetTool, {
        path: repo.dir,
        mode: 'hard',
        target: 't',
      });
      await expectRefused(reset, ['nested']);
      expect(errorOf(reset).data?.recovery).toEqual({
        hint: 'Move the nested repositories in data.paths outside this working tree, or delete them if they are not needed, then retry.',
      });
      expect(textOf(reset)).toContain('nested');
      expect(repo.git(['rev-parse', 'HEAD'])).toBe(head);

      for (const target of ['worktree', 'both'] as const) {
        const restore = await runToolContract(gitRestoreTool, {
          path: repo.dir,
          paths: ['nested'],
          source: 't',
          target,
        });
        await expectRefused(restore, ['nested']);
      }
      expect(await fs.readFile(path.join(dir, 'x'), 'utf8')).toBe('nested x\n');

      const elsewhere = await createTempDir();
      cleanups.push(elsewhere.cleanup);
      await fs.rename(dir, path.join(elsewhere.dir, 'moved'));
      const retry = await runToolContract(gitResetTool, {
        path: repo.dir,
        mode: 'hard',
        target: 't',
      });
      expect(retry.isError).not.toBe(true);
      expect(await fs.readFile(path.join(repo.dir, 'nested'), 'utf8')).toBe('a file\n');
    });

    it.each([
      ['a space and non-ASCII', 'n\u00e9sted repo'],
      ['glob characters', 'n[a-z]*?'],
      ['pathspec magic', ':(glob)n'],
    ])('names a path with %s', async (_label, name) => {
      await commitBranch('t', { [name]: 'a file\n' });
      await nest(name);
      await expectRefused(
        await runToolContract(gitResetTool, { path: repo.dir, mode: 'hard', target: 't' }),
        [name],
      );
    });

    it('finds repositories several levels down, one with no commits, and one whose .git is a file', async () => {
      await commitBranch('t', { d: 'a file\n' });
      await repo.writeFile('d/plain.txt', 'untracked\n');
      await nest('d/one/two/deep');
      await nest('d/unborn', { commit: false });
      const elsewhere = await createTempDir();
      cleanups.push(elsewhere.cleanup);
      repo.git([
        'init',
        '-q',
        `--separate-git-dir=${path.join(elsewhere.dir, 'store')}`,
        path.join(repo.dir, 'd/linked'),
      ]);
      expect((await fs.lstat(path.join(repo.dir, 'd/linked/.git'))).isFile()).toBe(true);

      await expectRefused(
        await runToolContract(gitResetTool, { path: repo.dir, mode: 'hard', target: 't' }),
        ['d/linked', 'd/one/two/deep', 'd/unborn'],
      );
    });

    it('finds a repository created over files this repository tracks', async () => {
      await repo.commitFile('over/lay/a.txt', 'a\n', 'feat: overlay');
      repo.git(['checkout', '-q', '-b', 't']);
      repo.git(['rm', '-rq', 'over']);
      await repo.commitFile('over', 'a file\n', 'feat: file');
      repo.git(['checkout', '-q', 'main']);
      repo.git(['init', '-q', path.join(repo.dir, 'over/lay')]);

      await expectRefused(await runToolContract(gitSwitchTool, { path: repo.dir, target: 't' }), [
        'over/lay',
      ]);
    });
  });

  describe('a tracked file replaced on disk by a nested repository', () => {
    beforeEach(async () => {
      await repo.commitFile('nested', 'tracked file\n', 'feat: nested as a file');
      await fs.rm(path.join(repo.dir, 'nested'));
    });

    it('refuses git_reset hard to HEAD and git_restore from the index', async () => {
      await nest('nested');
      await expectRefused(await runToolContract(gitResetTool, { path: repo.dir, mode: 'hard' }), [
        'nested',
      ]);
      await expectRefused(
        await runToolContract(gitRestoreTool, {
          path: repo.dir,
          paths: ['nested'],
          target: 'worktree',
        }),
        ['nested'],
      );
    });

    it('refuses git_stash push', async () => {
      await nest('nested');
      await expectRefused(await runToolContract(gitStashTool, { path: repo.dir, mode: 'push' }), [
        'nested',
      ]);
      expect(repo.git(['stash', 'list'])).toBe('');
    });

    it('leaves git_reset merge alone, which keeps the unstaged replacement', async () => {
      const dir = await nest('nested');
      const res = await runToolContract(gitResetTool, { path: repo.dir, mode: 'merge' });
      expect(res.isError).not.toBe(true);
      expect(await fs.readFile(path.join(dir, 'x'), 'utf8')).toBe('nested x\n');
    });

    it.each([
      ['git_reset hard', (path: string) => runToolContract(gitResetTool, { path, mode: 'hard' })],
      ['git_stash push', (path: string) => runToolContract(gitStashTool, { path, mode: 'push' })],
    ])('%s captures plain untracked files in a directory there', async (_label, operation) => {
      await repo.writeFile('nested/precious.txt', 'precious\n');
      const res = await operation(repo.dir);
      expect(res.isError).not.toBe(true);
      expect(textOf(res)).toContain('nested/precious.txt');
      expect(await fs.readFile(path.join(repo.dir, 'nested'), 'utf8')).toBe('tracked file\n');
      const [capture] = getRecovery(res);
      expect(capture?.paths).toEqual(['nested/precious.txt']);
      expect(repo.git(['show', `${capture?.hash}:nested/precious.txt`])).toBe('precious\n');
    });
  });

  describe('a file or directory the target places inside a nested repository', () => {
    it('refuses when anything stands at the path: a file, a link, a directory, or a file where a directory goes', async () => {
      await commitBranch('same', { 'nested/x': 'incoming\n' });
      await commitBranch('link', { 'nested/dangling': 'incoming\n' });
      await commitBranch('dir', { 'nested/kept': 'incoming\n' });
      await commitBranch('deep', { 'nested/x/b/c.txt': 'incoming\n' });
      const dir = await nest('nested');
      await fs.writeFile(path.join(dir, 'x'), 'uncommitted\n');
      await fs.symlink('nowhere', path.join(dir, 'dangling'));
      await fs.mkdir(path.join(dir, 'kept'));
      await fs.writeFile(path.join(dir, 'kept/file'), 'kept\n');

      for (const target of ['same', 'link', 'dir', 'deep']) {
        await expectRefused(
          await runToolContract(gitResetTool, { path: repo.dir, mode: 'hard', target }),
          ['nested'],
        );
      }
      await expectRefused(
        await runToolContract(gitRestoreTool, {
          path: repo.dir,
          paths: ['nested/x'],
          source: 'same',
          target: 'worktree',
        }),
        ['nested'],
      );
      expect(await fs.readFile(path.join(dir, 'x'), 'utf8')).toBe('uncommitted\n');
      expect(await fs.readFile(path.join(dir, 'kept/file'), 'utf8')).toBe('kept\n');
    });

    it('adds files where nothing stands, directly or in a subdirectory, and leaves the repository as it was', async () => {
      await commitBranch('added', { 'nested/new.txt': 'incoming\n', 'nested/a/b.txt': 'deep\n' });
      const dir = await nest('nested');
      await fs.writeFile(path.join(dir, 'x'), 'uncommitted\n');
      const nestedHead = runGitSync(dir, ['rev-parse', 'HEAD']);

      const res = await runToolContract(gitResetTool, {
        path: repo.dir,
        mode: 'hard',
        target: 'added',
      });
      expect(res.isError).not.toBe(true);
      expect(await fs.readFile(path.join(dir, 'new.txt'), 'utf8')).toBe('incoming\n');
      expect(await fs.readFile(path.join(dir, 'a/b.txt'), 'utf8')).toBe('deep\n');
      expect(await fs.readFile(path.join(dir, 'x'), 'utf8')).toBe('uncommitted\n');
      expect(runGitSync(dir, ['rev-parse', 'HEAD'])).toBe(nestedHead);
    });

    it('switches away from and back to a branch whose directory became a repository', async () => {
      await commitBranch('without', { 'other.txt': 'o\n' });
      await repo.commitFile('lib/a.txt', 'a\n', 'feat: lib');
      runGitSync(path.join(repo.dir, 'lib'), ['init', '-q', '-b', 'main']);

      for (const target of ['without', 'main']) {
        const res = await runToolContract(gitSwitchTool, { path: repo.dir, target });
        expect(res.isError).not.toBe(true);
      }
      expect(await fs.readFile(path.join(repo.dir, 'lib/a.txt'), 'utf8')).toBe('a\n');
      await expect(fs.stat(path.join(repo.dir, 'lib/.git/HEAD'))).resolves.toBeDefined();
    });
  });

  describe('operations that overwrite an ignored nested repository', () => {
    beforeEach(async () => {
      await ignore('nested');
    });

    const start = { mode: 'start' as const };
    const operations: Record<string, (path: string) => Promise<ContractResult>> = {
      git_switch: (path) => runToolContract(gitSwitchTool, { path, target: 't' }),
      'git_switch create': (path) =>
        runToolContract(gitSwitchTool, { path, target: 'new', create: true, startPoint: 't' }),
      'git_switch detach': (path) =>
        runToolContract(gitSwitchTool, { path, target: 't', detach: true }),
      git_merge: (path) => runToolContract(gitMergeTool, { path, ...start, ref: 't' }),
      git_rebase: (path) => runToolContract(gitRebaseTool, { path, ...start, upstream: 't' }),
      git_cherry_pick: (path) =>
        runToolContract(gitCherryPickTool, { path, ...start, commits: ['t'] }),
    };

    it.each(Object.entries(operations))('refuses %s', async (_label, operation) => {
      await commitBranch('t', { nested: 'a file\n' });
      await repo.commitFile('main.txt', 'main\n', 'feat: diverge');
      await nest('nested');
      const head = repo.git(['rev-parse', 'HEAD']);

      await expectRefused(await operation(repo.dir), ['nested']);
      expect(repo.git(['rev-parse', 'HEAD'])).toBe(head);
      expect(repo.git(['branch', '--show-current']).trim()).toBe('main');
    });

    describe('at a path only a replayed commit writes', () => {
      /** Leaves `main` with one commit adding `nested` and one removing it, behind `up`, which `origin/main` tracks. */
      async function addThenRemove(): Promise<void> {
        await commitBranch('up', { 'up.txt': 'u\n' });
        repo.git(['remote', 'add', 'origin', repo.dir]);
        repo.git(['config', 'remote.origin.fetch', '+refs/heads/up:refs/remotes/origin/up']);
        repo.git(['fetch', '-q', 'origin']);
        await repo.writeFile('nested', 'a file\n');
        repo.git(['add', '-f', 'nested']);
        repo.git(['commit', '-q', '--no-gpg-sign', '-m', 'feat: add']);
        repo.git(['rm', '-q', 'nested']);
        repo.git(['commit', '-q', '--no-gpg-sign', '-m', 'chore: remove']);
      }
      const rebases: Record<string, (path: string) => Promise<ContractResult>> = {
        git_rebase: (path) => runToolContract(gitRebaseTool, { path, ...start, upstream: 'up' }),
        'git_pull rebase': (path) =>
          runToolContract(gitPullTool, {
            path,
            remote: 'origin',
            branch: 'up',
            strategy: 'rebase',
          }),
      };

      it.each(Object.entries(rebases))('refuses %s over a nested repository', async (_l, run) => {
        await addThenRemove();
        await nest('nested');
        await expectRefused(await run(repo.dir), ['nested']);
      });

      it.each(Object.entries(rebases))('captures an ignored file before %s', async (_l, run) => {
        await addThenRemove();
        await repo.writeFile('nested', 'mine\n');
        const res = await run(repo.dir);
        expect(res.isError).not.toBe(true);
        const capture = getRecovery(res).find((entry) => entry.kind === 'files');
        expect(capture?.paths).toEqual(['nested']);
        expect(repo.git(['show', `${capture?.hash}:nested`])).toBe('mine\n');
      });
    });

    it('lets git_merge with the ours strategy through, which writes no files', async () => {
      await commitBranch('t', { nested: 'a file\n' });
      const dir = await nest('nested');
      const res = await runToolContract(gitMergeTool, {
        path: repo.dir,
        mode: 'start',
        ref: 't',
        strategy: 'ours',
      });
      expect(res.isError).not.toBe(true);
      expect(await fs.readFile(path.join(dir, 'x'), 'utf8')).toBe('nested x\n');
    });

    it('refuses git_revert of the commit that removed the file', async () => {
      await repo.writeFile('nested', 'a file\n');
      repo.git(['add', '-f', 'nested']);
      repo.git(['commit', '-q', '--no-gpg-sign', '-m', 'feat: file']);
      repo.git(['rm', '-q', 'nested']);
      repo.git(['commit', '-q', '--no-gpg-sign', '-m', 'chore: remove file']);
      await nest('nested');
      await expectRefused(
        await runToolContract(gitRevertTool, {
          path: repo.dir,
          mode: 'start',
          commits: ['HEAD'],
        }),
        ['nested'],
      );
    });

    it('refuses git_stash apply and pop, for a tracked and an untracked stashed file', async () => {
      await repo.writeFile('nested', 'staged\n');
      repo.git(['add', '-f', 'nested']);
      repo.git(['stash', 'push', '-q']);
      await nest('nested');
      for (const mode of ['apply', 'pop'] as const) {
        await expectRefused(await runToolContract(gitStashTool, { path: repo.dir, mode }), [
          'nested',
        ]);
      }
      expect(repo.git(['stash', 'list'])).not.toBe('');

      await fs.rm(path.join(repo.dir, 'nested'), { recursive: true });
      await ignore('');
      await repo.writeFile('nested', 'untracked\n');
      repo.git(['stash', 'push', '-q', '-u']);
      await nest('nested');
      await expectRefused(await runToolContract(gitStashTool, { path: repo.dir, mode: 'apply' }), [
        'nested',
      ]);
    });

    it.each(['ff-only', 'merge', 'rebase'] as const)('refuses git_pull %s', async (strategy) => {
      const remote = await createTempGitRepo();
      cleanups.push(remote.cleanup);
      repo.git(['remote', 'add', 'origin', remote.dir]);
      repo.git(['fetch', '-q', 'origin']);
      repo.git(['reset', '-q', '--hard', 'origin/main']);
      repo.git(['branch', '-q', '--set-upstream-to=origin/main']);
      await remote.commitFile('nested', 'a file\n', 'feat: file');
      if (strategy !== 'ff-only') await repo.commitFile('local.txt', 'l\n', 'feat: diverge');
      await nest('nested');
      const head = repo.git(['rev-parse', 'HEAD']);

      await expectRefused(await runToolContract(gitPullTool, { path: repo.dir, strategy }), [
        'nested',
      ]);
      expect(repo.git(['rev-parse', 'HEAD'])).toBe(head);
    });
  });

  describe('aborts and skips', () => {
    /** Leaves `kind` stopped on a conflict in c.txt, with `gone` tracked at HEAD and changed by the other side. */
    async function stopOnConflict(): Promise<void> {
      await repo.writeFile('c.txt', 'base\n');
      await repo.writeFile('gone', 'base\n');
      await repo.writeFile('still', 'base\n');
      repo.git(['add', '.']);
      repo.git(['commit', '-q', '--no-gpg-sign', '-m', 'feat: base']);
      repo.git(['checkout', '-q', '-b', 'other']);
      await repo.writeFile('c.txt', 'other\n');
      repo.git(['rm', '-q', 'gone']);
      repo.git(['commit', '-qa', '--no-gpg-sign', '-m', 'feat: other']);
      repo.git(['checkout', '-q', 'main']);
      await repo.commitFile('c.txt', 'main\n', 'feat: main');
    }

    it.each([
      ['git_merge', gitMergeTool, ['merge', 'other'], 'MERGE_HEAD'],
      ['git_cherry_pick', gitCherryPickTool, ['cherry-pick', 'other'], 'CHERRY_PICK_HEAD'],
    ] as const)('refuses %s abort, which stays in progress', async (_name, tool, start, marker) => {
      await stopOnConflict();
      expect(() => repo.git(start)).toThrow();
      await nest('gone');
      const abort = () => runToolContract(tool, { path: repo.dir, mode: 'abort' });

      await expectRefused(await abort(), ['gone']);
      await expect(fs.stat(path.join(repo.dir, '.git', marker))).resolves.toBeDefined();
      expect(repo.git(['status', '--porcelain'])).toContain('c.txt');

      await fs.rm(path.join(repo.dir, 'gone'), { recursive: true });
      expect((await abort()).isError).not.toBe(true);
      expect(await fs.readFile(path.join(repo.dir, 'gone'), 'utf8')).toBe('base\n');
    });

    it('refuses git_rebase abort and skip over a tracked file replaced by a nested repository', async () => {
      await stopOnConflict();
      expect(() => repo.git(['rebase', 'other'])).toThrow();
      await fs.rm(path.join(repo.dir, 'still'));
      await nest('still');

      for (const mode of ['abort', 'skip'] as const) {
        await expectRefused(await runToolContract(gitRebaseTool, { path: repo.dir, mode }), [
          'still',
        ]);
        await expect(fs.stat(path.join(repo.dir, '.git/rebase-merge'))).resolves.toBeDefined();
      }
    });

    it('refuses git_revert abort', async () => {
      await repo.commitFile('c.txt', 'one\n', 'feat: one');
      await repo.commitFile('gone', 'g\n', 'feat: gone');
      await repo.writeFile('c.txt', 'two\n');
      await repo.writeFile('gone', 'g2\n');
      repo.git(['commit', '-qa', '--no-gpg-sign', '-m', 'feat: two']);
      const two = repo.git(['rev-parse', 'HEAD']).trim();
      await repo.commitFile('c.txt', 'three\n', 'feat: three');
      expect(() => repo.git(['revert', '--no-edit', two])).toThrow();
      await fs.rm(path.join(repo.dir, 'gone'));
      await nest('gone');

      await expectRefused(await runToolContract(gitRevertTool, { path: repo.dir, mode: 'abort' }), [
        'gone',
      ]);
      await expect(fs.stat(path.join(repo.dir, '.git/REVERT_HEAD'))).resolves.toBeDefined();
    });
  });

  describe('git_worktree remove', () => {
    async function addLinkedWorktree(): Promise<string> {
      const base = await createTempDir();
      cleanups.push(base.cleanup);
      const linked = path.join(base.dir, 'linked');
      repo.git(['worktree', 'add', '-q', '-b', 'linked', linked]);
      return linked;
    }

    it.each([true, false])('refuses a forced removal (nested commits: %s)', async (commit) => {
      const linked = await addLinkedWorktree();
      await nest('sub dir/nested', { root: linked, commit });
      await expectRefused(
        await runToolContract(gitWorktreeTool, {
          path: repo.dir,
          mode: 'remove',
          worktreePath: linked,
          force: true,
        }),
        ['sub dir/nested'],
        linked,
      );
    });

    it('refuses with and without force when a repository was created over tracked files', async () => {
      await repo.commitFile('app/a.txt', 'a\n', 'feat: app');
      const linked = await addLinkedWorktree();
      runGitSync(linked, ['init', '-q', 'app']);
      for (const force of [true, false]) {
        await expectRefused(
          await runToolContract(gitWorktreeTool, {
            path: repo.dir,
            mode: 'remove',
            worktreePath: linked,
            force,
          }),
          ['app'],
          linked,
        );
      }
    });

    it('still removes a worktree whose nested repository is ignored', async () => {
      await ignore('nested');
      const linked = await addLinkedWorktree();
      await nest('nested', { root: linked });
      const res = await runToolContract(gitWorktreeTool, {
        path: repo.dir,
        mode: 'remove',
        worktreePath: linked,
        force: true,
      });
      expect(res.isError).not.toBe(true);
      await expect(fs.stat(linked)).rejects.toThrow();
    });
  });

  describe('nested repositories the operation does not touch', () => {
    /** Adds a submodule `sm` on the current branch. */
    async function addSubmodule(): Promise<void> {
      const source = await createTempGitRepo();
      cleanups.push(source.cleanup);
      repo.git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source.dir, 'sm']);
      repo.git(['commit', '-q', '--no-gpg-sign', '-m', 'chore: add sm']);
    }

    // Git leaves the directory of a submodule the target adds, whatever repository is in it.
    it.each([true, false])('switches to a branch adding it (commits: %s)', async (commit) => {
      repo.git(['checkout', '-q', '-b', 'with-sm']);
      await addSubmodule();
      repo.git(['checkout', '-q', 'main']);
      await fs.rm(path.join(repo.dir, 'sm'), { recursive: true, force: true });
      const dir = await nest('sm', { commit });

      const res = await runToolContract(gitSwitchTool, { path: repo.dir, target: 'with-sm' });
      expect(res.isError).not.toBe(true);
      expect(getRecovery(res)).toEqual([]);
      expect(await fs.readFile(path.join(dir, 'x'), 'utf8')).toBe('nested x\n');
    });

    it('lets a registered submodule through git_reset hard', async () => {
      await addSubmodule();
      const before = repo.git(['rev-parse', 'HEAD~1']).trim();
      await repo.writeFile('README.md', 'edited\n');
      runGitSync(path.join(repo.dir, 'sm'), [
        ...IDENTITY,
        'commit',
        '-q',
        '--allow-empty',
        '--no-gpg-sign',
        '-m',
        'moved',
      ]);
      const same = await runToolContract(gitResetTool, { path: repo.dir, mode: 'hard' });
      expect(same.isError).not.toBe(true);
      const back = await runToolContract(gitResetTool, {
        path: repo.dir,
        mode: 'hard',
        target: before,
      });
      expect(back.isError).not.toBe(true);
      await expect(fs.stat(path.join(repo.dir, 'sm/README.md'))).resolves.toBeDefined();
    });

    it('ignores nested repositories away from the incoming paths', async () => {
      await commitBranch('t', { 'dir/file.txt': 'f\n', 'nested.txt': 'n\n' });
      const beside = await nest('dir/nested');
      const sibling = await nest('nested');
      const res = await runToolContract(gitResetTool, {
        path: repo.dir,
        mode: 'hard',
        target: 't',
      });
      expect(res.isError).not.toBe(true);
      for (const dir of [beside, sibling]) {
        expect(await fs.readFile(path.join(dir, 'x'), 'utf8')).toBe('nested x\n');
      }
    });

    it('captures and updates files this repository already tracks under a directory holding .git', async () => {
      await repo.commitFile('over/a.txt', 'a\n', 'feat: a');
      await commitBranch('t', { 'over/a.txt': 'a2\n', 'over/b.txt': 'b2\n' });
      repo.git(['init', '-q', path.join(repo.dir, 'over')]);
      await repo.writeFile('over/a.txt', 'edited\n');
      await repo.writeFile('over/b.txt', 'untracked\n');

      const res = await runToolContract(gitResetTool, {
        path: repo.dir,
        mode: 'hard',
        target: 't',
      });
      expect(res.isError).not.toBe(true);
      await expect(fs.stat(path.join(repo.dir, 'over/.git'))).resolves.toBeDefined();
      const [capture] = getRecovery(res);
      expect(capture?.paths).toEqual(['over/b.txt']);
      expect(repo.git(['show', `${capture?.hash}:over/a.txt`])).toBe('edited\n');
      expect(repo.git(['show', `${capture?.hash}:over/b.txt`])).toBe('untracked\n');
    });

    it('lets a target that only deletes the path through, since git keeps the directory', async () => {
      await commitBranch('without', { 'other.txt': 'o\n' });
      await repo.commitFile('nested', 'a file\n', 'feat: file');
      await fs.rm(path.join(repo.dir, 'nested'));
      const dir = await nest('nested');
      const res = await runToolContract(gitResetTool, {
        path: repo.dir,
        mode: 'hard',
        target: 'without',
      });
      expect(res.isError).not.toBe(true);
      expect(await fs.readFile(path.join(dir, 'x'), 'utf8')).toBe('nested x\n');
    });
  });

  describe('a registered submodule in the way', () => {
    const start = { mode: 'start' as const };
    const allowFile = ['-c', 'protocol.file.allow=always'];
    const UNCOMMITTED = 'edited, staged, or untracked files';
    const OVERWRITTEN = 'files where the incoming ones go';

    /**
     * Built once and copied into `repo` per test. `source` is a repository to add as a
     * submodule; `mod` and `deep` hold one at `mod`, which in `deep` holds another at `deep`.
     */
    const templates: { deep?: TempGitRepo; mod?: TempGitRepo; source?: TempGitRepo } = {};
    const built: TempGitRepo[] = [];

    function registerSubmodule(outer: TempGitRepo, source: TempGitRepo, at: string): void {
      outer.git([...allowFile, 'submodule', 'add', '-q', source.dir, at]);
      outer.git(['add', '-A']);
      outer.git(['commit', '-q', '--no-gpg-sign', '-m', `chore: add ${at}`]);
    }

    async function createSource(): Promise<TempGitRepo> {
      const source = await createTempGitRepo();
      built.push(source);
      await source.writeFile('.gitignore', 'ig\n');
      await source.writeFile('i', 'tracked\n');
      source.git(['add', '-A']);
      source.git(['commit', '-q', '--no-gpg-sign', '-m', 'feat: i']);
      return source;
    }

    async function createTemplate(source: TempGitRepo): Promise<TempGitRepo> {
      const outer = await createTempGitRepo();
      built.push(outer);
      registerSubmodule(outer, source, 'mod');
      outer.git([...allowFile, 'submodule', 'update', '-q', '--init', '--recursive']);
      commitTree('t', 'main~1', 'mod', undefined, outer);
      commitTree('rep', 'main', 'mod', 'mod', outer);
      return outer;
    }

    beforeAll(async () => {
      templates.source = await createSource();
      templates.mod = await createTemplate(templates.source);
      const holder = await createSource();
      registerSubmodule(holder, templates.source, 'deep');
      templates.deep = await createTemplate(holder);
    });
    afterAll(async () => {
      for (const template of built) await template.cleanup();
    });

    /**
     * Makes `repo` a copy of a template: `mod` on `main`, holding a tracked `i` and ignoring
     * `ig`, with a file in its place on `t`, from before it, and on `rep`, on top of `main`.
     */
    async function useSubmodule(template: 'deep' | 'mod' = 'mod'): Promise<string> {
      await fs.rm(repo.dir, { recursive: true });
      await fs.cp(templates[template]?.dir ?? '', repo.dir, { recursive: true });
      return path.join(repo.dir, 'mod');
    }

    /** Commits as branch `name`, on top of `parent`, a tree without `removed` and with a file at `file`. */
    function commitTree(
      name: string,
      parent: string,
      file: string,
      removed?: string,
      { dir, git } = repo,
    ): void {
      const env = { GIT_INDEX_FILE: path.join(dir, '.git/side-index') };
      const blob = git(['rev-parse', 'HEAD:README.md']).trim();
      git(['read-tree', parent], env);
      if (removed !== undefined) git(['update-index', '--force-remove', removed], env);
      git(['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`], env);
      const tree = git(['write-tree'], env).trim();
      git(['branch', '-f', name, git(['commit-tree', tree, '-p', parent, '-m', name]).trim()]);
    }

    /** Asserts that the refusal names exactly `paths`, says what `holding` is at stake, and pinned nothing. */
    function expectSubmoduleRefused(result: ContractResult, paths: string[], holding: string) {
      const error = errorOf(result);
      expect(error, textOf(result)).toMatchObject({
        code: JsonRpcErrorCode.Conflict,
        data: { reason: 'nested_repository', paths },
      });
      for (const named of paths) expect(error.message).toContain(`"${named}"`);
      expect(error.message).toContain(holding);
      expect(error.data?.recovery?.hint).toContain('leave an empty directory in its place');
      expect(textOf(result)).toContain(error.data?.recovery?.hint);
      expect(repo.git(['for-each-ref', 'refs/git-mcp-server'])).toBe('');
    }

    function expectDone(result: ContractResult): void {
      expect(result.isError, textOf(result)).not.toBe(true);
    }

    const resetHard = (target: string) =>
      runToolContract(gitResetTool, { path: repo.dir, mode: 'hard', target });

    /** Runs git on the history of `mod` in `.git/modules`, whether or not it is checked out. */
    const gitInModules = (...args: string[]) =>
      repo.git(args, { GIT_DIR: path.join(repo.dir, '.git/modules/mod'), GIT_WORK_TREE: repo.dir });

    /** Moves the submodule's git directory out of `.git/modules` to `to`. */
    async function moveGitDirectory(to: string): Promise<void> {
      const modules = path.join(repo.dir, '.git/modules/mod');
      repo.git(['config', '-f', `${modules}/config`, '--unset', 'core.worktree']);
      await fs.rename(modules, to);
    }

    const atRisk: Array<[string, string, (mod: string) => Promise<unknown>]> = [
      ['an edited file', UNCOMMITTED, (mod) => fs.writeFile(path.join(mod, 'i'), 'mine\n')],
      [
        'a staged file',
        UNCOMMITTED,
        async (mod) => {
          await fs.writeFile(path.join(mod, 'i'), 'mine\n');
          runGitSync(mod, ['add', 'i']);
        },
      ],
      ['an untracked file', UNCOMMITTED, (mod) => fs.writeFile(path.join(mod, 'new'), 'mine\n')],
      ['an ignored file', 'ignored files', (mod) => fs.writeFile(path.join(mod, 'ig'), 'mine\n')],
      [
        'an edited file its index marks skip-worktree',
        UNCOMMITTED,
        async (mod) => {
          runGitSync(mod, ['update-index', '--skip-worktree', 'i']);
          await fs.writeFile(path.join(mod, 'i'), 'mine\n');
        },
      ],
      [
        'a file that its config and the superproject both hide',
        UNCOMMITTED,
        async (mod) => {
          await fs.writeFile(path.join(mod, 'new'), 'mine\n');
          runGitSync(mod, ['config', 'status.showUntrackedFiles', 'no']);
          repo.git(['config', 'submodule.mod.ignore', 'all']);
        },
      ],
      ['an untracked repository', 'a nested repository', (mod) => nest('a/b', { root: mod })],
      [
        'its own .git directory, though clean',
        'its history',
        async (mod) => {
          await fs.rm(path.join(mod, '.git'));
          await moveGitDirectory(path.join(mod, '.git'));
        },
      ],
      [
        'the git directory its .git file names, though clean',
        'its history',
        async (mod) => {
          await moveGitDirectory(path.join(mod, 'store'));
          await fs.writeFile(path.join(mod, '.git'), 'gitdir: store\n');
        },
      ],
      [
        'files in a directory where it is not checked out',
        'files, though it is not checked out',
        async (mod) => {
          repo.git(['submodule', '--quiet', 'deinit', '-f', 'mod']);
          await fs.mkdir(path.join(mod, 'a'), { recursive: true });
          await fs.writeFile(path.join(mod, 'a/stray'), 'mine\n');
        },
      ],
    ];

    it.each(atRisk)('refuses to replace one holding %s', async (_label, holding, prepare) => {
      const mod = await useSubmodule();
      await prepare(mod);
      const head = repo.git(['rev-parse', 'HEAD']);
      const before = (await fs.readdir(mod)).sort();

      expectSubmoduleRefused(await resetHard('t'), ['mod'], holding);
      expect(repo.git(['rev-parse', 'HEAD'])).toBe(head);
      expect((await fs.readdir(mod)).sort()).toEqual(before);
    });

    const nothingToLose: Array<[string, (mod: string) => unknown]> = [
      ['a clean one', () => {}],
      [
        'one whose commits exist only in .git/modules',
        async (mod) => {
          await fs.writeFile(path.join(mod, 'i'), 'committed here\n');
          runGitSync(mod, [...IDENTITY, 'commit', '-qa', '--no-gpg-sign', '-m', 'local only']);
        },
      ],
      ['one that is not checked out', () => repo.git(['submodule', 'deinit', '-f', 'mod'])],
      ['one missing a tracked file', (mod) => fs.rm(path.join(mod, 'i'))],
      ['one whose directory is gone', (mod) => fs.rm(mod, { recursive: true })],
    ];

    it.each(nothingToLose)('replaces %s, keeping its commits', async (_label, prepare) => {
      const mod = await useSubmodule();
      await prepare(mod);
      const tip = gitInModules('rev-parse', 'HEAD').trim();

      expectDone(await resetHard('t'));
      expect(await fs.readFile(mod, 'utf8')).toBe('# Test Repo\n');
      expect(gitInModules('cat-file', '-t', tip).trim()).toBe('commit');
    });

    it('keeps the files of one the target only drops', async () => {
      const mod = await useSubmodule();
      for (const file of ['i', 'new', 'ig']) await fs.writeFile(path.join(mod, file), 'mine\n');
      expectDone(await resetHard('main~1'));
      for (const file of ['i', 'new', 'ig']) {
        expect(await fs.readFile(path.join(mod, file), 'utf8')).toBe('mine\n');
      }
    });

    it('runs no file monitor its config names while inspecting it', async () => {
      const mod = await useSubmodule();
      const ran = path.join(repo.dir, '.git/monitor-ran');
      const monitor = path.join(repo.dir, '.git/monitor.sh');
      await fs.writeFile(monitor, `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
      runGitSync(mod, ['config', 'core.fsmonitor', monitor]);
      runGitSync(mod, ['status']);
      await fs.rm(ran);
      // Keeps the superproject's own `git status` out of the submodule.
      repo.git(['config', 'submodule.mod.ignore', 'all']);

      await fs.writeFile(path.join(mod, 'new'), 'mine\n');
      expectSubmoduleRefused(await resetHard('t'), ['mod'], UNCOMMITTED);
      await expect(fs.stat(ran)).rejects.toThrow();
    });

    it('refuses a file at a directory above it, naming it beside a plain nested repository', async () => {
      if (templates.source) registerSubmodule(repo, templates.source, 'lib/mod');
      const mod = path.join(repo.dir, 'lib/mod');
      commitTree('t', 'main~1', 'lib');
      await fs.writeFile(path.join(mod, 'ig'), 'mine\n');
      await nest('lib/plain');
      const both = await resetHard('t');
      expectSubmoduleRefused(both, ['lib/mod', 'lib/plain'], 'ignored files');
      expect(errorOf(both).message).toContain('the nested repository "lib/plain"');
      expect(errorOf(both).data?.recovery?.hint).toContain(
        'Move the nested repository "lib/plain"',
      );
      expect(await fs.readFile(path.join(mod, 'ig'), 'utf8')).toBe('mine\n');
    });

    it.each([
      ['new', UNCOMMITTED],
      ['ig', 'ignored files'],
    ])('refuses over %s in a submodule of the submodule', async (file, holding) => {
      const mod = await useSubmodule('deep');
      await fs.writeFile(path.join(mod, 'deep', file), 'mine\n');
      expectSubmoduleRefused(await resetHard('t'), ['mod/deep'], holding);
      await fs.rm(path.join(mod, 'deep', file));
      expectDone(await resetHard('t'));
    });

    describe('a file the target places inside it', () => {
      it.each([
        ['an edited file', 'mod/i', 'i'],
        ['an untracked file', 'mod/new', 'new'],
        ['an ignored file', 'mod/ig', 'ig'],
        ['a file where a directory goes', 'mod/new/x', 'new'],
        ['a directory where a file goes', 'mod/dir', 'dir/a/kept'],
      ])('refuses over %s', async (_label, incoming, standing) => {
        const mod = await useSubmodule();
        commitTree('t', 'main~1', incoming);
        await fs.mkdir(path.dirname(path.join(mod, standing)), { recursive: true });
        await fs.writeFile(path.join(mod, standing), 'mine\n');

        const res = await resetHard('t');
        expectSubmoduleRefused(res, ['mod'], OVERWRITTEN);
        expect(errorOf(res).data?.recovery?.hint).not.toContain('git_stash');
        expect(await fs.readFile(path.join(mod, standing), 'utf8')).toBe('mine\n');
      });

      it('overwrites a clean tracked file and leaves the files beside it', async () => {
        const mod = await useSubmodule();
        commitTree('t', 'main~1', 'mod/i');
        for (const file of ['new', 'ig']) await fs.writeFile(path.join(mod, file), 'mine\n');
        expectDone(await resetHard('t'));
        expect(await fs.readFile(path.join(mod, 'i'), 'utf8')).toBe('# Test Repo\n');
        for (const file of ['new', 'ig']) {
          expect(await fs.readFile(path.join(mod, file), 'utf8')).toBe('mine\n');
        }
      });

      it.each([
        ['a file in the submodule it holds', 'mod/deep/ig', OVERWRITTEN],
        ['the submodule it holds', 'mod/deep', 'ignored files'],
      ])('refuses over %s', async (_label, incoming, holding) => {
        const mod = await useSubmodule('deep');
        commitTree('t', 'main~1', incoming);
        await fs.writeFile(path.join(mod, 'deep/ig'), 'mine\n');
        expectSubmoduleRefused(await resetHard('t'), ['mod/deep'], holding);
        expect(await fs.readFile(path.join(mod, 'deep/ig'), 'utf8')).toBe('mine\n');
      });

      it('adds a file beside an ignored one in the submodule it holds', async () => {
        const mod = await useSubmodule('deep');
        commitTree('t', 'main~1', 'mod/deep/other');
        await fs.writeFile(path.join(mod, 'deep/ig'), 'mine\n');
        expectDone(await resetHard('t'));
        expect(await fs.readFile(path.join(mod, 'deep/ig'), 'utf8')).toBe('mine\n');
      });

      it.each<[string, (mod: string) => Promise<unknown>]>([
        ['a repository inside it', (mod) => nest('plain', { root: mod })],
        [
          'its directory while it is not checked out',
          async (mod) => {
            await fs.rm(mod, { recursive: true });
            await repo.writeFile('mod/plain/x', 'nested x\n');
          },
        ],
      ])('refuses over a file in %s, and adds one beside it', async (_label, prepare) => {
        const mod = await useSubmodule();
        commitTree('taken', 'main~1', 'mod/plain/x');
        commitTree('free', 'main~1', 'mod/plain/other');
        await prepare(mod);
        expectSubmoduleRefused(await resetHard('taken'), ['mod'], OVERWRITTEN);
        expectDone(await resetHard('free'));
        expect(await fs.readFile(path.join(mod, 'plain/x'), 'utf8')).toBe('nested x\n');
      });
    });

    describe('every tool that writes the file', () => {
      /** `useSubmodule` with an ignored file in the checkout. */
      async function replaceable(): Promise<string> {
        const mod = await useSubmodule();
        await fs.writeFile(path.join(mod, 'ig'), 'mine\n');
        return mod;
      }

      const operations: Record<string, (path: string) => Promise<ContractResult>> = {
        'git_reset merge': (path) =>
          runToolContract(gitResetTool, { path, mode: 'merge', target: 't' }),
        'git_reset keep': (path) =>
          runToolContract(gitResetTool, { path, mode: 'keep', target: 't' }),
        git_switch: (path) => runToolContract(gitSwitchTool, { path, target: 't' }),
        'git_restore worktree': (path) =>
          runToolContract(gitRestoreTool, {
            path,
            paths: ['mod'],
            source: 't',
            target: 'worktree',
          }),
        'git_restore both': (path) =>
          runToolContract(gitRestoreTool, { path, paths: ['.'], source: 't', target: 'both' }),
        'git_merge fast-forward': (path) =>
          runToolContract(gitMergeTool, { path, ...start, ref: 'rep' }),
        'git_merge commit': (path) =>
          runToolContract(gitMergeTool, { path, ...start, ref: 'rep', fastForward: 'never' }),
        git_cherry_pick: (path) =>
          runToolContract(gitCherryPickTool, { path, ...start, commits: ['rep'] }),
        git_rebase: (path) => runToolContract(gitRebaseTool, { path, ...start, upstream: 'rep' }),
      };

      it.each(Object.entries(operations))('refuses %s', async (_label, operation) => {
        const mod = await replaceable();
        const head = repo.git(['rev-parse', 'HEAD']);
        expectSubmoduleRefused(await operation(repo.dir), ['mod'], 'ignored files');
        expect(await fs.readFile(path.join(mod, 'ig'), 'utf8')).toBe('mine\n');
        expect(repo.git(['rev-parse', 'HEAD'])).toBe(head);
      });

      it.each(['ff-only', 'merge', 'rebase'] as const)('refuses git_pull %s', async (strategy) => {
        const mod = await replaceable();
        repo.git(['remote', 'add', 'origin', repo.dir]);
        const pull = await runToolContract(gitPullTool, {
          path: repo.dir,
          remote: 'origin',
          branch: 'rep',
          strategy,
        });
        expectSubmoduleRefused(pull, ['mod'], 'ignored files');
        expect(await fs.readFile(path.join(mod, 'ig'), 'utf8')).toBe('mine\n');
      });

      it('refuses git_revert of the commit that put it in place of a file', async () => {
        await replaceable();
        const onFile = repo.git([
          'commit-tree',
          'main^{tree}',
          '-p',
          't',
          '-m',
          'file to submodule',
        ]);
        repo.git(['update-ref', 'refs/heads/main', onFile.trim()]);
        const revert = await runToolContract(gitRevertTool, {
          path: repo.dir,
          ...start,
          commits: ['HEAD'],
        });
        expectSubmoduleRefused(revert, ['mod'], 'ignored files');
      });

      it.each([false, true])(
        'refuses git_stash push where it is staged over a file (keepIndex: %s)',
        async (keepIndex) => {
          const mod = await useSubmodule();
          repo.git(['update-ref', 'refs/heads/main', 't']);
          await fs.writeFile(path.join(mod, 'new'), 'mine\n');
          const push = { path: repo.dir, mode: 'push' as const, keepIndex };
          expectSubmoduleRefused(await runToolContract(gitStashTool, push), ['mod'], UNCOMMITTED);
          expect(await fs.readFile(path.join(mod, 'new'), 'utf8')).toBe('mine\n');
        },
      );

      it.each([false, true])(
        'lets git_stash push through beside one with changes (keepIndex: %s)',
        async (keepIndex) => {
          const mod = await useSubmodule();
          await fs.writeFile(path.join(mod, 'i'), 'mine\n');
          await repo.writeFile('README.md', 'edited\n');
          expectDone(
            await runToolContract(gitStashTool, { path: repo.dir, mode: 'push', keepIndex }),
          );
          expect(await fs.readFile(path.join(mod, 'i'), 'utf8')).toBe('mine\n');
        },
      );

      it('refuses git_restore before the first commit, where git removes the checkout', async () => {
        const unborn = await createTempGitRepo({ initialCommit: false });
        cleanups.push(unborn.cleanup);
        const source = templates.source?.dir ?? '';
        unborn.git([...allowFile, 'submodule', 'add', '-q', source, 'mod']);
        const restore = () =>
          runToolContract(gitRestoreTool, { path: unborn.dir, paths: ['mod'], target: 'both' });

        await unborn.writeFile('mod/new', 'mine\n');
        expectSubmoduleRefused(await restore(), ['mod'], UNCOMMITTED);
        expect(await fs.readFile(path.join(unborn.dir, 'mod/new'), 'utf8')).toBe('mine\n');
        await fs.rm(path.join(unborn.dir, 'mod/new'));
        expectDone(await restore());
      });

      const conflicting: Record<string, () => Promise<ContractResult>> = {
        git_merge: () => runToolContract(gitMergeTool, { path: repo.dir, ...start, ref: 't' }),
        git_cherry_pick: () =>
          runToolContract(gitCherryPickTool, { path: repo.dir, ...start, commits: ['t'] }),
      };
      it.each(Object.entries(conflicting))(
        'lets %s through to its conflict where only one side has the submodule, since git keeps it',
        async (_label, operation) => {
          const mod = await replaceable();
          const res = await operation();
          expect(structuredOf(res), textOf(res)).toMatchObject({ result: 'conflicts' });
          expect(await fs.readFile(path.join(mod, 'ig'), 'utf8')).toBe('mine\n');
        },
      );

      describe.each([
        ['files in the directory it took over', 'mod', 'mod/ig'],
        ['a file at a directory above it', 'lib/mod', 'lib'],
      ])('where it replaced %s', (_label, at, replaced) => {
        /** `main` puts the submodule in place of `replaced`; `old` forked before and still has the file. */
        async function forkBefore(oldFile: string): Promise<string> {
          await useSubmodule();
          if (at !== 'mod' && templates.source) registerSubmodule(repo, templates.source, at);
          commitTree('t', 'main', replaced, at);
          commitTree('old', 't', oldFile);
          const tree = 'main^{tree}';
          const tip = repo.git(['commit-tree', tree, '-p', 't', '-m', 'file to submodule']);
          repo.git(['update-ref', 'refs/heads/main', tip.trim()]);
          const mod = path.join(repo.dir, at);
          await fs.writeFile(path.join(mod, 'ig'), 'mine\n');
          return mod;
        }

        const merges: Record<string, () => Promise<ContractResult>> = {
          git_merge: () => runToolContract(gitMergeTool, { path: repo.dir, ...start, ref: 'old' }),
          git_pull: () => {
            repo.git(['remote', 'add', 'origin', repo.dir]);
            const from = { remote: 'origin', branch: 'old', strategy: 'merge' as const };
            return runToolContract(gitPullTool, { path: repo.dir, ...from });
          },
        };
        it.each(Object.entries(merges))(
          'lets %s through when the other side left that alone, since git writes nothing there',
          async (_tool, operation) => {
            const mod = await forkBefore('elsewhere');
            const res = await operation();
            expect(structuredOf(res), textOf(res)).toMatchObject({ result: 'merged' });
            expect(await fs.readFile(path.join(mod, 'ig'), 'utf8')).toBe('mine\n');
          },
        );

        it('refuses a switch there all the same', async () => {
          await forkBefore('elsewhere');
          const res = await runToolContract(gitSwitchTool, { path: repo.dir, target: 'old' });
          expect(errorOf(res).data).toMatchObject({ reason: 'nested_repository', paths: [at] });
        });
      });

      it('refuses git_merge when only one of two merge bases had the file it would write', async () => {
        const mod = await replaceable();
        const join = (name: string, parents: string[]) => {
          const args = ['commit-tree', `${name}^{tree}`, ...parents.flatMap((p) => ['-p', p])];
          repo.git(['branch', '-f', name, repo.git([...args, '-m', name]).trim()]);
        };
        // `rep` has the file and `main` does not; each side then merges both.
        commitTree('side', 'main', 'elsewhere');
        repo.git(['branch', 'one', 'rep']);
        join('one', ['rep', 'side']);
        repo.git(['checkout', '-q', '-b', 'two', 'side']);
        repo.git([
          'reset',
          '-q',
          '--soft',
          repo.git(['commit-tree', 'side^{tree}', '-p', 'side', '-p', 'rep', '-m', 'two']).trim(),
        ]);
        expect(repo.git(['merge-base', '--all', 'HEAD', 'one']).trim().split('\n')).toHaveLength(2);
        const res = await runToolContract(gitMergeTool, { path: repo.dir, ...start, ref: 'one' });
        expectSubmoduleRefused(res, ['mod'], 'ignored files');
        expect(await fs.readFile(path.join(mod, 'ig'), 'utf8')).toBe('mine\n');
      });

      it('refuses one git cannot read, since what it holds is unknown', async () => {
        const mod = await useSubmodule();
        await fs.writeFile(path.join(mod, '.git'), 'gitdir: ../.git/modules/gone\n');
        // Without this, `git status` in the superproject already fails on the broken file.
        repo.git(['config', 'submodule.mod.ignore', 'all']);
        const merge = await runToolContract(gitMergeTool, { path: repo.dir, ...start, ref: 'rep' });
        expectSubmoduleRefused(merge, ['mod'], 'contents git cannot read');
        expect(await fs.readFile(path.join(mod, 'i'), 'utf8')).toBe('tracked\n');
      });
    });

    describe('the recovery it names', () => {
      it('gets through after git_stash in the submodule, which keeps the stash', async () => {
        const mod = await useSubmodule();
        await fs.writeFile(path.join(mod, 'i'), 'mine\n');
        await fs.writeFile(path.join(mod, 'new'), 'mine\n');
        expect(errorOf(await resetHard('t')).data?.recovery?.hint).toContain(
          "git_stash { mode: 'push', includeUntracked: true }",
        );

        expectDone(
          await runToolContract(gitStashTool, { path: mod, mode: 'push', includeUntracked: true }),
        );
        expectDone(await resetHard('t'));
        for (const saved of ['refs/stash:i', 'refs/stash^3:new']) {
          expect(gitInModules('show', saved)).toBe('mine\n');
        }
      });

      it.each<[string, string, string, () => Promise<ContractResult>]>([
        [
          'git_rebase',
          'mod',
          'ignored files',
          () => runToolContract(gitRebaseTool, { path: repo.dir, ...start, upstream: 'rep' }),
        ],
        [
          'git_switch',
          'mod/ig',
          OVERWRITTEN,
          () => runToolContract(gitSwitchTool, { path: repo.dir, target: 'rep' }),
        ],
      ])(
        'gets %s through to %s once the directory moves and an empty one takes its place',
        async (_label, incoming, holding, operation) => {
          const mod = await useSubmodule();
          commitTree('rep', 'main', incoming, 'mod');
          await fs.writeFile(path.join(mod, 'ig'), 'mine\n');
          const refused = await operation();
          expectSubmoduleRefused(refused, ['mod'], holding);
          expect(errorOf(refused).data?.recovery?.hint).not.toContain('git_stash');

          const elsewhere = await createTempDir();
          cleanups.push(elsewhere.cleanup);
          await fs.rename(mod, path.join(elsewhere.dir, 'moved'));
          await fs.mkdir(mod);
          expectDone(await operation());
          expect(await fs.readFile(path.join(repo.dir, incoming), 'utf8')).toBe('# Test Repo\n');
          expect(await fs.readFile(path.join(elsewhere.dir, 'moved/ig'), 'utf8')).toBe('mine\n');
        },
      );
    });
  });
});
