function demand(ok, message) {
  if (!ok) throw new Error(`Invalid worker result: ${message}`);
}
export function nonempty(v) { return typeof v === 'string' && v.trim().length > 0; }
const identifier = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(v);
function strings(xs, pred, min = 1) {
  return Array.isArray(xs) && xs.length >= min && xs.every(pred) && new Set(xs).size === xs.length;
}
export const MAX_QUESTIONS = 8, MAX_FINDINGS = 4;
const boundedText = (value, bytes) => nonempty(value) && Buffer.byteLength(value) <= bytes;
function entries(rows, label, max, min = 1) {
  demand(Array.isArray(rows) && rows.length >= min && rows.length <= max, `${label} must contain ${min}–${max} entries`);
  demand(strings(rows.map(row => row?.id), identifier, min), `duplicate or invalid ${label} IDs`);
}
function questionsOf(rows) {
  entries(rows, 'questions', MAX_QUESTIONS, 0);
  const questions = rows.map(({ id, question, scope }) => {
    demand(nonempty(question) && nonempty(scope), `missing question or scope for ${id}`);
    return { id, question, scope };
  });
  demand(strings(questions.map(q => q.question.trim().replace(/\s+/g, ' ').toLowerCase()), nonempty, 0), 'duplicate questions');
  return questions;
}
const evidencePath = path => boundedText(path, 512) && !/[\\:\x00-\x1f\x7f]/.test(path)
  && path.split('/').every(part => part && part !== '.' && part !== '..');

function requirements(rows) {
  entries(rows, 'requirements', 200);
  return rows.map(({ id, text }) => {
    demand(nonempty(text), `missing text for ${id}`);
    return { id, text };
  });
}
export function validatePlan(plan) {
  const req = new Set(requirements(plan?.requirements).map(r => r.id));
  entries(plan.units, 'units', 200);
  const units = new Map(plan.units.map(u => [u.id, u]));
  const covered = new Set();
  for (const u of plan.units) {
    demand(nonempty(u.summary) && strings(u.checks, nonempty), `missing summary or checks for ${u.id}`);
    demand(strings(u.requires, id => req.has(id)), `invalid requirements for ${u.id}`);
    demand(strings(u.dependsOn, id => units.has(id), 0), `invalid dependencies for ${u.id}`);
    u.requires.forEach(id => covered.add(id));
  }
  demand(covered.size === req.size, 'uncovered requirement');
  const active = new Set(), done = new Set();
  function visit(id) {
    demand(!active.has(id), `dependency cycle at ${id}`);
    if (done.has(id)) return;
    active.add(id);
    units.get(id).dependsOn.forEach(visit);
    active.delete(id);
    done.add(id);
  }
  for (const id of units.keys()) visit(id);
}
export function parseReply(text, stage, { legacyReview = false } = {}) {
  demand(typeof text === 'string' && Buffer.byteLength(text) <= 256 * 1024, 'missing or oversized response');
  const r = JSON.parse(text);
  if (nonempty(r?.blocked) && (stage !== 'review' || r.verdict === undefined)) {
    return stage === 'review' ? { verdict: 'blocked', report: r.blocked } : { blocked: r.blocked };
  }
  if (stage === 'intake') return { requirements: requirements(r?.requirements), questions: questionsOf(r.questions) };
  if (stage === 'explore') {
    demand(Buffer.byteLength(text) <= 16 * 1024, 'oversized exploration');
    demand(Array.isArray(r?.findings) && r.findings.length >= 1 && r.findings.length <= MAX_FINDINGS, `findings must contain 1–${MAX_FINDINGS} entries`);
    const findings = r.findings.map(f => {
      demand(nonempty(f?.text), 'missing finding text');
      demand(Array.isArray(f.citations) && f.citations.every(c => nonempty(c?.path) && nonempty(c.quote)), 'invalid finding citations');
      demand(strings(f.assumptions, nonempty, 0) && strings(f.gaps, nonempty, 0), 'invalid finding assumptions or gaps');
      return {
        text: f.text, citations: f.citations.map(({ path, quote }) => ({ path, quote })),
        assumptions: f.assumptions, gaps: f.gaps,
      };
    });
    return { findings };
  }
  if (stage === 'cross_check') {
    demand(['accept', 'revise', 'blocked'].includes(r?.verdict) && boundedText(r.notes, 2048), 'invalid cross-check verdict or notes');
    return { verdict: r.verdict, notes: r.notes };
  }
  if (stage === 'review') {
    const { verdict, report } = r ?? {};
    const verdicts = legacyReview ? ['approve', 'revise', 'blocked'] : ['approve', 'revise_design', 'revise_evidence', 'blocked'];
    demand(verdicts.includes(verdict) && nonempty(report), 'invalid review verdict or report');
    if (!legacyReview && (verdict === 'revise_evidence' || verdict === 'blocked')) {
      const questions = r.questions === undefined ? [] : questionsOf(r.questions);
      const missingPaths = r.missingPaths === undefined ? [] : r.missingPaths;
      demand(strings(missingPaths, evidencePath, 0) && missingPaths.length <= 8, 'missingPaths must contain at most 8 unique workspace-relative paths');
      demand(verdict !== 'revise_evidence' || questions.length || missingPaths.length, 'evidence revision requires questions or missingPaths');
      return { verdict, report, questions, missingPaths };
    }
    demand(legacyReview || (r.questions === undefined && r.missingPaths === undefined), 'unexpected review evidence payload');
    return { verdict, report };
  }
  demand(stage === 'synthesize' || stage === 'draft', `unrecognized stage: ${stage}`);
  demand(nonempty(r?.design), 'missing design');
  validatePlan(r.plan);
  return { design: r.design, plan: r.plan };
}
