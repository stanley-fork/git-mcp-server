/**
 * @fileoverview `stashOperation` backing `git_stash`: push, pop, apply, drop,
 * and clear, with working-tree capture before applying and recovery pins on
 * every stash entry removed. A hook that fails one of them is reported with
 * the state it left: git saves, applies, and drops in several steps, and a hook
 * can stop it after any.
 * @module services/git/operations/local-write/stash-operation
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import { type McpError, notFound, validationError } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import {
  classifyGitStderr,
  type GitRunner,
  getGitRunner,
  LITERAL_PATHSPECS,
  withRepoWriteLock,
} from '../../git-runner.js';
import { captureRef, captureWorkingTreeAndPaths } from '../../recovery.js';
import { assertWorkingTree } from '../../repository-layout.js';
import type {
  ConflictEntry,
  FailedHook,
  GitRunResult,
  RecoveryEntry,
  ResolvedRepo,
  StashRef,
} from '../../types.js';
import { assertRepoFilePathsInsideBaseDir } from '../../working-directory.js';
import { quotePaths } from '../../working-tree-paths.js';
import { describeStashedChanges, readSetAsideChanges } from '../autostash.js';
import { failedHookOf, hookFailedAfterNotice, hookRejectedError } from '../hook-failure.js';
import { withLateCaptureState } from '../late-capture.js';
import { listCaptures, withCapturesListed } from '../listed-captures.js';
import { assertMultiModeFields } from '../multi-mode-fields.js';
import {
  buildSequencerSuggestions,
  type NextToolSuggestion,
  toSuggestedPath,
} from '../next-tool-suggestions.js';
import { listDiffPaths, listTreePaths } from '../path-listing.js';
import { getHeadSha, requireRefSha, resolveRefSha } from '../ref-resolution.js';
import { getRepositoryStatus, type StatusCounts, toStatusCounts } from '../repository-status.js';
import { listStashes } from '../stash-listing.js';

/** Paths per `git ls-files` call, keeping argv well under Windows' 32 KiB limit. */
const LS_FILES_BATCH_SIZE = 50;

export type StashMode = 'push' | 'pop' | 'apply' | 'drop' | 'clear';

export interface StashOperationInput {
  includeUntracked?: boolean;
  keepIndex?: boolean;
  message?: string;
  mode: StashMode;
  path?: string;
  paths?: string[];
  restoreIndex?: boolean;
  stash?: string;
}

export interface StashOperationResult {
  conflictNotice?: string;
  conflicts?: ConflictEntry[];
  dropped?: Array<{ hash: string; selector: string }>;
  mode: StashMode;
  nextToolSuggestions: NextToolSuggestion[];
  recovery?: RecoveryEntry[];
  stash?: { hash: string; message: string; selector: string };
  status: StatusCounts;
}

/** Normalizes bare integer stash selectors (`"0"`, `"2"`) to `stash@{n}`. */
function normalizeStashSelector(raw?: string): string {
  if (raw === undefined) return 'stash@{0}';
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    return `stash@{${trimmed}}`;
  }
  return trimmed;
}

/** What every stash mode works with once the repository lock is held. */
interface StashCall {
  ctx: Context;
  input: StashOperationInput;
  repo: ResolvedRepo;
  runner: GitRunner;
}

const TRY_AGAIN =
  'Fix what data.hookOutput reports, then call git_stash again with the same input.';

/** Finds the stash entry a selector or hash names, or throws `stash_not_found`. */
async function requireStashEntry({ ctx, input, repo }: StashCall): Promise<StashRef> {
  const selector = normalizeStashSelector(input.stash);
  const stashes = await listStashes(repo.root, ctx);
  const matched = stashes.find((s) => s.selector === selector || s.hash === selector);
  if (matched === undefined) {
    throw notFound(`Stash entry "${selector}" was not found.`, {
      reason: 'stash_not_found',
      stash: selector,
    });
  }
  return matched;
}

