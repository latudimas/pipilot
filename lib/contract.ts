import * as Effect from 'effect/Effect';
import * as Predicate from 'effect/Predicate';
import * as Schema from 'effect/Schema';
import { InvalidWorkerResult } from './errors.ts';

export const MAX_QUESTIONS = 8, MAX_FINDINGS = 4;
const MAX_REPLY_BYTES = 256 * 1024, MAX_EXPLORATION_BYTES = 16 * 1024, MAX_MISSING_PATHS = 8, MAX_PLAN_ENTRIES = 200, MAX_UNIT_SCOPE = 32;

export const WorkerStage = Schema.Literals(['intake', 'explore', 'cross_check', 'synthesize', 'draft', 'review']);
export type WorkerStage = typeof WorkerStage.Type;
export const isWorkerStage = Schema.is(WorkerStage);

export const Text = Schema.String.check(Schema.makeFilter(value => value.trim().length > 0 || 'expected nonempty text'));
const boundedText = (bytes: number) =>
  Text.check(Schema.makeFilter(value => Buffer.byteLength(value) <= bytes || `expected at most ${bytes} bytes`));
const Identifier = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/));
const uniqueIds = <Row extends { readonly id: string }>() =>
  Schema.makeFilter<ReadonlyArray<Row>>(rows => new Set(rows.map(row => row.id)).size === rows.length || 'expected unique IDs');
const UniqueTexts = Schema.Array(Text).check(Schema.isUnique());

export const Requirement = Schema.Struct({ id: Identifier, text: Text });
export type Requirement = typeof Requirement.Type;
const Requirements = Schema.Array(Requirement)
  .check(Schema.isMinLength(1), Schema.isMaxLength(MAX_PLAN_ENTRIES), uniqueIds<Requirement>());

export const Question = Schema.Struct({ id: Identifier, question: Text, scope: Text });
export type Question = typeof Question.Type;
const normalizedQuestion = (question: Question) => question.question.trim().replace(/\s+/g, ' ').toLowerCase();
const Questions = Schema.Array(Question).check(
  Schema.isMaxLength(MAX_QUESTIONS),
  uniqueIds<Question>(),
  Schema.makeFilter(questions => new Set(questions.map(normalizedQuestion)).size === questions.length || 'expected unique questions'),
);

const EvidencePath = boundedText(512).check(Schema.makeFilter(path =>
  (!/[\\:\x00-\x1f\x7f]/.test(path) && path.split('/').every(part => part !== '' && part !== '.' && part !== '..'))
  || 'expected a workspace-relative path'));

const LegacyPlanUnit = Schema.Struct({
  id: Identifier,
  summary: Text,
  requires: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isUnique()),
  dependsOn: Schema.Array(Schema.String).check(Schema.isUnique()),
  checks: UniqueTexts.check(Schema.isMinLength(1)),
});
type LegacyPlanUnit = typeof LegacyPlanUnit.Type;

export const Invariant = Schema.Struct({ id: Identifier, text: Text, security: Schema.optionalKey(Schema.Boolean) });
export type Invariant = typeof Invariant.Type;

const PlanUnit = Schema.Struct({
  ...LegacyPlanUnit.fields,
  invariants: Schema.Array(Schema.String).check(Schema.isUnique()),
  scope: Schema.Array(EvidencePath).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_UNIT_SCOPE), Schema.isUnique()),
});
export type PlanUnit = typeof PlanUnit.Type;

function dependencyCycle(units: ReadonlyArray<LegacyPlanUnit>) {
  const dependencies = new Map(units.map(unit => [unit.id, unit.dependsOn]));
  const active = new Set<string>(), done = new Set<string>();
  const visit = (id: string): string | undefined => {
    if (active.has(id)) return id;
    if (done.has(id)) return undefined;
    active.add(id);
    for (const dependency of dependencies.get(id) ?? []) {
      const cycle = visit(dependency);
      if (cycle) return cycle;
    }
    active.delete(id);
    done.add(id);
    return undefined;
  };
  for (const id of dependencies.keys()) {
    const cycle = visit(id);
    if (cycle) return cycle;
  }
  return undefined;
}

