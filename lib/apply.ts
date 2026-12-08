import { readFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { parseImplementReplyEffect, type ImplementReply, type Plan, type PlanUnit } from './contract.ts';
import type { StageDispatch, WorkerModel } from './dispatch.ts';
import { createEditing, withinScope, type Editing } from './editing.ts';
import { ApplyRefused, InvalidInput, JournalCorrupt, storage, workerCall, type GitFailed, type WorkerFailed, type WorkerTruncated } from './errors.ts';
import { DEFAULT_VERIFY_TIMEOUT_SECONDS, describeRun, MAX_VERIFY_COMMANDS, passed, runVerify, VerifyCommand, VerifyRun, VerifyTimeout } from './verify.ts';
import { changedPaths, commit as gitCommit, headCommit, headSubject, repositoryRoot, stage, unstage, type AddedLine } from './git.ts';
import { commit, inTransaction, latestState, recordState, withJournal, type ApplyState, type JournalState, type Source, type UnitProgress } from './journal.ts';
import {
  activeInput, artifactText, checkRun, ensureDir, json, jsonArtifact, PLAN_CONTRACT, readPlan, RunObserver, runDirectory, staleNote,
  statusEffect, writeAtomic, type Artifacts,
} from './run.ts';

const MAX_GATE_ATTEMPTS = 2, MAX_WORKER_FAILURES = 2, MAX_FINDINGS = 50, NOTE_LIMIT = 500, LIST_PREVIEW = 20;
const CHECK_CALL_LIMIT = 8, RUN_FINDING_TAIL = 4000;
const PROMPT_ARTIFACT = 'apply/implement.md';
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
  gate: Schema.Literals(['scope', 'manifest', 'empty', 'static', 'leakage', 'run']),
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
export type UnitCallback = (request: UnitRequest & { readonly signal: AbortSignal }) => string | Promise<string>;
export interface ApplyOptions {
  readonly dispatch?: StageDispatch;
  readonly verify?: ReadonlyArray<string>;
  readonly verifyTimeout?: number;
}

export class UnitWorker extends Context.Service<UnitWorker, {
  readonly describe: (dispatch: StageDispatch | undefined) => Effect.Effect<WorkerModel | undefined>;
  readonly run: (request: UnitRequest) => Effect.Effect<string, WorkerFailed | WorkerTruncated>;
}>()('pipilot/apply/UnitWorker') {
  static fromCallback(worker: UnitCallback, describe: (dispatch: StageDispatch | undefined) => WorkerModel | undefined = () => undefined) {
    return UnitWorker.of({
      describe: dispatch => Effect.sync(() => describe(dispatch)),
      run: request => workerCall(signal => Promise.resolve(worker({ ...request, signal }))),
    });
  }
}

const readImplementPrompt = storage(() => readFileSync(new URL('../prompts/implement.md', import.meta.url), 'utf8'));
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

function createChecks(root: string, commands: ReadonlyArray<string>, timeoutSeconds: number): Checks {
  let calls = 0;
  return {
    commands,
    run: signal => {
      if (++calls > CHECK_CALL_LIMIT) {
        return Promise.reject(new ApplyRefused({ message: 'run_checks budget exhausted for this attempt; finish and reply' }));
      }
      const results = Effect.map(runVerify(root, commands, timeoutSeconds), runs => ({
        runs: runs.map(run => ({
          command: run.command, passed: passed(run), exitCode: run.exitCode, timedOut: run.timedOut,
          durationMs: run.durationMs, outputTail: run.outputTail,
        })),
      }));
      return Effect.runPromise(results, signal ? { signal } : undefined);
    },
  };
}

const runFindings = (runs: ReadonlyArray<VerifyRun>): GateFinding[] => runs.filter(run => !passed(run)).map(run => ({
  gate: 'run',
  detail: `${describeRun(run)}\n${run.outputTail.slice(-RUN_FINDING_TAIL)}`,
}));

const runGates = Effect.fnUntraced(function* (
  root: string, unit: PlanUnit, reply: ImplementReply, ids: ReadonlyArray<string>, runs: ReadonlyArray<VerifyRun>, verifying: boolean,
) {
  const changed = yield* changedPaths(root);
  const findings: GateFinding[] = [...runFindings(runs)];
  for (const path of changed) {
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
  if (findings.length) yield* unstage(root);
  const report: GateReport = {
    passed: !findings.length,
    paths: [...staged.paths],
    findings: findings.slice(0, MAX_FINDINGS),
    warnings: [
      ...(verifying ? [] : [{ gate: 'run' as const, detail: 'no verify commands were given, so no tests or builds ran' }]),
      ...lines.warnings,
    ].slice(0, MAX_FINDINGS),
    runs,
  };
  return report;
});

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
  const files = yield* saveArtifacts(dir, state.files, [[PROMPT_ARTIFACT, yield* readImplementPrompt]]);
  const apply: ApplyState = {
    revision: state.revision, base, status: 'running', failures: 0, note: 'Apply started',
    units: unitOrder(plan).map(id => ({ id, status: 'pending', attempts: 0 })),
    ...(options.dispatch && { dispatch: options.dispatch }),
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

const implementUnit = Effect.fnUntraced(function* (
  db: DatabaseSync, root: string, dir: string, state: JournalState, contents: Artifacts, plan: Plan, apply: ApplyState, index: number, unit: PlanUnit,
) {
  const progress = apply.units[index]!;
  const pending = yield* changedPaths(root);
  const outside = pending.filter(path => !withinScope(path, unit.scope));
  if (outside.length) {
    return yield* new ApplyRefused({ message: `Uncommitted changes outside ${unit.id}'s scope: ${preview(outside)}. Commit or stash them, then apply again` });
  }
  const input = yield* unitInput(state, contents, plan, apply, progress, unit);
  const verify = apply.verify ?? [], timeout = apply.verifyTimeout ?? DEFAULT_VERIFY_TIMEOUT_SECONDS;
  const request: UnitRequest = {
    system: yield* artifactText(contents, PROMPT_ARTIFACT),
    input: {
      ...input,
      ...(pending.length && { pendingChanges: pending }),
      ...(verify.length && { verifyCommands: verify }),
    },
    editing: createEditing(root, unit.scope).tools,
    ...(verify.length && { checks: createChecks(root, verify, timeout) }),
    ...((apply.dispatch ?? state.dispatch?.implement) && { dispatch: apply.dispatch ?? state.dispatch?.implement }),
  };
  const worker = yield* UnitWorker;
  const model = yield* worker.describe(request.dispatch);
  const observe = yield* RunObserver;
  yield* Effect.sync(() => observe(`implement · ${unit.id} · unit ${index + 1} of ${apply.units.length} · attempt ${progress.attempts + 1}`));
  const reply = yield* Effect.result(Effect.flatMap(worker.run(request), parseImplementReplyEffect));
  const withUnit = (update: Partial<UnitProgress>, rest: Partial<ApplyState> = {}): ApplyState => ({
    ...apply, ...rest,
    units: apply.units.map((entry, position) => position === index ? { ...entry, ...update, ...(model && { model }) } : entry),
  });

  if (Result.isFailure(reply)) {
    const truncated = reply.failure._tag === 'WorkerTruncated';
    const failures = truncated ? apply.failures : apply.failures + 1, exhausted = failures >= MAX_WORKER_FAILURES;
    const outcome = truncated ? 'No retry was spent; apply again after the change.'
      : exhausted ? 'Worker failure budget exhausted; apply again to retry this unit.' : 'Apply again to retry.';
    const note = `${unit.id}: ${reply.failure.message.slice(0, NOTE_LIMIT)}. ${outcome}`;
    yield* recordState(db, 'unit_error', { ...state, apply: withUnit({ note }, { failures, note, status: exhausted ? 'blocked' : 'running' }) });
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
  if (answer.outcome === 'unchanged' && !(yield* changedPaths(root)).length) {
    const files = yield* saveArtifacts(dir, state.files, [[reportPath, answer.summary + '\n']]);
    const note = `${unit.id}: no changes needed`;
    yield* recordState(db, 'unit_skipped', { ...state, files, apply: withUnit({ status: 'skipped', attempts, note }, { failures: 0, note }) });
    return true;
  }
  if (verify.length) yield* Effect.sync(() => observe(`verify · ${unit.id} · ${verify.length} command(s)`));
  const runs = verify.length ? yield* runVerify(root, verify, timeout) : [];
  const gates = yield* runGates(root, unit, answer, planIds(plan), runs, verify.length > 0);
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
  const note = `${unit.id}: gates passed; committing`;
  yield* recordState(db, 'unit_gated', {
    ...state, files, apply: withUnit({ status: 'committing', attempts, message: answer.commitMessage, note }, { failures: 0, note }),
  });
  return true;
});

const commitUnit = Effect.fnUntraced(function* (db: DatabaseSync, root: string, state: JournalState, apply: ApplyState, index: number, unit: PlanUnit) {
  const progress = apply.units[index]!;
  const message = progress.message;
  if (message === undefined) return yield* new JournalCorrupt({ message: `Unit ${unit.id} is committing without a message` });
  const parent = apply.units.slice(0, index).findLast(entry => entry.commit !== undefined)?.commit ?? apply.base;
  const head = yield* headCommit(root);
  let sha = head;
  if (head === parent || (yield* headSubject(root)) !== firstLine(message)) {
    const changed = yield* changedPaths(root);
    const outside = changed.filter(path => !withinScope(path, unit.scope));
    if (outside.length) {
      return yield* new ApplyRefused({ message: `Uncommitted changes outside ${unit.id}'s scope: ${preview(outside)}. Commit or stash them, then apply again` });
    }
    yield* stage(root, changed);
    const committed = yield* Effect.result(gitCommit(root, message));
    if (Result.isFailure(committed)) {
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

const step = Effect.fn('applyStep')(function* (db: DatabaseSync, root: string, dir: string, options: ApplyOptions) {
  const state = yield* latestState(db);
  const checked = yield* checkRun(root, dir, state);
  if ('stale' in checked) return yield* new ApplyRefused({ message: staleNote(checked) });
  const { contents } = checked;
  let more = true;
  const apply = state.apply;
  if (apply === undefined) {
    yield* startApply(db, root, dir, state, contents, options);
  } else if (apply.status !== 'running') {
    more = false;
  } else {
    const index = apply.units.findIndex(entry => !finished(entry));
    const plan = yield* readPlan(contents, `r${apply.revision}/plan.json`);
    if (index < 0) {
      const commits = apply.units.filter(entry => entry.commit !== undefined).length;
      const note = `Applied ${apply.units.length} unit(s) in ${commits} commit(s); review with git log ${apply.base.slice(0, 12)}..HEAD`;
      yield* recordState(db, 'apply_finished', { ...state, apply: { ...apply, status: 'applied', note } });
      more = false;
    } else {
      const progress = apply.units[index]!;
      const unit = plan.units.find(entry => entry.id === progress.id);
      if (unit === undefined) return yield* new JournalCorrupt({ message: `Plan has no unit ${progress.id}` });
      more = progress.status === 'committing'
        ? yield* commitUnit(db, root, state, apply, index, unit)
        : yield* implementUnit(db, root, dir, state, contents, plan, apply, index, unit);
    }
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
        message: 'This apply already started; its model and verify settings are fixed. Run /pipilot apply <run-id> without them to continue',
      });
    }
    yield* reopen(db);
    while (yield* step(db, root, dir, options)) {}
  }));
  return yield* statusEffect(cwd, id);
});

export function apply(cwd: string, id: string, worker: UnitCallback, options: ApplyOptions & { readonly signal?: AbortSignal } = {}) {
  const program = applyEffect(cwd, id, options).pipe(
    Effect.provideService(UnitWorker, UnitWorker.fromCallback(worker)),
    Effect.provideService(RunObserver, () => {}),
  );
  return Effect.runPromise(program, { signal: options.signal });
}
