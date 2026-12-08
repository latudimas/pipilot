import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import { attempt } from './effect.ts';

const FILE_LIMIT = 64 * 1024, BYTE_BUDGET = 192 * 1024, RECORD_LIMIT = 128;
export const INSPECTION_CALL_LIMIT = 24;
type PathKind = 'file' | 'directory';
interface DirectoryEntry { name: string; kind: PathKind }
export type ObservationDigests = Record<string, string>;
export type Inspection = ReturnType<typeof createInspection>['tools'];

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const visible = (name: string) => !name.startsWith('.') && !/[\x00-\x1f\x7f\\:]/.test(name);

function repoPath(name: unknown) {
  if (typeof name !== 'string' || !name || name.length > 512 || isAbsolute(name)) throw new Error('Expected a workspace-relative path');
  const parts = name.split('/').filter(part => part && part !== '.');
  if (parts.some(part => !visible(part))) throw new Error('Hidden paths and parent traversal are not inspectable');
  return parts.join('/') || '.';
}
function locate(root: string, name: string, kind: PathKind) {
  const path = resolve(root, name);
  const rel = relative(root, path);
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error('Path is outside the workspace');
  try {
    if (realpathSync(path) !== path) throw new Error();
    const stat = lstatSync(path);
    if (kind === 'file' ? !stat.isFile() : !stat.isDirectory()) throw new Error();
  } catch { throw new Error(`Expected an existing ${kind} without symlinks: ${name}`); }
  return path;
}
export function inspectionScope(root: string, name: string) {
  const scope = repoPath(name);
  locate(root, scope, 'directory');
  return scope;
}

function file(root: string, name: string) {
  return Effect.acquireUseRelease(
    attempt(() => openSync(locate(root, name, 'file'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)),
    fd => attempt(() => {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > FILE_LIMIT) throw new Error('Expected a regular text file ≤64 KiB');
      const data = Buffer.alloc(FILE_LIMIT + 1);
      let size = 0;
      while (size < data.length) {
        const n = readSync(fd, data, size, data.length - size, null);
        if (!n) break;
        size += n;
      }
      if (size > FILE_LIMIT) throw new Error('Expected a regular text file ≤64 KiB');
      return data.subarray(0, size);
    }),
    fd => attempt(() => closeSync(fd)),
  );
}
function directory(root: string, name: string) {
  return Effect.acquireUseRelease(
    attempt(() => opendirSync(locate(root, name, 'directory'))),
    dir => attempt(() => {
      const entries: DirectoryEntry[] = [];
      let scanned = 0;
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (++scanned > 1000) throw new Error('Directory is too large to list; use a narrower path');
        if (!visible(entry.name) || !(entry.isDirectory() || entry.isFile())) continue;
        if (entries.length === 200) throw new Error('Directory is too large to list; use a narrower path');
        entries.push({ name: entry.name, kind: entry.isDirectory() ? 'directory' : 'file' });
      }
      return entries.sort((a, b) => a.name < b.name ? -1 : Number(a.name !== b.name));
    }),
    dir => attempt(() => dir.closeSync()),
  );
}
const directoryDigest = (entries: DirectoryEntry[]) => hash(JSON.stringify(entries));

// Keys are controller-generated, never taken from a worker's claims or citations.
export function changedObservationEffect(root: string, observations: ObservationDigests = {}) {
  return Effect.gen(function* () {
    for (const [key, digest] of Object.entries(observations)) {
      const colon = key.indexOf(':'), kind = key.slice(0, colon), name = key.slice(colon + 1);
      const current = yield* Effect.result(attempt(() => repoPath(name)).pipe(
        Effect.flatMap(path => kind === 'file' ? Effect.map(file(root, path), hash) : Effect.map(directory(root, path), directoryDigest)),
      ));
      // Missing, moved, unreadable, or no longer safe observations are stale.
      if (Result.isFailure(current) || current.success !== digest) return name;
    }
  });
}

export function changedObservation(root: string, observations: ObservationDigests = {}) {
  return Effect.runSync(changedObservationEffect(root, observations));
}

export function createInspection(root: string, scope: string, accepted: ObservationDigests = {}) {
  const observations = { ...accepted };
  let records = Object.keys(observations).length, calls = 0, bytes = 0;
  function checkedPath(name: string) {
    if (++calls > INSPECTION_CALL_LIMIT) throw new Error('Inspection call budget exhausted');
    const path = repoPath(name);
    if (scope !== '.' && path !== scope && !path.startsWith(scope + '/')) throw new Error('Path is outside the inspection scope');
    return path;
  }
  function remember(kind: PathKind, path: string, digest: string, cost: number) {
    bytes += cost;
    if (bytes > BYTE_BUDGET) throw new Error('Inspection byte budget exhausted');
    const key = `${kind}:${path}`;
    if (!Object.hasOwn(observations, key)) {
      if (records >= RECORD_LIMIT) throw new Error('Run inspection evidence budget exhausted; start with a narrower scope');
      observations[key] = digest;
      records++;
    } else if (observations[key] !== digest) {
      throw new Error(`Inspected evidence changed: ${path}`);
    }
  }
  function read(path: string) {
    const data = Effect.runSync(file(root, path));
    if (data.includes(0)) throw new Error('Expected a UTF-8 text file');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
    remember('file', path, hash(data), data.length);
    return text;
  }
  return {
    observations,
    tools: {
      readFile(name: string) {
        const path = checkedPath(name);
        return { path, text: read(path) };
      },
      listDir(name: string) {
        const path = checkedPath(name), entries = Effect.runSync(directory(root, path));
        remember('directory', path, directoryDigest(entries), Buffer.byteLength(JSON.stringify(entries)));
        return { path, entries };
      },
      searchText(name: string, query: string) {
        const path = checkedPath(name);
        if (typeof query !== 'string' || !query.trim() || query.length > 256 || /[\r\n]/.test(query)) throw new Error('Expected a nonempty literal query (≤256 characters) on one line');
        const matches = [];
        const lines = read(path).split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const offset = lines[i].indexOf(query);
          if (offset < 0) continue;
          if (matches.length === 20) return { path, matches, truncated: true };
          const start = Math.max(0, offset - 80);
          matches.push({ line: i + 1, excerpt: lines[i].slice(start, start + 400) });
        }
        return { path, matches, truncated: false };
      },
    },
  };
}
