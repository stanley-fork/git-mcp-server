/**
 * @fileoverview `git_remote` domain operation: add, remove, rename, or update
 * the URL of a configured remote, with `GIT_BASE_DIR` containment and
 * embedded-repository refusal on local URLs, and credential redaction on
 * returned URLs. A hook that refuses the tracking refs of a rename or remove
 * stops it half way, since git edits the config first; the error says which half.
 * @module services/git/operations/remote/manage-remote
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, type McpError, notFound } from '@cyanheads/mcp-ts-core/errors';
import { getGitRunner, redactCredentials, withRepoWriteLock } from '../../git-runner.js';
import type { FailedHook, GitRunResult, RemoteRef } from '../../types.js';
import {
  assertLocalUrlInsideBaseDir,
  assertLocalUrlNotEmbedded,
  resolveRepository,
} from '../../working-directory.js';
import { failedHookOf, hookFailedAfterNotice, hookRejectedError } from '../hook-failure.js';
import { assertMultiModeFields } from '../multi-mode-fields.js';
import { listConfiguredRemotes } from '../remote-config.js';

/** Input parameters for `manageRemote`. */
export interface ManageRemoteInput {
  mode: 'add' | 'remove' | 'rename' | 'set-url';
  name: string;
  newName?: string | undefined;
  path?: string | undefined;
  push?: boolean | undefined;
  url?: string | undefined;
}

/** Output payload for `manageRemote`. */
export interface ManageRemoteResult {
  mode: 'add' | 'remove' | 'rename' | 'set-url';
  remote?: RemoteRef;
  removed?: {
    fetchUrl: string;
    name: string;
  };
}

/** How `rename` and `remove` run: both move tracking refs, which a hook can refuse. */
const REF_MOVING = { isWrite: true, blockingHooks: ['reference-transaction'] } as const;

/** One entry of the repository's own config. */
interface ConfigEntry {
  key: string;
  value: string;
}

/** Reads the repository's own `branch.*` and `remote.*` entries, which `git remote` edits. */
async function readLocalEntries(root: string, ctx: Context): Promise<ConfigEntry[]> {
  const res = await getGitRunner().exec(
    ['config', '-z', '--local', '--get-regexp', '^(branch|remote)\\.'],
    { cwd: root, allowNonZeroExit: [1] },
    ctx,
  );
  return res.stdout
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const keyEnd = entry.indexOf('\n');
      return keyEnd === -1
        ? { key: entry, value: '' }
        : { key: entry.slice(0, keyEnd), value: entry.slice(keyEnd + 1) };
    });
}

/** The branch settings among `entries` that name the remote, and the upstream of each branch that does. */
function branchSettingsOf(entries: readonly ConfigEntry[], remote: string): ConfigEntry[] {
  const upstreamOf = new Set(
    entries
      .filter(({ key, value }) => /^branch\..+\.remote$/.test(key) && value === remote)
      .map(({ key }) => key.replace(/remote$/, 'merge')),
  );
  return entries.filter(
    ({ key, value }) =>
      upstreamOf.has(key) || (/^branch\..+\.(?:remote|pushremote)$/.test(key) && value === remote),
  );
}

/** Lists the tracking refs under `refs/remotes/<remote>/`. */
async function listTrackingRefs(root: string, remote: string, ctx: Context): Promise<string[]> {
  const res = await getGitRunner().exec(
    ['for-each-ref', '--format=%(refname)', '--', `refs/remotes/${remote}/`],
    { cwd: root },
    ctx,
  );
  return res.stdout.split('\n').filter(Boolean);
}

/**
 * Finishes a rename a hook failed: returns a notice when nothing has the old
 * name any more, and else throws `hook_rejected` with what still does. git 2.5x
 * asks about every tracking ref at once, after renaming only the config section;
 * older git moves the refs one by one, once the rest of the config is done.
 */
