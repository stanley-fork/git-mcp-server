/**
 * @fileoverview `stageChanges` backing `git_add`: stages files by pathspec or
 * applies a unified diff patch to the index, under the repository write lock.
 * @module services/git/operations/local-write/stage-changes
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, type McpError, validationError } from '@cyanheads/mcp-ts-core/errors';
import { getGitRunner, redactCredentials, withRepoWriteLock } from '../../git-runner.js';
import { assertWorkingTree } from '../../repository-layout.js';
import type { GitRunResult, ResolvedRepo, StatusEntry } from '../../types.js';
import { assertRepoFilePathsInsideBaseDir } from '../../working-directory.js';
import { getRepositoryStatus } from '../repository-status.js';
import { delimitHunks, findOmissions, type Omission } from './patch-hunks.js';

export interface StageChangesInput {
  force?: boolean;
  patch?: string;
  paths?: string[];
  trackedOnly?: boolean;
}

export interface StageChangesResult {
  staged: StatusEntry[];
  unstagedRemaining: number;
  untrackedRemaining: number;
}

/** `git apply` exit code when it cannot read the patch; 1 means it read it and a hunk does not match. */
const APPLY_UNREADABLE_EXIT = 128;

/** Patch text and the `git apply` flags to read it with. */
interface PatchReading {
  flags: readonly string[];
  patch: string;
}

/**
 * The ways to read a patch, in the order to try them: as sent, then repaired, smallest repair
 * first. One whose counts leave changes out is only ever read with its hunks counted again.
 */
function* readingsOf(patch: string, omission: Omission | undefined): Generator<PatchReading> {
  if (!omission) {
    yield { flags: [], patch };
    if (!patch.endsWith('\n')) yield { flags: [], patch: `${patch}\n` };
  }
  yield { flags: ['--recount'], patch: delimitHunks(patch) };
}

/** The failure for a patch git would accept and then stage only part of. */
function partlyReadError({ cause, line }: Omission): McpError {
  const at = `line ${line} of the patch`;
  const problem = {
    'combined-diff': `${at} starts a combined diff, which git shows for a file in conflict and cannot stage`,
    'short-count': `the counts on ${at} leave out changes that follow it`,
    'unprefixed-line': `${at} starts with none of space, +, -, or \\, so the hunk around it cannot be read whole`,
    'unreadable-header': `${at} is not a hunk header such as @@ -3,7 +3,8 @@, so the changes under it belong to no hunk`,
  }[cause];
  return validationError(`git cannot read the patch: ${problem}. Nothing was staged.`, {
    reason: 'patch_malformed',
    line,
    ...(cause === 'combined-diff'
      ? {
          recovery: {
            hint: "Leave that file's section out of the patch. Once its conflict is resolved, stage the file with paths.",
          },
        }
      : {}),
  });
}

/**
 * Applies a unified diff to the index as sent. When git cannot read it, or its hunk counts
 * leave changes out, retries with a final newline, then with the counts recomputed. A patch
 * git reads whole is never altered: one whose hunks do not match fails as
 * `patch_does_not_apply`. Lines set apart from a finished hunk are changes only if they match;
 * otherwise the patch is applied without them and the notice returned says so.
 *
 * @throws {McpError} `patch_does_not_apply` or `patch_malformed`; the index is unchanged.
 */
