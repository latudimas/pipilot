import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import {
  isWorkerStage, parseStageResultEffect, type CrossCheckReply, type DesignReply, type ExploreReply, type Finding,
  type IntakeReply, type Plan, type Question, type Requirement, type StageResult, type WorkerStage,
} from './contract.ts';
import { attempt, attemptPromise } from './effect.ts';
import { changedObservationEffect, createInspection, inspectionScope, type Inspection, type ObservationDigests } from './inspection.ts';

type RunStage = WorkerStage | 'ready' | 'blocked';
type Artifacts = Record<string, string>;
interface Source { path: string; text: string }
interface InputSnapshot { brief: Source; evidence: Source[]; inspectionScope?: string }
interface ResearchCursor { question: number; attempt: number; finding: number; feedback?: string }
interface ResearchTask { question: Question; feedback?: string; missingPaths?: string[] }
interface AcceptedResearch { questionId: string; findings: (Finding & { notes: string })[] }
interface ResearchRequest { questions?: Question[]; missingPaths?: string[]; feedback: string }
interface Recovery extends ResearchRequest { stage: WorkerStage; evidenceRevision?: boolean }
interface JournalState {
  stage: RunStage;
  revision: number;
  failures: number;
  files: Artifacts;
  note: string;
  reviewContract?: number;
  observations?: ObservationDigests;
  cursor?: ResearchCursor;
  followups?: ResearchTask[];
  recovery?: Recovery;
  inputSnapshot?: string;
  supplements?: number;
  blockerCount?: number;
  designRevisions?: number;
  evidenceRevisions?: number;
}
interface StaleCheck { stale: string; source?: string }
type CheckResult = StaleCheck | { contents: Artifacts };

interface WorkerInput extends Omit<InputSnapshot, 'evidence'> {
  evidence?: Source[];
  requirements?: Requirement[];
  question?: Question;
  finding?: Finding;
  feedback?: string;
  requestFeedback?: string;
  requestedPaths?: string[];
  research?: AcceptedResearch[];
  researchQuestions?: Question[];
  previous?: DesignReply & { feedback: string };
  design?: string;
  plan?: Plan;
}
export interface WorkerRequest { stage: WorkerStage; system: string; input: WorkerInput; inspection?: Inspection; signal: AbortSignal }
export type Worker = (request: WorkerRequest) => string | Promise<string>;
type Observer = (message: string) => void;
interface AdvanceOptions { evidencePaths?: string[]; signal?: AbortSignal }

type PromptPack = Record<WorkerStage | 'shared', string>;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MAX_ATTEMPTS = 2, MAX_EXPLORATIONS = 2, MAX_SUPPLEMENTS = 2;
const REVIEW_CONTRACT = 2;
const promptFiles = { shared: 'shared', intake: 'intake', explore: 'explore', cross_check: 'cross-check', synthesize: 'synthesize', review: 'review' };

function inside(root: string, file: string) {
  const rel = relative(root, file);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}
