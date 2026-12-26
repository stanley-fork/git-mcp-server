/**
 * @fileoverview Staged submodules in the way of a merge or rebase. git leaves
 * submodules out when it checks for uncommitted changes, so it records one in
 * the merge commit, or refuses only once it has begun.
 * @module services/git/operations/sequencer/staged-submodules
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, type McpError } from '@cyanheads/mcp-ts-core/errors';
import type { GitRunner } from '../../git-runner.js';
import type { GitStatusResult, StatusEntry } from '../../types.js';
import { quotePaths } from '../../working-tree-paths.js';

/**
 * Reads the `configOverrides` for a merge that may commit:
 * `diff.ignoreSubmodules=dirty` in place of the user's `all`, under which git
 * overlooks a staged submodule and records it in the merge commit, where it
 * otherwise refuses to merge over staged changes. Every other value is left for
 * the merge's hooks to inherit, and `dirty` is the nearest one that git heeds.
 */
export async function readStagedSubmoduleOverride(
  root: string,
  runner: GitRunner,
  ctx: Context,
): Promise<Record<string, string>> {
  const res = await runner.exec(
    ['config', '--get', 'diff.ignoreSubmodules'],
    { cwd: root, allowNonZeroExit: [1] },
    ctx,
  );
  return res.stdout.trim() === 'all' ? { 'diff.ignoreSubmodules': 'dirty' } : {};
}

/**
 * Returns the staged submodules when they are the only changes, none otherwise. With other
 * changes beside them git refuses in time, or sets everything aside under an autostash. Alone,
 * a merge that refuses has taken them out of the index, and a rebase stays stopped where it began.
 */
export function findLoneStagedSubmodules({
  staged,
  unstaged,
}: Pick<GitStatusResult, 'staged' | 'unstaged'>): string[] {
  const isOther = (entry: StatusEntry) => entry.submodule !== true;
  return [...staged, ...unstaged].some(isOther) ? [] : staged.map((entry) => entry.path);
}

/** The `local_changes_conflict` for `submodules` from `findLoneStagedSubmodules`. */
export function loneStagedSubmoduleError(
  submodules: readonly string[],
  kind: 'merge' | 'rebase',
  tool: string,
): McpError {
  const named = `submodule${submodules.length === 1 ? '' : 's'} ${quotePaths(submodules)}`;
  return conflict(
    `Cannot start a ${kind} over the staged ${named}. The current branch, index, and files are unchanged.`,
    {
      reason: 'local_changes_conflict',
      paths: submodules,
      recovery: {
        hint: `Commit the staged ${named} with git_commit, or unstage with git_restore { paths: ${JSON.stringify(submodules)}, target: 'staged' }, then call ${tool} again.`,
      },
    },
  );
}
