import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { attempt } from './effect.ts';

export interface Requirement { id: string; text: string }
export interface PlanUnit { id: string; summary: string; requires: string[]; dependsOn: string[]; checks: string[] }
export interface Plan { requirements: Requirement[]; units: PlanUnit[] }
export interface Question { id: string; question: string; scope: string }
export interface Finding {
  text: string;
  citations: { path: string; quote: string }[];
  assumptions: string[];
  gaps: string[];
}
export interface IntakeReply { requirements: Requirement[]; questions: Question[] }
export interface ExploreReply { findings: Finding[] }
export interface CrossCheckReply { verdict: 'accept' | 'revise' | 'blocked'; notes: string }
export interface DesignReply { design: string; plan: Plan }
export type ReviewReply =
  | { verdict: 'approve' | 'revise' | 'revise_design'; report: string }
  | { verdict: 'blocked'; report: string; questions?: Question[]; missingPaths?: string[] }
  | { verdict: 'revise_evidence'; report: string; questions: Question[]; missingPaths: string[] };

const workerStages = ['intake', 'explore', 'cross_check', 'synthesize', 'draft', 'review'] as const;
export type WorkerStage = (typeof workerStages)[number];
export type StageResult =
  | { stage: 'blocked'; result: { blocked: string } }
  | { stage: 'intake'; result: IntakeReply }
  | { stage: 'explore'; result: ExploreReply }
  | { stage: 'cross_check'; result: CrossCheckReply }
  | { stage: 'synthesize' | 'draft'; result: DesignReply }
  | { stage: 'review'; result: ReviewReply };

function oneOf<T>(options: readonly T[], value: unknown): value is T {
  return options.some(option => option === value);
}
export const isWorkerStage = (stage: unknown): stage is WorkerStage => oneOf(workerStages, stage);

function demand(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(`Invalid worker result: ${message}`);
}
export function nonempty(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value);
const isArray = (value: unknown): value is unknown[] => Array.isArray(value);
function strings(xs: unknown, pred: (value: unknown) => boolean, min = 1): xs is string[] {
  return isArray(xs) && xs.length >= min && xs.every(item => typeof item === 'string' && pred(item)) && new Set(xs).size === xs.length;
}
export const MAX_QUESTIONS = 8, MAX_FINDINGS = 4;
const boundedText = (value: unknown, bytes: number): value is string => nonempty(value) && Buffer.byteLength(value) <= bytes;

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => value !== null && typeof value === 'object' ? value as Fields : {};
const identified = (row: Fields): row is Fields & { id: string } => identifier(row.id);
function entries(value: unknown, label: string, max: number, min = 1) {
  demand(isArray(value) && value.length >= min && value.length <= max, `${label} must contain ${min}–${max} entries`);
  const rows = value.map(fields);
  demand(rows.every(identified) && new Set(rows.map(row => row.id)).size === rows.length, `duplicate or invalid ${label} IDs`);
  return rows;
}
function questionsOf(value: unknown): Question[] {
  const questions = entries(value, 'questions', MAX_QUESTIONS, 0).map(({ id, question, scope }) => {
    demand(nonempty(question) && nonempty(scope), `missing question or scope for ${id}`);
    return { id, question, scope };
  });
  demand(strings(questions.map(q => q.question.trim().replace(/\s+/g, ' ').toLowerCase()), nonempty, 0), 'duplicate questions');
  return questions;
}
const evidencePath = (path: unknown) => boundedText(path, 512) && !/[\\:\x00-\x1f\x7f]/.test(path)
  && path.split('/').every(part => part && part !== '.' && part !== '..');