async function applyPatchToIndex(
  root: string,
  patch: string,
  ctx: Context,
): Promise<string | undefined> {
  const omissions = findOmissions(patch);
  const [omission] = omissions;
  if (omission && omission.cause !== 'short-count') throw partlyReadError(omission);

  const runner = getGitRunner();
  const check = (reading: PatchReading) =>
    runner.exec(
      ['apply', '--cached', '--check', ...reading.flags],
      {
        cwd: root,
        isWrite: true,
        stdin: reading.patch,
        allowNonZeroExit: [1, APPLY_UNREADABLE_EXIT],
      },
      ctx,
    );

  /**
   * Exit 128 also covers a patch git read and then refused (a path outside the repository).
   * `--numstat` only parses, and reports the lines each file changes: none means git
   * dropped an unfinished header, not that it read the patch.
   */
  const parses = async (reading: PatchReading): Promise<boolean> => {
    const res = await runner.exec(
      ['apply', '--numstat', ...reading.flags],
      { cwd: root, stdin: reading.patch, allowNonZeroExit: [1, APPLY_UNREADABLE_EXIT] },
      ctx,
    );
    return res.exitCode === 0 && /^(?!0\t0\t)./m.test(res.stdout);
  };

  let read: { reading: PatchReading; result: GitRunResult } | undefined;
  /** What git said of the first reading, whose line numbers count the caller's own text. */
  let unreadable: string | undefined;
  for (const reading of readingsOf(patch, omission)) {
    const result = await check(reading);
    if (result.exitCode !== APPLY_UNREADABLE_EXIT || (await parses(reading))) {
      read = { reading, result };
      break;
    }
    unreadable ??= redactCredentials(result.stderr.trim());
  }

  let notice: string | undefined;
  const mayHoldText = omission && omissions.every(({ setApart }) => setApart !== undefined);
  if (mayHoldText && read?.result.exitCode !== 0) {
    // As sent, git reads each hunk to the end of its counts and skips what is set apart below.
    const reading = { flags: [], patch: patch.endsWith('\n') ? patch : `${patch}\n` };
    const result = await check(reading);
    if (result.exitCode === 0) {
      read = { reading, result };
      const at = omissions.map(({ setApart }) => setApart).join(', ');
      notice = `The text from line ${at} of the patch follows a finished hunk and matches nothing in its file, so it was read as a comment and not staged.`;
    }
  }

  if (!read) {
    if (omission) throw partlyReadError(omission);
    throw validationError(`git cannot read the patch: ${unreadable}`, {
      reason: 'patch_malformed',
      stderr: unreadable,
    });
  }

  if (read.result.exitCode !== 0) {
    const stderr = redactCredentials(read.result.stderr.trim());
    const recounted = omission
      ? ` The counts on line ${omission.line} of the patch leave out changes that follow it, so its hunk was read to the end.`
      : '';
    throw conflict(`Patch does not apply cleanly to the index: ${stderr}${recounted}`, {
      reason: 'patch_does_not_apply',
      stderr,
      ...(omission ? { line: omission.line } : {}),
    });
  }

  await runner.exec(
    ['apply', '--cached', ...read.reading.flags],
    { cwd: root, isWrite: true, stdin: read.reading.patch },
    ctx,
  );
  return notice;
}

/** Stages files by pathspec or unified diff patch (`git_add`). */
export async function stageChanges(
  repo: ResolvedRepo,
  input: StageChangesInput,
  ctx: Context,
): Promise<StageChangesResult> {
  const hasPaths = input.paths !== undefined && input.paths.length > 0;
  const hasPatch = input.patch !== undefined;

  if (hasPaths === hasPatch) {
    throw validationError('Pass either paths or patch, not both and not neither.', {
      reason: 'paths_or_patch_required',
    });
  }
  assertWorkingTree(repo, 'Staging');

  const runner = getGitRunner();

  return await withRepoWriteLock(repo.root, async () => {
    if (hasPaths && input.paths) {
      await assertRepoFilePathsInsideBaseDir(repo.root, input.paths, ctx);
      const args: string[] = ['add'];
      if (input.trackedOnly) args.push('-u');
      if (input.force) args.push('-f');
      // NEVER pass `--end-of-options` before `--` on `git add`.
      args.push('--', ...input.paths);
      await runner.exec(args, { cwd: repo.root, isWrite: true }, ctx);
    } else if (input.patch !== undefined) {
      const notice = await applyPatchToIndex(repo.root, input.patch, ctx);
      if (notice !== undefined) ctx.enrich.notice(notice);
    }

    const status = await getRepositoryStatus(repo, ctx);
    return {
      staged: status.staged,
      unstagedRemaining: status.unstaged.length,
      untrackedRemaining: status.untracked.length,
    };
  });
}