async function describeStoppedRename(
  root: string,
  stop: {
    failedHook: FailedHook;
    from: string;
    refsBefore: readonly string[];
    res: GitRunResult;
    to: string;
  },
  ctx: Context,
): Promise<string> {
  const { failedHook, from, res, to } = stop;
  const oldPrefix = `refs/remotes/${from}/`;
  const newPrefix = `refs/remotes/${to}/`;
  const [entries, refsLeft, refsMoved] = await Promise.all([
    readLocalEntries(root, ctx),
    listTrackingRefs(root, from, ctx),
    listTrackingRefs(root, to, ctx),
  ]);
  const branches = branchSettingsOf(entries, from).flatMap(({ key }) => {
    const branch = /^branch\.(.+)\.(?:remote|pushremote)$/.exec(key)?.[1];
    return branch !== undefined ? [`"${branch}"`] : [];
  });
  const left = [
    ...(entries.some(
      ({ key, value }) => key === `remote.${to}.fetch` && value.includes(`:${oldPrefix}`),
    )
      ? [`its fetch refspec still writes ${oldPrefix}*`]
      : []),
    ...(refsLeft.length > 0
      ? [
          `${refsLeft.length} tracking ${refsLeft.length === 1 ? 'ref is' : 'refs are'} still under ${oldPrefix}`,
        ]
      : []),
    ...(branches.length > 0
      ? [`these branches still use "${from}": ${[...new Set(branches)].join(', ')}`]
      : []),
    ...(entries.some(({ key, value }) => key === 'remote.pushdefault' && value === from)
      ? [`remote.pushDefault still names "${from}"`]
      : []),
  ];
  // Older git deletes a symbolic ref first and creates it again last, so a stop in between loses it.
  const lost = stop.refsBefore.filter(
    (ref) => !refsLeft.includes(ref) && !refsMoved.includes(ref.replace(oldPrefix, newPrefix)),
  );
  const lostState =
    lost.length > 0
      ? ` ${lost.join(', ')} was deleted and not created under the new name; git_fetch creates ${newPrefix}HEAD on git 2.48 or later, and git remote set-head does on any.`
      : '';
  if (left.length === 0)
    return `${hookFailedAfterNotice('The rename', res, failedHook)}${lostState}`;
  throw hookRejectedError(res, failedHook, {
    command: 'remote',
    state: `The remote is now named "${to}", but the rename is not finished: ${left.join('; ')}.${lostState}`,
    hint: `Fix what data.hookOutput reports, call git_remote { mode: 'rename', name: '${to}', newName: '${from}' } to take the rename back, then rename it again.`,
  });
}

/** Builds the error for a remove a hook stopped: git unsets the branch settings before it deletes the refs. */
async function stoppedRemoveError(
  root: string,
  stop: {
    entriesBefore: readonly ConfigEntry[];
    failedHook: FailedHook;
    name: string;
    res: GitRunResult;
  },
  ctx: Context,
): Promise<McpError> {
  const { failedHook, name, res } = stop;
  const [entries, refs] = await Promise.all([
    readLocalEntries(root, ctx),
    listTrackingRefs(root, name, ctx),
  ]);
  const keysLeft = new Set(entries.map(({ key }) => key));
  const unset = branchSettingsOf(stop.entriesBefore, name)
    .filter(({ key }) => !keysLeft.has(key))
    .map(({ key, value }) => `${key}=${value}`);
  return hookRejectedError(res, failedHook, {
    command: 'remote',
    state: `Remote "${name}" is still configured, with ${refs.length} tracking ${refs.length === 1 ? 'ref' : 'refs'} under refs/remotes/${name}/.${unset.length > 0 ? ` These branch settings are already gone: ${unset.join(', ')}.` : ''}`,
    hint: `Fix what data.hookOutput reports, then call git_remote again with the same input.${unset.length > 0 ? ' To keep the remote instead, set those branch settings again with git config.' : ''}`,
  });
}

/**
 * Adds, removes, renames, or updates URLs for configured git remotes.
 * Enforces flat multi-mode field rules, `GIT_BASE_DIR` containment on local
 * URLs, and credential redaction on returned URLs.
 */
