import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Predicate from 'effect/Predicate';
import * as Schema from 'effect/Schema';
import { AcceptedFinding, Question, WorkerStage } from './contract.ts';
import { Dispatch, StageDispatch, WorkerModel } from './dispatch.ts';
import { InvalidInput, JournalCorrupt, messageOf, RunBusy, storage, StorageFailed } from './errors.ts';

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Digests = Schema.Record(Schema.String, Schema.String);

export const RunStage = Schema.Union([WorkerStage, Schema.Literals(['ready', 'blocked'])]);
export type RunStage = typeof RunStage.Type;

export const Source = Schema.Struct({ path: Schema.String, text: Schema.String });
export type Source = typeof Source.Type;

export const InputSnapshot = Schema.Struct({
  brief: Source,
  evidence: Schema.Array(Source),
  inspectionScope: Schema.optionalKey(Schema.String),
});
export type InputSnapshot = typeof InputSnapshot.Type;

export const PromptPack = Schema.Record(Schema.String, Schema.String);
export type PromptPack = typeof PromptPack.Type;

export const AcceptedResearch = Schema.Struct({ questionId: Schema.String, findings: Schema.Array(AcceptedFinding) });
export type AcceptedResearch = typeof AcceptedResearch.Type;

const ResearchCursor = Schema.Struct({
  question: Count,
  attempt: Count,
  finding: Count,
  feedback: Schema.optionalKey(Schema.String),
});
export type ResearchCursor = typeof ResearchCursor.Type;