function safeDir(dir: string, create = false): string {
  // Do not follow an existing symlink before creating any children.
  if (create && !existsSync(dir)) { safeDir(dirname(dir)); mkdirSync(dir, { mode: 0o700 }); }
  if (realpathSync(dir) !== dir || !statSync(dir).isDirectory()) throw new Error(`Unsafe run directory: ${dir}`);
  return dir;
}
function source(root: string, name: string): Source {
  const path = realpathSync(resolve(root, name));
  const stat = statSync(path);
  if (!inside(root, path) || !stat.isFile() || stat.size > 64 * 1024) throw new Error(`Expected a workspace text file ≤64 KiB: ${name}`);
  const data = readFileSync(path);
  if (data.includes(0)) throw new Error(`Not a text file: ${name}`);
  return { path: relative(root, path), text: new TextDecoder('utf-8', { fatal: true }).decode(data) };
}
function atomic(dir: string, name: string, content: string) {
  const path = join(dir, name);
  safeDir(dirname(path));
  const tmp = join(dirname(path), '.' + randomUUID() + '.tmp');
  writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
  renameSync(tmp, path);
  return hash(content);
}
function directory(cwd: string, id: string) {
  if (!idPattern.test(id)) throw new Error('Invalid run ID');
  return safeDir(join(realpathSync(cwd), '.pipilot', 'runs', id));
}
function database(dir: string, readOnly = false) {
  const path = join(dir, 'journal.sqlite');
  if (existsSync(path) && realpathSync(path) !== path) throw new Error('Unsafe journal path');
  return new DatabaseSync(path, { readOnly });
}
function withDatabase<A, E, R>(dir: string, readOnly: boolean, use: (db: DatabaseSync) => Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    attempt(() => database(dir, readOnly)),
    use,
    db => attempt(() => db.close()),
  );
}
function record(db: DatabaseSync, event: string, state: JournalState) {
  db.prepare('INSERT INTO events(at,event,state) VALUES (?,?,?)').run(new Date().toISOString(), event, JSON.stringify(state));
}
// Journal rows and hash-checked artifacts were written by the controller, not by workers.
function readStored<T>(text: string): T {
  const decoded: unknown = JSON.parse(text);
  return decoded as T;
}
function latest(db: DatabaseSync): JournalState {
  const row = db.prepare('SELECT state FROM events ORDER BY seq DESC LIMIT 1').get();
  if (typeof row?.state !== 'string') throw new Error('Incomplete run: create a new run');
  return readStored<JournalState>(row.state);
}
function promptPack() {
  return Object.fromEntries(Object.entries(promptFiles).map(([stage, name]) => [stage, readFileSync(new URL(`../prompts/${name}.md`, import.meta.url), 'utf8')]));
}
interface StartOptions { inspectPath?: string }
export function startEffect(cwd: string, briefPath: string, evidencePaths: string[] = [], { inspectPath }: StartOptions = {}) {
  return Effect.gen(function* () {
    const { id, dir, files } = yield* attempt(() => {
      if (evidencePaths.length > 8) throw new Error('Supply at most 8 evidence files');
      const root = realpathSync(cwd), brief = source(root, briefPath), evidence = evidencePaths.map(p => source(root, p));
      if (!brief.text.trim() || Buffer.byteLength(json([brief, ...evidence])) > 96 * 1024) throw new Error('Empty brief or input exceeds 96 KiB');
      const scope = inspectPath === undefined ? undefined : inspectionScope(root, inspectPath);
      const id = randomUUID();
      let dir = root;
      for (const part of ['.pipilot','runs',id]) dir = safeDir(join(dir, part), true);
      const files = { 'input.json': atomic(dir, 'input.json', json({ brief, evidence, inspectionScope: scope })), 'prompts.json': atomic(dir, 'prompts.json', json(promptPack())) };
      return { id, dir, files };
    });
    return yield* withDatabase(dir, false, db => attempt(() => {
      db.exec('CREATE TABLE events(seq INTEGER PRIMARY KEY, at TEXT NOT NULL, event TEXT NOT NULL, state TEXT NOT NULL)');
      record(db, 'created', { stage: 'intake', revision: 1, failures: 0, reviewContract: REVIEW_CONTRACT, files, note: 'Brief and prompt pack snapshotted' });
      return id;
    }));
  });
}
export function start(cwd: string, briefPath: string, evidencePaths: string[] = [], options?: StartOptions) {
  return Effect.runSync(startEffect(cwd, briefPath, evidencePaths, options));
}
function inspectArtifacts(dir: string, state: JournalState): CheckResult {
  const contents: Artifacts = {};
  for (const [name, digest] of Object.entries(state.files)) {
    const path = resolve(dir, name);
    if (!inside(dir, path) || !existsSync(path) || realpathSync(path) !== path) return { stale: name };
    const value = readFileSync(path, 'utf8');
    if (hash(value) !== digest) return { stale: name };
    contents[name] = value;
  }
  return { contents };
}
function inspect(root: string, dir: string, state: JournalState): Effect.Effect<CheckResult, Error> {
  return Effect.gen(function* () {
    const checked = yield* attempt(() => inspectArtifacts(dir, state));
    if ('stale' in checked) return checked;
    const changed = yield* changedObservationEffect(root, state.observations);
    return changed ? { stale: changed, source: 'inspected workspace path' } : checked;
  });
}
function staleState(state: JournalState, { stale, source = 'artifact' }: StaleCheck) {
  return { ...state, stage: 'stale' as const, note: `Changed or missing ${source}: ${stale}. Start a new run.` };
}
function workspaceRun(cwd: string, id: string) {
  return attempt(() => {
    const root = realpathSync(cwd);
    return { root, dir: directory(root, id) };
  });
}
export function statusEffect(cwd: string, id: string) {
  return Effect.gen(function* () {
    const { root, dir } = yield* workspaceRun(cwd, id);
    return yield* withDatabase(dir, true, db => Effect.gen(function* () {
      const state = yield* attempt(() => latest(db));
      const checked = yield* inspect(root, dir, state);
      return { id, dir, ...('stale' in checked ? staleState(state, checked) : state) };
    }));
  });
}
export function status(cwd: string, id: string) {
  return Effect.runSync(statusEffect(cwd, id));
}
function artifacts(contents: Artifacts, rev: number): DesignReply {
  return { design: contents[`r${rev}/design.md`], plan: readStored<Plan>(contents[`r${rev}/plan.json`]) };
}
const readArtifact = <T>(contents: Artifacts, name: string) => readStored<T>(contents[name]);
const researchPath = ({ question, attempt }: ResearchCursor) => `research/q${question + 1}/a${attempt}`;
const acceptedPath = (question: number) => `research/q${question + 1}/accepted.json`;
const checkPath = (cursor: ResearchCursor, finding: number) => `${researchPath(cursor)}/cross-check-f${finding + 1}.json`;
const activeInput = (state: JournalState, contents: Artifacts) => readArtifact<InputSnapshot>(contents, state.inputSnapshot ?? 'input.json');