/** Saves the changes as a new entry and puts the files back (`mode: 'push'`). */
async function pushStash({ ctx, input, repo, runner }: StashCall): Promise<StashOperationResult> {
  if (input.paths && input.paths.length > 0) {
    await assertRepoFilePathsInsideBaseDir(repo.root, input.paths, ctx);
  }

  /**
   * After saving the changes, git writes every changed path back, deleting
   * what replaced a tracked file on disk: untracked files under a directory
   * now at its path, which no stash entry holds without `includeUntracked`.
   */
  const [headSha, previousTip, setAside] = await Promise.all([
    getHeadSha(repo.root, ctx),
    resolveRefSha(repo.root, 'refs/stash', ctx),
    readSetAsideChanges(repo, 'merge', ctx),
  ]);
  let capture: RecoveryEntry | null = null;
  if (headSha !== null) {
    const scope = input.paths !== undefined ? { paths: input.paths } : {};
    const [unstaged, staged] = await Promise.all([
      listDiffPaths(repo.root, { cached: false, ...scope }, runner, ctx),
      listDiffPaths(repo.root, { cached: true, ...scope }, runner, ctx),
    ]);
    capture = await captureWorkingTreeAndPaths({
      root: repo.root,
      gitDir: repo.gitDir,
      tool: 'git_stash',
      mode: 'push',
      includeTracked: false,
      incomingPaths: [...unstaged, ...staged],
      // `keepIndex` writes the index's files back too.
      ...(input.keepIndex ? {} : { incomingTrees: [headSha] }),
      runner,
      ctx,
    });
  }

  const args: string[] = ['stash', 'push'];
  if (input.includeUntracked) args.push('--include-untracked');
  if (input.keepIndex) args.push('--keep-index');
  if (input.message !== undefined) args.push(`--message=${input.message}`);
  if (input.paths && input.paths.length > 0) args.push('--', ...input.paths);

  const res = await withCapturesListed(
    runner.exec(
      args,
      {
        cwd: repo.root,
        isWrite: true,
        // `--keep-index` ends in a `git checkout` of the index, which runs post-checkout.
        blockingHooks: ['reference-transaction', 'post-checkout'],
      },
      ctx,
    ),
    capture !== null ? [capture] : [],
  );
  const notices: string[] = [];
  const failedHook = failedHookOf(res);
  if (failedHook !== undefined) {
    await assertPushFinished(
      { ctx, input, repo, runner },
      { capture, failedHook, previousTip, res },
    );
    notices.push(hookFailedAfterNotice('The stash', res, failedHook));
  } else if (res.stdout.toLowerCase().includes('no local changes to save')) {
    throw validationError('No local changes to stash.', {
      reason: 'no_local_changes',
    });
  }

  const [stashes, status, stashedNotice] = await Promise.all([
    listStashes(repo.root, ctx),
    getRepositoryStatus(repo, ctx),
    describeStashedChanges(repo, setAside, ctx),
  ]);
  if (stashedNotice !== undefined) notices.unshift(stashedNotice);
  if (notices.length > 0) ctx.enrich.notice(notices.join('\n\n'));
  // The reset git ends a push with puts changes a merge had set aside on top of the new entry.
  const created = stashes.find((entry) => entry.hash !== setAside);

  return {
    mode: 'push',
    ...(created !== undefined
      ? {
          stash: {
            selector: created.selector,
            hash: created.hash,
            message: created.message,
          },
        }
      : {}),
    ...(capture !== null ? { recovery: [capture] } : {}),
    nextToolSuggestions: [],
    status: toStatusCounts(status),
  };
}

/**
 * Tells a finished push from a stopped one. git saves the entry first, then
 * resets the files and moves `HEAD` to where it is, and restores the index for
 * `keepIndex` last, so a hook that fails in between stops only that last step.
 */
