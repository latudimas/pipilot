import * as Effect from 'effect/Effect';
import * as Formatter from 'effect/Formatter';
import * as Predicate from 'effect/Predicate';
import * as Schema from 'effect/Schema';

export class InvalidInput extends Schema.TaggedError<InvalidInput>()('InvalidInput', {
  message: Schema.String,
}) {}

export class RunBusy extends Schema.TaggedError<RunBusy>()('RunBusy', {
  message: Schema.String,
}) {}

export class StaleRun extends Schema.TaggedError<StaleRun>()('StaleRun', {
  message: Schema.String,
}) {}

export class InvalidWorkerResult extends Schema.TaggedError<InvalidWorkerResult>()('InvalidWorkerResult', {
  message: Schema.String,
}) {
  static because(detail: string) {
    return new InvalidWorkerResult({ message: `Invalid worker result: ${detail}` });
  }
}

export class WorkerFailed extends Schema.TaggedError<WorkerFailed>()('WorkerFailed', {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

export class WorkerTruncated extends Schema.TaggedError<WorkerTruncated>()('WorkerTruncated', {
  message: Schema.String,
}) {}

export class GitFailed extends Schema.TaggedError<GitFailed>()('GitFailed', {
  message: Schema.String,
}) {}

export class ApplyRefused extends Schema.TaggedError<ApplyRefused>()('ApplyRefused', {
  message: Schema.String,
}) {}

export class InspectionRefused extends Schema.TaggedError<InspectionRefused>()('InspectionRefused', {
  message: Schema.String,
}) {}

export class JournalCorrupt extends Schema.TaggedError<JournalCorrupt>()('JournalCorrupt', {
  message: Schema.String,
}) {}

export class StorageFailed extends Schema.TaggedError<StorageFailed>()('StorageFailed', {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export function messageOf(cause: unknown): string {
  if (Predicate.hasProperty(cause, 'message') && Predicate.isString(cause.message) && cause.message) return cause.message;
  return Formatter.format(cause);
}

export const storage = <A>(run: () => A): Effect.Effect<A, StorageFailed> =>
  Effect.try({ try: run, catch: cause => new StorageFailed({ message: messageOf(cause), cause }) });

export const workerCall = <A>(run: (signal: AbortSignal) => PromiseLike<A>): Effect.Effect<A, WorkerFailed> =>
  Effect.tryPromise({ try: run, catch: cause => new WorkerFailed({ message: messageOf(cause), cause }) });