function researchCursor(state: JournalState): ResearchCursor {
  if (!state.cursor) throw new Error(`Missing research cursor for ${state.stage}`);
  return state.cursor;
}
function researchTasks(state: JournalState, contents: Artifacts): ResearchTask[] {
  const initial = contents['intake.json'] ? readArtifact<IntakeReply>(contents, 'intake.json').questions : [];
  return [...initial.map(question => ({ question })), ...(state.followups ?? [])];
}
function reopenResearch(state: JournalState, contents: Artifacts, { questions = [], missingPaths = [], feedback }: ResearchRequest) {
  const existing = researchTasks(state, contents);
  if (!questions.length) {
    const used = new Set(existing.map(task => task.question.id));
    let n = existing.length + 1;
    while (used.has(`follow-up-${n}`)) n++;
    questions = [{
      id: `follow-up-${n}`,
      question: 'What evidence or decision resolves the issue identified in the preceding stage?',
      scope: missingPaths.length ? `Requested sources: ${missingPaths.join(', ')}. Also consider the supplied decision notes.` : 'Focus on the preceding feedback and the new evidence or decision notes.',
    }];
  }
  return {
    stage: 'explore' as const,
    cursor: { question: existing.length, attempt: 1, finding: 0 },
    followups: [...(state.followups ?? []), ...questions.map(question => ({ question, feedback, missingPaths }))],
  };
}
function unavailablePaths(state: JournalState, contents: Artifacts, missingPaths: string[]) {
  const supplied = new Set(activeInput(state, contents).evidence.map(file => file.path.split(sep).join('/')));
  return missingPaths.filter(path => !supplied.has(path) && !Object.hasOwn(state.observations ?? {}, `file:${path}`));
}

function stageInput(stage: WorkerStage, state: JournalState, contents: Artifacts): WorkerInput {
  const { revision } = state;
  const snapshot = activeInput(state, contents);
  if (stage === 'intake') return snapshot;
  if (stage === 'review') {
    const researchQuestions = state.reviewContract === REVIEW_CONTRACT ? researchTasks(state, contents).map(task => task.question) : undefined;
    return { ...snapshot, ...artifacts(contents, revision), ...(researchQuestions && { researchQuestions }) };
  }
  const previous = revision > 1
    ? { previous: { ...artifacts(contents, revision - 1), feedback: contents[`r${revision - 1}/REVIEW.md`] } }
    : {};
  // In-progress runs created before intake can still resume with their frozen prompts.
  if (stage === 'draft') return { ...snapshot, ...previous };
  const { requirements } = readArtifact<IntakeReply>(contents, 'intake.json');
  const tasks = researchTasks(state, contents);
  if (stage === 'synthesize') {
    const research = tasks.map((_, i) => readArtifact<AcceptedResearch>(contents, acceptedPath(i)));
    // The zero-question path uses intake's determination that the supplied snapshot is sufficient.
    return { brief: snapshot.brief, requirements, research, ...(!tasks.length && { evidence: snapshot.evidence }), ...previous };
  }
  const cursor = researchCursor(state);
  const { question, feedback: request, missingPaths } = tasks[cursor.question];
  if (stage === 'explore') {
    const feedback = cursor.feedback && readArtifact<CrossCheckReply>(contents, cursor.feedback).notes;
    return {
      ...snapshot, requirements, question, ...(request && { requestFeedback: contents[request] }),
      ...(missingPaths?.length && { requestedPaths: missingPaths }), ...(feedback && { feedback }),
    };
  }
  const { findings } = readArtifact<ExploreReply>(contents, `${researchPath(cursor)}/explore.json`);
  return { ...snapshot, question, finding: findings[cursor.finding] };
}

