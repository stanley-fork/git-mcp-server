/**
 * @fileoverview Detection of nested repositories an operation is about to
 * delete or overwrite files in, registered submodules included. A recovery
 * capture records a nested repository as a commit pointer at most, never its
 * history or uncommitted files, so the operation is refused with
 * `nested_repository` before anything changes.
 * @module services/git/nested-repositories
 */

import path from 'node:path';
import type { Context } from '@cyanheads/mcp-ts-core';
import { conflict, type McpError } from '@cyanheads/mcp-ts-core/errors';
import { type GitRunner, LITERAL_PATHSPECS } from './git-runner.js';
import { readNulRecords } from './nul-records.js';
import {
  type CheckoutChange,
  type EndangeredSubmodule,
  findEndangeredSubmodules,
  listSubmodulePaths,
} from './submodule-checkouts.js';
import { ancestorsOf, isOccupied, lstatIfPresent, quotePaths } from './working-tree-paths.js';

const LSTAT_CONCURRENCY = 64;
const TREE_CONCURRENCY = 8;
const PATHS_PER_CALL = 50;

const SUBMODULE_MODE = '160000';

/**
 * True when `dir` holds a `.git` that makes it a repository: a file pointing
 * at one, or a directory with a `HEAD`. Git reads through a stray `.git`
 * directory without one, so its neighbors are ordinary files.
 */
async function isRepositoryRoot(dir: string): Promise<boolean> {
  const dotGit = await lstatIfPresent(path.join(dir, '.git'));
  if (dotGit === undefined) return false;
  return !dotGit.isDirectory() || (await lstatIfPresent(path.join(dir, '.git/HEAD'))) !== undefined;
}

/** Runs `task` over `items`, at most `limit` at a time. */
async function forEachLimited<T>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < items.length; i += limit) {
    await Promise.all(items.slice(i, i + limit).map(task));
  }
}

/** Directories on the way to a set of paths, as they stand on disk. */
export interface PathDirectories {
  /** Standing as a file or symlink where a directory is needed; git replaces it. */
  blocked: string[];
  /** Holding a repository of their own, registered submodules included. */
  repositories: string[];
}

/** Inspects `directories`, relative to `root`. */
async function inspectDirectories(
  root: string,
  directories: ReadonlySet<string>,
): Promise<PathDirectories> {
  const found: PathDirectories = { blocked: [], repositories: [] };
  await forEachLimited([...directories], LSTAT_CONCURRENCY, async (dir) => {
    const stats = await lstatIfPresent(path.join(root, dir));
    if (stats === undefined) return;
    if (!stats.isDirectory()) found.blocked.push(dir);
    else if (await isRepositoryRoot(path.join(root, dir))) found.repositories.push(dir);
  });
  return found;
}

/** Inspects every directory that `filePaths` (relative to `root`) pass through. */
export async function inspectPathDirectories(
  root: string,
  filePaths: readonly string[],
): Promise<PathDirectories> {
  return await inspectDirectories(root, new Set(filePaths.flatMap(ancestorsOf)));
}

/** The repository an operation runs in. */
interface Repository {
  ctx?: Context;
  root: string;
  runner: GitRunner;
}

/** What an operation does to the registered submodules on its paths. */
export interface SubmoduleTreatment {
  /**
   * Set when the operation merges: reads the commits it compares both sides
   * with, or undefined when there is no telling. A file they all have as the
   * other side has it is not written. Where none of them has the submodule, a
   * file the other side has at its path is a conflict, and git keeps the checkout.
   */
  readMergeBases?: () => Promise<readonly string[] | undefined>;
  /** Set when the operation deletes the checkout of a submodule at an incoming path. */
  removes?: boolean;
  /** The commits or trees it writes files from. */
  trees: readonly string[];
}

/** What an operation writes, and the nested repositories found near it. */
export interface NestedRepositoryProbe extends Repository {
  incomingPaths: readonly string[];
  /** See `CaptureFilesOptions.incomingTrees`. */
  incomingTrees: readonly string[] | undefined;
  /** Repositories on the way to an incoming path (`PathDirectories.repositories`). */
  onIncomingPaths: readonly string[];
  submodules: SubmoduleTreatment;
  /** Repositories git lists as untracked at or under an incoming path. */
  untracked: readonly string[];
}