function legacyPlanIssue(plan: { readonly requirements: ReadonlyArray<Requirement>; readonly units: ReadonlyArray<LegacyPlanUnit> }) {
  const requirementIds = new Set(plan.requirements.map(requirement => requirement.id));
  const unitIds = new Set(plan.units.map(unit => unit.id));
  for (const unit of plan.units) {
    const unknownRequirement = unit.requires.find(id => !requirementIds.has(id));
    if (unknownRequirement !== undefined) return `unit ${unit.id} requires unknown requirement ${unknownRequirement}`;
    const unknownUnit = unit.dependsOn.find(id => !unitIds.has(id));
    if (unknownUnit !== undefined) return `unit ${unit.id} depends on unknown unit ${unknownUnit}`;
  }
  const covered = new Set(plan.units.flatMap(unit => unit.requires));
  const uncovered = plan.requirements.find(requirement => !covered.has(requirement.id));
  if (uncovered) return `uncovered requirement ${uncovered.id}`;
  const cycle = dependencyCycle(plan.units);
  return cycle === undefined || `dependency cycle at ${cycle}`;
}

function ancestry(units: ReadonlyArray<PlanUnit>) {
  const dependencies = new Map(units.map(unit => [unit.id, unit.dependsOn]));
  const ancestors = new Map<string, ReadonlySet<string>>();
  const collect = (id: string): ReadonlySet<string> => {
    const known = ancestors.get(id);
    if (known) return known;
    const found = new Set<string>();
    for (const dependency of dependencies.get(id) ?? []) {
      found.add(dependency);
      for (const ancestor of collect(dependency)) found.add(ancestor);
    }
    ancestors.set(id, found);
    return found;
  };
  for (const unit of units) collect(unit.id);
  return ancestors;
}

const scopesOverlap = (left: string, right: string) => {
  const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left];
  return longer === shorter || longer.startsWith(shorter + '/');
};

function writeScopeConflict(units: ReadonlyArray<PlanUnit>) {
  const ancestors = ancestry(units);
  for (const [index, left] of units.entries()) {
    for (const right of units.slice(index + 1)) {
      if (ancestors.get(left.id)?.has(right.id) || ancestors.get(right.id)?.has(left.id)) continue;
      for (const leftScope of left.scope) {
        const shared = right.scope.find(rightScope => scopesOverlap(leftScope, rightScope));
        if (shared !== undefined) {
          return `units ${left.id} and ${right.id} share write scope ${leftScope} / ${shared} without a dependsOn path`;
        }
      }
    }
  }
  return undefined;
}

function planIssue(plan: {
  readonly requirements: ReadonlyArray<Requirement>;
  readonly invariants: ReadonlyArray<Invariant>;
  readonly units: ReadonlyArray<PlanUnit>;
}) {
  const graphIssue = legacyPlanIssue(plan);
  if (graphIssue !== true) return graphIssue;
  const invariantIds = new Set(plan.invariants.map(invariant => invariant.id));
  for (const unit of plan.units) {
    const unknownInvariant = unit.invariants.find(id => !invariantIds.has(id));
    if (unknownInvariant !== undefined) return `unit ${unit.id} upholds unknown invariant ${unknownInvariant}`;
  }
  const upheld = new Set(plan.units.flatMap(unit => unit.invariants));
  const unmapped = plan.invariants.find(invariant => !upheld.has(invariant.id));
  if (unmapped) return `invariant ${unmapped.id} is not upheld by any unit`;
  return writeScopeConflict(plan.units) ?? true;
}

export const LegacyPlan = Schema.Struct({ requirements: Requirements, units: Schema.Array(LegacyPlanUnit).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_PLAN_ENTRIES), uniqueIds<LegacyPlanUnit>()) })
  .check(Schema.makeFilter(legacyPlanIssue));
export type LegacyPlan = typeof LegacyPlan.Type;

export const Plan = Schema.Struct({
  requirements: Requirements,
  invariants: Schema.Array(Invariant).check(Schema.isMaxLength(MAX_PLAN_ENTRIES), uniqueIds<Invariant>()),
  units: Schema.Array(PlanUnit).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_PLAN_ENTRIES), uniqueIds<PlanUnit>()),
}).check(Schema.makeFilter(planIssue));
export type Plan = typeof Plan.Type;
export type AnyPlan = Plan | LegacyPlan;

const Citation = Schema.Struct({ path: Text, quote: Text });
export const Finding = Schema.Struct({ text: Text, citations: Schema.Array(Citation), assumptions: UniqueTexts, gaps: UniqueTexts });
export type Finding = typeof Finding.Type;
export const AcceptedFinding = Schema.Struct({ ...Finding.fields, notes: Schema.String });
export type AcceptedFinding = typeof AcceptedFinding.Type;

