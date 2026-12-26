/**
 * @fileoverview Real-git tests for `listDiffPaths`, the path listing that
 * recovery capture probes before a mutation: both sides of a
 * rename are listed, so an operation that writes a renamed-away path back
 * pins the ignored file standing there first.
 * @module tests/services/path-listing.test
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initServerConfig, resetServerConfig } from '@/config/server-config.js';
import {
  GitRunner,
  getGitRunner,
  initGitRunner,
  resetGitRunner,
} from '@/services/git/git-runner.js';
import { findRepositoriesOverTrackedFiles } from '@/services/git/nested-repositories.js';
import {
  listCommitPaths,
  listDiffPaths,
  listTreePaths,
} from '@/services/git/operations/path-listing.js';
import { revertOperation } from '@/services/git/operations/sequencer/commit-replay.js';
import { captureWorkingTreeAndPaths } from '@/services/git/recovery.js';
import { createTempGitRepo, type TempGitRepo, toResolvedRepo } from '../helpers/git-test-repo.js';

const RENAMED_BODY = 'line 1\nline 2\nline 3\nline 4\n';

describe('listDiffPaths', () => {
  let repo: TempGitRepo;

  beforeEach(async () => {
    resetServerConfig();
    resetGitRunner();
    initServerConfig({});
    await initGitRunner();
    repo = await createTempGitRepo();
  });

  afterEach(async () => {
    await repo.cleanup();
    resetGitRunner();
    resetServerConfig();
  });

  it('lists both the source and the destination of a rename', async () => {
    const before = await repo.commitFile('old.txt', RENAMED_BODY, 'feat: add old');
    repo.git(['mv', 'old.txt', 'new.txt']);
    repo.git(['commit', '-m', 'refactor: rename old to new']);

    expect(
      await listDiffPaths(
        repo.dir,
        { from: before, to: 'HEAD' },
        getGitRunner(),
        createMockContext(),
      ),
    ).toEqual(['old.txt', 'new.txt']);
  });

  it('lets git_revert with mainline pin an ignored file where a reverted rename writes the old path back', async () => {
    await repo.commitFile('old.txt', RENAMED_BODY, 'feat: add old');
    repo.git(['switch', '-c', 'side']);
    repo.git(['mv', 'old.txt', 'new.txt']);
    repo.git(['commit', '-m', 'refactor: rename old to new']);
    repo.git(['switch', 'main']);
    await repo.commitFile('other.txt', 'other\n', 'feat: add other');
    repo.git(['merge', '--no-ff', 'side', '-m', 'merge: side']);
    const mergeSha = repo.git(['rev-parse', 'HEAD']).trim();
    await repo.commitFile('.gitignore', 'old.txt\n', 'chore: ignore old.txt');
    await repo.writeFile('old.txt', 'precious ignored content\n');

    const res = await revertOperation(
      toResolvedRepo(repo),
      { mode: 'start', commits: [mergeSha], mainline: 1 },
      createMockContext(),
    );

    expect(res.result).toBe('applied');
    // The revert wrote the tracked file back over the ignored one.
    expect(await fs.readFile(path.join(repo.dir, 'old.txt'), 'utf8')).toBe(RENAMED_BODY);
    expect(res.recovery).toEqual([expect.objectContaining({ kind: 'files', paths: ['old.txt'] })]);
    expect(repo.git(['show', `${res.recovery?.[0]?.hash}:old.txt`])).toBe(
      'precious ignored content\n',
    );
  });

  describe('listings larger than the output buffer', () => {
    /** 1,500 paths of about 430 bytes, three to a character in places: two listings of them pass 1 MB. */
    const LONG = `${'d'.repeat(200)}/${'é'.repeat(100)}/${'日'.repeat(8)}`;
    const manyPaths = Array.from({ length: 1500 }, (_, i) => `${LONG}/f ${i}`);
    const sorted = (paths: readonly string[]) => [...paths].sort();

    /** Commits `paths` on `main` with content `body`, without writing them to disk. */
    function importCommit(paths: readonly string[], body: string): string {
      const lines = paths.map((p) => `M 100644 inline ${p}\ndata ${body.length}\n${body}\n`);
      execFileSync('git', ['fast-import', '--quiet', '--force'], {
        cwd: repo.dir,
        input: `commit refs/heads/main\ncommitter T <t@example.com> 0 +0000\ndata 0\nfrom refs/heads/main^0\n${lines.join('')}\n`,
      });
      return repo.git(['rev-parse', 'main']).trim();
    }

    beforeEach(() => {
      initServerConfig({ GIT_MAX_BUFFER_SIZE_MB: '1' });
    });

    it('lists the paths of several commits, a file they all change once', async () => {
      const commits = ['a', 'b', 'c'].map((body) => importCommit(manyPaths, body));
      const listed = await listCommitPaths(repo.dir, commits, getGitRunner(), createMockContext());
      expect(sorted(listed)).toEqual(sorted(manyPaths));
    });

    it('lists a tree, a diff, and the files around a repository in the index', async () => {
      const before = repo.git(['rev-parse', 'main']).trim();
      const more = manyPaths.map((p) => `more/${p}`);
      importCommit([...manyPaths, ...more], 'a');
      const ctx = createMockContext();
      const all = sorted([...manyPaths, ...more]);

      const tree = await listTreePaths(repo.dir, 'main', getGitRunner(), ctx);
      expect(sorted(tree)).toEqual(sorted([...all, 'README.md']));
      const diff = { from: before, to: 'main' };
      expect(sorted(await listDiffPaths(repo.dir, diff, getGitRunner(), ctx))).toEqual(all);

      repo.git(['read-tree', 'main']);
      await fs.mkdir(path.join(repo.dir, 'more'));
      repo.git(['init', '-q', 'more']);
      expect(await findRepositoriesOverTrackedFiles(repo.dir, getGitRunner(), ctx)).toEqual([
        'more',
      ]);
    });

    it('finds a nested repository among untracked files that an incoming file replaces', async () => {
      const long = `d/${Array.from({ length: 4 }, () => 'u'.repeat(200)).join('/')}`;
      await fs.mkdir(path.join(repo.dir, long), { recursive: true });
      await Promise.all(
        Array.from({ length: 1400 }, (_, i) => fs.writeFile(path.join(repo.dir, long, `${i}`), '')),
      );
      repo.git(['init', '-q', 'd/nested']);
      const target = importCommit(['d'], 'a');
      await expect(
        captureWorkingTreeAndPaths({
          root: repo.dir,
          gitDir: path.join(repo.dir, '.git'),
          tool: 'git_switch',
          mode: 'switch',
          includeTracked: false,
          incomingPaths: ['d'],
          incomingTrees: [target],
          runner: getGitRunner(),
        }),
      ).rejects.toMatchObject({ data: { reason: 'nested_repository', paths: ['d/nested'] } });
    });
  });

  it('reads a record whole wherever a chunk ends', async () => {
    /** Hands real git output over one byte at a time. */
    class ByteRunner extends GitRunner {
      override exec(...[args, options = {}, ctx]: Parameters<GitRunner['exec']>) {
        const { onStdoutChunk } = options;
        if (onStdoutChunk === undefined) return super.exec(args, options, ctx);
        return super.exec(
          args,
          {
            ...options,
            onStdoutChunk(chunk) {
              for (let i = 0; i < chunk.length; i += 1) onStdoutChunk(chunk.subarray(i, i + 1));
              return;
            },
          },
          ctx,
        );
      }
    }
    const before = await repo.commitFile('old é.txt', RENAMED_BODY, 'feat: add old');
    repo.git(['mv', 'old é.txt', '日本 😀.txt']);
    const after = await repo.commitFile('new\nline', 'x\n', 'refactor: rename');
    const expected = ['new\nline', 'old é.txt', '日本 😀.txt'];
    const runner = new ByteRunner();
    const ctx = createMockContext();

    const diff = await listDiffPaths(repo.dir, { from: before, to: after }, runner, ctx);
    expect(diff.sort()).toEqual(expected);
    expect((await listCommitPaths(repo.dir, [after], runner, ctx)).sort()).toEqual(expected);
    expect((await listTreePaths(repo.dir, after, runner, ctx)).sort()).toEqual([
      'README.md',
      'new\nline',
      '日本 😀.txt',
    ]);
  });

  it('lists every path of a merge in which one side renamed a file', async () => {
    await repo.commitFile('old.txt', RENAMED_BODY, 'feat: add old');
    await repo.commitFile('tail', 'base\n', 'feat: tail');
    repo.git(['switch', '-q', '-c', 'side']);
    repo.git(['mv', 'old.txt', 'new.txt']);
    await repo.commitFile('tail', 'side\n', 'refactor: rename');
    repo.git(['switch', '-q', 'main']);
    await repo.commitFile('tail', 'main\n', 'feat: main');
    expect(() => repo.git(['merge', '-q', 'side'])).toThrow();
    // Both differ from both parents, so git lists them as `RM` and `MM`.
    await repo.writeFile('new.txt', `${RENAMED_BODY}merged\n`);
    const merge = await repo.commitFile('tail', 'both\n', 'x').catch(() => '');
    repo.git(['add', '-A']);
    repo.git(['commit', '-q', '--amend', '--no-edit']);
    expect(merge).not.toBe('');

    const listed = await listCommitPaths(repo.dir, ['HEAD'], getGitRunner(), createMockContext());
    expect(listed.sort()).toEqual(['new.txt', 'tail']);
  });

  it('throws what git said, and never a partial list, when a commit does not resolve', async () => {
    const missing = '1'.repeat(40);
    const ctx = createMockContext();
    const failure = /exited with code 128: fatal: (bad object|not a tree object)/;
    await expect(listCommitPaths(repo.dir, ['HEAD', missing], getGitRunner(), ctx)).rejects.toThrow(
      failure,
    );
    await expect(listTreePaths(repo.dir, missing, getGitRunner(), ctx)).rejects.toThrow(failure);
    await expect(
      listDiffPaths(repo.dir, { from: 'HEAD', to: missing }, getGitRunner(), ctx),
    ).rejects.toThrow(failure);
  });
});