function applyReply(dir: string, state: JournalState, contents: Artifacts, stage: WorkerStage, reply: StageResult): JournalState {
  const { revision } = state;
  const { stage: completed, result } = reply;
  const files = { ...state.files };
  let next: RunStage = stage;
  let rev = revision, note = state.note, cursor = state.cursor, followups = state.followups;
  let recovery: Recovery | undefined;
  let { blockerCount = 0, designRevisions = 0, evidenceRevisions = 0 } = state;
  const save = (name: string, value: string) => {
    const parents = name.split('/').slice(0, -1);
    let parent = dir;
    for (const part of parents) parent = safeDir(join(parent, part), true);
    files[name] = atomic(dir, name, value);
  };
  const saveJson = (name: string, value: unknown) => save(name, json(value));
  const block = (reason: string, recover?: Partial<Omit<Recovery, 'stage'>>) => {
    next = 'blocked'; note = reason;
    const path = ++blockerCount === 1 ? 'BLOCKED.md' : `blockers/${blockerCount}.md`;
    save(path, reason + '\n');
    if (recover && (state.supplements ?? 0) < MAX_SUPPLEMENTS) recovery = { stage, feedback: path, ...recover };
  };
  const evidenceRoute = (request: ResearchRequest) => {
    const reopened = reopenResearch(state, contents, request);
    next = reopened.stage; cursor = reopened.cursor; followups = reopened.followups;
    rev++; evidenceRevisions++; note = 'Evidence revision requested; researching the new questions';
  };
  if (completed === 'blocked') {
    block(result.blocked, {});
  } else if (completed === 'intake') {
    saveJson('intake.json', result);
    if (result.questions.length) {
      next = 'explore'; cursor = { question: 0, attempt: 1, finding: 0 };
      note = `Intake identified ${result.questions.length} research question(s)`;
    } else {
      next = 'synthesize'; note = 'Intake found no open research questions';
    }
  } else if (completed === 'explore') {
    saveJson(`${researchPath(researchCursor(state))}/explore.json`, result);
    next = 'cross_check'; note = 'Exploration recorded; findings await cross-check';
  } else if (completed === 'cross_check') {
    const current = researchCursor(state);
    const tasks = researchTasks(state, contents);
    const questionId = tasks[current.question].question.id;
    const path = checkPath(current, current.finding);
    // A blocker is not a completed check; leave this slot free for a later attempt.
    if (result.verdict !== 'blocked') saveJson(path, result);
    if (result.verdict === 'blocked') {
      block(`${questionId}: ${result.notes}`, {});
    } else if (result.verdict === 'revise') {
      if (current.attempt >= MAX_EXPLORATIONS) {
        block(`${questionId}: exploration revision budget exhausted. ${result.notes}`);
      } else {
        next = 'explore'; note = `${questionId}: cross-check requested re-exploration`;
        cursor = { question: current.question, attempt: current.attempt + 1, finding: 0, feedback: path };
      }
    } else {
      const { findings } = readArtifact<ExploreReply>(contents, `${researchPath(current)}/explore.json`);
      if (current.finding + 1 < findings.length) {
        cursor = { ...current, finding: current.finding + 1 };
        note = `${questionId}: finding accepted; more findings to cross-check`;
      } else {
        const accepted: AcceptedResearch = {
          questionId,
          findings: findings.map((finding, i) => ({
            ...finding, notes: i === current.finding ? result.notes : readArtifact<CrossCheckReply>(contents, checkPath(current, i)).notes,
          })),
        };
        saveJson(acceptedPath(current.question), accepted);
        note = `${questionId}: all findings accepted`;
        if (current.question + 1 < tasks.length) {
          next = 'explore'; cursor = { question: current.question + 1, attempt: 1, finding: 0 };
        } else {
          next = 'synthesize'; cursor = undefined;
        }
      }
    }
  } else if (completed === 'draft' || completed === 'synthesize') {
    save(`r${revision}/design.md`, result.design + '\n');
    saveJson(`r${revision}/plan.json`, result.plan);
    next = 'review'; note = 'Structural plan checks passed';
  } else if (completed === 'review') {
    const reply = result;
    const path = `r${revision}/REVIEW.md`;
    save(path, `# Verdict: ${reply.verdict}\n\n${reply.report}\n`);
    saveJson(`r${revision}/review-result.json`, reply);
    if (reply.verdict === 'approve') {
      next = 'ready'; note = 'Approved for planning handoff; nothing was applied';
    } else if (reply.verdict === 'revise_design' || reply.verdict === 'revise') {
      const used = state.reviewContract === REVIEW_CONTRACT ? designRevisions : revision - 1;
      if (used >= 1) block(`See ${path}; design revision budget exhausted`);
      else {
        next = Object.hasOwn(files, 'intake.json') ? 'synthesize' : 'draft';
        rev++; designRevisions++; note = 'Design revision requested';
      }
    } else if (reply.verdict === 'revise_evidence') {
      const { questions, missingPaths } = reply;
      const missing = unavailablePaths(state, contents, missingPaths);
      if (evidenceRevisions >= 1) block(`See ${path}; evidence revision budget exhausted`);
      else if (missing.length) {
        block(`See ${path}; add evidence or a decision note for: ${missing.join(', ')}`, { questions, missingPaths, feedback: path, evidenceRevision: true });
      } else evidenceRoute({ questions, missingPaths, feedback: path });
    } else if (reply.verdict === 'blocked') {
      const requested = reply.missingPaths?.length ? `; requested files: ${reply.missingPaths.join(', ')}` : '';
      block(`See ${path} for the blocker and required operator input${requested}`, { questions: reply.questions, missingPaths: reply.missingPaths, feedback: path });
    }
  }
  return { ...state, stage: next, revision: rev, failures: 0, files, note, cursor, followups, recovery, blockerCount, designRevisions, evidenceRevisions };
}

