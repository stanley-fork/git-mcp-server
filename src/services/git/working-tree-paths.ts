/**
 * @fileoverview Questions about repository-relative paths and what stands at
 * them on disk, asked before an operation writes there.
 * @module services/git/working-tree-paths
 */

import fs from 'node:fs/promises';
import path from 'node:path';

/** Returns every directory above `filePath`, outermost first. */
export function ancestorsOf(filePath: string): string[] {
  const segments = filePath.split('/');
  return segments.slice(1).map((_, i) => segments.slice(0, i + 1).join('/'));
}

/** The paths as a message lists them: each in quotes, separated by commas. */
export function quotePaths(paths: readonly string[]): string {
  return paths.map((p) => `"${p}"`).join(', ');
}

/** `lstat` that answers `undefined` when nothing exists at the path. */
export async function lstatIfPresent(target: string) {
  try {
    return await fs.lstat(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    throw error;
  }
}

/**
 * Whether writing `filePath` under `root` replaces something: an entry at the
 * path, or a file or symlink where it needs a directory.
 */
export async function isOccupied(root: string, filePath: string): Promise<boolean> {
  for (const directory of ancestorsOf(filePath)) {
    const stats = await lstatIfPresent(path.join(root, directory));
    if (stats === undefined) return false;
    if (!stats.isDirectory()) return true;
  }
  return (await lstatIfPresent(path.join(root, filePath))) !== undefined;
}
