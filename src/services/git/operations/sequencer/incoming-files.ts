/**
 * @fileoverview Works out which files a cherry-pick, revert, or rebase is about
 * to write: at its start from the commits it was given, and on a continue or
 * skip from the state git keeps for the rest of it. A recovery capture looks at
 * these paths for untracked and ignored files, and for nested repositories,
 * before git gets to them.
 * @module services/git/operations/sequencer/incoming-files
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import type { GitRunner } from '../../git-runner.js';
import { readGitDirMarker } from '../../parsers/status.js';
import type { ResolvedRepo } from '../../types.js';
import { readSetAsideChanges } from '../autostash.js';
import {
  listCommitPaths,
  listDiffPaths,
  listRebasedCommits,
  SHOW_BATCH_SIZE,
} from '../path-listing.js';
import { resolveRefSha } from '../ref-resolution.js';
import type { MergeStrategy } from './merge-operation.js';
import { parseRebaseTodo, type RebaseTodo } from './rebase-todo.js';

export type ReplayKind = 'cherry-pick' | 'revert';

/** The fields of a recovery capture that say what an operation writes (see `CaptureFilesOptions`). */
export interface IncomingFiles {
  incomingPaths: readonly string[];
  incomingTrees: readonly string[];
}

/** What an operation with nothing left to apply writes. */
const NO_FILES: IncomingFiles = { incomingPaths: [], incomingTrees: [] };

const DIFF_CONCURRENCY = 8;
const PATCH_READ_CONCURRENCY = 64;

/** Maps `items` through `fn`, at most `limit` at a time, in order. */
async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += limit) {
    results.push(...(await Promise.all(items.slice(i, i + limit).map(fn))));
  }
  return results;
}

/** Reads the parents of each of `commits`, keyed by full SHA. */
export async function readParents(
  root: string,
  commits: readonly string[],
  runner: GitRunner,
  ctx: Context,
): Promise<Map<string, string[]>> {
  const parents = new Map<string, string[]>();
  for (let i = 0; i < commits.length; i += SHOW_BATCH_SIZE) {
    const res = await runner.exec(
      [
        'show',
        '-s',
        '--format=%H %P',
        '--end-of-options',
        ...commits.slice(i, i + SHOW_BATCH_SIZE),
      ],
      { cwd: root },
      ctx,
    );
    for (const line of res.stdout.split('\n')) {
      const [sha = '', ...rest] = line.trim().split(' ');
      if (sha !== '') parents.set(sha, rest);
    }
  }
  return parents;
}

/**
 * Lists what replaying `sources` (full SHAs) writes: each picked commit's
 * files, or for a revert those of the parent it goes back to (a root commit's
 * are deleted, so it has none). With `mainline`, a commit is compared with that
 * parent: `git show` prints a merge's combined diff, which leaves out paths only
 * the merged side changed. A commit without that parent is left out, since git
 * refuses to replay it. The `ours` strategy keeps every file as it is.
 */
export async function listReplayFiles(
  kind: ReplayKind,
  root: string,
  sources: readonly string[],
  { mainline, strategy }: { mainline?: number | undefined; strategy?: MergeStrategy | undefined },
  runner: GitRunner,
  ctx: Context,
): Promise<IncomingFiles> {
  const needsParents = mainline !== undefined || kind === 'revert';
  const parents = needsParents
    ? await readParents(root, sources, runner, ctx)
    : new Map<string, string[]>();
  const sides = sources.flatMap((to) => {
    const from = parents.get(to)?.[(mainline ?? 1) - 1];
    return from !== undefined ? [{ from, to }] : [];
  });
  const incomingPaths =
    mainline === undefined
      ? await listCommitPaths(root, sources, runner, ctx)
      : (
          await mapLimited(sides, DIFF_CONCURRENCY, (side) =>
            listDiffPaths(root, side, runner, ctx),
          )
        ).flat();
  if (strategy === 'ours') return { incomingPaths, incomingTrees: [] };
  return {
    incomingPaths,
    incomingTrees: kind === 'cherry-pick' ? sources : sides.map((side) => side.from),
  };
}

/** `listReplayFiles` for the commits a stopped sequence has left, with the options git saved for it. */
export async function listRemainingReplayFiles(
  kind: ReplayKind,
  repo: ResolvedRepo,
  remaining: readonly string[],
  runner: GitRunner,
  ctx: Context,
): Promise<IncomingFiles> {
  if (remaining.length === 0) return NO_FILES;
  const options = (await readGitDirMarker(repo.gitDir, 'sequencer/opts')) ?? '';
  const mainline = /^\s*mainline = (\d+)$/m.exec(options)?.[1];
  const keepsFiles = /^\s*strategy = ours$/m.test(options);
  return await listReplayFiles(
    kind,
    repo.root,
    remaining,
    {
      ...(mainline !== undefined ? { mainline: Number(mainline) } : {}),
      ...(keepsFiles ? { strategy: 'ours' as const } : {}),
    },
    runner,
    ctx,
  );
}

/** Length of the `From <sha> ` line prefix that opens each patch of an `apply` backend rebase, SHA-256 included. */
const PATCH_HEADER_BYTES = 70;

/**
 * Reads the commits an `apply` backend rebase has left, from the patch files
 * after the stopped one. Empty when `rebase-apply/` belongs to a `git am`,
 * which `git rebase` refuses to continue.
 */
