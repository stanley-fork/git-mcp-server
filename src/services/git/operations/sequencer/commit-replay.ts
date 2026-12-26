/**
 * @fileoverview Commit-replay engine behind `git_cherry_pick` and `git_revert`:
 * start, continue, skip, or abort, with range expansion in git's own replay
 * order, recovery capture before anything is overwritten or discarded,
 * signing policy, and empty-replay detection. Conflicts are returned as
 * structured results with pre-filled `nextToolSuggestions`, never thrown as
 * errors.
 * @module services/git/operations/sequencer/commit-replay
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import { notFound, validationError } from '@cyanheads/mcp-ts-core/errors';
import { getServerConfig } from '@/config/server-config.js';
import {
  classifyGitStderr,
  type GitRunner,
  getGitRunner,
  redactCredentials,
  withRepoWriteLock,
} from '../../git-runner.js';
import { detectInProgressOperation, readGitDirMarker } from '../../parsers/status.js';
import { assertWorkingTree } from '../../repository-layout.js';
import {
  isSigningFailure,
  readCommitsAllSigned,
  runWithSigningFallback,
  signingFailedError,
} from '../../signing.js';
import type { ConflictEntry, GitRunResult, RecoveryEntry, ResolvedRepo } from '../../types.js';
import { readCleanupOverride } from '../commit-message.js';
import { listCommitsBetween } from '../commit-range.js';
import { failedHookOf } from '../hook-failure.js';
import { listCaptures, withCapturesListed } from '../listed-captures.js';
import { assertMultiModeFields } from '../multi-mode-fields.js';
import {
  buildResolveSuggestions,
  buildSequencerSuggestions,
  type NextToolSuggestion,
} from '../next-tool-suggestions.js';
import { SHOW_BATCH_SIZE } from '../path-listing.js';
import { getHeadSha, requireRefSha } from '../ref-resolution.js';
import { getRepositoryStatus } from '../repository-status.js';
import {
  listRemainingReplayFiles,
  listReplayFiles,
  type ReplayKind,
  readParents,
} from './incoming-files.js';
import type { MergeStrategy, MergeStrategyOption } from './merge-operation.js';
import {
  abortOperationInProgress,
  assertConflictsResolved,
  assertNoOperationInProgress,
  buildEmptyStopSuggestions,
  buildStandaloneConflictSuggestions,
  captureBeforeDiscard,
  captureIncomingFiles,
  isEmptyReplayOutput,
  requireOperationInProgress,
} from './operation-state.js';
import { commitFromMergeMessage } from './pending-commit.js';
import { COMMIT_HOOKS, replayStoppedByHookError } from './stopped-by-hook.js';

export type CommitReplayMode = 'start' | 'continue' | 'skip' | 'abort';

export interface CommitReplayInput {
  commits?: string[];
  mainline?: number;
  mode?: CommitReplayMode;
  noCommit?: boolean;
  path?: string;
  signoff?: boolean;
  strategy?: MergeStrategy;
  strategyOption?: MergeStrategyOption;
}

export interface CommitReplayResult {
  conflicts?: ConflictEntry[];
  created: Array<{ hash: string; source: string }>;
  head: string;
  nextToolSuggestions: NextToolSuggestion[];
  previousHead: string;
  recovery?: RecoveryEntry[];
  result: 'applied' | 'conflicts' | 'empty' | 'continued' | 'skipped' | 'aborted';
  signed?: boolean;
  signingWarning?: string;
}

/**
 * Resolves `commits` to the full SHAs git replays, in replay order. Single
 * commits replay in the order given. Once any entry is a range (`..`) or
 * negated spec (`^`), git walks all entries together (an entry excluded by a
 * range or negation drops out), oldest first for a cherry-pick and newest first
 * for a revert; one `rev-list` over the same entries yields that walk. Throws
 * `empty_range` when the resolved commit set is empty.
 */
