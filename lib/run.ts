import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import {
  CrossCheckReply, ExploreReply, IntakeReply, isWorkerStage, LegacyPlan, parseStageResultEffect, Plan,
  type AnyPlan,
  type DesignReply, type Finding, type Question, type Requirement, type StageResult, type WorkerStage,
} from './contract.ts';
import { describeModel, dispatchStage, type Dispatch, type StageDispatch, type WorkerModel } from './dispatch.ts';
import {
  InvalidInput, InvalidWorkerResult, JournalCorrupt, StaleRun, storage, workerCall, type WorkerFailed, type WorkerTruncated,
} from './errors.ts';
import { changedObservationEffect, createInspection, inspectionScopeEffect, type Inspection } from './inspection.ts';
import {
  AcceptedResearch, commit, createJournal, InputSnapshot, inTransaction, latestState, PromptPack, recordState, startedAt, withJournal,
  type JournalState, type Recovery, type ResearchCursor, type ResearchRequest, type ResearchTask, type RunStage, type Source,
} from './journal.ts';

export type Artifacts = Readonly<Record<string, string>>;
interface StaleCheck { readonly stale: string; readonly source?: string }
type CheckResult = StaleCheck | { readonly contents: Artifacts };

export interface WorkerInput extends Omit<InputSnapshot, 'evidence'> {
  readonly evidence?: ReadonlyArray<Source>;
  readonly requirements?: ReadonlyArray<Requirement>;
  readonly question?: Question;
  readonly finding?: Finding;
  readonly feedback?: string;
  readonly requestFeedback?: string;
  readonly requestedPaths?: ReadonlyArray<string>;
  readonly research?: ReadonlyArray<AcceptedResearch>;
  readonly researchQuestions?: ReadonlyArray<Question>;
  readonly previous?: DesignReply & { readonly feedback: string };
  readonly design?: string;
  readonly plan?: AnyPlan;
}
export interface StageRequest {
  readonly stage: WorkerStage;
  readonly system: string;
  readonly input: WorkerInput;
  readonly inspection?: Inspection;
  readonly dispatch?: StageDispatch;
}
export interface WorkerRequest extends StageRequest { readonly signal: AbortSignal }
export type Worker = (request: WorkerRequest) => string | Promise<string>;
export type Observer = (message: string) => void;
export interface StartOptions { readonly inspectPath?: string; readonly dispatch?: Dispatch }
export interface AdvanceOptions {
  readonly evidencePaths?: ReadonlyArray<string>;
  readonly signal?: AbortSignal;
  readonly describe?: ModelDescriber;
}
export interface RunStatus extends Omit<JournalState, 'stage'> {
  readonly stage: RunStage | 'stale';
  readonly id: string;
  readonly dir: string;
  readonly startedAt: string;
}
export type RunListing = RunStatus | { readonly id: string; readonly error: string };

export type ModelDescriber = (dispatch: StageDispatch | undefined) => WorkerModel | undefined;

export class StageWorker extends Context.Service<StageWorker, {
  readonly describe: (dispatch: StageDispatch | undefined) => Effect.Effect<WorkerModel | undefined>;
  readonly run: (request: StageRequest) => Effect.Effect<string, WorkerFailed | WorkerTruncated>;
}>()('pipilot/run/StageWorker') {
  static fromCallback(worker: Worker, describe: ModelDescriber = () => undefined) {
    return StageWorker.of({
      describe: dispatch => Effect.sync(() => describe(dispatch)),
      run: request => workerCall(signal => Promise.resolve(worker({ ...request, signal }))),
    });
  }
}

export const RunObserver = Context.Reference<Observer>('pipilot/run/RunObserver', { defaultValue: () => () => {} });

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MAX_ATTEMPTS = 2, MAX_EXPLORATIONS = 2, MAX_SUPPLEMENTS = 2;
const MAX_EVIDENCE_FILES = 8, MAX_TOTAL_EVIDENCE_FILES = 16;
const SOURCE_LIMIT = 64 * 1024, INPUT_LIMIT = 96 * 1024, SUPPLEMENTED_INPUT_LIMIT = 192 * 1024, NOTE_LIMIT = 500;
const REVIEW_CONTRACT = 2;
export const PLAN_CONTRACT = 2;
const promptFiles = { shared: 'shared', intake: 'intake', explore: 'explore', cross_check: 'cross-check', synthesize: 'synthesize', review: 'review' };
const inspectedStages: ReadonlySet<WorkerStage> = new Set(['explore', 'cross_check', 'review']);

