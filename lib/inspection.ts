import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, type Dir } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { Text } from './contract.ts';
import { InspectionRefused, storage, type StorageFailed } from './errors.ts';

const FILE_LIMIT = 64 * 1024, BYTE_BUDGET = 192 * 1024, RECORD_LIMIT = 128, DIRECTORY_SCAN_LIMIT = 1000, DIRECTORY_ENTRY_LIMIT = 200;
const SEARCH_MATCH_LIMIT = 20, SEARCH_EXCERPT_LEAD = 80, SEARCH_EXCERPT_LENGTH = 400;
export const INSPECTION_CALL_LIMIT = 24;

type PathKind = 'file' | 'directory';
interface DirectoryEntry { readonly name: string; readonly kind: PathKind }
export type ObservationDigests = Readonly<Record<string, string>>;
export interface Inspection {
  readFile(name: string): { path: string; text: string };
  listDir(name: string): { path: string; entries: DirectoryEntry[] };
  searchText(name: string, query: string): { path: string; matches: { line: number; excerpt: string }[]; truncated: boolean };
}

const RepoPathInput = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(512),
  Schema.makeFilter(name => !isAbsolute(name) || 'expected a workspace-relative path'),
);
const SearchQuery = Text.check(
  Schema.isMaxLength(256),
  Schema.makeFilter(query => !/[\r\n]/.test(query) || 'expected a single line'),
);
const isRepoPathInput = Schema.is(RepoPathInput);
export const isSearchQuery = Schema.is(SearchQuery);

const refuse = (message: string) => new InspectionRefused({ message });
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const visible = (name: string) => !name.startsWith('.') && !/[\x00-\x1f\x7f\\:]/.test(name);
const directoryDigest = (entries: ReadonlyArray<DirectoryEntry>) => hash(JSON.stringify(entries));
const byName = (left: DirectoryEntry, right: DirectoryEntry) => left.name < right.name ? -1 : Number(left.name !== right.name);

export const repoPath = Effect.fnUntraced(function* (name: unknown): Effect.fn.Return<string, InspectionRefused> {
  if (!isRepoPathInput(name)) return yield* refuse('Expected a workspace-relative path');
  const parts = name.split('/').filter(part => part && part !== '.');
  if (parts.some(part => !visible(part))) return yield* refuse('Hidden paths and parent traversal are not inspectable');
  return parts.join('/') || '.';
});

export const locate = Effect.fnUntraced(function* (root: string, name: string, kind: PathKind): Effect.fn.Return<string, InspectionRefused> {
  const path = resolve(root, name);
  const rel = relative(root, path);
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return yield* refuse('Path is outside the workspace');
  const unsafe = refuse(`Expected an existing ${kind} without symlinks: ${name}`);
  const real = yield* Effect.try({ try: () => realpathSync(path), catch: () => unsafe });
  const stat = yield* Effect.try({ try: () => lstatSync(path), catch: () => unsafe });
  if (real !== path || (kind === 'file' ? !stat.isFile() : !stat.isDirectory())) return yield* unsafe;
  return path;
});

export const inspectionScopeEffect = Effect.fnUntraced(function* (root: string, name: string) {
  const scope = yield* repoPath(name);
  yield* locate(root, scope, 'directory');
  return scope;
});

const readBounded = Effect.fnUntraced(function* (fd: number, limit: number): Effect.fn.Return<Buffer, InspectionRefused | StorageFailed> {
  const tooLarge = refuse(`Expected a regular text file ≤${limit / 1024} KiB`);
  const stat = yield* storage(() => fstatSync(fd));
  if (!stat.isFile() || stat.size > limit) return yield* tooLarge;
  const data = Buffer.alloc(limit + 1);
  let size = 0;
  while (size < data.length) {
    const read = yield* storage(() => readSync(fd, data, size, data.length - size, null));
    if (!read) break;
    size += read;
  }
  if (size > limit) return yield* tooLarge;
  return data.subarray(0, size);
});

const readEntries = Effect.fnUntraced(function* (dir: Dir): Effect.fn.Return<DirectoryEntry[], InspectionRefused | StorageFailed> {
  const tooLarge = refuse('Directory is too large to list; use a narrower path');
  const entries: DirectoryEntry[] = [];
  let scanned = 0;
  for (let entry = yield* storage(() => dir.readSync()); entry; entry = yield* storage(() => dir.readSync())) {
    if (++scanned > DIRECTORY_SCAN_LIMIT) return yield* tooLarge;
    if (!visible(entry.name) || !(entry.isDirectory() || entry.isFile())) continue;
    if (entries.length === DIRECTORY_ENTRY_LIMIT) return yield* tooLarge;
    entries.push({ name: entry.name, kind: entry.isDirectory() ? 'directory' : 'file' });
  }
  return entries.sort(byName);
});

