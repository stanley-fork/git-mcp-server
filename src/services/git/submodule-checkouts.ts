/**
 * @fileoverview What a submodule's checkout holds that nothing else keeps, asked
 * before an operation deletes the checkout or writes files into it. Its commits
 * are safe in `.git/modules`; its uncommitted and ignored files, and its history
 * when the git directory sits inside the checkout, are not.
 * @module services/git/submodule-checkouts
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import type { GitRunner } from './git-runner.js';
import { readNulRecords } from './nul-records.js';
import type { GitRunOptions } from './types.js';
import { ancestorsOf, isOccupied, lstatIfPresent } from './working-tree-paths.js';

const SUBMODULE_RECORD_PREFIX = '160000 ';

/** Something a checkout would lose, in the words a refusal uses. */
export type SubmoduleHolding =
  | 'edited, staged, or untracked files'
  | 'ignored files'
  | 'a nested repository'
  | 'its history'
  | 'files, though it is not checked out'
  | 'files where the incoming ones go'
  | 'contents git cannot read';

/** A submodule an operation would take something from; `path` is relative to the outermost repository. */
export interface EndangeredSubmodule {
  holds: SubmoduleHolding[];
  path: string;
}

/** What an operation does to a checkout: deletes all of it, or writes files at paths relative to it. */
export type CheckoutChange = { deleted: true } | { deleted?: false; writes: readonly string[] };

/**
 * Reads the checkout as git reads a submodule from its superproject: through its
 * own `.git`, without discovery, for the directory that is really there. The
 * config keeps its settings from hiding files, or from running a file monitor.
 */
const SUBMODULE_READ = {
  env: { GIT_DIR: '.git', GIT_WORK_TREE: '.' },
  configOverrides: {
    'core.fsmonitor': '',
    // Together, these make git report an edited file marked skip-worktree (git >= 2.36).
    'core.sparseCheckout': 'true',
    'sparse.expectFilesOutsideOfPatterns': 'false',
    // A rename is two records, not one spanning two paths.
    'status.renames': 'false',
  },
} satisfies GitRunOptions;

/** Lists the paths that the index of the working tree at `cwd` records as submodules. */
export async function listSubmodulePaths(
  cwd: string,
  runner: GitRunner,
  ctx?: Context,
  options: Pick<GitRunOptions, 'configOverrides' | 'env'> = {},
): Promise<string[]> {
  // A conflicted path has one record per stage.
  const submodules = new Set<string>();
  await readNulRecords(
    ['ls-files', '--stage', '-z'],
    (record) => {
      // `<mode> <commit> <stage>\t<path>`
      if (record.startsWith(SUBMODULE_RECORD_PREFIX)) {
        submodules.add(record.slice(record.indexOf('\t') + 1));
      }
    },
    { ...options, cwd },
    runner,
    ctx,
  );
  return [...submodules];
}

/** One `git status --porcelain=v2` record that stands for something a checkout can lose. */
interface StatusRecord {
  holding: 'edited, staged, or untracked files' | 'ignored files' | 'a nested repository';
  /** False for a staged entry with no file in the working tree. */
  onDisk: boolean;
  path: string;
}

/** Reads a status record; undefined for one that names nothing to lose. */
function parseStatusRecord(record: string): StatusRecord | undefined {
  const type = record[0];
  if (type === '?' || type === '!') {
    const listed = record.slice(2);
    // With every file listed, only a repository git does not enter ends in a slash.
    if (listed.endsWith('/')) {
      return { holding: 'a nested repository', onDisk: true, path: listed.slice(0, -1) };
    }
    const holding = type === '!' ? 'ignored files' : 'edited, staged, or untracked files';
    return { holding, onDisk: true, path: listed };
  }
  if (type !== '1' && type !== 'u') return;
  // `1 XY sub mH mI mW hH hI path`, or `u XY sub m1 m2 m3 mW h1 h2 h3 path`.
  const fields = record.split(' ');
  const worktreeMode = fields[type === '1' ? 5 : 6];
  const onDisk = worktreeMode !== '000000';
  // Unstaged, and either deleted or a submodule, whose own checkout is inspected instead.
  if (fields[1]?.startsWith('.') && (!onDisk || worktreeMode === '160000')) return;
  return {
    holding: 'edited, staged, or untracked files',
    onDisk,
    path: fields.slice(type === '1' ? 8 : 10).join(' '),
  };
}

