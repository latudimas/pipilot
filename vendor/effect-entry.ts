// The explicit export surface keeps the checked-in runtime tree-shakeable.
import { acquireUseRelease, fail, flatMap, gen, map, mapError, result, runPromise, runSync, suspend, try as trySync, tryPromise } from 'effect/Effect';
import { isFailure } from 'effect/Result';
import { decodeUnknownEffect, fromJsonString, Unknown } from 'effect/Schema';

export type { Effect as Program } from 'effect/Effect';
export const Effect = { acquireUseRelease, fail, flatMap, gen, map, mapError, result, runPromise, runSync, suspend, try: trySync, tryPromise };
export const Result = { isFailure };
export const Schema = { decodeUnknownEffect, fromJsonString, Unknown };