/** What an operation would destroy. */
export interface EndangeredRepositories {
  repositories: string[];
  submodules: EndangeredSubmodule[];
}

/** Whether a tree entry (`<mode> <type> <object>`) is a submodule. */
const isSubmoduleEntry = (entry: string): boolean => entry.startsWith(`${SUBMODULE_MODE} `);

/** Calls `onEntry` with every entry of `tree` at or under `paths`, submodules included. */
async function readTree(
  { ctx, root, runner }: Repository,
  tree: string,
  paths: readonly string[],
  onEntry: (filePath: string, entry: string) => void,
): Promise<void> {
  const listing = ['ls-tree', '-r', '-z', '--full-tree', '--end-of-options', tree];
  for (let i = 0; i < paths.length; i += PATHS_PER_CALL) {
    await readNulRecords(
      [...listing, ...paths.slice(i, i + PATHS_PER_CALL)],
      // `<mode> <type> <object>\t<path>`
      (record) => {
        const entryEnd = record.indexOf('\t');
        onEntry(record.slice(entryEnd + 1), record.slice(0, entryEnd));
      },
      { cwd: root, env: LITERAL_PATHSPECS },
      runner,
      ctx,
    );
  }
}

/** Returns the paths among `wanted` at or under `paths` where one of `trees` holds a file. */
async function findFilesInTrees(
  repository: Repository,
  trees: readonly string[],
  paths: readonly string[],
  wanted: ReadonlySet<string>,
): Promise<Set<string>> {
  const files = new Set<string>();
  const lookups = [...new Set(paths)];
  if (lookups.length === 0) return files;
  await forEachLimited([...new Set(trees)], TREE_CONCURRENCY, (tree) =>
    readTree(repository, tree, lookups, (filePath, entry) => {
      if (!isSubmoduleEntry(entry) && wanted.has(filePath)) files.add(filePath);
    }),
  );
  return files;
}

/** Returns the paths among `files` that every one of `trees` has the same entry at. */
async function findCommonFiles(
  repository: Repository,
  trees: readonly string[],
  files: ReadonlySet<string>,
): Promise<Set<string>> {
  const [first, ...rest] = await Promise.all(
    trees.map(async (tree) => {
      const entries = new Map<string, string>();
      await readTree(repository, tree, [...files], (filePath, entry) => {
        if (files.has(filePath)) entries.set(filePath, entry);
      });
      return entries;
    }),
  );
  const common = [...(first ?? [])].filter(([filePath, entry]) =>
    rest.every((entries) => entries.get(filePath) === entry),
  );
  return new Set(common.map(([filePath]) => filePath));
}

/** The incoming paths at `repository` or a directory above it: a file at any of them replaces it. */
function pathsReplacing(repository: string, incoming: ReadonlySet<string>): string[] {
  return [...ancestorsOf(repository), repository].filter((p) => incoming.has(p));
}

/**
 * Returns the nested repositories the operation deletes (an incoming file
 * replaces the repository or a directory holding it) or overwrites something
 * in. Passing are a path the incoming trees record as a submodule or only
 * delete (git keeps the directory for both), a file added where nothing
 * stands, and a repository created over files this one tracks, whose contents
 * a capture does hold. A registered submodule passes when nothing in its
 * checkout would be lost: see `findEndangeredSubmodules`.
 */
export async function findEndangeredRepositories(
  probe: NestedRepositoryProbe,
): Promise<EndangeredRepositories> {
  const incoming = new Set(probe.incomingPaths);
  const registered = await listSubmodulePaths(probe.root, probe.runner, probe.ctx);
  return {
    repositories: await findPlainRepositories(probe, incoming, new Set(registered)),
    submodules: await findSubmodules(probe, incoming, registered),
  };
}