export async function manageRemote(
  input: ManageRemoteInput,
  ctx: Context,
): Promise<ManageRemoteResult> {
  const rawRecord = input as unknown as Record<string, unknown>;
  switch (input.mode) {
    case 'add':
      assertMultiModeFields(
        input.mode,
        rawRecord,
        ['name', 'url'],
        ['path', 'mode', 'name', 'url'],
      );
      break;
    case 'remove':
      assertMultiModeFields(input.mode, rawRecord, ['name'], ['path', 'mode', 'name']);
      break;
    case 'rename':
      assertMultiModeFields(
        input.mode,
        rawRecord,
        ['name', 'newName'],
        ['path', 'mode', 'name', 'newName'],
      );
      break;
    case 'set-url':
      assertMultiModeFields(
        input.mode,
        rawRecord,
        ['name', 'url'],
        ['path', 'mode', 'name', 'url', 'push'],
      );
      break;
  }

  if ((input.mode === 'add' || input.mode === 'set-url') && input.url !== undefined) {
    await assertLocalUrlInsideBaseDir(input.url, ctx);
    await assertLocalUrlNotEmbedded(input.url);
  }

  const repo = await resolveRepository(ctx, input.path);
  ctx.enrich({ resolvedRepo: { root: repo.root, source: repo.source } });

  return withRepoWriteLock(repo.root, async () => {
    const runner = getGitRunner();
    const remotes = await listConfiguredRemotes(repo.root, ctx);
    const existing = remotes.find((r) => r.name === input.name);

    if (input.mode === 'add') {
      const url = input.url ?? '';
      if (existing) {
        throw conflict(`Remote "${input.name}" already exists.`, {
          reason: 'remote_exists',
          name: input.name,
        });
      }

      const redactedUrl = redactCredentials(url);
      ctx.log.info('Adding git remote', { root: repo.root, name: input.name, url: redactedUrl });
      await runner.exec(
        ['remote', 'add', '--end-of-options', input.name, url],
        { cwd: repo.root, isWrite: true },
        ctx,
      );

      // git stores the URL verbatim and a new remote has no separate push URL.
      return {
        mode: 'add',
        remote: { name: input.name, fetchUrl: redactedUrl, pushUrl: redactedUrl },
      };
    }

    if (!existing) {
      throw notFound(`Remote "${input.name}" was not found.`, {
        reason: 'remote_not_found',
        name: input.name,
      });
    }

    if (input.mode === 'remove') {
      ctx.log.info('Removing git remote', { root: repo.root, name: input.name });
      const entriesBefore = await readLocalEntries(repo.root, ctx);
      // NEVER pass `--end-of-options` to `remote remove` or `remote rename`: git 2.34 counts it as a name.
      const res = await runner.exec(
        ['remote', 'remove', input.name],
        { cwd: repo.root, ...REF_MOVING },
        ctx,
      );
      const failedHook = failedHookOf(res);
      if (failedHook !== undefined) {
        throw await stoppedRemoveError(
          repo.root,
          { entriesBefore, failedHook, name: input.name, res },
          ctx,
        );
      }

      return {
        mode: 'remove',
        removed: {
          name: existing.name,
          fetchUrl: existing.fetchUrl,
        },
      };
    }

    if (input.mode === 'rename') {
      const newName = input.newName ?? '';
      // git also refuses a rename onto the remote's own name ("already exists").
      if (remotes.some((r) => r.name === newName)) {
        throw conflict(`Remote "${newName}" already exists.`, {
          reason: 'remote_exists',
          name: newName,
        });
      }

      ctx.log.info('Renaming git remote', { root: repo.root, name: input.name, newName });
      const refsBefore = await listTrackingRefs(repo.root, input.name, ctx);
      const res = await runner.exec(
        ['remote', 'rename', input.name, newName],
        { cwd: repo.root, ...REF_MOVING },
        ctx,
      );
      const failedHook = failedHookOf(res);
      if (failedHook !== undefined) {
        ctx.enrich.notice(
          await describeStoppedRename(
            repo.root,
            { failedHook, from: input.name, refsBefore, res, to: newName },
            ctx,
          ),
        );
      }

      return { mode: 'rename', remote: { ...existing, name: newName } };
    }

    // mode === 'set-url'
    const url = input.url ?? '';
    ctx.log.info('Updating git remote URL', {
      root: repo.root,
      name: input.name,
      push: Boolean(input.push),
      url: redactCredentials(url),
    });
    const setUrlArgs = ['remote', 'set-url'];
    if (input.push) setUrlArgs.push('--push');
    setUrlArgs.push('--end-of-options', input.name, url);

    await runner.exec(setUrlArgs, { cwd: repo.root, isWrite: true }, ctx);

    const updated = (await listConfiguredRemotes(repo.root, ctx)).find(
      (r) => r.name === input.name,
    );
    const redactedUrl = redactCredentials(url);
    return {
      mode: 'set-url',
      remote: updated ?? {
        name: input.name,
        fetchUrl: input.push ? existing.fetchUrl : redactedUrl,
        pushUrl: redactedUrl,
      },
    };
  });
}