function lock(db: DatabaseSync) {
  try { db.exec('BEGIN IMMEDIATE'); } catch (e) {
    if (e && typeof e === 'object' && 'errcode' in e && (e.errcode === 5 || e.errcode === 6)) {
      throw new Error('This run is already active in another command');
    }
    throw e;
  }
}

function inTransaction<A, E, R>(db: DatabaseSync, use: Effect.Effect<A, E, R>) {
  // The writer lock spans one worker stage. An interrupted fiber releases it without committing.
  return Effect.acquireUseRelease(attempt(() => lock(db)), () => use, () => attempt(() => {
    if (db.isTransaction) db.exec('ROLLBACK');
  }));
}
function supplement(db: DatabaseSync, root: string, dir: string, paths: string[]) {
  return inTransaction(db, Effect.gen(function* () {
    const state = yield* attempt(() => latest(db));
    const checked = yield* inspect(root, dir, state);
    yield* attempt(() => {
      if ('stale' in checked) throw new Error(staleState(state, checked).note);
      const supplements = (state.supplements ?? 0) + 1, recovery = state.recovery;
      if (state.stage !== 'blocked' || !recovery || supplements > MAX_SUPPLEMENTS) {
        throw new Error('New evidence is only accepted for a blocked run awaiting evidence or a decision');
      }
      if (paths.length > 8) throw new Error('Supply at most 8 evidence files per resume');
      const snapshot = activeInput(state, checked.contents);
      const evidence = [...snapshot.evidence, ...paths.map(name => source(root, name))];
      if (new Set(evidence.map(file => file.path)).size !== evidence.length) throw new Error('Supply only new evidence paths; prior snapshots are immutable');
      if (evidence.length > 16 || Buffer.byteLength(json([snapshot.brief, ...evidence])) > 192 * 1024) {
        throw new Error('Combined evidence exceeds 16 files or 192 KiB including the brief');
      }
      const inputSnapshot = `input-s${supplements}.json`;
      const files = { ...state.files, [inputSnapshot]: atomic(dir, inputSnapshot, json({ ...snapshot, evidence })) };
      let reopened: Partial<JournalState> & { stage: WorkerStage } = { stage: recovery.stage };
      if (['synthesize', 'review'].includes(recovery.stage)) {
        // Research the supplement before any new design. Legacy draft runs keep their frozen workflow.
        reopened = Object.hasOwn(files, 'intake.json') ? reopenResearch(state, checked.contents, recovery) : { stage: 'draft' };
        if (recovery.stage === 'review') reopened.revision = state.revision + 1;
        if (recovery.evidenceRevision) reopened.evidenceRevisions = (state.evidenceRevisions ?? 0) + 1;
      }
      record(db, 'evidence_supplemented', {
        ...state, ...reopened, files, inputSnapshot, supplements, recovery: undefined, failures: 0,
        note: `New evidence snapshotted; resuming ${reopened.stage}`,
      });
      db.exec('COMMIT');
    });
  }));
}