export const IntakeReply = Schema.Struct({ requirements: Requirements, questions: Questions });
export type IntakeReply = typeof IntakeReply.Type;

export const ExploreReply = Schema.Struct({
  findings: Schema.Array(Finding).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_FINDINGS)),
});
export type ExploreReply = typeof ExploreReply.Type;

export const CrossCheckReply = Schema.Struct({ verdict: Schema.Literals(['accept', 'revise', 'blocked']), notes: boundedText(2048) });
export type CrossCheckReply = typeof CrossCheckReply.Type;

export const COMMIT_SUBJECT_LIMIT = 72;
const CommitMessage = boundedText(4096).check(Schema.makeFilter(message => {
  const subject = message.split('\n')[0]?.trim() ?? '';
  return (subject.length > 0 && subject.length <= COMMIT_SUBJECT_LIMIT) || `expected a commit subject line of 1–${COMMIT_SUBJECT_LIMIT} characters`;
}));
export const ImplementReply = Schema.Struct({
  outcome: Schema.Literals(['changed', 'unchanged']),
  summary: boundedText(8192),
  commitMessage: CommitMessage,
});
export type ImplementReply = typeof ImplementReply.Type;
const decodeImplement = Schema.decodeUnknownEffect(ImplementReply);

export const MAX_AUDIT_FINDINGS = 30, MAX_AUDIT_NOTES = 20;
export const AuditFinding = Schema.Struct({ path: Schema.optionalKey(boundedText(512)), detail: boundedText(2048) });
export type AuditFinding = typeof AuditFinding.Type;
export const AuditReply = Schema.Struct({
  verdict: Schema.Literals(['pass', 'fail']),
  findings: Schema.Array(AuditFinding).check(Schema.isMaxLength(MAX_AUDIT_FINDINGS)),
  notes: Schema.Array(boundedText(2048)).check(Schema.isMaxLength(MAX_AUDIT_NOTES)),
}).check(Schema.makeFilter(reply => (reply.verdict === 'fail') === (reply.findings.length > 0) || 'expected findings exactly when the verdict is fail'));
export type AuditReply = typeof AuditReply.Type;
const decodeAudit = Schema.decodeUnknownEffect(AuditReply);

export const DesignReply = Schema.Struct({ design: Text, plan: Plan });
export const LegacyDesignReply = Schema.Struct({ design: Text, plan: LegacyPlan });
export type DesignReply = typeof DesignReply.Type | typeof LegacyDesignReply.Type;

const MissingPaths = Schema.Array(EvidencePath).check(Schema.isUnique(), Schema.isMaxLength(MAX_MISSING_PATHS));
const Absent = Schema.optionalKey(Schema.Never);
const EvidenceRequest = { report: Text, questions: Schema.optionalKey(Questions), missingPaths: Schema.optionalKey(MissingPaths) };

const CurrentReviewReply = Schema.Union([
  Schema.Struct({ verdict: Schema.Literals(['approve', 'revise_design']), report: Text, questions: Absent, missingPaths: Absent }),
  Schema.Struct({ verdict: Schema.Literal('blocked'), ...EvidenceRequest }),
  Schema.Struct({ verdict: Schema.Literal('revise_evidence'), ...EvidenceRequest }).check(Schema.makeFilter(reply =>
    Boolean(reply.questions?.length || reply.missingPaths?.length) || 'evidence revision requires questions or missingPaths')),
]);
const LegacyReviewReply = Schema.Struct({ verdict: Schema.Literals(['approve', 'revise', 'blocked']), report: Text });
export type ReviewReply = typeof CurrentReviewReply.Type | typeof LegacyReviewReply.Type;

const BlockedReply = Schema.Struct({ blocked: Text });
const isBlockedReply = Schema.is(BlockedReply);