async function assertPushFinished(
  { ctx, input, repo, runner }: StashCall,
  stop: {
    capture: RecoveryEntry | null;
    failedHook: FailedHook;
    previousTip: string | null;
    res: GitRunResult;
  },
): Promise<void> {
  const captures = stop.capture !== null ? [stop.capture] : [];
  const tip = await resolveRefSha(repo.root, 'refs/stash', ctx);
  if (tip === null || tip === stop.previousTip) {
    throw hookRejectedError(stop.res, stop.failedHook, {
      captures,
      command: 'stash',
      state: 'Nothing was stashed, and the files and index are unchanged.',
      hint: TRY_AGAIN,
    });
  }
  if (input.keepIndex) {
    const unkept = await listDiffPaths(
      repo.root,
      { cached: true, treeish: `${tip}^2` },
      runner,
      ctx,
    );
    if (unkept.length > 0) {
      throw hookRejectedError(stop.res, stop.failedHook, {
        captures,
        command: 'stash',
        state: `The changes are saved as stash@{0} (${tip}), but the staged changes were not put back in the index, as keepIndex asks: ${quotePaths(unkept)}.`,
        hint: "Fix what data.hookOutput reports, call git_stash { mode: 'pop', restoreIndex: true } to put every change back, then call git_stash again with the same input.",
      });
    }
  }
}

/** Resolves what `pop` or `apply` applies: a listed entry or, for `apply`, a stash-shaped commit. */
async function resolveAppliedStash(
  call: StashCall,
): Promise<{ hash: string; isListed: boolean; message: string; selector: string }> {
  const { ctx, input, repo } = call;
  const selector = normalizeStashSelector(input.stash);
  if (input.mode === 'pop') return { ...(await requireStashEntry(call)), isListed: true };

  const stashes = await listStashes(repo.root, ctx);
  const matched = stashes.find((s) => s.selector === selector || s.hash === selector);
  if (matched !== undefined) return { ...matched, isListed: true };

  // `apply` also takes a stash-shaped commit by hash (a pinned stash or files capture),
  // which has the index commit as its second parent.
  const notFoundData = { reason: 'stash_not_found', stash: selector };
  const hash = await requireRefSha(
    repo.root,
    `${selector}^{commit}`,
    ctx,
    `Stash entry "${selector}" was not found.`,
    notFoundData,
  );
  await requireRefSha(
    repo.root,
    `${hash}^2`,
    ctx,
    `"${selector}" is not a stash entry or a stash-shaped recovery commit.`,
    notFoundData,
  );
  return { hash, isListed: false, message: '', selector };
}