export const fileBytes = (root: string, name: string, limit = FILE_LIMIT) => Effect.acquireUseRelease(
  Effect.flatMap(locate(root, name, 'file'), path => storage(() => openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK))),
  fd => readBounded(fd, limit),
  fd => Effect.ignore(storage(() => closeSync(fd))),
);

export const directoryEntries = (root: string, name: string) => Effect.acquireUseRelease(
  Effect.flatMap(locate(root, name, 'directory'), path => storage(() => opendirSync(path))),
  readEntries,
  dir => Effect.ignore(storage(() => dir.closeSync())),
);

const currentDigest = Effect.fnUntraced(function* (root: string, key: string) {
  const colon = key.indexOf(':'), kind = key.slice(0, colon), path = yield* repoPath(key.slice(colon + 1));
  return kind === 'file' ? hash(yield* fileBytes(root, path)) : directoryDigest(yield* directoryEntries(root, path));
});

export function findMatches(text: string, query: string) {
  const matches: { line: number; excerpt: string }[] = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const offset = line.indexOf(query);
    if (offset < 0) continue;
    if (matches.length === SEARCH_MATCH_LIMIT) return { matches, truncated: true };
    const start = Math.max(0, offset - SEARCH_EXCERPT_LEAD);
    matches.push({ line: index + 1, excerpt: line.slice(start, start + SEARCH_EXCERPT_LENGTH) });
  }
  return { matches, truncated: false };
}

export const decodeText = (data: Buffer) => {
  const notText = refuse('Expected a UTF-8 text file');
  if (data.includes(0)) return Effect.fail(notText);
  return Effect.try({ try: () => new TextDecoder('utf-8', { fatal: true }).decode(data), catch: () => notText });
};

export const changedObservationEffect = Effect.fnUntraced(function* (root: string, observations: ObservationDigests = {}) {
  for (const [key, digest] of Object.entries(observations)) {
    const current = yield* Effect.result(currentDigest(root, key));
    if (Result.isFailure(current) || current.success !== digest) return key.slice(key.indexOf(':') + 1);
  }
  return undefined;
});

export function changedObservation(root: string, observations: ObservationDigests = {}) {
  return Effect.runSync(changedObservationEffect(root, observations));
}

export function createInspection(root: string, scope: string, accepted: ObservationDigests = {}) {
  const observations: Record<string, string> = { ...accepted };
  let records = Object.keys(observations).length, calls = 0, bytes = 0;

  const checkedPath = Effect.fnUntraced(function* (name: string) {
    if (++calls > INSPECTION_CALL_LIMIT) return yield* refuse('Inspection call budget exhausted');
    const path = yield* repoPath(name);
    if (scope !== '.' && path !== scope && !path.startsWith(scope + '/')) return yield* refuse('Path is outside the inspection scope');
    return path;
  });
  const remember = Effect.fnUntraced(function* (kind: PathKind, path: string, digest: string, cost: number) {
    bytes += cost;
    if (bytes > BYTE_BUDGET) return yield* refuse('Inspection byte budget exhausted');
    const key = `${kind}:${path}`;
    if (!Object.hasOwn(observations, key)) {
      if (records >= RECORD_LIMIT) return yield* refuse('Run inspection evidence budget exhausted; start with a narrower scope');
      observations[key] = digest;
      records++;
    } else if (observations[key] !== digest) {
      return yield* refuse(`Inspected evidence changed: ${path}`);
    }
  });
  const readText = Effect.fnUntraced(function* (path: string) {
    const data = yield* fileBytes(root, path);
    const text = yield* decodeText(data);
    yield* remember('file', path, hash(data), data.length);
    return text;
  });

  const readFile = Effect.fn('inspection.readFile')(function* (name: string) {
    const path = yield* checkedPath(name);
    return { path, text: yield* readText(path) };
  });
  const listDir = Effect.fn('inspection.listDir')(function* (name: string) {
    const path = yield* checkedPath(name);
    const entries = yield* directoryEntries(root, path);
    yield* remember('directory', path, directoryDigest(entries), Buffer.byteLength(JSON.stringify(entries)));
    return { path, entries };
  });
  const searchText = Effect.fn('inspection.searchText')(function* (name: string, query: string) {
    const path = yield* checkedPath(name);
    if (!isSearchQuery(query)) return yield* refuse('Expected a nonempty literal query (≤256 characters) on one line');
    return { path, ...findMatches(yield* readText(path), query) };
  });

  const tools: Inspection = {
    readFile: name => Effect.runSync(readFile(name)),
    listDir: name => Effect.runSync(listDir(name)),
    searchText: (name, query) => Effect.runSync(searchText(name, query)),
  };
  return { observations, tools };
}
