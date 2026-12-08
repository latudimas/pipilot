import { Effect, type Program } from '../vendor/effect.mjs';

export function asError(cause: unknown): Error {
  if (cause instanceof Error) return cause;
  const message = cause && typeof cause === 'object' && 'message' in cause ? cause.message || cause : cause;
  return new Error(String(message), { cause });
}

// Keep thrown Node, Pi and validation errors in Effect's recoverable error channel.
export const attempt = <A>(run: () => A): Program<A, Error> => Effect.try({ try: run, catch: asError });
export const attemptPromise = <A>(run: (signal: AbortSignal) => PromiseLike<A>): Program<A, Error> =>
  Effect.tryPromise({ try: run, catch: asError });