const ResearchTask = Schema.Struct({
  question: Question,
  feedback: Schema.optionalKey(Schema.String),
  missingPaths: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type ResearchTask = typeof ResearchTask.Type;

const Recovery = Schema.Struct({
  stage: WorkerStage,
  feedback: Schema.String,
  questions: Schema.optionalKey(Schema.Array(Question)),
  missingPaths: Schema.optionalKey(Schema.Array(Schema.String)),
  evidenceRevision: Schema.optionalKey(Schema.Boolean),
});
export type Recovery = typeof Recovery.Type;
export type ResearchRequest = Omit<Recovery, 'stage' | 'evidenceRevision'>;

export const UnitStatus = Schema.Literals(['pending', 'implementing', 'auditing', 'committing', 'committed', 'skipped', 'blocked']);
export type UnitStatus = typeof UnitStatus.Type;

export const UnitProgress = Schema.Struct({
  id: Schema.String,
  status: UnitStatus,
  attempts: Count,
  limit: Schema.optionalKey(Count),
  findings: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  commit: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(WorkerModel),
  auditModel: Schema.optionalKey(WorkerModel),
  note: Schema.optionalKey(Schema.String),
});
export type UnitProgress = typeof UnitProgress.Type;

export const ApplyState = Schema.Struct({
  revision: Count,
  base: Schema.String,
  status: Schema.Literals(['running', 'blocked', 'applied']),
  failures: Count,
  units: Schema.Array(UnitProgress),
  note: Schema.String,
  dispatch: Schema.optionalKey(StageDispatch),
  verify: Schema.optionalKey(Schema.Array(Schema.String)),
  verifyTimeout: Schema.optionalKey(Count),
  auditDispatch: Schema.optionalKey(StageDispatch),
  parallel: Schema.optionalKey(Count),
  final: Schema.optionalKey(Schema.Struct({
    status: Schema.Literals(['passed', 'failed']),
    attempts: Count,
    report: Schema.String,
    model: Schema.optionalKey(WorkerModel),
  })),
});
export type ApplyState = typeof ApplyState.Type;

export const JournalState = Schema.Struct({
  stage: RunStage,
  revision: Count,
  failures: Count,
  files: Digests,
  note: Schema.String,
  reviewContract: Schema.optionalKey(Count),
  planContract: Schema.optionalKey(Count),
  dispatch: Schema.optionalKey(Dispatch),
  lastWorker: Schema.optionalKey(WorkerModel),
  producedBy: Schema.optionalKey(Schema.Record(Schema.String, WorkerModel)),
  apply: Schema.optionalKey(ApplyState),
  observations: Schema.optionalKey(Digests),
  cursor: Schema.optionalKey(ResearchCursor),
  followups: Schema.optionalKey(Schema.Array(ResearchTask)),
  recovery: Schema.optionalKey(Recovery),
  inputSnapshot: Schema.optionalKey(Schema.String),
  supplements: Schema.optionalKey(Count),
  blockerCount: Schema.optionalKey(Count),
  designRevisions: Schema.optionalKey(Count),
  evidenceRevisions: Schema.optionalKey(Count),
});
export type JournalState = typeof JournalState.Type;

const decodeState = Schema.decodeEffect(Schema.fromJsonString(JournalState));

const busy = (cause: unknown) => Predicate.hasProperty(cause, 'errcode') && (cause.errcode === 5 || cause.errcode === 6);

const open = Effect.fnUntraced(function* (dir: string, readOnly: boolean) {
  const path = join(dir, 'journal.sqlite');
  const exists = yield* storage(() => existsSync(path));
  if (exists && (yield* storage(() => realpathSync(path))) !== path) return yield* new InvalidInput({ message: 'Unsafe journal path' });
  return yield* storage(() => new DatabaseSync(path, { readOnly }));
});

export const withJournal = <A, E, R>(dir: string, readOnly: boolean, use: (db: DatabaseSync) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(open(dir, readOnly), use, db => Effect.ignore(storage(() => db.close())));

export const createJournal = (db: DatabaseSync) =>
  storage(() => db.exec('CREATE TABLE events(seq INTEGER PRIMARY KEY, at TEXT NOT NULL, event TEXT NOT NULL, state TEXT NOT NULL)'));

export const latestState = Effect.fnUntraced(function* (db: DatabaseSync): Effect.fn.Return<JournalState, JournalCorrupt | StorageFailed> {
  const row = yield* storage(() => db.prepare('SELECT state FROM events ORDER BY seq DESC LIMIT 1').get());
  if (!Predicate.hasProperty(row, 'state') || !Predicate.isString(row.state)) {
    return yield* new JournalCorrupt({ message: 'Incomplete run: create a new run' });
  }
  return yield* decodeState(row.state).pipe(
    Effect.mapError(error => new JournalCorrupt({ message: `Corrupt journal state: ${error.message}` })),
  );
});

export const startedAt = Effect.fnUntraced(function* (db: DatabaseSync): Effect.fn.Return<string, JournalCorrupt | StorageFailed> {
  const row = yield* storage(() => db.prepare('SELECT at FROM events ORDER BY seq LIMIT 1').get());
  if (!Predicate.hasProperty(row, 'at') || !Predicate.isString(row.at)) {
    return yield* new JournalCorrupt({ message: 'Incomplete run: create a new run' });
  }
  return row.at;
});

export const recordState = Effect.fnUntraced(function* (db: DatabaseSync, event: string, state: JournalState) {
  const at = DateTime.formatIso(yield* DateTime.now);
  yield* storage(() => db.prepare('INSERT INTO events(at,event,state) VALUES (?,?,?)').run(at, event, JSON.stringify(state)));
});

export const commit = (db: DatabaseSync) => storage(() => db.exec('COMMIT'));

const lock = (db: DatabaseSync) => Effect.try({
  try: () => db.exec('BEGIN IMMEDIATE'),
  catch: cause => busy(cause)
    ? new RunBusy({ message: 'This run is already active in another command' })
    : new StorageFailed({ message: messageOf(cause), cause }),
});

export const inTransaction = <A, E, R>(db: DatabaseSync, use: Effect.Effect<A, E, R>) => Effect.acquireUseRelease(
  lock(db),
  () => use,
  () => storage(() => { if (db.isTransaction) db.exec('ROLLBACK'); }).pipe(Effect.orDie),
);