/** The endangered repositories that are no registered submodule, nor inside one. */
async function findPlainRepositories(
  probe: NestedRepositoryProbe,
  incoming: ReadonlySet<string>,
  registered: ReadonlySet<string>,
): Promise<string[]> {
  const { ctx, incomingTrees, root, runner } = probe;
  const isPlain = (repository: string) =>
    ![repository, ...ancestorsOf(repository)].some((p) => registered.has(p));
  const onIncomingPaths = probe.onIncomingPaths.filter(isPlain);
  const candidates = [...new Set([...onIncomingPaths, ...probe.untracked.filter(isPlain)])];
  if (candidates.length === 0) return [];

  const onPath = new Set(onIncomingPaths);
  const overTracked = new Set<string>();
  for (let i = 0; i < onIncomingPaths.length; i += PATHS_PER_CALL) {
    await readNulRecords(
      ['ls-files', '--cached', '-z', '--', ...onIncomingPaths.slice(i, i + PATHS_PER_CALL)],
      (tracked) => {
        for (const dir of ancestorsOf(tracked)) if (onPath.has(dir)) overTracked.add(dir);
      },
      { cwd: root, env: LITERAL_PATHSPECS },
      runner,
      ctx,
    );
  }

  /** Files the incoming trees hold at or around the candidates; `undefined` counts every incoming path. */
  const incomingFiles =
    incomingTrees !== undefined
      ? await findFilesInTrees(
          probe,
          incomingTrees,
          candidates.flatMap((repo) => [...pathsReplacing(repo, incoming), repo]),
          incoming,
        )
      : undefined;
  const isWrittenAsFile = (filePath: string) => incomingFiles?.has(filePath) ?? true;

  const isEndangered = async (repository: string) => {
    if (pathsReplacing(repository, incoming).some(isWrittenAsFile)) return true;
    if (overTracked.has(repository)) return false;
    for (const filePath of incoming) {
      if (!filePath.startsWith(`${repository}/`) || !isWrittenAsFile(filePath)) continue;
      if (await isOccupied(root, filePath)) return true;
    }
    return false;
  };

  const endangered: string[] = [];
  for (const repository of candidates) {
    if (await isEndangered(repository)) endangered.push(repository);
  }
  return endangered.sort();
}

/** The endangered ones among the submodules the index registers, and those inside them. */
async function findSubmodules(
  probe: NestedRepositoryProbe,
  incoming: ReadonlySet<string>,
  registered: readonly string[],
): Promise<EndangeredSubmodule[]> {
  const { ctx, root, runner } = probe;
  const { readMergeBases, removes = false, trees } = probe.submodules;
  if (registered.length === 0) return [];

  const incomingInside = new Map<string, string[]>(registered.map((p) => [p, []]));
  for (const filePath of incoming) {
    for (const dir of ancestorsOf(filePath)) incomingInside.get(dir)?.push(filePath);
  }
  const inTheWay = [...incomingInside]
    .map(([submodule, inside]) => ({
      submodule,
      inside,
      replacing: pathsReplacing(submodule, incoming),
    }))
    .filter(({ inside, replacing }) => inside.length > 0 || replacing.length > 0);
  const files = await findFilesInTrees(
    probe,
    trees,
    inTheWay.flatMap(({ inside, replacing, submodule }) =>
      inside.length > 0 ? [...replacing, submodule] : replacing,
    ),
    incoming,
  );
  const bases = files.size > 0 ? await readMergeBases?.() : undefined;
  if (bases !== undefined && bases.length > 0) {
    // The incoming paths compare the two sides, so they also list what only this one changed.
    const untouched = await findCommonFiles(probe, [...bases, ...trees], files);
    for (const filePath of untouched) files.delete(filePath);
  }

  const endangered: EndangeredSubmodule[] = [];
  for (const { inside, replacing, submodule } of inTheWay) {
    const replacedBy = replacing.filter((filePath) => files.has(filePath));
    const deleted = replacedBy.length > 0 || (removes && incoming.has(submodule));
    const written = inside.filter((filePath) => files.has(filePath));
    if (!deleted && written.length === 0) continue;
    const change: CheckoutChange = deleted
      ? { deleted }
      : { writes: written.map((filePath) => filePath.slice(submodule.length + 1)) };
    const found = await findEndangeredSubmodules(root, submodule, change, runner, ctx);
    if (found.length === 0) continue;

    // A file at a directory above can still delete it: with some strategies, git makes room for it.
    if (bases !== undefined && replacedBy.length === 1 && replacedBy[0] === submodule) {
      if (!(await isSubmoduleIn(probe, bases, submodule))) continue;
    }
    endangered.push(...found);
  }
  return endangered;
}