function prepareWorker(stage: WorkerStage, root: string, state: JournalState, contents: Artifacts, observe?: Observer): Omit<WorkerRequest, 'signal'> {
  const { revision, cursor } = state;
  const pack = readArtifact<PromptPack>(contents, 'prompts.json');
  const input = stageInput(stage, state, contents);
  const focus = cursor && input.question ? ` · ${input.question.id} · exploration ${cursor.attempt}${stage === 'cross_check' ? ` · finding ${cursor.finding + 1}` : ''}` : '';
  observe?.(`${stage}${focus} · revision ${revision} · attempt ${state.failures + 1}`);
  const inspection = input.inspectionScope && ['explore', 'cross_check', 'review'].includes(stage)
    ? createInspection(root, input.inspectionScope, state.observations)
    : undefined;
  if (inspection) state.observations = inspection.observations;
  return { stage, system: `${pack.shared}\n${pack[stage]}`, input, inspection: inspection?.tools };
}
function workerReply(worker: Worker, request: Omit<WorkerRequest, 'signal'>, state: JournalState, contents: Artifacts) {
  return Effect.gen(function* () {
    const text = yield* attemptPromise(signal => Promise.resolve(worker({ ...request, signal })));
    const reply = yield* parseStageResultEffect(text, request.stage, { legacyReview: state.reviewContract !== REVIEW_CONTRACT });
    if (reply.stage === 'review' && 'questions' in reply.result && reply.result.questions?.length) {
      const questions = reply.result.questions;
      yield* attempt(() => {
        const used = new Set(researchTasks(state, contents).map(task => task.question.id));
        if (questions.some(question => used.has(question.id))) throw new Error('Invalid worker result: follow-up question IDs must be new');
      });
    }
    return reply;
  });
}
function step(db: DatabaseSync, root: string, dir: string, worker: Worker, observe?: Observer) {
  return inTransaction(db, Effect.gen(function* () {
    const state = yield* attempt(() => latest(db));
    const checked = yield* inspect(root, dir, state);
    if ('stale' in checked || state.stage === 'ready' || state.stage === 'blocked') return false;
    const { contents } = checked, { stage } = state;
    if (!isWorkerStage(stage)) return yield* Effect.fail(new Error(`Unrecognized stage: ${stage}`));
    const request = yield* attempt(() => prepareWorker(stage, root, state, contents, observe));

    // Catch provider and validation errors, but don't count interruption as a failed attempt.
    const reply = yield* Effect.result(workerReply(worker, request, state, contents));
    if (Result.isFailure(reply)) {
      yield* attempt(() => {
        const failures = state.failures + 1, exhausted = failures >= MAX_ATTEMPTS;
        const message = reply.failure.message || String(reply.failure);
        record(db, 'stage_error', { ...state, failures, stage: exhausted ? 'blocked' : stage, note: `${message.slice(0, 500)}. ${exhausted ? 'Attempt budget exhausted; start a new run.' : 'Use resume to retry.'}` });
        db.exec('COMMIT');
      });
      return false;
    }
    // A valid verdict cannot bless evidence changed while the worker was active.
    const changed = yield* changedObservationEffect(root, state.observations);
    return yield* attempt(() => {
      if (changed) {
        record(db, 'workspace_changed', state);
        db.exec('COMMIT'); return false;
      }
      const result = applyReply(dir, state, contents, stage, reply.success);
      record(db, `${stage}_result`, result);
      db.exec('COMMIT'); return result.stage !== 'ready' && result.stage !== 'blocked';
    });
  }));
}
export function advanceEffect(cwd: string, id: string, worker: Worker, observe?: Observer, { evidencePaths = [] }: Pick<AdvanceOptions, 'evidencePaths'> = {}) {
  return Effect.gen(function* () {
    const { root, dir } = yield* workspaceRun(cwd, id);
    yield* withDatabase(dir, false, db => Effect.gen(function* () {
      if (evidencePaths.length) yield* supplement(db, root, dir, evidencePaths);
      while (yield* step(db, root, dir, worker, observe)) { /* run the next eligible stage */ }
    }));
    return yield* statusEffect(cwd, id);
  });
}
export function advance(cwd: string, id: string, worker: Worker, observe?: Observer, options: AdvanceOptions = {}) {
  return Effect.runPromise(advanceEffect(cwd, id, worker, observe, options), { signal: options.signal });
}
