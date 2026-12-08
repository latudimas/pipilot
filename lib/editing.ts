import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import * as Effect from 'effect/Effect';
import { InspectionRefused, storage } from './errors.ts';
import { decodeText, directoryEntries, fileBytes, findMatches, isSearchQuery, locate, repoPath } from './inspection.ts';

const READ_LIMIT = 256 * 1024, WRITE_LIMIT = 256 * 1024, READ_BUDGET = 4 * 1024 * 1024;
export const EDITING_CALL_LIMIT = 160;

export interface Editing {
  readFile(name: string): { path: string; text: string };
  listDir(name: string): { path: string; entries: { name: string; kind: 'file' | 'directory' }[] };
  searchText(name: string, query: string): { path: string; matches: { line: number; excerpt: string }[]; truncated: boolean };
  writeFile(name: string, content: string): { path: string; bytes: number };
  editFile(name: string, oldText: string, newText: string): { path: string; bytes: number };
  deleteFile(name: string): { path: string; deleted: true };
}

export type Reading = Pick<Editing, 'readFile' | 'listDir' | 'searchText'>;

const refuse = (message: string) => new InspectionRefused({ message });

export const withinScope = (path: string, scope: ReadonlyArray<string>) =>
  scope.some(entry => path === entry || path.startsWith(entry + '/'));

export function createEditing(root: string, scope: ReadonlyArray<string>) {
  const written = new Set<string>();
  let calls = 0, bytesRead = 0;

  const checkedPath = Effect.fnUntraced(function* (name: unknown) {
    if (++calls > EDITING_CALL_LIMIT) return yield* refuse('Tool call budget exhausted for this unit');
    return yield* repoPath(name);
  });
  const writablePath = Effect.fnUntraced(function* (name: unknown) {
    const path = yield* checkedPath(name);
    if (path === '.' || !withinScope(path, scope)) {
      return yield* refuse(`Path is outside this unit's scope (${scope.join(', ')}): ${path}`);
    }
    return path;
  });
  const readText = Effect.fnUntraced(function* (path: string) {
    const data = yield* fileBytes(root, path, READ_LIMIT);
    bytesRead += data.length;
    if (bytesRead > READ_BUDGET) return yield* refuse('Read budget exhausted for this unit');
    return yield* decodeText(data);
  });
  const ensureParent = Effect.fnUntraced(function* (path: string) {
    let current = '';
    for (const part of path.split('/').slice(0, -1)) {
      current = current ? `${current}/${part}` : part;
      if (yield* storage(() => existsSync(resolve(root, current)))) yield* locate(root, current, 'directory');
      else yield* storage(() => mkdirSync(resolve(root, current), { mode: 0o755 }));
    }
  });
  const replaceFile = Effect.fnUntraced(function* (path: string, content: string) {
    const bytes = Buffer.byteLength(content);
    if (bytes > WRITE_LIMIT) return yield* refuse(`Expected at most ${WRITE_LIMIT / 1024} KiB per file`);
    yield* ensureParent(path);
    const target = resolve(root, path);
    const exists = yield* storage(() => existsSync(target));
    if (exists) yield* locate(root, path, 'file');
    const mode = exists ? (yield* storage(() => lstatSync(target))).mode & 0o777 : 0o644;
    const temporary = join(dirname(target), `.${randomUUID()}.tmp`);
    yield* storage(() => {
      writeFileSync(temporary, content, { flag: 'wx', mode });
      renameSync(temporary, target);
    });
    written.add(path);
    return { path, bytes };
  });

  const readFile = Effect.fn('editing.readFile')(function* (name: string) {
    const path = yield* checkedPath(name);
    return { path, text: yield* readText(path) };
  });
  const listDir = Effect.fn('editing.listDir')(function* (name: string) {
    const path = yield* checkedPath(name);
    return { path, entries: yield* directoryEntries(root, path) };
  });
  const searchText = Effect.fn('editing.searchText')(function* (name: string, query: string) {
    const path = yield* checkedPath(name);
    if (!isSearchQuery(query)) return yield* refuse('Expected a nonempty literal query (≤256 characters) on one line');
    return { path, ...findMatches(yield* readText(path), query) };
  });
  const writeFile = Effect.fn('editing.writeFile')(function* (name: string, content: string) {
    return yield* replaceFile(yield* writablePath(name), content);
  });
  const editFile = Effect.fn('editing.editFile')(function* (name: string, oldText: string, newText: string) {
    const path = yield* writablePath(name);
    if (!oldText) return yield* refuse('Expected nonempty oldText');
    const text = yield* readText(path);
    const first = text.indexOf(oldText);
    if (first < 0) return yield* refuse('oldText was not found; read the file again');
    if (text.indexOf(oldText, first + 1) >= 0) return yield* refuse('oldText occurs more than once; include more context');
    return yield* replaceFile(path, text.slice(0, first) + newText + text.slice(first + oldText.length));
  });
  const deleteFile = Effect.fn('editing.deleteFile')(function* (name: string) {
    const path = yield* writablePath(name);
    const target = yield* locate(root, path, 'file');
    yield* storage(() => unlinkSync(target));
    written.add(path);
    return { path, deleted: true as const };
  });

  const tools: Editing = {
    readFile: name => Effect.runSync(readFile(name)),
    listDir: name => Effect.runSync(listDir(name)),
    searchText: (name, query) => Effect.runSync(searchText(name, query)),
    writeFile: (name, content) => Effect.runSync(writeFile(name, content)),
    editFile: (name, oldText, newText) => Effect.runSync(editFile(name, oldText, newText)),
    deleteFile: name => Effect.runSync(deleteFile(name)),
  };
  return { tools, written };
}

export function createReading(root: string): Reading {
  const { readFile, listDir, searchText } = createEditing(root, []).tools;
  return { readFile, listDir, searchText };
}
