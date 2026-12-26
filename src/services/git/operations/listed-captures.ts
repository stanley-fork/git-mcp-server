/**
 * @fileoverview Names the recovery captures an operation made in the error of a
 * step that failed after them. By then the step can have overwritten or deleted
 * what they hold, and a failed call returns no `recovery` field.
 * @module services/git/operations/listed-captures
 */

import { McpError } from '@cyanheads/mcp-ts-core/errors';
import type { RecoveryEntry } from '../types.js';

/** The sentence that lists `captures`, with a leading space; empty when there are none. */
export function describeCaptures(lead: string, captures: readonly RecoveryEntry[]): string {
  return captures.length > 0
    ? ` ${lead}: ${captures.map((entry) => `${entry.kind} ${entry.hash}`).join(', ')}.`
    : '';
}

/**
 * Returns `error` with `captures`, made before the step it stopped, added to its
 * message and `data`. An error that lists captures passes through, and so does
 * one that names its hook: it leaves them out when nothing changed.
 */
export function listCaptures(
  error: unknown,
  captures: readonly RecoveryEntry[] | undefined = [],
): unknown {
  if (
    captures.length === 0 ||
    !(error instanceof McpError) ||
    error.data?.captures !== undefined ||
    error.data?.hook !== undefined
  ) {
    return error;
  }
  return new McpError(
    error.code,
    `${error.message}\n${describeCaptures('Captured before it ran', captures).trimStart()}`,
    { ...error.data, captures },
    { cause: error },
  );
}

/** Awaits `step`, which runs after `captures` were made, and lists them in what it throws. */
export async function withCapturesListed<T>(
  step: Promise<T>,
  captures: readonly RecoveryEntry[] | undefined,
): Promise<T> {
  try {
    return await step;
  } catch (error) {
    throw listCaptures(error, captures);
  }
}