export type StageResult =
  | { readonly stage: 'blocked'; readonly result: { readonly blocked: string } }
  | { readonly stage: 'intake'; readonly result: IntakeReply }
  | { readonly stage: 'explore'; readonly result: ExploreReply }
  | { readonly stage: 'cross_check'; readonly result: CrossCheckReply }
  | { readonly stage: 'synthesize' | 'draft'; readonly result: DesignReply }
  | { readonly stage: 'review'; readonly result: ReviewReply };

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const outerFence = /^\s*```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```\s*$/i;
const withoutOuterFence = (text: string) => outerFence.exec(text)?.[1] ?? text;
const decodeIntake = Schema.decodeUnknownEffect(IntakeReply);
const decodeExplore = Schema.decodeUnknownEffect(ExploreReply);
const decodeCrossCheck = Schema.decodeUnknownEffect(CrossCheckReply);
const decodeDesign = Schema.decodeUnknownEffect(DesignReply);
const decodeLegacyDesign = Schema.decodeUnknownEffect(LegacyDesignReply);
const decodeReview = Schema.decodeUnknownEffect(CurrentReviewReply);
const decodeLegacyReview = Schema.decodeUnknownEffect(LegacyReviewReply);
const decodePlan = Schema.decodeUnknownEffect(Plan);
const asWorkerResult = Effect.mapError((error: Schema.SchemaError) => InvalidWorkerResult.because(error.message));

export interface ParseOptions { readonly legacyReview?: boolean; readonly legacyPlan?: boolean }

export const parseStageResultEffect = Effect.fn('parseStageResult')(function* (
  text: unknown,
  stage: WorkerStage,
  { legacyReview = false, legacyPlan = false }: ParseOptions = {},
): Effect.fn.Return<StageResult, InvalidWorkerResult> {
  if (!Predicate.isString(text) || Buffer.byteLength(text) > MAX_REPLY_BYTES) {
    return yield* InvalidWorkerResult.because('missing or oversized response');
  }
  const decoded = yield* decodeJson(withoutOuterFence(text)).pipe(Effect.mapError(() => InvalidWorkerResult.because('malformed JSON')));
  if (isBlockedReply(decoded) && (stage !== 'review' || !Predicate.hasProperty(decoded, 'verdict'))) {
    return stage === 'review'
      ? { stage, result: { verdict: 'blocked', report: decoded.blocked } }
      : { stage: 'blocked', result: { blocked: decoded.blocked } };
  }
  switch (stage) {
    case 'intake':
      return { stage, result: yield* asWorkerResult(decodeIntake(decoded)) };
    case 'explore':
      if (Buffer.byteLength(text) > MAX_EXPLORATION_BYTES) return yield* InvalidWorkerResult.because('oversized exploration');
      return { stage, result: yield* asWorkerResult(decodeExplore(decoded)) };
    case 'cross_check':
      return { stage, result: yield* asWorkerResult(decodeCrossCheck(decoded)) };
    case 'synthesize':
    case 'draft':
      return { stage, result: legacyPlan ? yield* asWorkerResult(decodeLegacyDesign(decoded)) : yield* asWorkerResult(decodeDesign(decoded)) };
    case 'review':
      return { stage, result: legacyReview ? yield* asWorkerResult(decodeLegacyReview(decoded)) : yield* asWorkerResult(decodeReview(decoded)) };
  }
});

export const parseImplementReplyEffect = Effect.fn('parseImplementReply')(function* (
  text: unknown,
): Effect.fn.Return<ImplementReply | { readonly blocked: string }, InvalidWorkerResult> {
  if (!Predicate.isString(text) || Buffer.byteLength(text) > MAX_REPLY_BYTES) {
    return yield* InvalidWorkerResult.because('missing or oversized response');
  }
  const decoded = yield* decodeJson(withoutOuterFence(text)).pipe(Effect.mapError(() => InvalidWorkerResult.because('malformed JSON')));
  if (isBlockedReply(decoded)) return { blocked: decoded.blocked };
  return yield* asWorkerResult(decodeImplement(decoded));
});

export const parseAuditReplyEffect = Effect.fn('parseAuditReply')(function* (text: unknown): Effect.fn.Return<AuditReply, InvalidWorkerResult> {
  if (!Predicate.isString(text) || Buffer.byteLength(text) > MAX_REPLY_BYTES) {
    return yield* InvalidWorkerResult.because('missing or oversized response');
  }
  const decoded = yield* decodeJson(withoutOuterFence(text)).pipe(Effect.mapError(() => InvalidWorkerResult.because('malformed JSON')));
  return yield* asWorkerResult(decodeAudit(decoded));
});

export function parseReply(text: unknown, stage: WorkerStage, options?: ParseOptions): StageResult['result'] {
  return Effect.runSync(parseStageResultEffect(text, stage, options)).result;
}

export function validatePlan(plan: unknown): asserts plan is Plan {
  Effect.runSync(asWorkerResult(decodePlan(plan)));
}