/** Whether one of `trees` records a submodule at `submodule`. */
async function isSubmoduleIn(
  repository: Repository,
  trees: readonly string[],
  submodule: string,
): Promise<boolean> {
  let recorded = false;
  for (const tree of trees) {
    await readTree(repository, tree, [submodule], (_filePath, entry) => {
      if (isSubmoduleEntry(entry)) recorded = true;
    });
  }
  return recorded;
}

/**
 * Lists the directories under `root` that hold both a repository of their own
 * and files `root` tracks. Git counts such a worktree clean and deletes the
 * repository with it. Finds none in a worktree git cannot read, which git
 * refuses to remove itself.
 */
export async function findRepositoriesOverTrackedFiles(
  root: string,
  runner: GitRunner,
  ctx: Context,
): Promise<string[]> {
  const directories = new Set<string>();
  const res = await readNulRecords(
    ['ls-files', '--cached', '-z'],
    (tracked) => {
      // Outward from the file, up to a directory an earlier one brought in with all above it.
      let end = tracked.lastIndexOf('/');
      while (end > 0 && !directories.has(tracked.slice(0, end))) {
        directories.add(tracked.slice(0, end));
        end = tracked.lastIndexOf('/', end - 1);
      }
    },
    { cwd: root, allowNonZeroExit: [128] },
    runner,
    ctx,
  );
  if (res.exitCode !== 0) return [];
  return (await inspectDirectories(root, directories)).repositories;
}

/** The recovery of a refusal that names `submodules`, and `repositories` beside them. */
function submoduleRecoveryHint(
  repositories: readonly string[],
  submodules: readonly EndangeredSubmodule[],
): string {
  const canStash = ({ holds }: EndangeredSubmodule) =>
    holds.every((holding) => holding === 'edited, staged, or untracked files');
  const stashable = submodules.filter(canStash).map((submodule) => submodule.path);
  const others = submodules.filter((submodule) => !canStash(submodule)).map((s) => s.path);
  const moveAway = 'outside this working tree and leave an empty directory in its place';

  const steps: string[] = [];
  if (repositories.length > 0) {
    const noun = repositories.length === 1 ? 'repository' : 'repositories';
    steps.push(`Move the nested ${noun} ${quotePaths(repositories)} outside this working tree.`);
  }
  if (stashable.length > 0) {
    steps.push(
      `For submodule ${quotePaths(stashable)}, call git_stash { mode: 'push', includeUntracked: true } with path set to its directory, or move the directory ${moveAway}.`,
    );
  }
  if (others.length > 0) {
    steps.push(`Move the directory of submodule ${quotePaths(others)} ${moveAway}.`);
  }
  return `${steps.join(' ')} Then retry.`;
}

/**
 * The `nested_repository` refusal `tool` throws, naming `repositories` and
 * `submodules` in `data.paths`. Without submodules, the recovery is the one the
 * tool declares.
 */
export function nestedRepositoryError(
  tool: string,
  repositories: readonly string[],
  submodules: readonly EndangeredSubmodule[] = [],
): McpError {
  const named: string[] = [];
  if (repositories.length > 0) {
    const noun = repositories.length === 1 ? 'repository' : 'repositories';
    named.push(`the nested ${noun} ${quotePaths(repositories)}`);
  }
  if (submodules.length > 0) {
    const noun = submodules.length === 1 ? 'submodule' : 'submodules';
    const each = submodules.map((s) => `"${s.path}" (which holds ${s.holds.join(' and ')})`);
    named.push(`the ${noun} ${each.join(', ')}`);
  }
  const paths = [...repositories, ...submodules.map((submodule) => submodule.path)].sort();
  return conflict(
    `${tool} would delete or overwrite files in ${named.join(' and ')}, and a recovery capture cannot hold ${paths.length === 1 ? 'it' : 'them'}. The working tree was not changed.`,
    {
      reason: 'nested_repository',
      paths,
      ...(submodules.length > 0
        ? { recovery: { hint: submoduleRecoveryHint(repositories, submodules) } }
        : {}),
    },
  );
}