/** Applies a stash and, for `pop`, then pins and drops its entry (`mode: 'pop' | 'apply'`). */
async function applyStash(call: StashCall): Promise<StashOperationResult> {
  const { ctx, input, repo, runner } = call;
  const { isListed, ...stash } = await resolveAppliedStash(call);

  const [trackedPaths, untrackedParent, editedBefore] = await Promise.all([
    listDiffPaths(repo.root, { from: `${stash.hash}^1`, to: stash.hash }, runner, ctx),
    resolveRefSha(repo.root, `${stash.hash}^3`, ctx),
    listDiffPaths(repo.root, { cached: false }, runner, ctx),
  ]);
  const untrackedPaths =
    untrackedParent !== null ? await listTreePaths(repo.root, untrackedParent, runner, ctx) : [];
  const incomingPaths = [...new Set([...trackedPaths, ...untrackedPaths])];

  const recovery: RecoveryEntry[] = [];
  if (incomingPaths.length > 0) {
    const cap = await captureWorkingTreeAndPaths({
      root: repo.root,
      gitDir: repo.gitDir,
      tool: 'git_stash',
      mode: input.mode,
      includeTracked: false,
      incomingPaths,
      incomingTrees: untrackedParent !== null ? [stash.hash, untrackedParent] : [stash.hash],
      runner,
      ctx,
    });
    if (cap !== null) {
      recovery.push(cap);
    }
  }

  const applyArgs: string[] = ['stash', 'apply'];
  if (input.restoreIndex) applyArgs.push('--index');
  applyArgs.push(stash.selector);

  const applyRes = await withCapturesListed(
    runner.exec(
      applyArgs,
      {
        cwd: repo.root,
        isWrite: true,
        allowNonZeroExit: [1],
        blockingHooks: ['reference-transaction'],
      },
      ctx,
    ),
    recovery,
  );

  const statusAfter = await getRepositoryStatus(repo, ctx);

  if (applyRes.exitCode !== 0) {
    if (statusAfter.conflicts.length > 0) {
      return {
        mode: input.mode,
        stash,
        conflicts: statusAfter.conflicts,
        nextToolSuggestions: buildSequencerSuggestions('stash', statusAfter.conflicts, input.path),
        ...(recovery.length > 0 ? { recovery } : {}),
        status: toStatusCounts(statusAfter),
        conflictNotice:
          'Stash application produced conflicts; the stash entry was kept in the stash list.',
      };
    }

    // git ignores how the `git reset` that `--index` starts on some versions ends, so only its own hook run counts.
    const failedHook = applyRes.hookTrace?.failed.find((hook) => !hook.nested);
    if (failedHook !== undefined) {
      const left = await readPartialApply(call, { editedBefore, trackedPaths, untrackedPaths });
      throw partialApplyError(applyRes, failedHook, { isListed, left, recovery, untrackedPaths });
    }

    throw listCaptures(
      classifyGitStderr(applyRes.stderr || applyRes.stdout, {
        command: 'stash',
        exitCode: applyRes.exitCode,
      }),
      recovery,
    );
  }

  if (input.mode === 'pop') {
    const pin = await withLateCaptureState(
      captureRef({
        root: repo.root,
        tool: 'git_stash',
        kind: 'stash',
        hash: stash.hash,
        runner,
        ctx,
      }),
      {
        captures: recovery,
        state: `The stash was applied, and its entry ${stash.selector} is still listed because an entry is pinned before it is dropped.`,
        next: `call git_stash { mode: 'drop', stash: '${stash.hash}' } to finish; a second pop would apply it again`,
      },
    );
    recovery.push(pin);
    await dropEntry(call, stash, 'The pop', {
      captures: recovery,
      state: 'The stash was applied, but its entry is still listed.',
    });

    return {
      mode: 'pop',
      stash,
      dropped: [{ selector: stash.selector, hash: stash.hash }],
      recovery,
      nextToolSuggestions: [],
      status: toStatusCounts(statusAfter),
    };
  }

  return {
    mode: 'apply',
    stash,
    ...(recovery.length > 0 ? { recovery } : {}),
    nextToolSuggestions: [],
    status: toStatusCounts(statusAfter),
  };
}

/** The files an unfinished apply wrote, as pathspecs that name only them, and the untracked ones it did not. */
interface PartialApply {
  added: string[];
  changed: string[];
  missing: string[];
}