function inside(root: string, file: string) {
  const rel = relative(root, file);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

const checkDir = Effect.fnUntraced(function* (dir: string) {
  const real = yield* storage(() => realpathSync(dir));
  const isDirectory = yield* storage(() => statSync(dir).isDirectory());
  if (real !== dir || !isDirectory) return yield* new InvalidInput({ message: `Unsafe run directory: ${dir}` });
  return dir;
});

export const ensureDir = Effect.fnUntraced(function* (dir: string) {
  if (!(yield* storage(() => existsSync(dir)))) {
    yield* checkDir(dirname(dir));
    yield* storage(() => mkdirSync(dir, { mode: 0o700 }));
  }
  return yield* checkDir(dir);
});

const readSource = Effect.fnUntraced(function* (root: string, name: string) {
  const rejected = new InvalidInput({ message: `Expected an existing workspace text file ≤64 KiB: ${name}` });
  const path = yield* Effect.try({ try: () => realpathSync(resolve(root, name)), catch: () => rejected });
  const stat = yield* Effect.try({ try: () => statSync(path), catch: () => rejected });
  if (!inside(root, path) || !stat.isFile() || stat.size > SOURCE_LIMIT) return yield* rejected;
  const data = yield* Effect.try({ try: () => readFileSync(path), catch: () => rejected });
  const notText = new InvalidInput({ message: `Not a UTF-8 text file: ${name}` });
  if (data.includes(0)) return yield* notText;
  const text = yield* Effect.try({ try: () => new TextDecoder('utf-8', { fatal: true }).decode(data), catch: () => notText });
  const source: Source = { path: relative(root, path), text };
  return source;
});

export const writeAtomic = Effect.fnUntraced(function* (dir: string, name: string, content: string) {
  const path = join(dir, name);
  yield* checkDir(dirname(path));
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  yield* storage(() => {
    writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  });
  return hash(content);
});

export const runDirectory = Effect.fnUntraced(function* (cwd: string, id: string) {
  if (!idPattern.test(id)) return yield* new InvalidInput({ message: 'Invalid run ID' });
  const root = yield* storage(() => realpathSync(cwd));
  return { root, dir: yield* checkDir(join(root, '.pipilot', 'runs', id)) };
});

const readPromptPack = storage(() => Object.fromEntries(Object.entries(promptFiles).map(([stage, name]) =>
  [stage, readFileSync(new URL(`../prompts/${name}.md`, import.meta.url), 'utf8')])));

export const artifactText = (contents: Artifacts, name: string) => {
  const text = contents[name];
  return text === undefined ? Effect.fail(new JournalCorrupt({ message: `Missing artifact: ${name}` })) : Effect.succeed(text);
};
export const jsonArtifact = <A>(decode: (text: string) => Effect.Effect<A, Schema.SchemaError>) => (contents: Artifacts, name: string) =>
  Effect.flatMap(artifactText(contents, name), text => decode(text).pipe(
    Effect.mapError(error => new JournalCorrupt({ message: `Corrupt artifact ${name}: ${error.message}` })),
  ));
const readInput = jsonArtifact(Schema.decodeEffect(Schema.fromJsonString(InputSnapshot)));
const readPrompts = jsonArtifact(Schema.decodeEffect(Schema.fromJsonString(PromptPack)));
const readIntake = jsonArtifact(Schema.decodeEffect(Schema.fromJsonString(IntakeReply)));
const readExplore = jsonArtifact(Schema.decodeEffect(Schema.fromJsonString(ExploreReply)));
const readCrossCheck = jsonArtifact(Schema.decodeEffect(Schema.fromJsonString(CrossCheckReply)));
const readAccepted = jsonArtifact(Schema.decodeEffect(Schema.fromJsonString(AcceptedResearch)));
export const readPlan = jsonArtifact(Schema.decodeEffect(Schema.fromJsonString(Plan)));
const readLegacyPlan = jsonArtifact(Schema.decodeEffect(Schema.fromJsonString(LegacyPlan)));
const legacyPlan = (state: JournalState) => state.planContract !== PLAN_CONTRACT;

const researchPath = ({ question, attempt }: ResearchCursor) => `research/q${question + 1}/a${attempt}`;
const acceptedPath = (question: number) => `research/q${question + 1}/accepted.json`;
const checkPath = (cursor: ResearchCursor, finding: number) => `${researchPath(cursor)}/cross-check-f${finding + 1}.json`;
export const activeInput = (state: JournalState, contents: Artifacts) => readInput(contents, state.inputSnapshot ?? 'input.json');
export const staleNote = ({ stale, source = 'artifact' }: StaleCheck) => `Changed or missing ${source}: ${stale}. Start a new run.`;

export const designArtifacts = Effect.fnUntraced(function* (state: JournalState, contents: Artifacts, revision: number) {
  const path = `r${revision}/plan.json`;
  const design: DesignReply = {
    design: yield* artifactText(contents, `r${revision}/design.md`),
    plan: legacyPlan(state) ? yield* readLegacyPlan(contents, path) : yield* readPlan(contents, path),
  };
  return design;
});

const researchCursor = (state: JournalState) => state.cursor
  ? Effect.succeed(state.cursor)
  : Effect.fail(new JournalCorrupt({ message: `Missing research cursor for ${state.stage}` }));

const researchTasks = Effect.fnUntraced(function* (state: JournalState, contents: Artifacts) {
  const initial = Object.hasOwn(contents, 'intake.json') ? (yield* readIntake(contents, 'intake.json')).questions : [];
  const tasks: ResearchTask[] = [...initial.map(question => ({ question })), ...(state.followups ?? [])];
  return tasks;
});

const researchTask = Effect.fnUntraced(function* (state: JournalState, contents: Artifacts, cursor: ResearchCursor) {
  const tasks = yield* researchTasks(state, contents);
  const task = tasks.at(cursor.question);
  if (!task) return yield* new JournalCorrupt({ message: `Missing research question ${cursor.question + 1}` });
  return { task, tasks };
});

const reopenResearch = Effect.fnUntraced(function* (
  state: JournalState,
  contents: Artifacts,
  { questions = [], missingPaths = [], feedback }: ResearchRequest,
) {
  const existing = yield* researchTasks(state, contents);
  let queued = questions;
  if (!queued.length) {
    const used = new Set(existing.map(task => task.question.id));
    let n = existing.length + 1;
    while (used.has(`follow-up-${n}`)) n++;
    queued = [{
      id: `follow-up-${n}`,
      question: 'What evidence or decision resolves the issue identified in the preceding stage?',
      scope: missingPaths.length
        ? `Requested sources: ${missingPaths.join(', ')}. Also consider the supplied decision notes.`
        : 'Focus on the preceding feedback and the new evidence or decision notes.',
    }];
  }
  return {
    stage: 'explore' as const,
    cursor: { question: existing.length, attempt: 1, finding: 0 },
    followups: [...(state.followups ?? []), ...queued.map(question => ({ question, feedback, missingPaths }))],
  };
});

const unavailablePaths = Effect.fnUntraced(function* (state: JournalState, contents: Artifacts, missingPaths: ReadonlyArray<string>) {
  const supplied = new Set((yield* activeInput(state, contents)).evidence.map(file => file.path.split(sep).join('/')));
  return missingPaths.filter(path => !supplied.has(path) && !Object.hasOwn(state.observations ?? {}, `file:${path}`));
});

const stageInput = Effect.fnUntraced(function* (stage: WorkerStage, state: JournalState, contents: Artifacts): Effect.fn.Return<WorkerInput, JournalCorrupt> {
  const { revision } = state;
  const snapshot = yield* activeInput(state, contents);
  if (stage === 'intake') return snapshot;
  if (stage === 'review') {
    const researchQuestions = state.reviewContract === REVIEW_CONTRACT
      ? (yield* researchTasks(state, contents)).map(task => task.question)
      : undefined;
    const input: WorkerInput = { ...snapshot, ...(yield* designArtifacts(state, contents, revision)), ...(researchQuestions && { researchQuestions }) };
    return input;
  }
  if (stage === 'draft' || stage === 'synthesize') {
    const previous = revision > 1
      ? { previous: { ...(yield* designArtifacts(state, contents, revision - 1)), feedback: yield* artifactText(contents, `r${revision - 1}/REVIEW.md`) } }
      : {};
    if (stage === 'draft') return { ...snapshot, ...previous };
    const { requirements } = yield* readIntake(contents, 'intake.json');
    const tasks = yield* researchTasks(state, contents);
    const research = yield* Effect.forEach(tasks, (_, index) => readAccepted(contents, acceptedPath(index)));
    const input: WorkerInput = { brief: snapshot.brief, requirements, research, ...(!tasks.length && { evidence: snapshot.evidence }), ...previous };
    return input;
  }
  const cursor = yield* researchCursor(state);
  const { task: { question, feedback: request, missingPaths } } = yield* researchTask(state, contents, cursor);
  if (stage === 'explore') {
    const { requirements } = yield* readIntake(contents, 'intake.json');
    const feedback = cursor.feedback === undefined ? undefined : (yield* readCrossCheck(contents, cursor.feedback)).notes;
    const requestFeedback = request === undefined ? undefined : yield* artifactText(contents, request);
    const input: WorkerInput = {
      ...snapshot, requirements, question,
      ...(requestFeedback && { requestFeedback }),
      ...(missingPaths?.length && { requestedPaths: missingPaths }),
      ...(feedback && { feedback }),
    };
    return input;
  }
  const { findings } = yield* readExplore(contents, `${researchPath(cursor)}/explore.json`);
  const input: WorkerInput = { ...snapshot, question, finding: findings[cursor.finding] };
  return input;
});

const applyReply = Effect.fnUntraced(function* (
  dir: string, state: JournalState, contents: Artifacts, stage: WorkerStage, reply: StageResult, model: WorkerModel | undefined,
) {
  const files: Record<string, string> = { ...state.files };
  let next: RunStage = stage;
  let revision = state.revision, note = state.note, cursor = state.cursor, followups = state.followups;
  let recovery: Recovery | undefined;
  let { blockerCount = 0, designRevisions = 0, evidenceRevisions = 0 } = state;

  const save = Effect.fnUntraced(function* (name: string, value: string) {
    let parent = dir;
    for (const part of name.split('/').slice(0, -1)) parent = yield* ensureDir(join(parent, part));
    files[name] = yield* writeAtomic(dir, name, value);
  });
  const saveJson = (name: string, value: unknown) => save(name, json(value));
  const block = Effect.fnUntraced(function* (reason: string, recover?: Partial<Omit<Recovery, 'stage'>>) {
    next = 'blocked';
    note = reason;
    const path = ++blockerCount === 1 ? 'BLOCKED.md' : `blockers/${blockerCount}.md`;
    yield* save(path, reason + '\n');
    if (recover && (state.supplements ?? 0) < MAX_SUPPLEMENTS) recovery = { stage, feedback: path, ...recover };
  });
  const evidenceRoute = Effect.fnUntraced(function* (request: ResearchRequest) {
    const reopened = yield* reopenResearch(state, contents, request);
    next = reopened.stage;
    cursor = reopened.cursor;
    followups = reopened.followups;
    revision++;
    evidenceRevisions++;
    note = 'Evidence revision requested; researching the new questions';
  });

  const { stage: completed, result } = reply;
  if (completed === 'blocked') {
    yield* block(result.blocked, {});
  } else if (completed === 'intake') {
    yield* saveJson('intake.json', result);
    if (result.questions.length) {
      next = 'explore';
      cursor = { question: 0, attempt: 1, finding: 0 };
      note = `Intake identified ${result.questions.length} research question(s)`;
    } else {
      next = 'synthesize';
      note = 'Intake found no open research questions';
    }
  } else if (completed === 'explore') {
    yield* saveJson(`${researchPath(yield* researchCursor(state))}/explore.json`, result);
    next = 'cross_check';
    note = 'Exploration recorded; findings await cross-check';
  } else if (completed === 'cross_check') {
    const current = yield* researchCursor(state);
    const { task, tasks } = yield* researchTask(state, contents, current);
    const questionId = task.question.id;
    const path = checkPath(current, current.finding);
    if (result.verdict === 'blocked') {
      yield* block(`${questionId}: ${result.notes}`, {});
    } else if (result.verdict === 'revise') {
      yield* saveJson(path, result);
      if (current.attempt >= MAX_EXPLORATIONS) {
        yield* block(`${questionId}: exploration revision budget exhausted. ${result.notes}`);
      } else {
        next = 'explore';
        note = `${questionId}: cross-check requested re-exploration`;
        cursor = { question: current.question, attempt: current.attempt + 1, finding: 0, feedback: path };
      }
    } else {
      yield* saveJson(path, result);
      const { findings } = yield* readExplore(contents, `${researchPath(current)}/explore.json`);
      if (current.finding + 1 < findings.length) {
        cursor = { ...current, finding: current.finding + 1 };
        note = `${questionId}: finding accepted; more findings to cross-check`;
      } else {
        const notes = yield* Effect.forEach(findings, (_, index) => index === current.finding
          ? Effect.succeed(result.notes)
          : Effect.map(readCrossCheck(contents, checkPath(current, index)), check => check.notes));
        const accepted: AcceptedResearch = { questionId, findings: findings.map((finding, index) => ({ ...finding, notes: notes[index] })) };
        yield* saveJson(acceptedPath(current.question), accepted);
        note = `${questionId}: all findings accepted`;
        if (current.question + 1 < tasks.length) {
          next = 'explore';
          cursor = { question: current.question + 1, attempt: 1, finding: 0 };
        } else {
          next = 'synthesize';
          cursor = undefined;
        }
      }
    }
  } else if (completed === 'draft' || completed === 'synthesize') {
    yield* save(`r${state.revision}/design.md`, result.design + '\n');
    yield* saveJson(`r${state.revision}/plan.json`, result.plan);
    next = 'review';
    note = 'Structural plan checks passed';
  } else if (completed === 'review') {
    const path = `r${state.revision}/REVIEW.md`;
    const designModel = state.producedBy?.[`r${state.revision}/plan.json`];
    const models = [designModel && `Design: ${describeModel(designModel)}.`, model && `Review: ${describeModel(model)}.`].filter(Boolean);
    const provenance = models.length ? `${models.join(' ')}\n\n` : '';
    yield* save(path, `# Verdict: ${result.verdict}\n\n${provenance}${result.report}\n`);
    yield* saveJson(`r${state.revision}/review-result.json`, result);
    const questions = 'questions' in result ? result.questions ?? [] : [];
    const missingPaths = 'missingPaths' in result ? result.missingPaths ?? [] : [];
    if (result.verdict === 'approve') {
      next = 'ready';
      note = 'Approved for planning handoff; nothing was applied';
    } else if (result.verdict === 'revise_design' || result.verdict === 'revise') {
      const used = state.reviewContract === REVIEW_CONTRACT ? designRevisions : state.revision - 1;
      if (used >= 1) {
        yield* block(`See ${path}; design revision budget exhausted`);
      } else {
        next = Object.hasOwn(files, 'intake.json') ? 'synthesize' : 'draft';
        revision++;
        designRevisions++;
        note = 'Design revision requested';
      }
    } else if (result.verdict === 'revise_evidence') {
      const missing = yield* unavailablePaths(state, contents, missingPaths);
      if (evidenceRevisions >= 1) {
        yield* block(`See ${path}; evidence revision budget exhausted`);
      } else if (missing.length) {
        yield* block(`See ${path}; add evidence or a decision note for: ${missing.join(', ')}`, { questions, missingPaths, feedback: path, evidenceRevision: true });
      } else {
        yield* evidenceRoute({ questions, missingPaths, feedback: path });
      }
    } else {
      const requested = missingPaths.length ? `; requested files: ${missingPaths.join(', ')}` : '';
      yield* block(`See ${path} for the blocker and required operator input${requested}`, { questions, missingPaths, feedback: path });
    }
  }
  const updated: JournalState = {
    ...state, stage: next, revision, failures: 0, files, note, cursor, followups, recovery, blockerCount, designRevisions, evidenceRevisions,
  };
  return updated;
});

const verifyArtifacts = Effect.fnUntraced(function* (dir: string, state: JournalState) {
  const contents: Record<string, string> = {};
  for (const [name, digest] of Object.entries(state.files)) {
    const path = resolve(dir, name);
    const stale: CheckResult = { stale: name };
    if (!inside(dir, path) || !(yield* storage(() => existsSync(path)))) return stale;
    if ((yield* storage(() => realpathSync(path))) !== path) return stale;
    const value = yield* storage(() => readFileSync(path, 'utf8'));
    if (hash(value) !== digest) return stale;
    contents[name] = value;
  }
  const verified: CheckResult = { contents };
  return verified;
});

export const checkRun = Effect.fnUntraced(function* (root: string, dir: string, state: JournalState) {
  const checked = yield* verifyArtifacts(dir, state);
  if ('stale' in checked) return checked;
  const changed = yield* changedObservationEffect(root, state.observations);
  const result: CheckResult = changed === undefined ? checked : { stale: changed, source: 'inspected workspace path' };
  return result;
});

export const startEffect = Effect.fn('start')(function* (
  cwd: string,
  briefPath: string,
  evidencePaths: ReadonlyArray<string> = [],
  { inspectPath, dispatch }: StartOptions = {},
) {
  if (evidencePaths.length > MAX_EVIDENCE_FILES) return yield* new InvalidInput({ message: `Supply at most ${MAX_EVIDENCE_FILES} evidence files` });
  const root = yield* storage(() => realpathSync(cwd));
  const brief = yield* readSource(root, briefPath);
  const evidence = yield* Effect.forEach(evidencePaths, path => readSource(root, path));
  if (!brief.text.trim() || Buffer.byteLength(json([brief, ...evidence])) > INPUT_LIMIT) {
    return yield* new InvalidInput({ message: 'Empty brief or input exceeds 96 KiB' });
  }
  const inspectionScope = inspectPath === undefined ? undefined : yield* inspectionScopeEffect(root, inspectPath);
  const id = randomUUID();
  let dir = root;
  for (const part of ['.pipilot', 'runs', id]) dir = yield* ensureDir(join(dir, part));
  const files = {
    'input.json': yield* writeAtomic(dir, 'input.json', json({ brief, evidence, inspectionScope })),
    'prompts.json': yield* writeAtomic(dir, 'prompts.json', json(yield* readPromptPack)),
  };
  const created: JournalState = {
    stage: 'intake', revision: 1, failures: 0, reviewContract: REVIEW_CONTRACT, planContract: PLAN_CONTRACT, files, note: 'Brief and prompt pack snapshotted',
    ...(dispatch && { dispatch }),
  };
  yield* withJournal(dir, false, db => Effect.andThen(createJournal(db), recordState(db, 'created', created)));
  return id;
});

export const statusEffect = Effect.fn('status')(function* (cwd: string, id: string) {
  const { root, dir } = yield* runDirectory(cwd, id);
  return yield* withJournal(dir, true, Effect.fnUntraced(function* (db: DatabaseSync) {
    const state = yield* latestState(db);
    const started = yield* startedAt(db);
    const checked = yield* checkRun(root, dir, state);
    const run: RunStatus = 'stale' in checked
      ? { id, dir, startedAt: started, ...state, stage: 'stale', note: staleNote(checked) }
      : { id, dir, startedAt: started, ...state };
    return run;
  }));
});

export const listEffect = Effect.fn('list')(function* (cwd: string) {
  const root = yield* storage(() => realpathSync(cwd));
  const runs = join(root, '.pipilot', 'runs');
  if (!(yield* storage(() => existsSync(runs)))) return [];
  yield* checkDir(runs);
  const ids = (yield* storage(() => readdirSync(runs))).filter(name => idPattern.test(name));
  const listed = yield* Effect.forEach(ids, id => statusEffect(cwd, id).pipe(
    Effect.catch(error => Effect.succeed<RunListing>({ id, error: error.message })),
  ));
  const started = (run: RunListing) => 'startedAt' in run ? run.startedAt : '';
  return listed.toSorted((left, right) => started(right).localeCompare(started(left)));
});

const supplement = Effect.fn('supplement')(function* (db: DatabaseSync, root: string, dir: string, paths: ReadonlyArray<string>) {
  const state = yield* latestState(db);
  const checked = yield* checkRun(root, dir, state);
  if ('stale' in checked) return yield* new StaleRun({ message: staleNote(checked) });
  const supplements = (state.supplements ?? 0) + 1, recovery = state.recovery;
  if (state.stage !== 'blocked' || !recovery || supplements > MAX_SUPPLEMENTS) {
    return yield* new InvalidInput({ message: 'New evidence is only accepted for a blocked run awaiting evidence or a decision' });
  }
  if (paths.length > MAX_EVIDENCE_FILES) return yield* new InvalidInput({ message: `Supply at most ${MAX_EVIDENCE_FILES} evidence files per resume` });
  const snapshot = yield* activeInput(state, checked.contents);
  const evidence = [...snapshot.evidence, ...(yield* Effect.forEach(paths, name => readSource(root, name)))];
  if (new Set(evidence.map(file => file.path)).size !== evidence.length) {
    return yield* new InvalidInput({ message: 'Supply only new evidence paths; prior snapshots are immutable' });
  }
  if (evidence.length > MAX_TOTAL_EVIDENCE_FILES || Buffer.byteLength(json([snapshot.brief, ...evidence])) > SUPPLEMENTED_INPUT_LIMIT) {
    return yield* new InvalidInput({ message: 'Combined evidence exceeds 16 files or 192 KiB including the brief' });
  }
  const inputSnapshot = `input-s${supplements}.json`;
  const files = { ...state.files, [inputSnapshot]: yield* writeAtomic(dir, inputSnapshot, json({ ...snapshot, evidence })) };
  let reopened: Partial<JournalState> & { readonly stage: WorkerStage } = { stage: recovery.stage };
  if (recovery.stage === 'synthesize' || recovery.stage === 'review') {
    reopened = Object.hasOwn(files, 'intake.json') ? yield* reopenResearch(state, checked.contents, recovery) : { stage: 'draft' };
    if (recovery.stage === 'review') reopened = { ...reopened, revision: state.revision + 1 };
    if (recovery.evidenceRevision) reopened = { ...reopened, evidenceRevisions: (state.evidenceRevisions ?? 0) + 1 };
  }
  yield* recordState(db, 'evidence_supplemented', {
    ...state, ...reopened, files, inputSnapshot, supplements, recovery: undefined, failures: 0,
    note: `New evidence snapshotted; resuming ${reopened.stage}`,
  });
  yield* commit(db);
}, (effect, db) => inTransaction(db, effect));

const prepareWorker = Effect.fnUntraced(function* (stage: WorkerStage, root: string, state: JournalState, contents: Artifacts) {
  const pack = yield* readPrompts(contents, 'prompts.json');
  const shared = pack['shared'], instructions = pack[stage];
  if (shared === undefined || instructions === undefined) {
    return yield* new JournalCorrupt({ message: `Prompt pack has no ${stage} prompt` });
  }
  const input = yield* stageInput(stage, state, contents);
  const { revision, cursor } = state;
  const focus = cursor && input.question
    ? ` · ${input.question.id} · exploration ${cursor.attempt}${stage === 'cross_check' ? ` · finding ${cursor.finding + 1}` : ''}`
    : '';
  const observe = yield* RunObserver;
  yield* Effect.sync(() => observe(`${stage}${focus} · revision ${revision} · attempt ${state.failures + 1}`));
  const inspection = input.inspectionScope !== undefined && inspectedStages.has(stage)
    ? createInspection(root, input.inspectionScope, state.observations)
    : undefined;
  const dispatch = state.dispatch?.[dispatchStage(stage)];
  const request: StageRequest = {
    stage, system: `${shared}\n${instructions}`, input, ...(inspection && { inspection: inspection.tools }), ...(dispatch && { dispatch }),
  };
  return { request, observations: inspection?.observations };
});

const workerReply = Effect.fn('workerReply')(function* (request: StageRequest, state: JournalState, contents: Artifacts) {
  const worker = yield* StageWorker;
  const text = yield* worker.run(request);
  const reply = yield* parseStageResultEffect(text, request.stage, {
    legacyReview: state.reviewContract !== REVIEW_CONTRACT,
    legacyPlan: legacyPlan(state),
  });
  if (reply.stage === 'review' && 'questions' in reply.result && reply.result.questions?.length) {
    const used = new Set((yield* researchTasks(state, contents)).map(task => task.question.id));
    if (reply.result.questions.some(question => used.has(question.id))) {
      return yield* InvalidWorkerResult.because('follow-up question IDs must be new');
    }
  }
  return reply;
});

const step = Effect.fn('step')(function* (db: DatabaseSync, root: string, dir: string) {
  const state = yield* latestState(db);
  const checked = yield* checkRun(root, dir, state);
  if ('stale' in checked || !isWorkerStage(state.stage)) return false;
  const { contents } = checked, stage = state.stage;
  const { request, observations } = yield* prepareWorker(stage, root, state, contents);
  const model = yield* (yield* StageWorker).describe(request.dispatch);
  const worked = model ? { lastWorker: model } : {};

  const reply = yield* Effect.result(workerReply(request, state, contents));
  if (Result.isFailure(reply)) {
    const truncated = reply.failure._tag === 'WorkerTruncated';
    const failures = truncated ? state.failures : state.failures + 1, exhausted = failures >= MAX_ATTEMPTS;
    const outcome = truncated ? 'No retry was spent; resume after the change.'
      : exhausted ? 'Attempt budget exhausted; start a new run.' : 'Use resume to retry.';
    yield* recordState(db, 'stage_error', {
      ...state, ...worked, failures, stage: exhausted ? 'blocked' : stage, note: `${reply.failure.message.slice(0, NOTE_LIMIT)}. ${outcome}`,
    });
    yield* commit(db);
    return false;
  }
  const attempted: JournalState = observations ? { ...state, observations: { ...observations } } : state;
  if ((yield* changedObservationEffect(root, attempted.observations)) !== undefined) {
    yield* recordState(db, 'workspace_changed', attempted);
    yield* commit(db);
    return false;
  }
  const applied = yield* applyReply(dir, attempted, contents, stage, reply.success, model);
  const written = Object.keys(applied.files).filter(name => applied.files[name] !== attempted.files[name]);
  const next: JournalState = model
    ? { ...applied, ...worked, producedBy: { ...attempted.producedBy, ...Object.fromEntries(written.map(name => [name, model])) } }
    : applied;
  yield* recordState(db, `${stage}_result`, next);
  yield* commit(db);
  return next.stage !== 'ready' && next.stage !== 'blocked';
}, (effect, db) => inTransaction(db, effect));

export const advanceEffect = Effect.fn('advance')(function* (
  cwd: string,
  id: string,
  { evidencePaths = [] }: Pick<AdvanceOptions, 'evidencePaths'> = {},
) {
  const { root, dir } = yield* runDirectory(cwd, id);
  yield* withJournal(dir, false, Effect.fnUntraced(function* (db: DatabaseSync) {
    if (evidencePaths.length) yield* supplement(db, root, dir, evidencePaths);
    while (yield* step(db, root, dir)) {}
  }));
  return yield* statusEffect(cwd, id);
});

export function start(cwd: string, briefPath: string, evidencePaths: ReadonlyArray<string> = [], options?: StartOptions) {
  return Effect.runSync(startEffect(cwd, briefPath, evidencePaths, options));
}

export function list(cwd: string) {
  return Effect.runSync(listEffect(cwd));
}

export function status(cwd: string, id: string) {
  return Effect.runSync(statusEffect(cwd, id));
}

export function advance(cwd: string, id: string, worker: Worker, observe?: Observer, { evidencePaths, signal, describe }: AdvanceOptions = {}) {
  const program = advanceEffect(cwd, id, { evidencePaths }).pipe(
    Effect.provideService(StageWorker, StageWorker.fromCallback(worker, describe)),
    Effect.provideService(RunObserver, observe ?? (() => {})),
  );
  return Effect.runPromise(program, { signal });
}
