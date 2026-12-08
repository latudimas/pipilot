import { execFileSync } from 'node:child_process';
import * as Effect from 'effect/Effect';
import * as Predicate from 'effect/Predicate';
import { GitFailed, messageOf } from './errors.ts';

const OUTPUT_LIMIT = 32 * 1024 * 1024, STDERR_PREVIEW = 400;
export const RUN_DIRECTORY = '.pipilot';

export interface AddedLine { readonly path: string; readonly text: string }
export interface StagedChanges { readonly paths: ReadonlyArray<string>; readonly added: ReadonlyArray<AddedLine> }

const failure = (args: ReadonlyArray<string>, cause: unknown) => {
  const stderr = Predicate.hasProperty(cause, 'stderr') ? String(cause.stderr).trim().slice(0, STDERR_PREVIEW) : '';
  return new GitFailed({ message: `git ${args[0] ?? ''} failed: ${stderr || messageOf(cause)}` });
};

const git = (root: string, args: ReadonlyArray<string>, input?: string) => Effect.try({
  try: () => execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd: root,
    encoding: 'utf8',
    input,
    maxBuffer: OUTPUT_LIMIT,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
  }),
  catch: cause => failure(args, cause),
});

const outsideRunDirectory = (path: string) => path !== RUN_DIRECTORY && !path.startsWith(RUN_DIRECTORY + '/');

export const repositoryRoot = Effect.fnUntraced(function* (root: string) {
  return (yield* git(root, ['rev-parse', '--show-toplevel'])).trim();
});

export const headCommit = Effect.fnUntraced(function* (root: string) {
  return (yield* git(root, ['rev-parse', '--verify', 'HEAD'])).trim();
});

export const headSubject = Effect.fnUntraced(function* (root: string) {
  return (yield* git(root, ['log', '-1', '--format=%s'])).trim();
});

export const changedPaths = Effect.fnUntraced(function* (root: string) {
  const output = yield* git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
  const paths = output.split('\0').filter(Boolean).map(entry => entry.slice(3));
  return [...new Set(paths)].filter(outsideRunDirectory).sort();
});

const parseAdded = (diff: string) => {
  const added: AddedLine[] = [];
  let path: string | undefined;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) path = line === '+++ /dev/null' ? undefined : line.slice(6);
    else if (line.startsWith('diff --git ')) path = undefined;
    else if (path !== undefined && line.startsWith('+')) added.push({ path, text: line.slice(1) });
  }
  return added;
};

export const stage = Effect.fnUntraced(function* (root: string, paths: ReadonlyArray<string>) {
  if (paths.length) yield* git(root, ['add', '-A', '--', ...paths]);
  const diff = yield* git(root, ['diff', '--cached', '--no-color', '--no-ext-diff', '--no-renames', '--unified=0']);
  const staged = (yield* git(root, ['diff', '--cached', '--name-only', '-z', '--no-renames'])).split('\0').filter(Boolean);
  const changes: StagedChanges = { paths: staged, added: parseAdded(diff) };
  return changes;
});

export const unstage = (root: string) => Effect.asVoid(git(root, ['reset', '-q']));

const DIFF_FLAGS = ['--no-color', '--no-ext-diff', '--no-renames'];

export interface BoundedDiff { readonly text: string; readonly truncated: boolean; readonly bytes: number }
const bounded = (text: string, limit: number): BoundedDiff => {
  const bytes = Buffer.byteLength(text);
  if (bytes <= limit) return { text, truncated: false, bytes };
  return { text: Buffer.from(text).subarray(0, limit).toString('utf8').replace(/\uFFFD$/, ''), truncated: true, bytes };
};

export const stagedDiff = Effect.fnUntraced(function* (root: string, limit: number) {
  return bounded(yield* git(root, ['diff', '--cached', ...DIFF_FLAGS]), limit);
});

export const rangeDiff = Effect.fnUntraced(function* (root: string, base: string, limit: number) {
  return bounded(yield* git(root, ['diff', ...DIFF_FLAGS, base, 'HEAD', '--', '.', `:(exclude)${RUN_DIRECTORY}`]), limit);
});

export const rangeChanges = Effect.fnUntraced(function* (root: string, base: string) {
  const pathspec = ['--', '.', `:(exclude)${RUN_DIRECTORY}`];
  const diff = yield* git(root, ['diff', ...DIFF_FLAGS, '--unified=0', base, 'HEAD', ...pathspec]);
  const paths = (yield* git(root, ['diff', '--name-only', '-z', '--no-renames', base, 'HEAD', ...pathspec])).split('\0').filter(Boolean);
  const changes: StagedChanges = { paths, added: parseAdded(diff) };
  return changes;
});

export const rangeMessages = Effect.fnUntraced(function* (root: string, base: string) {
  const output = yield* git(root, ['log', '--format=%H%x00%B%x00', `${base}..HEAD`]);
  const parts = output.split('\0');
  const messages: Array<{ readonly commit: string; readonly message: string }> = [];
  for (let index = 0; index + 1 < parts.length; index += 2) {
    messages.push({ commit: (parts[index] ?? '').trim(), message: (parts[index + 1] ?? '').trim() });
  }
  return messages;
});

export const commit = Effect.fnUntraced(function* (root: string, message: string) {
  yield* git(root, ['commit', '-q', '-F', '-'], message);
  return yield* headCommit(root);
});