function requirements(value: unknown): Requirement[] {
  return entries(value, 'requirements', 200).map(({ id, text }) => {
    demand(nonempty(text), `missing text for ${id}`);
    return { id, text };
  });
}
export function validatePlan(plan: unknown): asserts plan is Plan {
  const data = fields(plan);
  const req = new Set(requirements(data.requirements).map(r => r.id));
  const rows = entries(data.units, 'units', 200);
  const unitIds = new Set(rows.map(u => u.id));
  const covered = new Set<string>();
  const dependencies = new Map<string, string[]>();
  for (const u of rows) {
    demand(nonempty(u.summary) && strings(u.checks, nonempty), `missing summary or checks for ${u.id}`);
    demand(strings(u.requires, id => typeof id === 'string' && req.has(id)), `invalid requirements for ${u.id}`);
    demand(strings(u.dependsOn, id => typeof id === 'string' && unitIds.has(id), 0), `invalid dependencies for ${u.id}`);
    u.requires.forEach(id => covered.add(id));
    dependencies.set(u.id, u.dependsOn);
  }
  demand(covered.size === req.size, 'uncovered requirement');
  const active = new Set<string>(), done = new Set<string>();
  function visit(id: string) {
    demand(!active.has(id), `dependency cycle at ${id}`);
    if (done.has(id)) return;
    active.add(id);
    dependencies.get(id)?.forEach(visit);
    active.delete(id);
    done.add(id);
  }
  for (const id of unitIds) visit(id);
}
function readFinding(value: unknown): Finding {
  const { text, citations, assumptions, gaps } = fields(value);
  demand(nonempty(text), 'missing finding text');
  demand(isArray(citations), 'invalid finding citations');
  const quotes = citations.map(value => {
    const { path, quote } = fields(value);
    demand(nonempty(path) && nonempty(quote), 'invalid finding citations');
    return { path, quote };
  });
  demand(strings(assumptions, nonempty, 0) && strings(gaps, nonempty, 0), 'invalid finding assumptions or gaps');
  return { text, citations: quotes, assumptions, gaps };
}
function reviewOf(data: Fields, legacyReview: boolean): ReviewReply {
  const { verdict, report } = data;
  const verdicts = legacyReview ? ['approve', 'revise', 'blocked'] as const : ['approve', 'revise_design', 'revise_evidence', 'blocked'] as const;
  demand(oneOf(verdicts, verdict) && nonempty(report), 'invalid review verdict or report');
  if (!legacyReview && (verdict === 'revise_evidence' || verdict === 'blocked')) {
    const questions = data.questions === undefined ? [] : questionsOf(data.questions);
    const missingPaths = data.missingPaths === undefined ? [] : data.missingPaths;
    demand(strings(missingPaths, evidencePath, 0) && missingPaths.length <= 8, 'missingPaths must contain at most 8 unique workspace-relative paths');
    demand(verdict !== 'revise_evidence' || questions.length || missingPaths.length, 'evidence revision requires questions or missingPaths');
    return { verdict, report, questions, missingPaths };
  }
  demand(legacyReview || (data.questions === undefined && data.missingPaths === undefined), 'unexpected review evidence payload');
  demand(verdict !== 'revise_evidence', 'invalid review verdict or report');
  return { verdict, report };
}

const decodeJsonReply = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

// These checks depend on the stage and the relationships among values, not just JSON shape.
function validateStageResult(decoded: unknown, bytes: number, stage: WorkerStage, legacyReview: boolean): StageResult {
  const data = fields(decoded);
  if (nonempty(data.blocked) && (stage !== 'review' || data.verdict === undefined)) {
    return stage === 'review' ? { stage, result: { verdict: 'blocked', report: data.blocked } } : { stage: 'blocked', result: { blocked: data.blocked } };
  }
  if (stage === 'intake') return { stage, result: { requirements: requirements(data.requirements), questions: questionsOf(data.questions) } };
  if (stage === 'explore') {
    demand(bytes <= 16 * 1024, 'oversized exploration');
    const { findings } = data;
    demand(isArray(findings) && findings.length >= 1 && findings.length <= MAX_FINDINGS, `findings must contain 1–${MAX_FINDINGS} entries`);
    return { stage, result: { findings: findings.map(readFinding) } };
  }
  if (stage === 'cross_check') {
    const { verdict, notes } = data;
    demand(oneOf(['accept', 'revise', 'blocked'] as const, verdict) && boundedText(notes, 2048), 'invalid cross-check verdict or notes');
    return { stage, result: { verdict, notes } };
  }
  if (stage === 'review') return { stage, result: reviewOf(data, legacyReview) };
  demand(stage === 'synthesize' || stage === 'draft', `unrecognized stage: ${stage}`);
  const { design, plan } = data;
  demand(nonempty(design), 'missing design');
  validatePlan(plan);
  return { stage, result: { design, plan } };
}

export function parseStageResultEffect(text: unknown, stage: WorkerStage, { legacyReview = false } = {}): Effect.Effect<StageResult, Error> {
  return Effect.gen(function* () {
    if (typeof text !== 'string' || Buffer.byteLength(text) > 256 * 1024) {
      return yield* Effect.fail(new Error('Invalid worker result: missing or oversized response'));
    }
    const decoded = yield* decodeJsonReply(text).pipe(
      Effect.mapError(cause => new Error('Invalid worker result: malformed JSON', { cause })),
    );
    return yield* attempt(() => validateStageResult(decoded, stage === 'explore' ? Buffer.byteLength(text) : 0, stage, legacyReview));
  });
}

export function parseStageResult(text: unknown, stage: WorkerStage, options?: { legacyReview?: boolean }): StageResult {
  return Effect.runSync(parseStageResultEffect(text, stage, options));
}

export function parseReply(text: unknown, stage: WorkerStage, options?: { legacyReview?: boolean }): StageResult['result'] {
  return parseStageResult(text, stage, options).result;
}
