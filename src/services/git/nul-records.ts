/**
 * @fileoverview Streaming reader for git's `-z` output. A listing the server
 * reads for itself names every path an operation touches, which can outgrow
 * `GIT_MAX_BUFFER_SIZE_MB`, so it is read record by record and never held whole.
 * @module services/git/nul-records
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { GitRunner } from './git-runner.js';
import type { GitRunOptions, GitRunResult } from './types.js';

/**
 * Runs a read-only `-z` command and calls `onRecord` with each NUL-terminated
 * record as it arrives; `stdout` of the result is empty. Records reach
 * `onRecord` before git exits, so a caller that allows a non-zero exit decides
 * what the ones it got are worth. Any other failure throws the classified error.
 */
export async function readNulRecords(
  args: readonly string[],
  onRecord: (record: string) => void,
  options: Omit<GitRunOptions, 'isWrite' | 'onStdoutChunk' | 'stdoutLimitBytes'>,
  runner: GitRunner,
  ctx?: Context,
): Promise<GitRunResult> {
  // Holds back a multi-byte character that a chunk boundary splits.
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let pending = '';
  return await runner.exec(
    args,
    {
      ...options,
      onStdoutChunk(chunk) {
        const records = (pending + decoder.decode(chunk, { stream: true })).split('\0');
        pending = records.pop() ?? '';
        for (const record of records) onRecord(record);
        return;
      },
    },
    ctx,
  );
}