async function resolveReplaySources(
  kind: ReplayKind,
  root: string,
  commits: readonly string[],
  runner: GitRunner,
  ctx: Context,
): Promise<string[]> {
  if (!commits.some((spec) => spec.includes('..') || spec.startsWith('^'))) {
    return await Promise.all(
      commits.map((spec) =>
        requireRefSha(root, `${spec}^{commit}`, ctx, `Commit "${spec}" could not be resolved.`, {
          reason: 'ref_not_found',
          ref: spec,
        }),
      ),
    );
  }

  const res = await runner.exec(
    ['rev-list', ...(kind === 'cherry-pick' ? ['--reverse'] : []), '--end-of-options', ...commits],
    { cwd: root, allowNonZeroExit: [1, 128] },
    ctx,
  );
  if (res.exitCode !== 0) {
    const specs = commits.join(' ');
    throw notFound(`Commit range "${specs}" could not be resolved.`, {
      reason: 'ref_not_found',
      ref: specs,
    });
  }
  const sources = res.stdout.split('\n').filter(Boolean);
  if (sources.length === 0) {
    const specs = commits.join(' ');
    throw validationError(
      `Commit range "${specs}" resolved to no commits to ${kind}; check the range with git_log.`,
      {
        reason: 'empty_range',
        commits: [...commits],
      },
    );
  }
  return sources;
}

/** Throws `mainline_required` when one of `sources` has no parent `mainline` for its diff to be taken against. */
async function assertMainlineParents(
  root: string,
  sources: readonly string[],
  mainline: number,
  runner: GitRunner,
  ctx: Context,
): Promise<void> {
  const parents = await readParents(root, sources, runner, ctx);
  const sha = sources.find((source) => parents.get(source)?.[mainline - 1] === undefined);
  if (sha !== undefined) {
    throw validationError(`Commit ${sha} has no parent ${mainline} to use as mainline.`, {
      reason: 'mainline_required',
      commit: sha,
      mainline,
    });
  }
}

/**
 * Lists the commits an in-progress replay has left, the stopped one first,
 * read before a continue or skip rewrites them: the sequencer todo of a
 * multi-commit replay (`pick <abbrev> <subject>` lines), else the single
 * commit `markerFile` names.
 */
async function readPendingSources(
  repo: ResolvedRepo,
  markerFile: string,
  runner: GitRunner,
  ctx: Context,
): Promise<string[]> {
  const todo = await readGitDirMarker(repo.gitDir, 'sequencer/todo');
  if (todo === null) {
    const marker = await readGitDirMarker(repo.gitDir, markerFile);
    return marker !== null ? [marker] : [];
  }
  const revs = todo.split('\n').map((line) => `${line.split(' ')[1]}^{commit}`);
  const sources: string[] = [];
  for (let i = 0; i < revs.length; i += SHOW_BATCH_SIZE) {
    const res = await runner.exec(
      ['show', '-s', '--format=%H', '--end-of-options', ...revs.slice(i, i + SHOW_BATCH_SIZE)],
      { cwd: repo.root },
      ctx,
    );
    sources.push(...res.stdout.split('\n').filter(Boolean));
  }
  return sources;
}

/**
 * Suggests the moves for a conflict in a sequence git holds with no
 * CHERRY_PICK_HEAD (a multi-commit `noCommit` cherry-pick): git refuses to
 * continue over the staged resolution, so commit it first and continue from
 * there, or abort.
 */
function buildCommitFirstSuggestions(
  tool: string,
  kind: ReplayKind,
  conflicts: readonly ConflictEntry[],
  repoPath: string | undefined,
): NextToolSuggestion[] {
  const pathArg = repoPath !== undefined ? { path: repoPath } : {};
  return [
    ...buildResolveSuggestions(conflicts, repoPath),
    {
      toolName: 'git_commit',
      reason: `Commit the staged result: git does not continue this ${kind} over staged changes. Then call ${tool} with mode continue to apply the remaining commits.`,
      args: pathArg,
    },
    {
      toolName: tool,
      reason: `Abort the in-progress ${kind} instead.`,
      args: { ...pathArg, mode: 'abort' },
    },
  ];
}

