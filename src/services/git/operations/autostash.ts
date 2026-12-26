/**
 * @fileoverview Reports the uncommitted changes git sets aside before a merge or
 * rebase under `merge.autoStash`, `rebase.autoStash`, or `--autostash`. git puts
 * them back when the operation ends and exits 0 even when it cannot, so only
 * its stderr and what it left behind say where they are.
 * @module services/git/operations/autostash
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict } from '@cyanheads/mcp-ts-core/errors';
import type { GitRunner } from '../git-runner.js';
import { readGitDirMarker } from '../parsers/status.js';
import type { ConflictEntry, GitRunResult, ResolvedRepo } from '../types.js';
import { buildResolveSuggestions, type NextToolSuggestion } from './next-tool-suggestions.js';
import { resolveRefSha } from './ref-resolution.js';
import { getRepositoryStatus } from './repository-status.js';
import { listStashes } from './stash-listing.js';

/**
 * What git prints when it could not put the changes back. Recent git says the
 * first for conflicts and the second for any other failure; older git, 2.54
 * included, says the second for both.
 */
const NOT_RESTORED_RE = /applying them\s+resulted in conflicts|your changes are safe in the stash/i;

/** The message git gives a stash entry it makes of changes it had set aside. */
const AUTOSTASH_ENTRY = 'autostash';

/** Result fields for changes git could not put back; empty when it did, or had set none aside. */
export interface UnrestoredChanges {
  conflicts?: ConflictEntry[];
  nextToolSuggestions: NextToolSuggestion[];
  notice?: string;
}

/**
 * Reads whether the git command behind `res`, which ended a merge or rebase,
 * failed to put the caller's changes back. git keeps them in a new stash entry
 * then, and most often leaves the files they conflict in unmerged. Its hooks
 * print to the same stream, so the entry has to be there too.
 */
export async function readUnrestoredChanges(
  repo: ResolvedRepo,
  res: GitRunResult,
  repoPath: string | undefined,
  ctx: Context,
): Promise<UnrestoredChanges> {
  const isSaved =
    NOT_RESTORED_RE.test(res.stderr) &&
    (await listStashes(repo.root, ctx))[0]?.message === AUTOSTASH_ENTRY;
  if (!isSaved) return { nextToolSuggestions: [] };

  const { conflicts } = await getRepositoryStatus(repo, ctx, { includeUntracked: false });
  if (conflicts.length === 0) {
    return {
      notice:
        'git set your uncommitted changes aside first and could not put them back, so the working tree does not have them. They are kept in stash@{0}: move what is in the way, then call git_stash { mode: "pop" }.',
      nextToolSuggestions: [],
    };
  }
  return {
    conflicts,
    notice:
      'git set your uncommitted changes aside first, and putting them back left conflicts in the files git_status lists. Resolve those and stage them with git_add, then call git_stash { mode: "drop" }: stash@{0} keeps all of the changes until then.',
    nextToolSuggestions: [
      ...buildResolveSuggestions(conflicts, repoPath),
      {
        toolName: 'git_stash',
        reason: 'Drop the stash entry that still holds the changes, once the files are staged.',
        args: { ...(repoPath !== undefined ? { path: repoPath } : {}), mode: 'drop' },
      },
    ],
  };
}

/** What has to happen before git puts the changes back. */
const PUT_BACK_WHEN = {
  merge: 'when the merge is concluded or aborted',
  rebase: 'when the rebase finishes or is aborted',
  squash:
    'when git_commit records the squashed changes; a git_reset moves them to stash@{0} instead',
} as const;

/**
 * Reads the commit holding the changes git set aside for a merge or rebase that
 * has not ended, or `null` when it holds none.
 */
export async function readSetAsideChanges(
  repo: ResolvedRepo,
  kind: 'merge' | 'rebase',
  ctx: Context,
): Promise<string | null> {
  // git keeps a merge's as a ref, which only in the files backend is also a file.
  if (kind === 'merge') return await resolveRefSha(repo.root, 'MERGE_AUTOSTASH', ctx);
  return (
    (await readGitDirMarker(repo.gitDir, 'rebase-merge/autostash')) ??
    (await readGitDirMarker(repo.gitDir, 'rebase-apply/autostash'))
  );
}

/**
 * Throws `local_changes_conflict` when merging `incoming` would have git set
 * uncommitted changes aside while it still holds those of a squash that is not
 * committed yet. It has one place for them: recent git fails on the second set,
 * and some versions (2.39 and 2.43 among them) replace the first, which loses it.
 */
export async function assertNoneSetAside(
  repo: ResolvedRepo,
  incoming: string,
  tool: string,
  runner: GitRunner,
  ctx: Context,
): Promise<void> {
  if ((await readSetAsideChanges(repo, 'merge', ctx)) === null) return;
  const read = { cwd: repo.root, allowNonZeroExit: [1] };
  const [status, setsAside, isMerged] = await Promise.all([
    getRepositoryStatus(repo, ctx, { includeUntracked: false }),
    runner.exec(['config', '--type=bool', '--get', 'merge.autoStash'], read, ctx),
    runner.exec(['merge-base', '--is-ancestor', '--end-of-options', incoming, 'HEAD'], read, ctx),
  ]);
  // git counts no submodule here, and an up-to-date merge ends before this.
  const isDirty = [...status.staged, ...status.unstaged].some((entry) => entry.submodule !== true);
  if (!isDirty || setsAside.stdout.trim() !== 'true' || isMerged.exitCode === 0) return;
  throw conflict(
    'Cannot start a merge: git set uncommitted changes aside for an earlier squash and still holds them, and it cannot hold more until that squash is committed or undone. The current branch, index, and files are unchanged.',
    {
      reason: 'local_changes_conflict',
      recovery: {
        hint: `Commit the squashed changes with git_commit, which puts the others back, or call git_reset { mode: 'merge' }, which undoes the squash and moves them to stash@{0}. Then call ${tool} again.`,
      },
    },
  );
}

/** The `notice` of a merge, squash, or rebase that stopped with the caller's changes set aside. */
export async function describeSetAsideChanges(
  repo: ResolvedRepo,
  kind: keyof typeof PUT_BACK_WHEN,
  ctx: Context,
): Promise<{ notice?: string }> {
  const held = await readSetAsideChanges(repo, kind === 'rebase' ? 'rebase' : 'merge', ctx);
  if (held === null) return {};
  return {
    notice: `git set your uncommitted changes aside first, so the working tree does not have them for now. It puts them back ${PUT_BACK_WHEN[kind]}.`,
  };
}

/**
 * The notice for a command that ended a merge or squash without putting back
 * `held`, the changes `readSetAsideChanges` found before it: git moves them to
 * the stash then, and older versions do not say so. `undefined` when it did not.
 */
export async function describeStashedChanges(
  repo: ResolvedRepo,
  held: string | null,
  ctx: Context,
): Promise<string | undefined> {
  if (held === null) return;
  const entry = (await listStashes(repo.root, ctx)).find((stash) => stash.hash === held);
  if (entry === undefined) return;
  return `The merge or squash this ended had set uncommitted changes aside, and git moved them to ${entry.selector}, so the working tree does not have them. Call git_stash { mode: "pop", stash: "${entry.selector}" } to put them back.`;
}