/** Writes a path as a pathspec matching that file alone: `[x].ts` would also match `x.ts`, and `a\b` also `ab`. */
function toLiteralPathspec(filePath: string): string {
  return toSuggestedPath(filePath.replace(/[*?[\\]/g, (c) => (c === '\\' ? '\\\\' : `[${c}]`)));
}

/**
 * Reads what an apply a hook stopped left behind. git refuses to apply over an
 * edited or untracked file it would write, so a stashed path is git's work when
 * it was unedited before and is edited now, or is now a file outside the index.
 * An ignored one is left out: git writes over it again, and it is captured.
 */
async function readPartialApply(
  { ctx, repo, runner }: StashCall,
  stash: { editedBefore: string[]; trackedPaths: string[]; untrackedPaths: string[] },
): Promise<PartialApply> {
  const editedBefore = new Set(stash.editedBefore);
  const tracked = new Set(stash.trackedPaths);
  const added: string[] = [];
  for (let i = 0; i < stash.trackedPaths.length; i += LS_FILES_BATCH_SIZE) {
    const res = await runner.exec(
      [
        'ls-files',
        '-o',
        '--exclude-standard',
        '-z',
        '--',
        ...stash.trackedPaths.slice(i, i + LS_FILES_BATCH_SIZE),
      ],
      { cwd: repo.root, env: LITERAL_PATHSPECS },
      ctx,
    );
    added.push(...res.stdout.split('\0').filter((p) => tracked.has(p)));
  }
  const [editedNow, onDisk] = await Promise.all([
    listDiffPaths(repo.root, { cached: false }, runner, ctx),
    Promise.all(
      stash.untrackedPaths.map((p) =>
        fs.lstat(path.join(repo.root, p)).then(
          () => true,
          () => false,
        ),
      ),
    ),
  ]);
  return {
    added: added.map(toLiteralPathspec),
    changed: editedNow.filter((p) => tracked.has(p) && !editedBefore.has(p)).map(toLiteralPathspec),
    missing: stash.untrackedPaths.filter((_, i) => !onDisk[i]),
  };
}

/** Builds the error for an apply a hook stopped, with the calls that take its partial result back. */
function partialApplyError(
  res: GitRunResult,
  failedHook: FailedHook,
  stop: {
    isListed: boolean;
    left: PartialApply;
    recovery: readonly RecoveryEntry[];
    untrackedPaths: readonly string[];
  },
): McpError {
  const { added, changed, missing } = stop.left;
  const kept = stop.isListed ? ' The stash entry is still listed.' : '';
  if (added.length === 0 && changed.length === 0) {
    return hookRejectedError(res, failedHook, {
      captures: stop.recovery,
      command: 'stash',
      state: `Nothing from the stash was applied.${kept}`,
      hint: TRY_AGAIN,
    });
  }

  const written = [
    ...(changed.length > 0
      ? [
          `these tracked files hold its changes, unstaged, with conflict markers where they did not fit: ${quotePaths(changed)}`,
        ]
      : []),
    ...(added.length > 0 ? [`these files it adds are here, untracked: ${quotePaths(added)}`] : []),
    ...(missing.length > 0
      ? [`${missing.length} of its ${stop.untrackedPaths.length} untracked files are not here`]
      : []),
  ];
  // The confirmation input exists only while the server does not ask the user itself.
  const confirmed = getServerConfig().elicitConfirmation ? '' : ', confirmed: true';
  const undo = [
    ...(added.length > 0
      ? [`git_clean { preview: false${confirmed} } with data.added as paths`]
      : []),
    ...(changed.length > 0
      ? ["git_restore { target: 'worktree' } with data.changed as paths"]
      : []),
  ].join(' and ');
  return hookRejectedError(res, failedHook, {
    captures: stop.recovery,
    command: 'stash',
    data: {
      ...(changed.length > 0 ? { changed } : {}),
      ...(added.length > 0 ? { added } : {}),
    },
    state: `The stash is partly applied: ${written.join('; ')}.${kept}`,
    hint: `Fix what data.hookOutput reports, call ${undo} to take the partial result back, which the stash still holds in full, then call git_stash again with the same input.`,
  });
}

/**
 * Drops a pinned entry. git takes it off the list and then, when none is left,
 * deletes `refs/stash`, which is the only step a hook is asked about: a refusal
 * leaves that ref behind with nothing listed on it, and the drop is done.
 */
async function dropEntry(
  { ctx, repo, runner }: StashCall,
  entry: { hash: string; selector: string },
  operation: string,
  stopped: { captures: readonly RecoveryEntry[]; state: string },
): Promise<void> {
  const res = await runner.exec(
    ['stash', 'drop', entry.selector],
    { cwd: repo.root, isWrite: true, blockingHooks: ['reference-transaction'] },
    ctx,
  );
  const failedHook = failedHookOf(res);
  if (failedHook === undefined) return;
  const stashes = await listStashes(repo.root, ctx);
  if (stashes.some((s) => s.hash === entry.hash)) {
    throw hookRejectedError(res, failedHook, {
      captures: stopped.captures,
      command: 'stash',
      state: stopped.state,
      hint: `Fix what data.hookOutput reports, then call git_stash { mode: 'drop', stash: '${entry.hash}' }.`,
    });
  }
  ctx.enrich.notice(
    `${hookFailedAfterNotice(operation, res, failedHook)}\nrefs/stash still points at the dropped entry, though nothing is listed; the next git_stash push takes it over.`,
  );
}

/** Pins and removes one entry (`mode: 'drop'`). */
async function dropStash(call: StashCall): Promise<StashOperationResult> {
  const { ctx, repo, runner } = call;
  const { hash, selector } = await requireStashEntry(call);
  const pin = await captureRef({
    root: repo.root,
    tool: 'git_stash',
    kind: 'stash',
    hash,
    runner,
    ctx,
  });
  await dropEntry(call, { hash, selector }, 'The drop', {
    captures: [pin],
    state: 'The entry was not dropped and is still listed.',
  });

  return {
    mode: 'drop',
    dropped: [{ selector, hash }],
    recovery: [pin],
    nextToolSuggestions: [],
    status: toStatusCounts(await getRepositoryStatus(repo, ctx)),
  };
}

/** Pins and removes every entry (`mode: 'clear'`). */
async function clearStashes({ ctx, repo, runner }: StashCall): Promise<StashOperationResult> {
  const stashes = await listStashes(repo.root, ctx);
  const recovery: RecoveryEntry[] = [];
  for (const s of stashes) {
    const pin = await captureRef({
      root: repo.root,
      tool: 'git_stash',
      kind: 'stash',
      hash: s.hash,
      runner,
      ctx,
    });
    recovery.push(pin);
  }

  if (stashes.length > 0) {
    const res = await runner.exec(
      ['stash', 'clear'],
      { cwd: repo.root, isWrite: true, blockingHooks: ['reference-transaction'] },
      ctx,
    );
    const failedHook = failedHookOf(res);
    if (failedHook !== undefined) {
      const { length } = await listStashes(repo.root, ctx);
      throw hookRejectedError(res, failedHook, {
        captures: recovery,
        command: 'stash',
        state: `${length} stash ${length === 1 ? 'entry is' : 'entries are'} still listed.`,
        hint: TRY_AGAIN,
      });
    }
  }

  return {
    mode: 'clear',
    dropped: stashes.map((s) => ({ selector: s.selector, hash: s.hash })),
    ...(recovery.length > 0 ? { recovery } : {}),
    nextToolSuggestions: [],
    status: toStatusCounts(await getRepositoryStatus(repo, ctx)),
  };
}

/** Performs stash push, pop, apply, drop, or clear with recovery pins (`git_stash`). */
export async function stashOperation(
  repo: ResolvedRepo,
  input: StashOperationInput,
  ctx: Context,
): Promise<StashOperationResult> {
  const rawRecord = input as unknown as Record<string, unknown>;
  switch (input.mode) {
    case 'push':
      assertMultiModeFields(
        'push',
        rawRecord,
        [],
        ['path', 'mode', 'message', 'includeUntracked', 'keepIndex', 'paths'],
      );
      break;
    case 'pop':
    case 'apply':
      assertMultiModeFields(input.mode, rawRecord, [], ['path', 'mode', 'stash', 'restoreIndex']);
      break;
    case 'drop':
      assertMultiModeFields('drop', rawRecord, [], ['path', 'mode', 'stash']);
      break;
    case 'clear':
      assertMultiModeFields('clear', rawRecord, [], ['path', 'mode']);
      break;
  }
  assertWorkingTree(repo, 'Stashing');

  const call: StashCall = { ctx, input, repo, runner: getGitRunner() };
  return await withRepoWriteLock(repo.root, () => {
    switch (input.mode) {
      case 'push':
        return pushStash(call);
      case 'pop':
      case 'apply':
        return applyStash(call);
      case 'drop':
        return dropStash(call);
      case 'clear':
        return clearStashes(call);
    }
  });
}
