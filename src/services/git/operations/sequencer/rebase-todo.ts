/**
 * @fileoverview Reads the todo list of a stopped rebase for what its remaining
 * commands can write to the working tree, whether the server or a person
 * started the rebase or edited the list.
 * @module services/git/operations/sequencer/rebase-todo
 */

/** What a list of todo commands writes files from. */
export interface RebaseTodo {
  /** The commits it replays, as named in the list. */
  commits: string[];
  /** A command this parser does not know is in the list, so the rest may be incomplete. */
  hasUnknown: boolean;
  /** The labels it creates on the way. */
  labels: string[];
  /** The labels or revisions it resets to or merges. */
  targets: string[];
}

/** git's one-letter forms, with the commands they stand for. */
const SHORT_COMMANDS: ReadonlyMap<string, string> = new Map([
  ['p', 'pick'],
  ['r', 'reword'],
  ['e', 'edit'],
  ['s', 'squash'],
  ['f', 'fixup'],
  ['x', 'exec'],
  ['b', 'break'],
  ['l', 'label'],
  ['t', 'reset'],
  ['m', 'merge'],
  ['u', 'update-ref'],
  ['d', 'drop'],
]);

/**
 * Parses a `git-rebase-todo`. An `exec` counts as writing nothing: what a
 * command does to the working tree is its own affair, before and after the stop
 * alike. A comment line under a custom `core.commentChar` counts as unknown,
 * which only makes a caller look at more files than it had to.
 */
export function parseRebaseTodo(todo: string): RebaseTodo {
  const parsed: RebaseTodo = { commits: [], hasUnknown: false, labels: [], targets: [] };
  for (const raw of todo.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const [name = ''] = line.split(/\s/, 1);
    const args = line.slice(name.length).trim();
    switch (SHORT_COMMANDS.get(name) ?? name) {
      case 'pick':
      case 'reword':
      case 'edit':
      case 'squash':
      case 'fixup': {
        // `fixup -C <commit>` and `fixup -c <commit>` take the message of the commit they fold.
        const [, commit] = /^(?:-[Cc]\s*)?([^\s-]\S*)/.exec(args) ?? [];
        if (commit === undefined) parsed.hasUnknown = true;
        else parsed.commits.push(commit);
        break;
      }
      case 'merge': {
        // `merge [-C <commit> | -c <commit>] <label>… [# <subject>]`; more than one label is an octopus.
        const [, commit, heads = ''] = /^(?:-[Cc]\s*(\S+)\s*)?(.*)$/.exec(args) ?? [];
        if (commit !== undefined) parsed.commits.push(commit);
        for (const head of heads.split(/\s+/)) {
          if (head === '#') break;
          if (head !== '') parsed.targets.push(head);
        }
        break;
      }
      case 'reset': {
        // A `[new root]` holds no files, so moving to it writes none.
        const [target = ''] = args.split(/\s/, 1);
        if (!args.startsWith('[new root]')) parsed.targets.push(target);
        break;
      }
      case 'label':
        parsed.labels.push(args.split(/\s/, 1)[0] ?? '');
        break;
      case 'exec':
      case 'break':
      case 'noop':
      case 'drop':
      case 'update-ref':
        break;
      default:
        parsed.hasUnknown = true;
    }
  }
  return parsed;
}
