function demand(ok, message) {
  if (!ok) throw new Error(`Invalid worker result: ${message}`);
}
export function nonempty(v) { return typeof v === 'string' && v.trim().length > 0; }
const identifier = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(v);
function strings(xs, pred, min = 1) {
  return Array.isArray(xs) && xs.length >= min && xs.every(pred) && new Set(xs).size === xs.length;
}
export function validatePlan(plan) {
  for (const key of ['requirements', 'units']) {
    const rows = plan?.[key];
    demand(Array.isArray(rows) && rows.length > 0 && rows.length <= 200, `${key} must contain 1–200 entries`);
    demand(strings(rows.map(row => row?.id), identifier), `duplicate or invalid ${key} IDs`);
  }
  const req = new Set(plan.requirements.map(r => r.id));
  const units = new Map(plan.units.map(u => [u.id, u]));
  const covered = new Set();
  for (const r of plan.requirements) demand(nonempty(r.text), `missing text for ${r.id}`);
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
export function parseReply(text, stage) {
  demand(typeof text === 'string' && Buffer.byteLength(text) <= 256 * 1024, 'missing or oversized response');
  const r = JSON.parse(text);
  if (nonempty(r?.blocked)) return { blocked: r.blocked };
  if (stage === 'review') {
    demand(['approve', 'revise', 'blocked'].includes(r?.verdict) && nonempty(r.report), 'invalid review verdict or report');
    return { verdict: r.verdict, report: r.report };
  }
  demand(nonempty(r?.design), 'missing design');
  validatePlan(r.plan);
  return { design: r.design, plan: r.plan };
}