async function readRemainingPatches(gitDir: string): Promise<RebaseTodo> {
  const dir = path.join(gitDir, 'rebase-apply');
  const rest: RebaseTodo = { commits: [], hasUnknown: false, labels: [], targets: [] };
  const [current, last, isRebase] = await Promise.all([
    readGitDirMarker(gitDir, 'rebase-apply/next'),
    readGitDirMarker(gitDir, 'rebase-apply/last'),
    fs.access(path.join(dir, 'rebasing')).then(
      () => true,
      () => false,
    ),
  ]);
  if (!isRebase) return rest;
  const numbers = Array.from(
    { length: Math.max(0, Number(last) - Number(current)) },
    (_, idx) => Number(current) + 1 + idx,
  );
  const headers = await mapLimited(numbers, PATCH_READ_CONCURRENCY, async (number) => {
    await using file = await fs.open(path.join(dir, String(number).padStart(4, '0')));
    const { buffer, bytesRead } = await file.read(Buffer.alloc(PATCH_HEADER_BYTES));
    return buffer.toString('latin1', 0, bytesRead);
  });
  for (const header of headers) {
    const commit = /^From ([0-9a-f]{40,64}) /.exec(header)?.[1];
    if (commit === undefined) rest.hasUnknown = true;
    else rest.commits.push(commit);
  }
  return rest;
}

/**
 * Resolves what `todo` resets to or merges to commits git already has. A label
 * the list has yet to create names one it does not: that commit is built from
 * the others and the picks on the way. `undefined` when a name is neither.
 */
async function resolveTargets(
  root: string,
  todo: RebaseTodo,
  runner: GitRunner,
  ctx: Context,
): Promise<string[] | undefined> {
  if (todo.targets.length === 0) return [];
  const res = await runner.exec(
    ['for-each-ref', '--format=%(refname) %(objectname)', '--', 'refs/rewritten/'],
    { cwd: root },
    ctx,
  );
  const labeled = new Map(
    res.stdout.split('\n').map((line) => {
      const [ref = '', sha = ''] = line.split(' ');
      return [ref.slice('refs/rewritten/'.length), sha];
    }),
  );
  const resolved = new Set<string>();
  for (const name of new Set(todo.targets)) {
    const sha = labeled.get(name);
    if (sha === undefined && todo.labels.includes(name)) continue;
    const commit = sha ?? (await resolveRefSha(root, `${name}^{commit}`, ctx));
    if (commit === null) return undefined;
    resolved.add(commit);
  }
  return [...resolved];
}

/**
 * Lists what applying the autostash writes, which git does when a merge or
 * rebase it began over local changes ends, by an abort too.
 */
export async function listAutostashFiles(
  repo: ResolvedRepo,
  kind: 'merge' | 'rebase',
  runner: GitRunner,
  ctx: Context,
): Promise<IncomingFiles> {
  const stash = await readSetAsideChanges(repo, kind, ctx);
  // git cannot apply a stash whose commits are gone, and an abort must still go through then.
  const base = stash !== null ? await resolveRefSha(repo.root, `${stash}^1`, ctx) : null;
  if (stash === null || base === null) return NO_FILES;
  return {
    incomingPaths: await listDiffPaths(repo.root, { from: base, to: stash }, runner, ctx),
    incomingTrees: [stash],
  };
}

/**
 * Lists what a stopped rebase has left to write, `head` being the commit it
 * stopped at. Replaying a commit writes the paths it changes. A `rebaseMerges`
 * todo also moves between branches, each some commit git has plus the picks on
 * the way, so any move writes at most paths where one of those commits differs
 * from `head`. When the list cannot be read in full, every commit the rebase set
 * out to replay counts.
 */
export async function listRemainingRebaseFiles(
  repo: ResolvedRepo,
  head: string,
  runner: GitRunner,
  ctx: Context,
): Promise<IncomingFiles> {
  const { gitDir, root } = repo;
  const [todoText, autostash] = await Promise.all([
    readGitDirMarker(gitDir, 'rebase-merge/git-rebase-todo'),
    listAutostashFiles(repo, 'rebase', runner, ctx),
  ]);
  const todo = todoText !== null ? parseRebaseTodo(todoText) : await readRemainingPatches(gitDir);
  const targets = todo.hasUnknown ? undefined : await resolveTargets(root, todo, runner, ctx);
  const { commits, paths, states } =
    targets !== undefined
      ? {
          commits: todo.commits,
          paths: await listCommitPaths(root, todo.commits, runner, ctx),
          states: targets,
        }
      : await readWholeRebase(repo, runner, ctx);
  const statePaths = await mapLimited(states, DIFF_CONCURRENCY, (state) =>
    listDiffPaths(root, { from: head, to: state }, runner, ctx),
  );
  return {
    incomingPaths: [...paths, ...statePaths.flat(), ...autostash.incomingPaths],
    incomingTrees: [...commits, ...states, ...autostash.incomingTrees],
  };
}

/** Every commit a rebase set out to replay, with the tip it started from. */
async function readWholeRebase(
  repo: ResolvedRepo,
  runner: GitRunner,
  ctx: Context,
): Promise<{ commits: string[]; paths: string[]; states: string[] }> {
  const readState = async (name: string) =>
    (await readGitDirMarker(repo.gitDir, `rebase-merge/${name}`)) ??
    (await readGitDirMarker(repo.gitDir, `rebase-apply/${name}`)) ??
    '';
  const [base, tip] = await Promise.all([readState('onto'), readState('orig-head')]);
  const rebased = await listRebasedCommits(repo.root, { base, tip }, runner, ctx);
  return { ...rebased, states: [tip] };
}
