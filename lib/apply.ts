import { readFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import { parseAuditReplyEffect, parseImplementReplyEffect, type AuditReply, type ImplementReply, type Invariant, type Plan, type PlanUnit, type Requirement } from './contract.ts';
import type { StageDispatch, WorkerModel } from './dispatch.ts';
import { createEditing, createReading, withinScope, type Editing, type Reading } from './editing.ts';
import { ApplyRefused, InvalidInput, JournalCorrupt, storage, workerCall, type GitFailed, type WorkerFailed, type WorkerTruncated } from './errors.ts';
import { DEFAULT_VERIFY_TIMEOUT_SECONDS, describeRun, MAX_VERIFY_COMMANDS, passed, runVerify, VerifyCommand, VerifyRun, VerifyTimeout } from './verify.ts';
import {
  changedPaths, commit as gitCommit, headCommit, headSubject, rangeChanges, rangeDiff, rangeMessages, repositoryRoot, stage, stagedDiff, unstage,
  type AddedLine,
} from './git.ts';
import { commit, inTransaction, latestState, recordState, withJournal, type ApplyState, type JournalState, type Source, type UnitProgress } from './journal.ts';
import {
  activeInput, artifactText, checkRun, ensureDir, json, jsonArtifact, PLAN_CONTRACT, readPlan, RunObserver, runDirectory, staleNote,
  statusEffect, writeAtomic, type Artifacts,
} from './run.ts';

export const MAX_PARALLEL_UNITS = 8;
const MAX_GATE_ATTEMPTS = 2, MAX_WORKER_FAILURES = 2, MAX_FINDINGS = 50, NOTE_LIMIT = 500, LIST_PREVIEW = 20;
const CHECK_CALL_LIMIT = 8, RUN_FINDING_TAIL = 4000, AUDIT_OUTPUT_TAIL = 2000;
const UNIT_DIFF_LIMIT = 192 * 1024, FINAL_DIFF_LIMIT = 384 * 1024;
const PROMPT_ARTIFACT = 'apply/implement.md', AUDIT_PROMPT_ARTIFACT = 'apply/audit.md';
const NO_VERIFY_WARNING = { gate: 'run' as const, detail: 'no verify commands were given, so no tests or builds ran' };
const STUB_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:TODO|FIXME|HACK|XXX)\b/, 'leftover marker comment'],
  [/not (?:yet )?implemented|NotImplementedError|\bunimplemented!|\btodo!\(/i, 'stub or placeholder'],
  [/@ts-(?:ignore|expect-error|nocheck)|eslint-disable|#!?\[allow\(|\/\/\s*nolint|#\s*type:\s*ignore|#\s*noqa/, 'lint or type-check suppression'],
];
const LEAKAGE = /pipilot/i;
const MANIFESTS = new Set([
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'Cargo.toml', 'Cargo.lock',
  'go.mod', 'go.sum', 'pyproject.toml', 'poetry.lock', 'uv.lock', 'Pipfile', 'Pipfile.lock', 'Gemfile', 'Gemfile.lock', 'composer.json',
  'composer.lock', 'flake.nix', 'flake.lock',
]);

export const GateFinding = Schema.Struct({
  gate: Schema.Literals(['scope', 'manifest', 'empty', 'static', 'leakage', 'run', 'audit']),
  path: Schema.optionalKey(Schema.String),
  detail: Schema.String,
});
export type GateFinding = typeof GateFinding.Type;
export const GateReport = Schema.Struct({
  passed: Schema.Boolean,
  paths: Schema.Array(Schema.String),
  findings: Schema.Array(GateFinding),
  warnings: Schema.Array(GateFinding),
  runs: Schema.optionalKey(Schema.Array(VerifyRun)),
});
export type GateReport = typeof GateReport.Type;
const readGateReport = jsonArtifact(Schema.decodeEffect(Schema.fromJsonString(GateReport)));

export interface UnitInput {
  readonly brief: Source;
  readonly design: string;
  readonly unit: {
    readonly id: string;
    readonly summary: string;
    readonly requirements: ReadonlyArray<{ readonly id: string; readonly text: string }>;
    readonly invariants: ReadonlyArray<{ readonly id: string; readonly text: string; readonly security?: boolean }>;
    readonly scope: ReadonlyArray<string>;
    readonly checks: ReadonlyArray<string>;
  };
  readonly completed: ReadonlyArray<{ readonly summary: string; readonly outcome: 'committed' | 'skipped' }>;
  readonly findings?: ReadonlyArray<GateFinding>;
  readonly pendingChanges?: ReadonlyArray<string>;
  readonly verifyCommands?: ReadonlyArray<string>;
}
export interface CheckResult {
  readonly command: string;
  readonly passed: boolean;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly outputTail: string;
}
export interface Checks {
  readonly commands: ReadonlyArray<string>;
  run(signal?: AbortSignal): Promise<{ readonly runs: ReadonlyArray<CheckResult> }>;
}
export interface UnitRequest {
  readonly system: string;
  readonly input: UnitInput;
  readonly editing: Editing;
  readonly checks?: Checks;
  readonly dispatch?: StageDispatch;
}
export interface AuditUnit {
  readonly id: string;
  readonly summary: string;
  readonly requires: ReadonlyArray<string>;
  readonly invariants: ReadonlyArray<string>;
  readonly scope: ReadonlyArray<string>;
  readonly checks: ReadonlyArray<string>;
  readonly outcome?: 'committed' | 'skipped';
  readonly report: string;
}
export interface AuditInput {
  readonly kind: 'unit' | 'final';
  readonly brief: Source;
  readonly design: string;
  readonly requirements: ReadonlyArray<Requirement>;
  readonly invariants: ReadonlyArray<Invariant>;
  readonly units: ReadonlyArray<AuditUnit>;
  readonly changedFiles: ReadonlyArray<string>;
  readonly diff: string;
  readonly diffTruncated: boolean;
  readonly verifyCommands: ReadonlyArray<string>;
  readonly runs: ReadonlyArray<CheckResult>;
  readonly warnings: ReadonlyArray<GateFinding>;
}
export interface AuditRequest {
  readonly system: string;
  readonly input: AuditInput;
  readonly reading: Reading;
  readonly dispatch?: StageDispatch;
}
export type UnitCallback = (request: UnitRequest & { readonly signal: AbortSignal }) => string | Promise<string>;
export type AuditCallback = (request: AuditRequest & { readonly signal: AbortSignal }) => string | Promise<string>;
export interface ApplyCallbacks { readonly implement: UnitCallback; readonly audit: AuditCallback }
export interface ApplyOptions {
  readonly dispatch?: StageDispatch;
  readonly auditDispatch?: StageDispatch;
  readonly parallel?: number;
  readonly verify?: ReadonlyArray<string>;
  readonly verifyTimeout?: number;
}

export class UnitWorker extends Context.Service<UnitWorker, {
  readonly describe: (dispatch: StageDispatch | undefined) => Effect.Effect<WorkerModel | undefined>;
  readonly run: (request: UnitRequest) => Effect.Effect<string, WorkerFailed | WorkerTruncated>;
  readonly audit: (request: AuditRequest) => Effect.Effect<string, WorkerFailed | WorkerTruncated>;
}>()('pipilot/apply/UnitWorker') {
  static fromCallbacks(callbacks: ApplyCallbacks, describe: (dispatch: StageDispatch | undefined) => WorkerModel | undefined = () => undefined) {
    return UnitWorker.of({
      describe: dispatch => Effect.sync(() => describe(dispatch)),
      run: request => workerCall(signal => Promise.resolve(callbacks.implement({ ...request, signal }))),
      audit: request => workerCall(signal => Promise.resolve(callbacks.audit({ ...request, signal }))),
    });
  }
}

const readImplementPrompt = storage(() => readFileSync(new URL('../prompts/implement.md', import.meta.url), 'utf8'));
const readAuditPrompt = storage(() => readFileSync(new URL('../prompts/audit.md', import.meta.url), 'utf8'));
const firstLine = (text: string) => text.split('\n')[0]?.trim() ?? '';
const preview = (paths: ReadonlyArray<string>) =>
  paths.slice(0, LIST_PREVIEW).join(', ') + (paths.length > LIST_PREVIEW ? `, and ${paths.length - LIST_PREVIEW} more` : '');
const unitDir = (unit: string) => `apply/${unit}`;
const finished = (unit: UnitProgress) => unit.status === 'committed' || unit.status === 'skipped';

function unitOrder(plan: Plan) {
  const placed: string[] = [], remaining = [...plan.units];
  while (remaining.length) {
    const index = remaining.findIndex(unit => unit.dependsOn.every(dependency => placed.includes(dependency)));
    placed.push(...remaining.splice(index < 0 ? 0 : index, 1).map(unit => unit.id));
  }
  return placed;
}

const planIds = (plan: Plan) => [...plan.requirements, ...plan.invariants, ...plan.units].map(entry => entry.id);
const mentionsId = (text: string, ids: ReadonlyArray<string>) =>
  ids.find(id => new RegExp(`(?<![A-Za-z0-9_.-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`).test(text));

function lineFindings(added: ReadonlyArray<AddedLine>, ids: ReadonlyArray<string>) {
  const findings: GateFinding[] = [], warnings: GateFinding[] = [];
  for (const { path, text } of added) {
    for (const [pattern, label] of STUB_PATTERNS) {
      if (pattern.test(text)) findings.push({ gate: 'static', path, detail: `${label}: ${text.trim().slice(0, 160)}` });
    }
    if (LEAKAGE.test(text)) findings.push({ gate: 'leakage', path, detail: `mentions the planning tool: ${text.trim().slice(0, 160)}` });
    const id = mentionsId(text, ids);
    if (id !== undefined) warnings.push({ gate: 'leakage', path, detail: `mentions plan ID ${id}: ${text.trim().slice(0, 160)}` });
  }
  return { findings, warnings };
}

function createChecks(root: string, commands: ReadonlyArray<string>, timeoutSeconds: number, lock: Semaphore.Semaphore): Checks {
  let calls = 0;
  return {
    commands,
    run: signal => {
      if (++calls > CHECK_CALL_LIMIT) {
        return Promise.reject(new ApplyRefused({ message: 'run_checks budget exhausted for this attempt; finish and reply' }));
      }
      const results = Effect.map(lock.withPermits(1)(runVerify(root, commands, timeoutSeconds)), runs => ({ runs: checkResults(runs) }));
      return Effect.runPromise(results, signal ? { signal } : undefined);
    },
  };
}

const checkResults = (runs: ReadonlyArray<VerifyRun>, tail = Infinity): CheckResult[] => runs.map(run => ({
  command: run.command, passed: passed(run), exitCode: run.exitCode, timedOut: run.timedOut,
  durationMs: run.durationMs, outputTail: Number.isFinite(tail) ? run.outputTail.slice(-tail) : run.outputTail,
}));

const runFindings = (runs: ReadonlyArray<VerifyRun>): GateFinding[] => runs.filter(run => !passed(run)).map(run => ({
  gate: 'run',
  detail: `${describeRun(run)}\n${run.outputTail.slice(-RUN_FINDING_TAIL)}`,
}));

const runGates = Effect.fnUntraced(function* (
  root: string, unit: PlanUnit, reply: ImplementReply, ids: ReadonlyArray<string>, runs: ReadonlyArray<VerifyRun>, verifying: boolean,
  shared: ReadonlyArray<string>,
) {
  const changed = yield* changedPaths(root);
  const others = changed.filter(path => !withinScope(path, unit.scope) && withinScope(path, shared));
  const alongside = others.length ? `\nOther units in this wave also had uncommitted changes during this run: ${preview(others)}` : '';
  const findings: GateFinding[] = runFindings(runs).map(finding => ({ ...finding, detail: finding.detail + alongside }));
  for (const path of changed) {
    if (others.includes(path)) continue;
    if (!withinScope(path, unit.scope)) findings.push({ gate: 'scope', path, detail: 'changed outside the unit scope' });
    else if (MANIFESTS.has(basename(path)) && !unit.scope.includes(path)) {
      findings.push({ gate: 'manifest', path, detail: 'dependency manifest changed without being listed exactly in the unit scope' });
    }
  }
  const inScope = changed.filter(path => withinScope(path, unit.scope));
  if (reply.outcome === 'changed' && !inScope.length) findings.push({ gate: 'empty', detail: 'the reply says files changed, but none did' });
  const staged = yield* stage(root, inScope);
  const lines = lineFindings(staged.added, ids);
  findings.push(...lines.findings);
  if (LEAKAGE.test(reply.commitMessage)) findings.push({ gate: 'leakage', detail: 'the commit message mentions the planning tool' });
  const messageId = mentionsId(reply.commitMessage, ids);
  if (messageId !== undefined) findings.push({ gate: 'leakage', detail: `the commit message mentions plan ID ${messageId}` });
  yield* unstage(root);
  const report: GateReport = {
    passed: !findings.length,
    paths: [...staged.paths],
    findings: findings.slice(0, MAX_FINDINGS),
    warnings: [
      ...(verifying ? [] : [NO_VERIFY_WARNING]),
      ...lines.warnings,
    ].slice(0, MAX_FINDINGS),
    runs,
  };
  return report;
});

const workerFailure = (apply: ApplyState, failure: { readonly _tag: string; readonly message: string }, label: string) => {
  const truncated = failure._tag === 'WorkerTruncated';
  const failures = truncated ? apply.failures : apply.failures + 1, exhausted = failures >= MAX_WORKER_FAILURES;
  const outcome = truncated ? 'No retry was spent; apply again after the change.'
    : exhausted ? 'Worker failure budget exhausted; apply again to retry.' : 'Apply again to retry.';
  const status: ApplyState['status'] = exhausted ? 'blocked' : 'running';
  return { failures, status, note: `${label}: ${failure.message.slice(0, NOTE_LIMIT)}. ${outcome}` };
};

const asRefusal = (message: string) => Effect.mapError((_: GitFailed) => new ApplyRefused({ message }));

const saveArtifacts = Effect.fnUntraced(function* (dir: string, files: Record<string, string>, entries: ReadonlyArray<readonly [string, string]>) {
  const updated = { ...files };
  for (const [name, content] of entries) {
    let parent = dir;
    for (const part of name.split('/').slice(0, -1)) parent = yield* ensureDir(join(parent, part));
    updated[name] = yield* writeAtomic(dir, name, content);
  }
  return updated;
});

const startApply = Effect.fnUntraced(function* (db: DatabaseSync, root: string, dir: string, state: JournalState, contents: Artifacts, options: ApplyOptions) {
  if (state.stage !== 'ready') {
    return yield* new ApplyRefused({ message: `Run is at ${state.stage}; apply needs a reviewed run at ready` });
  }
  if (state.planContract !== PLAN_CONTRACT) {
    return yield* new ApplyRefused({ message: 'This run’s plan predates unit write scopes; start a new run to apply it' });
  }
  const repository = yield* repositoryRoot(root).pipe(asRefusal('Apply needs the workspace to be a git repository'));
  if ((yield* storage(() => realpathSync(repository))) !== root) {
    return yield* new ApplyRefused({ message: `Run apply from the repository root: ${repository}` });
  }
  const base = yield* headCommit(root).pipe(asRefusal('Apply needs a repository with at least one commit'));
  const dirty = yield* changedPaths(root);
  if (dirty.length) {
    return yield* new ApplyRefused({ message: `Commit or stash these changes before applying: ${preview(dirty)}` });
  }
  const plan = yield* readPlan(contents, `r${state.revision}/plan.json`);
  const files = yield* saveArtifacts(dir, state.files, [[PROMPT_ARTIFACT, yield* readImplementPrompt], [AUDIT_PROMPT_ARTIFACT, yield* readAuditPrompt]]);
  const apply: ApplyState = {
    revision: state.revision, base, status: 'running', failures: 0, note: 'Apply started',
    units: unitOrder(plan).map(id => ({ id, status: 'pending', attempts: 0 })),
    ...(options.dispatch && { dispatch: options.dispatch }),
    ...(options.auditDispatch && { auditDispatch: options.auditDispatch }),
    ...(options.parallel !== undefined && options.parallel > 1 && { parallel: options.parallel }),
    ...(options.verify?.length && { verify: options.verify }),
    ...(options.verifyTimeout !== undefined && { verifyTimeout: options.verifyTimeout }),
  };
  yield* recordState(db, 'apply_started', { ...state, files, apply });
});

const unitInput = Effect.fnUntraced(function* (state: JournalState, contents: Artifacts, plan: Plan, apply: ApplyState, progress: UnitProgress, unit: PlanUnit) {
  const snapshot = yield* activeInput(state, contents);
  const completed = yield* Effect.forEach(apply.units.filter(finished), entry => Effect.map(
    artifactText(contents, `${unitDir(entry.id)}/report-${entry.attempts}.md`),
    summary => ({ summary: summary.trim(), outcome: entry.status === 'skipped' ? 'skipped' as const : 'committed' as const }),
  ));
  const findings = progress.findings === undefined ? undefined : (yield* readGateReport(contents, progress.findings)).findings;
  const input: UnitInput = {
    brief: snapshot.brief,
    design: yield* artifactText(contents, `r${apply.revision}/design.md`),
    unit: {
      id: unit.id,
      summary: unit.summary,
      requirements: plan.requirements.filter(requirement => unit.requires.includes(requirement.id)),
      invariants: plan.invariants.filter(invariant => unit.invariants.includes(invariant.id)),
      scope: unit.scope,
      checks: unit.checks,
    },
    completed,
    ...(findings && { findings }),
  };
  return input;
});

interface Wave {
  readonly root: string;
  readonly dir: string;
  readonly contents: Artifacts;
  readonly plan: Plan;
  readonly lock: Semaphore.Semaphore;
  readonly shared: (unit: PlanUnit) => ReadonlyArray<string>;
}

const latestUnit = Effect.fnUntraced(function* (db: DatabaseSync, id: string, extra: Partial<UnitProgress> = {}) {
  const state = yield* latestState(db);
  const apply = state.apply;
  if (apply === undefined) return yield* new JournalCorrupt({ message: 'Apply state is missing' });
  const index = apply.units.findIndex(entry => entry.id === id);
  const progress = apply.units[index];
  if (progress === undefined) return yield* new JournalCorrupt({ message: `Apply has no unit ${id}` });
  const withUnit = (update: Partial<UnitProgress>, rest: Partial<ApplyState> = {}): ApplyState => ({
    ...apply, ...rest,
    status: rest.status === 'blocked' || apply.status === 'blocked' ? 'blocked' : apply.status,
    units: apply.units.map((entry, position) => position === index ? { ...entry, ...update, ...extra } : entry),
  });
  return { state, apply, progress, withUnit };
});

const prepareImplement = Effect.fnUntraced(function* (
  db: DatabaseSync, wave: Wave, worker: UnitWorker['Service'], state: JournalState, apply: ApplyState, progress: UnitProgress, unit: PlanUnit,
) {
  const pending = (yield* changedPaths(wave.root)).filter(path => withinScope(path, unit.scope));
  const input = yield* unitInput(state, wave.contents, wave.plan, apply, progress, unit);
  const verify = apply.verify ?? [], timeout = apply.verifyTimeout ?? DEFAULT_VERIFY_TIMEOUT_SECONDS;
  const dispatch = apply.dispatch ?? state.dispatch?.implement;
  const request: UnitRequest = {
    system: yield* artifactText(wave.contents, PROMPT_ARTIFACT),
    input: {
      ...input,
      ...(pending.length && { pendingChanges: pending }),
      ...(verify.length && { verifyCommands: verify }),
    },
    editing: createEditing(wave.root, unit.scope).tools,
    ...(verify.length && { checks: createChecks(wave.root, verify, timeout, wave.lock) }),
    ...(dispatch && { dispatch }),
  };
  const model = yield* worker.describe(dispatch);
  const observe = yield* RunObserver;
  const position = apply.units.findIndex(entry => entry.id === unit.id) + 1;
  yield* Effect.sync(() => observe(`implement · ${unit.id} · unit ${position} of ${apply.units.length} · attempt ${progress.attempts + 1}`));
  return Effect.map(
    Effect.result(Effect.flatMap(worker.run(request), parseImplementReplyEffect)),
    reply => settleImplement(db, wave, unit, model, reply),
  );
});

const settleImplement = Effect.fnUntraced(function* (
  db: DatabaseSync, wave: Wave, unit: PlanUnit, model: WorkerModel | undefined,
  reply: Result.Result<ImplementReply | { readonly blocked: string }, { readonly _tag: string; readonly message: string }>,
) {
  const { root, dir } = wave;
  const { state, apply, progress, withUnit } = yield* latestUnit(db, unit.id, model ? { model } : {});
  if (Result.isFailure(reply)) {
    const failed = workerFailure(apply, reply.failure, unit.id);
    yield* recordState(db, 'unit_error', { ...state, apply: withUnit({ note: failed.note }, failed) });
    return false;
  }
  const answer = reply.success;
  const attempts = progress.attempts + 1;
  if ('blocked' in answer) {
    const files = yield* saveArtifacts(dir, state.files, [[`${unitDir(unit.id)}/blocked-${attempts}.md`, answer.blocked + '\n']]);
    const note = `${unit.id} is blocked: ${answer.blocked.slice(0, NOTE_LIMIT)}`;
    yield* recordState(db, 'unit_blocked', { ...state, files, apply: withUnit({ status: 'blocked', attempts, note }, { status: 'blocked', failures: 0, note }) });
    return false;
  }
  const reportPath = `${unitDir(unit.id)}/report-${attempts}.md`;
  const own = (yield* changedPaths(root)).filter(path => withinScope(path, unit.scope));
  if (answer.outcome === 'unchanged' && !own.length) {
    const files = yield* saveArtifacts(dir, state.files, [[reportPath, answer.summary + '\n']]);
    const note = `${unit.id}: no changes needed`;
    yield* recordState(db, 'unit_skipped', { ...state, files, apply: withUnit({ status: 'skipped', attempts, note }, { failures: 0, note }) });
    return true;
  }
  const verify = apply.verify ?? [], timeout = apply.verifyTimeout ?? DEFAULT_VERIFY_TIMEOUT_SECONDS;
  const observe = yield* RunObserver;
  if (verify.length) yield* Effect.sync(() => observe(`verify · ${unit.id} · ${verify.length} command(s)`));
  const runs = verify.length ? yield* wave.lock.withPermits(1)(runVerify(root, verify, timeout)) : [];
  const gates = yield* runGates(root, unit, answer, planIds(wave.plan), runs, verify.length > 0, wave.shared(unit));
  const gatePath = `${unitDir(unit.id)}/gates-${attempts}.json`;
  const files = yield* saveArtifacts(dir, state.files, [[reportPath, answer.summary + '\n'], [gatePath, json(gates)]]);
  const strays = gates.findings.filter(finding => finding.gate === 'scope').map(finding => finding.path ?? '');
  if (strays.length) {
    const cause = verify.length ? ' A verify command may have created them; if so, ignore them in .gitignore.' : '';
    const note = `${unit.id}: files changed outside its scope: ${preview(strays)}. Revert them, then apply again.${cause}`;
    yield* recordState(db, 'unit_blocked', {
      ...state, files, apply: withUnit({ status: 'blocked', attempts, findings: gatePath, note }, { status: 'blocked', failures: 0, note }),
    });
    return false;
  }
  if (!gates.passed) {
    if (attempts >= (progress.limit ?? MAX_GATE_ATTEMPTS)) {
      const note = `${unit.id}: gates failed after a repair attempt; see ${gatePath}. Its changes are left in the working tree`;
      yield* recordState(db, 'unit_blocked', {
        ...state, files, apply: withUnit({ status: 'blocked', attempts, findings: gatePath, note }, { status: 'blocked', failures: 0, note }),
      });
      return false;
    }
    const note = `${unit.id}: ${gates.findings.length} gate finding(s); repairing`;
    yield* recordState(db, 'unit_gate_failed', {
      ...state, files, apply: withUnit({ status: 'implementing', attempts, findings: gatePath, note }, { failures: 0, note }),
    });
    return true;
  }
  const note = `${unit.id}: gates passed; auditing`;
  yield* recordState(db, 'unit_gated', {
    ...state, files, apply: withUnit({ status: 'auditing', attempts, message: answer.commitMessage, note }, { failures: 0, note }),
  });
  return true;
});

const auditDispatchOf = (state: JournalState, apply: ApplyState) => apply.auditDispatch ?? state.dispatch?.audit;

const auditPrompt = Effect.fnUntraced(function* (dir: string, state: JournalState, contents: Artifacts) {
  const snapshot = contents[AUDIT_PROMPT_ARTIFACT];
  if (snapshot !== undefined) return { files: state.files, system: snapshot };
  const system = yield* readAuditPrompt;
  return { files: yield* saveArtifacts(dir, state.files, [[AUDIT_PROMPT_ARTIFACT, system]]), system };
});

const auditUnitView = (unit: PlanUnit, report: string, outcome?: 'committed' | 'skipped'): AuditUnit => ({
  id: unit.id, summary: unit.summary, requires: unit.requires, invariants: unit.invariants, scope: unit.scope, checks: unit.checks,
  ...(outcome && { outcome }), report,
});

const auditReport = (audit: AuditReply, paths: ReadonlyArray<string>, base: Omit<GateReport, 'passed' | 'paths' | 'findings'>): GateReport => ({
  passed: audit.verdict === 'pass',
  paths: [...paths],
  findings: audit.findings.map(finding => ({ gate: 'audit' as const, ...(finding.path !== undefined && { path: finding.path }), detail: finding.detail })),
  warnings: [...base.warnings, ...audit.notes.map(detail => ({ gate: 'audit' as const, detail }))].slice(0, MAX_FINDINGS),
  ...(base.runs && { runs: base.runs }),
});

const reimplement = Effect.fnUntraced(function* (db: DatabaseSync, unit: PlanUnit) {
  const { state, withUnit } = yield* latestUnit(db, unit.id);
  const note = `${unit.id}: its changes are no longer in the working tree; implementing again`;
  yield* recordState(db, 'unit_error', { ...state, apply: withUnit({ status: 'implementing', note }, { note }) });
  return true;
});

const prepareAudit = Effect.fnUntraced(function* (
  db: DatabaseSync, wave: Wave, worker: UnitWorker['Service'], state: JournalState, apply: ApplyState, progress: UnitProgress, unit: PlanUnit,
) {
  const { root, contents, plan } = wave;
  const attempts = progress.attempts;
  const pending = (yield* changedPaths(root)).filter(path => withinScope(path, unit.scope));
  if (!pending.length) return Effect.succeed(reimplement(db, unit));
  yield* stage(root, pending);
  const diff = yield* stagedDiff(root, UNIT_DIFF_LIMIT);
  yield* unstage(root);
  const gates = yield* readGateReport(contents, `${unitDir(unit.id)}/gates-${attempts}.json`);
  const summary = (yield* artifactText(contents, `${unitDir(unit.id)}/report-${attempts}.md`)).trim();
  const snapshot = yield* activeInput(state, contents);
  const prompt = yield* auditPrompt(wave.dir, state, contents);
  const dispatch = auditDispatchOf(state, apply);
  const request: AuditRequest = {
    system: prompt.system,
    input: {
      kind: 'unit',
      brief: snapshot.brief,
      design: yield* artifactText(contents, `r${apply.revision}/design.md`),
      requirements: plan.requirements.filter(requirement => unit.requires.includes(requirement.id)),
      invariants: plan.invariants.filter(invariant => unit.invariants.includes(invariant.id)),
      units: [auditUnitView(unit, summary)],
      changedFiles: pending,
      diff: diff.text,
      diffTruncated: diff.truncated,
      verifyCommands: apply.verify ?? [],
      runs: checkResults(gates.runs ?? [], AUDIT_OUTPUT_TAIL),
      warnings: gates.warnings,
    },
    reading: createReading(root),
    ...(dispatch && { dispatch }),
  };
  const model = yield* worker.describe(dispatch);
  const observe = yield* RunObserver;
  const position = apply.units.findIndex(entry => entry.id === unit.id) + 1;
  yield* Effect.sync(() => observe(`audit · ${unit.id} · unit ${position} of ${apply.units.length} · attempt ${attempts}`));
  const promptDigest = prompt.files[AUDIT_PROMPT_ARTIFACT];
  return Effect.map(
    Effect.result(Effect.flatMap(worker.audit(request), parseAuditReplyEffect)),
    reply => settleAudit(db, wave, unit, model, pending, promptDigest, reply),
  );
});

const settleAudit = Effect.fnUntraced(function* (
  db: DatabaseSync, wave: Wave, unit: PlanUnit, model: WorkerModel | undefined, pending: ReadonlyArray<string>, promptDigest: string | undefined,
  reply: Result.Result<AuditReply, { readonly _tag: string; readonly message: string }>,
) {
  const { state, apply, progress, withUnit } = yield* latestUnit(db, unit.id, model ? { auditModel: model } : {});
  const attempts = progress.attempts;
  const current = promptDigest === undefined ? state.files : { ...state.files, [AUDIT_PROMPT_ARTIFACT]: promptDigest };
  if (Result.isFailure(reply)) {
    const failed = workerFailure(apply, reply.failure, `${unit.id} audit`);
    yield* recordState(db, 'unit_error', { ...state, files: current, apply: withUnit({ note: failed.note }, failed) });
    return false;
  }
  const auditPath = `${unitDir(unit.id)}/audit-${attempts}.json`;
  const report = auditReport(reply.success, pending, { warnings: [] });
  const files = yield* saveArtifacts(wave.dir, current, [[auditPath, json(report)]]);
  if (report.passed) {
    const note = `${unit.id}: audit passed; committing`;
    yield* recordState(db, 'unit_audited', { ...state, files, apply: withUnit({ status: 'committing', note }, { failures: 0, note }) });
    return true;
  }
  if (attempts >= (progress.limit ?? MAX_GATE_ATTEMPTS)) {
    const note = `${unit.id}: audit failed after a repair attempt; see ${auditPath}. Its changes are left in the working tree`;
    yield* recordState(db, 'unit_blocked', {
      ...state, files, apply: withUnit({ status: 'blocked', findings: auditPath, note }, { status: 'blocked', failures: 0, note }),
    });
    return false;
  }
  const note = `${unit.id}: audit found ${report.findings.length} problem(s); repairing`;
  yield* recordState(db, 'unit_audit_failed', {
    ...state, files, apply: withUnit({ status: 'implementing', findings: auditPath, note }, { failures: 0, note }),
  });
  return true;
});

const finalPass = Effect.fnUntraced(function* (
  db: DatabaseSync, root: string, dir: string, state: JournalState, contents: Artifacts, plan: Plan, apply: ApplyState,
) {
  const dirty = yield* changedPaths(root);
  if (dirty.length) {
    return yield* new ApplyRefused({ message: `Commit or stash these changes before the final check: ${preview(dirty)}` });
  }
  const attempt = (apply.final?.attempts ?? 0) + 1;
  const reportPath = `apply/final-${attempt}.json`;
  const verify = apply.verify ?? [], timeout = apply.verifyTimeout ?? DEFAULT_VERIFY_TIMEOUT_SECONDS;
  const observe = yield* RunObserver;
  yield* Effect.sync(() => observe(`final check · ${verify.length} verify command(s)`));
  const runs = verify.length ? yield* runVerify(root, verify, timeout) : [];
  const range = yield* rangeChanges(root, apply.base);
  const lines = lineFindings(range.added, planIds(plan));
  const messages = yield* rangeMessages(root, apply.base);
  const findings: GateFinding[] = [
    ...runFindings(runs),
    ...lines.findings,
    ...messages.filter(entry => LEAKAGE.test(entry.message))
      .map(entry => ({ gate: 'leakage' as const, detail: `the message of commit ${entry.commit.slice(0, 12)} mentions the planning tool` })),
  ];
  const warnings = [...(verify.length ? [] : [NO_VERIFY_WARNING]), ...lines.warnings];
  const prompt = yield* auditPrompt(dir, state, contents);
  const blocked = (files: Record<string, string>, note: string, model?: WorkerModel) => recordState(db, 'apply_final_failed', {
    ...state, files,
    apply: { ...apply, status: 'blocked', failures: 0, note, final: { status: 'failed', attempts: attempt, report: reportPath, ...(model && { model }) } },
  });
  if (findings.length) {
    const report: GateReport = {
      passed: false, paths: [...range.paths], findings: findings.slice(0, MAX_FINDINGS), warnings: warnings.slice(0, MAX_FINDINGS), runs,
    };
    const files = yield* saveArtifacts(dir, prompt.files, [[reportPath, json(report)]]);
    yield* blocked(files, `Final check failed with ${findings.length} finding(s); see ${reportPath}. Fix and commit, then apply again`);
    return false;
  }
  const worker = yield* UnitWorker;
  const dispatch = auditDispatchOf(state, apply);
  const model = yield* worker.describe(dispatch);
  const diff = yield* rangeDiff(root, apply.base, FINAL_DIFF_LIMIT);
  const snapshot = yield* activeInput(state, contents);
  const units = yield* Effect.forEach(apply.units, entry => Effect.gen(function* () {
    const unit = plan.units.find(candidate => candidate.id === entry.id);
    if (unit === undefined) return yield* new JournalCorrupt({ message: `Plan has no unit ${entry.id}` });
    const report = (yield* artifactText(contents, `${unitDir(entry.id)}/report-${entry.attempts}.md`)).trim();
    return auditUnitView(unit, report, entry.status === 'skipped' ? 'skipped' : 'committed');
  }));
  const request: AuditRequest = {
    system: prompt.system,
    input: {
      kind: 'final',
      brief: snapshot.brief,
      design: yield* artifactText(contents, `r${apply.revision}/design.md`),
      requirements: plan.requirements,
      invariants: plan.invariants,
      units,
      changedFiles: range.paths,
      diff: diff.text,
      diffTruncated: diff.truncated,
      verifyCommands: verify,
      runs: checkResults(runs, AUDIT_OUTPUT_TAIL),
      warnings,
    },
    reading: createReading(root),
    ...(dispatch && { dispatch }),
  };
  yield* Effect.sync(() => observe('final audit · whole change'));
  const reply = yield* Effect.result(Effect.flatMap(worker.audit(request), parseAuditReplyEffect));
  if (Result.isFailure(reply)) {
    const failed = workerFailure(apply, reply.failure, 'final audit');
    yield* recordState(db, 'apply_error', { ...state, files: prompt.files, apply: { ...apply, ...failed } });
    return false;
  }
  const report = auditReport(reply.success, range.paths, { warnings, runs });
  const files = yield* saveArtifacts(dir, prompt.files, [[reportPath, json(report)]]);
  if (!report.passed) {
    yield* blocked(files, `Final audit found ${report.findings.length} problem(s); see ${reportPath}. Fix and commit, then apply again`, model);
    return false;
  }
  const commits = apply.units.filter(entry => entry.commit !== undefined).length;
  const note = `Applied ${apply.units.length} unit(s) in ${commits} commit(s); final check passed. Review with git log ${apply.base.slice(0, 12)}..HEAD`;
  yield* recordState(db, 'apply_finished', {
    ...state, files,
    apply: { ...apply, status: 'applied', failures: 0, note, final: { status: 'passed', attempts: attempt, report: reportPath, ...(model && { model }) } },
  });
  return false;
});

const commitUnit = Effect.fnUntraced(function* (
  db: DatabaseSync, root: string, state: JournalState, apply: ApplyState, index: number, unit: PlanUnit, shared: ReadonlyArray<string>,
) {
  const progress = apply.units[index]!;
  const message = progress.message;
  if (message === undefined) return yield* new JournalCorrupt({ message: `Unit ${unit.id} is committing without a message` });
  const known = new Set([apply.base, ...apply.units.flatMap(entry => entry.commit === undefined ? [] : [entry.commit])]);
  const head = yield* headCommit(root);
  let sha = head;
  if (known.has(head) || (yield* headSubject(root)) !== firstLine(message)) {
    const changed = yield* changedPaths(root);
    const outside = changed.filter(path => !withinScope(path, unit.scope) && !withinScope(path, shared));
    if (outside.length) {
      return yield* new ApplyRefused({ message: `Uncommitted changes outside ${unit.id}'s scope: ${preview(outside)}. Commit or stash them, then apply again` });
    }
    yield* stage(root, changed.filter(path => withinScope(path, unit.scope)));
    const committed = yield* Effect.result(gitCommit(root, message));
    if (Result.isFailure(committed)) {
      yield* unstage(root);
      const note = `${unit.id}: ${committed.failure.message.slice(0, NOTE_LIMIT)}. Fix the commit problem, then apply again`;
      yield* recordState(db, 'unit_error', { ...state, apply: { ...apply, status: 'blocked', note } });
      return false;
    }
    sha = committed.success;
  }
  const note = `${unit.id}: committed ${sha.slice(0, 12)}`;
  const units = apply.units.map((entry, position) => position === index ? { ...entry, status: 'committed' as const, commit: sha, note } : entry);
  yield* recordState(db, 'unit_committed', { ...state, apply: { ...apply, units, note } });
  return true;
});

const inProgress = (entry: UnitProgress) => entry.status === 'implementing' || entry.status === 'auditing' || entry.status === 'committing';

const advanceUnits = Effect.fnUntraced(function* (
  db: DatabaseSync, root: string, dir: string, state: JournalState, contents: Artifacts, plan: Plan, apply: ApplyState,
) {
  const done = new Set(apply.units.filter(finished).map(entry => entry.id));
  const changed = yield* changedPaths(root);
  const ready: Array<{ readonly entry: UnitProgress; readonly unit: PlanUnit; readonly active: boolean }> = [];
  for (const entry of apply.units) {
    if (finished(entry)) continue;
    const unit = plan.units.find(candidate => candidate.id === entry.id);
    if (unit === undefined) return yield* new JournalCorrupt({ message: `Plan has no unit ${entry.id}` });
    if (!unit.dependsOn.every(dependency => done.has(dependency))) continue;
    ready.push({ entry, unit, active: inProgress(entry) || changed.some(path => withinScope(path, unit.scope)) });
  }
  const active = ready.filter(slot => slot.active);
  const batch = [...active, ...ready.filter(slot => !slot.active)].slice(0, Math.max(apply.parallel ?? 1, active.length));
  const othersOf = (unit: PlanUnit) => batch.filter(slot => slot.unit.id !== unit.id).flatMap(slot => slot.unit.scope);
  const committing = batch.find(slot => slot.entry.status === 'committing');
  if (committing) {
    const index = apply.units.findIndex(entry => entry.id === committing.unit.id);
    return yield* commitUnit(db, root, state, apply, index, committing.unit, othersOf(committing.unit));
  }
  const strays = changed.filter(path => !batch.some(slot => withinScope(path, slot.unit.scope)));
  if (strays.length) {
    const owners = batch.length === 1 ? `${batch[0]?.unit.id}'s scope` : `the scopes of ${batch.map(slot => slot.unit.id).join(', ')}`;
    return yield* new ApplyRefused({ message: `Uncommitted changes outside ${owners}: ${preview(strays)}. Commit or stash them, then apply again` });
  }
  const wave: Wave = { root, dir, contents, plan, lock: yield* Semaphore.make(1), shared: othersOf };
  const worker = yield* UnitWorker;
  const calls = [];
  for (const { entry, unit } of batch) {
    calls.push(entry.status === 'auditing'
      ? yield* prepareAudit(db, wave, worker, state, apply, entry, unit)
      : yield* prepareImplement(db, wave, worker, state, apply, entry, unit));
  }
  if (batch.length > 1) {
    const observe = yield* RunObserver;
    yield* Effect.sync(() => observe(`${batch.length} units in parallel · ${batch.map(slot => slot.unit.id).join(', ')}`));
  }
  const settles = yield* Effect.forEach(calls, call => call, { concurrency: 'unbounded' });
  let more = true;
  for (const settle of settles) more = (yield* settle) && more;
  if (more) return true;
  const after = yield* changedPaths(root);
  if (after.some(path => !batch.some(slot => withinScope(path, slot.unit.scope)))) return false;
  for (const slot of batch) {
    const latest = yield* latestState(db);
    const current = latest.apply;
    const index = current?.units.findIndex(entry => entry.id === slot.unit.id) ?? -1;
    if (current && current.units[index]?.status === 'committing') {
      yield* commitUnit(db, root, latest, current, index, slot.unit, othersOf(slot.unit));
    }
  }
  return false;
});

const step = Effect.fn('applyStep')(function* (db: DatabaseSync, root: string, dir: string, options: ApplyOptions) {
  const state = yield* latestState(db);
  const checked = yield* checkRun(root, dir, state);
  if ('stale' in checked) return yield* new ApplyRefused({ message: staleNote(checked) });
  const { contents } = checked;
  let more = true;
  const apply = state.apply;
  if (apply === undefined) {
    yield* startApply(db, root, dir, state, contents, options);
  } else if (apply.status === 'blocked' && apply.units.some(entry => entry.status === 'committing')) {
    const plan = yield* readPlan(contents, `r${apply.revision}/plan.json`);
    yield* advanceUnits(db, root, dir, state, contents, plan, apply);
  } else if (apply.status !== 'running') {
    more = false;
  } else {
    const plan = yield* readPlan(contents, `r${apply.revision}/plan.json`);
    more = apply.units.every(finished)
      ? yield* finalPass(db, root, dir, state, contents, plan, apply)
      : yield* advanceUnits(db, root, dir, state, contents, plan, apply);
  }
  yield* commit(db);
  return more;
}, (effect, db) => inTransaction(db, effect));

const reopen = Effect.fn('applyReopen')(function* (db: DatabaseSync) {
  const state = yield* latestState(db);
  const apply = state.apply;
  if (apply?.status !== 'blocked') return;
  const units = apply.units.map(entry => entry.status === 'blocked'
    ? { ...entry, status: 'implementing' as const, limit: entry.attempts + MAX_GATE_ATTEMPTS }
    : entry);
  yield* recordState(db, 'apply_reopened', { ...state, apply: { ...apply, units, status: 'running', failures: 0, note: 'Apply reopened' } });
  yield* commit(db);
}, (effect, db) => inTransaction(db, effect));

const settingsChanged = (apply: ApplyState, options: ApplyOptions) =>
  (options.dispatch !== undefined && JSON.stringify(options.dispatch) !== JSON.stringify(apply.dispatch))
  || (options.auditDispatch !== undefined && JSON.stringify(options.auditDispatch) !== JSON.stringify(apply.auditDispatch))
  || (options.parallel !== undefined && options.parallel !== (apply.parallel ?? 1))
  || (options.verify !== undefined && JSON.stringify(options.verify) !== JSON.stringify(apply.verify ?? []))
  || (options.verifyTimeout !== undefined && options.verifyTimeout !== (apply.verifyTimeout ?? DEFAULT_VERIFY_TIMEOUT_SECONDS));

const VerifyCommands = Schema.Array(VerifyCommand).check(Schema.isMaxLength(MAX_VERIFY_COMMANDS));

const checkVerifyOptions = Effect.fnUntraced(function* (options: ApplyOptions) {
  if (options.verify !== undefined && !Schema.is(VerifyCommands)(options.verify)) {
    return yield* new InvalidInput({ message: `Give at most ${MAX_VERIFY_COMMANDS} --verify commands, each one non-empty line of at most 1000 characters` });
  }
  if (options.verifyTimeout !== undefined && !Schema.is(VerifyTimeout)(options.verifyTimeout)) {
    return yield* new InvalidInput({ message: 'Expected --verify-timeout in whole seconds from 1 to 3600' });
  }
  if (options.parallel !== undefined && !(Number.isInteger(options.parallel) && options.parallel >= 1 && options.parallel <= MAX_PARALLEL_UNITS)) {
    return yield* new InvalidInput({ message: `Expected --parallel from 1 to ${MAX_PARALLEL_UNITS}` });
  }
  if (options.verifyTimeout !== undefined && !options.verify?.length) {
    return yield* new InvalidInput({ message: '--verify-timeout needs at least one --verify command' });
  }
});

export const applyEffect = Effect.fn('apply')(function* (cwd: string, id: string, options: ApplyOptions = {}) {
  yield* checkVerifyOptions(options);
  const { root, dir } = yield* runDirectory(cwd, id);
  yield* withJournal(dir, false, Effect.fnUntraced(function* (db: DatabaseSync) {
    const started = (yield* latestState(db)).apply;
    if (started && settingsChanged(started, options)) {
      return yield* new ApplyRefused({
        message: 'This apply already started; its model, verify and parallel settings are fixed. Run /pipilot apply <run-id> without them to continue',
      });
    }
    yield* reopen(db);
    while (yield* step(db, root, dir, options)) {}
  }));
  return yield* statusEffect(cwd, id);
});

export function apply(cwd: string, id: string, callbacks: ApplyCallbacks, options: ApplyOptions & { readonly signal?: AbortSignal } = {}) {
  const program = applyEffect(cwd, id, options).pipe(
    Effect.provideService(UnitWorker, UnitWorker.fromCallbacks(callbacks)),
    Effect.provideService(RunObserver, () => {}),
  );
  return Effect.runPromise(program, { signal: options.signal });
}
