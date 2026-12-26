/**
 * @fileoverview Repository path listing helpers shared by the local-write,
 * sequencer, and remote operations to find the paths an operation will touch
 * before recovery capture: paths that differ between two commits or between
 * the index or working tree and a tree-ish, paths a list of commits changes,
 * and every path in a tree-ish. Each is streamed and holds a path once, so its
 * size is not bound by `GIT_MAX_BUFFER_SIZE_MB`.
 * @module services/git/operations/path-listing
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { GitRunner } from '../git-runner.js';
import { readNulRecords } from '../nul-records.js';
import { nameStatusReader } from '../parsers/diff.js';

/** Commit SHAs per `git show` call, keeping argv well under Windows' 32 KiB limit. */
export const SHOW_BATCH_SIZE = 200;

/**
 * Lists repository-relative paths that differ between two sides: two commits or
 * trees (`from`, `to`), or the index (`cached: true`) or working tree against
 * `treeish` — by default `HEAD` for the index and the index for the working
 * tree — limited to `paths` when given. Reads `--name-status` so both sides of
 * a detected rename are listed: an operation applying the diff in either
 * direction writes one side and removes the other, and `--name-only` keeps only
 * the destination. Throws the classified git error when a side fails to
 * resolve, so a recovery capture never mistakes a failed probe for an empty
 * change set.
 */
export async function listDiffPaths(
  root: string,
  sides:
    | { from: string; to: string }
    | { cached: boolean; paths?: readonly string[]; treeish?: string | undefined },
  runner: GitRunner,
  ctx: Context,
): Promise<string[]> {
  const args = ['diff', '--name-status', '-z'];
  if ('from' in sides) {
    args.push('--end-of-options', sides.from, sides.to);
  } else {
    if (sides.cached) args.push('--cached');
    if (sides.treeish !== undefined) args.push('--end-of-options', sides.treeish);
    if (sides.paths !== undefined) args.push('--', ...sides.paths);
  }
  const paths = new Set<string>();
  await readNameStatusPaths(root, args, paths, runner, ctx);
  return [...paths];
}

/** Runs a `--name-status -z` command and adds each path it lists, and what it was renamed from, to `paths`. */
async function readNameStatusPaths(
  root: string,
  args: readonly string[],
  paths: Set<string>,
  runner: GitRunner,
  ctx: Context,
): Promise<void> {
  const onToken = nameStatusReader((entry) => {
    if (entry.from !== undefined) paths.add(entry.from);
    paths.add(entry.path);
  });
  await readNulRecords(args, onToken, { cwd: root }, runner, ctx);
}

/**
 * Lists every path `commits` change, each against its first parent and a merge
 * by its combined diff, with both sides of a rename. Throws the classified git
 * error when a commit fails to resolve.
 */
export async function listCommitPaths(
  root: string,
  commits: readonly string[],
  runner: GitRunner,
  ctx: Context,
): Promise<string[]> {
  const paths = new Set<string>();
  for (let i = 0; i < commits.length; i += SHOW_BATCH_SIZE) {
    const batch = commits.slice(i, i + SHOW_BATCH_SIZE);
    const args = ['show', '--name-status', '-z', '--format=', '--end-of-options', ...batch];
    await readNameStatusPaths(root, args, paths, runner, ctx);
  }
  return [...paths];
}

/**
 * Lists the commits a rebase of `tip` onto `base` replays and the paths they
 * change: one of them can write a file that neither end of the rebase holds.
 * Throws the classified git error when either end fails to resolve.
 */
export async function listRebasedCommits(
  root: string,
  range: { base: string; tip: string },
  runner: GitRunner,
  ctx: Context,
): Promise<{ commits: string[]; paths: string[] }> {
  const res = await runner.exec(
    ['rev-list', '--end-of-options', `${range.base}..${range.tip}`],
    { cwd: root },
    ctx,
  );
  const commits = res.stdout.split('\n').filter(Boolean);
  return { commits, paths: await listCommitPaths(root, commits, runner, ctx) };
}

/**
 * Lists all repository-relative file paths present in a tree-ish. Throws the
 * classified git error when it fails to resolve.
 */
export async function listTreePaths(
  root: string,
  treeRef: string,
  runner: GitRunner,
  ctx: Context,
): Promise<string[]> {
  const paths: string[] = [];
  await readNulRecords(
    ['ls-tree', '-r', '-z', '--full-tree', '--end-of-options', treeRef],
    // `<mode> <type> <object>\t<path>`
    (record) => paths.push(record.slice(record.indexOf('\t') + 1)),
    { cwd: root },
    runner,
    ctx,
  );
  return paths;
}