/** Whether any file, at any depth, stands in `dir`. */
async function holdsFiles(dir: string): Promise<boolean> {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || (await holdsFiles(path.join(dir, entry.name)))) return true;
  }
  return false;
}

/** Whether the git directory of the checkout at `dir` sits inside it, as `.git` itself or where its `.git` file points. */
async function keepsHistoryInside(dir: string): Promise<boolean> {
  const [root, dotGit] = await Promise.all([fs.realpath(dir), fs.realpath(path.join(dir, '.git'))]);
  let gitDir = dotGit;
  if ((await fs.stat(dotGit)).isFile()) {
    const pointer = (await fs.readFile(dotGit, 'utf8'))
      .replace(/^gitdir: /, '')
      .replace(/[\r\n]+$/, '');
    gitDir = await fs.realpath(path.resolve(dir, pointer));
  }
  return gitDir.startsWith(`${root}${path.sep}`);
}

/** Whether something stands at any of `filePaths` in `dir`. */
async function isAnyOccupied(dir: string, filePaths: readonly string[]): Promise<boolean> {
  for (const filePath of filePaths) if (await isOccupied(dir, filePath)) return true;
  return false;
}

/**
 * Finds what `change` takes from the checkout of `submodule`, and from the
 * submodules inside it at any depth, that nothing else keeps. A clean checkout,
 * one with commits of its own, and an empty directory lose nothing.
 */
export async function findEndangeredSubmodules(
  root: string,
  submodule: string,
  change: CheckoutChange,
  runner: GitRunner,
  ctx?: Context,
): Promise<EndangeredSubmodule[]> {
  const dir = path.join(root, submodule);
  if (!(await lstatIfPresent(dir))?.isDirectory()) return [];
  const writes = change.deleted ? [] : change.writes;
  const holding = (...holds: SubmoduleHolding[]) => [{ path: submodule, holds }];

  if ((await lstatIfPresent(path.join(dir, '.git'))) === undefined) {
    if (change.deleted) {
      return (await holdsFiles(dir)) ? holding('files, though it is not checked out') : [];
    }
    return (await isAnyOccupied(dir, writes)) ? holding('files where the incoming ones go') : [];
  }

  const written = new Set(writes);
  const writtenDirectories = new Set(writes.flatMap(ancestorsOf));
  /** Whether `change` deletes whatever stands at `entry`: with a directory above it, or for a file there. */
  const isReplaced = (entry: string) =>
    change.deleted === true || [entry, ...ancestorsOf(entry)].some((p) => written.has(p));
  const writesInside = (directory: string) =>
    writes.filter((file) => file.startsWith(`${directory}/`));

  const holds = new Set<SubmoduleHolding>();
  /** Repositories git does not enter, with a file going into them. */
  const enteredRepositories: string[] = [];
  const status = await readNulRecords(
    ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--ignored'],
    (record) => {
      const entry = parseStatusRecord(record);
      if (entry === undefined) return;
      if (change.deleted) holds.add(entry.holding);
      else if (!entry.onDisk) return;
      else if (isReplaced(entry.path)) holds.add('files where the incoming ones go');
      else if (writtenDirectories.has(entry.path)) {
        // A file where a directory goes is replaced; a repository there is written into.
        if (entry.holding === 'a nested repository') enteredRepositories.push(entry.path);
        else holds.add('files where the incoming ones go');
      }
    },
    { ...SUBMODULE_READ, cwd: dir, allowNonZeroExit: [128] },
    runner,
    ctx,
  );
  if (status.exitCode !== 0) {
    return change.deleted || (await isAnyOccupied(dir, writes))
      ? holding('contents git cannot read')
      : [];
  }
  for (const repository of enteredRepositories) {
    if (await isAnyOccupied(dir, writesInside(repository))) {
      holds.add('files where the incoming ones go');
    }
  }
  if (change.deleted && (await keepsHistoryInside(dir))) holds.add('its history');

  const found: EndangeredSubmodule[] = holds.size > 0 ? holding(...holds) : [];
  for (const inner of await listSubmodulePaths(dir, runner, ctx, SUBMODULE_READ)) {
    const innerChange: CheckoutChange | undefined = isReplaced(inner)
      ? { deleted: true }
      : writtenDirectories.has(inner)
        ? { writes: writesInside(inner).map((file) => file.slice(inner.length + 1)) }
        : undefined;
    if (innerChange === undefined) continue;
    found.push(
      ...(await findEndangeredSubmodules(root, `${submodule}/${inner}`, innerChange, runner, ctx)),
    );
  }
  return found;
}
