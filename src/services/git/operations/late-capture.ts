/**
 * @fileoverview Restates a failed recovery capture that ran after its operation
 * had already changed something, such as the pin a `git_stash` pop makes once
 * the stash is applied. The recovery service reports every failure as one that
 * came before any change, which only its callers can tell is not so.
 * @module services/git/operations/late-capture
 */

import { internalError, McpError, validationError } from '@cyanheads/mcp-ts-core/errors';
import { RECOVERY_REF_PREFIX } from '../parsers/refs.js';
import type { RecoveryEntry } from '../types.js';
import { describeCaptures } from './listed-captures.js';

/**
 * Awaits `capture`, rethrowing its `hook_rejected` or `capture_failed` with
 * `state`, what the operation has changed by now in sentences, and a hint that
 * ends in `next`, the call that goes on from there. `captures` lists the ones
 * that did succeed. Any other error passes through.
 */
export async function withLateCaptureState<T>(
  capture: Promise<T>,
  late: { captures: readonly RecoveryEntry[]; next: string; state: string },
): Promise<T> {
  try {
    return await capture;
  } catch (error) {
    const data = error instanceof McpError ? error.data : undefined;
    const captured = describeCaptures('Captured before that', late.captures);
    const captures = late.captures.length > 0 ? { captures: late.captures } : {};
    if (data?.reason === 'hook_rejected') {
      throw validationError(
        `The ${data.hook} hook refused a recovery ref. ${late.state}${captured} git and the hook printed: ${data.hookOutput || '(nothing)'}`,
        {
          ...data,
          ...captures,
          recovery: {
            hint: `Fix what data.hookOutput reports, or let the hook accept refs under ${RECOVERY_REF_PREFIX}, then ${late.next}.`,
          },
        },
        { cause: error },
      );
    }
    if (data?.reason === 'capture_failed') {
      throw internalError(
        `Recovery capture failed at step "${data.step}". ${late.state}${captured} git printed: ${data.stderr}`,
        {
          ...data,
          ...captures,
          recovery: {
            hint: `Check free disk space and write access to the repository's git directory, then ${late.next}.`,
          },
        },
        { cause: error },
      );
    }
    throw error;
  }
}