/**
 * Pins `commit.gpgSign=false` on a continue or skip under
 * `GIT_SIGN_COMMITS=false`. Neither takes the `--no-gpg-sign` that start
 * passed: a single commit's continue runs a plain `git commit`, and a
 * sequence re-reads signing from config. `git -c` reaches the `git commit`
 * child too.
 */
function unsignedStepConfig(): Record<string, string> {
  return getServerConfig().signCommits === false ? { 'commit.gpgSign': 'false' } : {};
}

/** Shared runner for `git_cherry_pick` and `git_revert`. */
async function runCommitReplayOperation(
  kind: ReplayKind,
  repo: ResolvedRepo,
  input: CommitReplayInput,
  ctx: Context,
): Promise<CommitReplayResult> {
  const mode: CommitReplayMode = input.mode ?? 'start';
  const toolName = kind === 'cherry-pick' ? 'git_cherry_pick' : 'git_revert';
  const markerFile = kind === 'cherry-pick' ? 'CHERRY_PICK_HEAD' : 'REVERT_HEAD';
  const rawRecord = input as unknown as Record<string, unknown>;

  if (mode === 'start') {
    assertMultiModeFields(
      'start',
      rawRecord,
      ['commits'],
      [
        'path',
        'mode',
        'commits',
        'mainline',
        'noCommit',
        'strategy',
        'strategyOption',
        ...(kind === 'cherry-pick' ? ['signoff'] : []),
      ],
    );
  } else {
    assertMultiModeFields(mode, rawRecord, [], ['path', 'mode']);
  }

  assertWorkingTree(repo, kind === 'cherry-pick' ? 'Cherry-picking' : 'Reverting');

  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    const previousHead = (await getHeadSha(repo.root, ctx)) ?? '';

    /**
     * Reads back what a git step did: the commits it created, paired in order
     * with `sources` (the commits it set out to replay), then whether it
     * stopped on conflicts or an empty commit, failed, or finished as `done`.
     * Continue / skip / abort are suggested only while git still has the
     * operation in progress (a single-commit `noCommit` cherry-pick conflict
     * and a single empty revert leave none), and continue only while
     * `markerFile` names a commit to finish: a multi-commit `noCommit`
     * cherry-pick stops on a conflict without one, and git refuses to continue
     * it over the staged resolution.
     */
    const report = async (
      res: GitRunResult,
      sources: readonly string[],
      done: 'applied' | 'continued' | 'skipped',
      extras: { recovery?: RecoveryEntry[]; signingWarning?: string } = {},
    ): Promise<CommitReplayResult> => {
      const status = await getRepositoryStatus(repo, ctx);
      const head = status.head ?? '';
      const createdHashes =
        previousHead.length > 0 && head.length > 0 && head !== previousHead
          ? await listCommitsBetween(repo.root, previousHead, head, runner, ctx)
          : [];
      const outcome = {
        created: createdHashes.map((hash, idx) => ({ source: sources[idx] ?? hash, hash })),
        head,
        previousHead,
        ...extras,
      };
      const inProgress = status.operation?.kind === kind;

      if (status.conflicts.length > 0) {
        const canContinue =
          inProgress && (await readGitDirMarker(repo.gitDir, markerFile)) !== null;
        return {
          ...outcome,
          result: 'conflicts',
          conflicts: status.conflicts,
          nextToolSuggestions: !inProgress
            ? buildStandaloneConflictSuggestions(status.conflicts, input.path)
            : canContinue
              ? buildSequencerSuggestions(kind, status.conflicts, input.path)
              : buildCommitFirstSuggestions(toolName, kind, status.conflicts, input.path),
        };
      }

      const failedHook = failedHookOf(res);
      if (failedHook !== undefined) {
        throw await replayStoppedByHookError(
          repo,
          kind,
          { res, failedHook, after: status, captures: extras.recovery, previousHead },
          outcome.created,
        );
      }

      if (res.exitCode !== 0) {
        if (res.stderr.includes('is a merge but no -m option was given')) {
          // A multi-commit start stops at the merge with the commits before it applied.
          const stopped = inProgress
            ? ` The ${kind} stopped at it and is still in progress: abort it with ${toolName} { mode: 'abort' }, then start again with mainline.`
            : '';
          throw listCaptures(
            validationError(
              `Cannot ${kind} a merge commit without specifying mainline parent number.${stopped}`,
              { reason: 'mainline_required', stderr: redactCredentials(res.stderr.trim()) },
            ),
            extras.recovery,
          );
        }
        if (isEmptyReplayOutput(res.stdout, res.stderr)) {
          return {
            ...outcome,
            result: 'empty',
            nextToolSuggestions: inProgress
              ? buildEmptyStopSuggestions(toolName, kind, input.path)
              : [],
          };
        }
        // A start that cannot sign has thrown already; a continue or skip gets here.
        throw listCaptures(
          isSigningFailure(res)
            ? signingFailedError(kind, res.stderr)
            : classifyGitStderr(res.stderr || res.stdout, {
                command: kind,
                exitCode: res.exitCode,
              }),
          extras.recovery,
        );
      }

      return {
        ...outcome,
        result: done,
        ...(createdHashes.length > 0
          ? { signed: await readCommitsAllSigned(repo.root, createdHashes, runner, ctx) }
          : {}),
        nextToolSuggestions: [],
      };
    };

    if (mode === 'abort') {
      const aborted = await abortOperationInProgress(
        repo,
        {
          kind,
          tool: toolName,
          previousHead,
          // A sequence aborts to the HEAD it started from; a single commit, to HEAD.
          incomingHead: await readGitDirMarker(repo.gitDir, 'sequencer/head'),
        },
        runner,
        ctx,
      );
      return { result: 'aborted', created: [], previousHead, ...aborted, nextToolSuggestions: [] };
    }

    if (mode === 'continue' || mode === 'skip') {
      await requireOperationInProgress(repo.gitDir, kind, mode);
      const pending = await readPendingSources(repo, markerFile, runner, ctx);
      // The files of the stopped commit are on disk already, so only the commits after it write any.
      const next = await listRemainingReplayFiles(kind, repo, pending.slice(1), runner, ctx);
      const runStep = (flag: '--continue' | '--skip', captures: RecoveryEntry[] | undefined) =>
        withCapturesListed(
          runner.exec(
            [kind, flag],
            {
              cwd: repo.root,
              isWrite: true,
              allowNonZeroExit: [1, 128],
              blockingHooks: COMMIT_HOOKS,
              configOverrides: unsignedStepConfig(),
            },
            ctx,
          ),
          captures,
        );

      if (mode === 'continue') {
        const { staged } = await assertConflictsResolved(repo, kind, ctx);
        const captured = await captureIncomingFiles(repo, toolName, 'continue', next, runner, ctx);
        if ((await readGitDirMarker(repo.gitDir, markerFile)) === null) {
          // The stopped commit was already committed (git_commit clears the marker), so git moves on to the ones after it.
          const res = await runStep('--continue', captured.recovery);
          return await report(res, pending.slice(1), 'continued', captured);
        }
        if (staged.length === 0) {
          const res = await runStep('--continue', captured.recovery);
          return await report(res, pending, 'continued', captured);
        }
        const committed = await commitFromMergeMessage(
          repo,
          {
            allowNonZeroExit: [1, 128],
            blockingHooks: COMMIT_HOOKS,
            configOverrides: unsignedStepConfig(),
            ...(kind === 'cherry-pick' ? { source: 'CHERRY_PICK_HEAD' as const } : {}),
          },
          runner,
          ctx,
        );
        // Committing the last pick ends the operation, and git then refuses to continue it.
        const hasMore =
          committed.exitCode === 0 && (await detectInProgressOperation(repo.gitDir))?.kind === kind;
        return await report(
          hasMore ? await runStep('--continue', captured.recovery) : committed,
          pending,
          'continued',
          captured,
        );
      }

      const recovery = await captureBeforeDiscard(
        repo,
        { incomingHead: null, mode: 'skip', next, previousHead, tool: toolName },
        runner,
        ctx,
      );
      const res = await runStep('--skip', recovery);
      return await report(res, pending.slice(1), 'skipped', { recovery });
    }

    // mode === 'start'
    await assertNoOperationInProgress(repo.gitDir, kind);
    await assertConflictsResolved(repo, kind, ctx, 'start');
    const commits = input.commits ?? [];
    const sources = await resolveReplaySources(kind, repo.root, commits, runner, ctx);
    if (input.mainline !== undefined) {
      await assertMainlineParents(repo.root, sources, input.mainline, runner, ctx);
    }
    const incoming = await listReplayFiles(kind, repo.root, sources, input, runner, ctx);
    const captured = await captureIncomingFiles(repo, toolName, 'start', incoming, runner, ctx);
    const noCommit = input.noCommit ?? false;
    // A sequence records the cleanup it starts with, so its later continue and skip steps use this one too.
    const configOverrides = await readCleanupOverride(repo.root, ['strip'], runner, ctx);

    const abortPartialReplay = async (): Promise<void> => {
      /**
       * Unconditional: a multi-commit revert that failed to sign leaves
       * `.git/sequencer` but no REVERT_HEAD, and only `--abort` clears it.
       */
      await runner.exec(
        [kind, '--abort'],
        { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
        ctx,
      );

      /**
       * A single `git revert --no-edit --gpg-sign` that fails to sign stages its
       * changes and writes AUTO_MERGE/MERGE_MSG without REVERT_HEAD; reset that
       * back to `previousHead` (`--merge` keeps unrelated unstaged edits).
       */
      if (previousHead.length > 0) {
        const afterAbort = await getRepositoryStatus(repo, ctx);
        if (afterAbort.head !== previousHead || afterAbort.staged.length > 0) {
          await runner.exec(
            ['reset', '--merge', previousHead, '--'],
            { cwd: repo.root, isWrite: true, allowNonZeroExit: [1, 128] },
            ctx,
          );
        }
      }

      await Promise.all(
        ['AUTO_MERGE', 'MERGE_MSG', 'REVERT_HEAD', 'CHERRY_PICK_HEAD'].map((file) =>
          fs.rm(path.join(repo.gitDir, file), { force: true }),
        ),
      );
    };

    const { result: replayRes, signingWarning } = await withCapturesListed(
      runWithSigningFallback({
        kind: 'commit',
        phase: 'start',
        abortPartial: abortPartialReplay,
        ctx,
        run: async (signingFlags) => {
          const args: string[] = [kind];
          if (kind === 'revert') args.push('--no-edit');
          if (input.mainline !== undefined) args.push('-m', String(input.mainline));
          if (noCommit) args.push('--no-commit');
          if (input.strategy !== undefined) args.push(`--strategy=${input.strategy}`);
          if (input.strategyOption !== undefined) {
            args.push(`--strategy-option=${input.strategyOption}`);
          }
          if (kind === 'cherry-pick' && input.signoff) args.push('--signoff');
          if (!noCommit) args.push(...signingFlags);
          args.push('--end-of-options', ...commits);

          const res = await runner.exec(
            args,
            {
              cwd: repo.root,
              isWrite: true,
              allowNonZeroExit: [1, 128],
              blockingHooks: COMMIT_HOOKS,
              configOverrides,
            },
            ctx,
          );

          if (isSigningFailure(res)) {
            throw signingFailedError(kind, res.stderr);
          }

          return res;
        },
      }),
      captured.recovery,
    );

    return await report(replayRes, sources, 'applied', {
      ...captured,
      ...(signingWarning !== undefined ? { signingWarning } : {}),
    });
  });
}

/** Performs cherry-pick start, continue, skip, or abort (`git_cherry_pick`). */
export function cherryPickOperation(
  repo: ResolvedRepo,
  input: CommitReplayInput,
  ctx: Context,
): Promise<CommitReplayResult> {
  return runCommitReplayOperation('cherry-pick', repo, input, ctx);
}

/** Performs revert start, continue, skip, or abort (`git_revert`). */
export function revertOperation(
  repo: ResolvedRepo,
  input: CommitReplayInput,
  ctx: Context,
): Promise<CommitReplayResult> {
  return runCommitReplayOperation('revert', repo, input, ctx);
}
