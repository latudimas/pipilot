import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseReply } from './contract.mjs';
import { changedObservation, createInspection, inspectionScope } from './inspection.mjs';

const hash = s => createHash('sha256').update(s).digest('hex');
const json = obj => JSON.stringify(obj, null, 2) + '\n';
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MAX_ATTEMPTS = 2, MAX_EXPLORATIONS = 2, MAX_SUPPLEMENTS = 2;
const REVIEW_CONTRACT = 2;
const promptFiles = { shared: 'shared', intake: 'intake', explore: 'explore', cross_check: 'cross-check', synthesize: 'synthesize', review: 'review' };

function inside(root, file) {
  const rel = relative(root, file);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}
function safeDir(dir, create = false) {
  // Do not follow an existing symlink before creating any children.
  if (create && !existsSync(dir)) { safeDir(dirname(dir)); mkdirSync(dir, { mode: 0o700 }); }
  if (realpathSync(dir) !== dir || !statSync(dir).isDirectory()) throw new Error(`Unsafe run directory: ${dir}`);
  return dir;
}
function source(root, name) {
  const path = realpathSync(resolve(root, name));
  const stat = statSync(path);
  if (!inside(root, path) || !stat.isFile() || stat.size > 64 * 1024) throw new Error(`Expected a workspace text file ≤64 KiB: ${name}`);
  const data = readFileSync(path);
  if (data.includes(0)) throw new Error(`Not a text file: ${name}`);
  return { path: relative(root, path), text: new TextDecoder('utf-8', { fatal: true }).decode(data) };
}
function atomic(dir, name, content) {
  const path = join(dir, name);
  safeDir(dirname(path));
  const tmp = join(dirname(path), '.' + randomUUID() + '.tmp');
  writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
  renameSync(tmp, path);
  return hash(content);
}
function directory(cwd, id) {
  if (!idPattern.test(id)) throw new Error('Invalid run ID');
  return safeDir(join(realpathSync(cwd), '.pipilot', 'runs', id));
}
function database(dir, readOnly = false) {
  const path = join(dir, 'journal.sqlite');
  if (existsSync(path) && realpathSync(path) !== path) throw new Error('Unsafe journal path');
  return new DatabaseSync(path, { readOnly });
}
function record(db, event, state) {
  db.prepare('INSERT INTO events(at,event,state) VALUES (?,?,?)').run(new Date().toISOString(), event, JSON.stringify(state));
}
function latest(db) {
  const row = db.prepare('SELECT state FROM events ORDER BY seq DESC LIMIT 1').get();
  if (!row) throw new Error('Incomplete run: create a new run');
  return JSON.parse(row.state);
}
function promptPack() {
  return Object.fromEntries(Object.entries(promptFiles).map(([stage, name]) => [stage, readFileSync(new URL(`../prompts/${name}.md`, import.meta.url), 'utf8')]));
}
export function start(cwd, briefPath, evidencePaths = [], { inspectPath } = {}) {
  if (evidencePaths.length > 8) throw new Error('Supply at most 8 evidence files');
  const root = realpathSync(cwd), brief = source(root, briefPath), evidence = evidencePaths.map(p => source(root, p));
  if (!brief.text.trim() || Buffer.byteLength(json([brief, ...evidence])) > 96 * 1024) throw new Error('Empty brief or input exceeds 96 KiB');
  const scope = inspectPath === undefined ? undefined : inspectionScope(root, inspectPath);
  const id = randomUUID();
  let dir = root;
  for (const part of ['.pipilot','runs',id]) dir = safeDir(join(dir, part), true);
  const files = { 'input.json': atomic(dir, 'input.json', json({ brief, evidence, inspectionScope: scope })), 'prompts.json': atomic(dir, 'prompts.json', json(promptPack())) };
  const db = database(dir);
  try {
    db.exec('CREATE TABLE events(seq INTEGER PRIMARY KEY, at TEXT NOT NULL, event TEXT NOT NULL, state TEXT NOT NULL)');
    record(db, 'created', { stage: 'intake', revision: 1, failures: 0, reviewContract: REVIEW_CONTRACT, files, note: 'Brief and prompt pack snapshotted' });
  } finally { db.close(); }
  return id;
}
function inspect(root, dir, state) {
  const contents = {};
  for (const [name, digest] of Object.entries(state.files)) {
    const path = resolve(dir, name);
    if (!inside(dir, path) || !existsSync(path) || realpathSync(path) !== path) return { stale: name };
    const value = readFileSync(path, 'utf8');
    if (hash(value) !== digest) return { stale: name };
    contents[name] = value;
  }
  const changed = changedObservation(root, state.observations);
  return changed ? { stale: changed, source: 'inspected workspace path' } : { contents };
}
function staleState(state, { stale, source = 'artifact' }) {
  return { ...state, stage: 'stale', note: `Changed or missing ${source}: ${stale}. Start a new run.` };
}
export function status(cwd, id) {
  const root = realpathSync(cwd), dir = directory(root, id), db = database(dir, true);
  try {
    const state = latest(db), checked = inspect(root, dir, state);
    return { id, dir, ...(checked.stale ? staleState(state, checked) : state) };
  } finally { db.close(); }
}
function artifacts(contents, rev) {
  return { design: contents[`r${rev}/design.md`], plan: JSON.parse(contents[`r${rev}/plan.json`]) };
}
const readArtifact = (contents, name) => JSON.parse(contents[name]);
const researchPath = ({ question, attempt }) => `research/q${question + 1}/a${attempt}`;
const acceptedPath = question => `research/q${question + 1}/accepted.json`;
const checkPath = (cursor, finding) => `${researchPath(cursor)}/cross-check-f${finding + 1}.json`;
const activeInput = (state, contents) => readArtifact(contents, state.inputSnapshot ?? 'input.json');

function researchTasks(state, contents) {
  const initial = contents['intake.json'] ? readArtifact(contents, 'intake.json').questions : [];
  return [...initial.map(question => ({ question })), ...(state.followups ?? [])];
}
function reopenResearch(state, contents, { questions = [], missingPaths = [], feedback }) {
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
    stage: 'explore',
    cursor: { question: existing.length, attempt: 1, finding: 0 },
    followups: [...(state.followups ?? []), ...questions.map(question => ({ question, feedback, missingPaths }))],
  };
}
function unavailablePaths(state, contents, missingPaths) {
  const supplied = new Set(activeInput(state, contents).evidence.map(file => file.path.split(sep).join('/')));
  return missingPaths.filter(path => !supplied.has(path) && !Object.hasOwn(state.observations ?? {}, `file:${path}`));
}

function stageInput(state, contents) {
  const { stage, revision, cursor } = state;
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
  const { requirements } = readArtifact(contents, 'intake.json');
  const tasks = researchTasks(state, contents);
  if (stage === 'synthesize') {
    const research = tasks.map((_, i) => readArtifact(contents, acceptedPath(i)));
    // The zero-question path uses intake's determination that the supplied snapshot is sufficient.
    return { brief: snapshot.brief, requirements, research, ...(!tasks.length && { evidence: snapshot.evidence }), ...previous };
  }
  const { question, feedback: request, missingPaths } = tasks[cursor.question];
  if (stage === 'explore') {
    const feedback = cursor.feedback && readArtifact(contents, cursor.feedback).notes;
    return {
      ...snapshot, requirements, question, ...(request && { requestFeedback: contents[request] }),
      ...(missingPaths?.length && { requestedPaths: missingPaths }), ...(feedback && { feedback }),
    };
  }
  const { findings } = readArtifact(contents, `${researchPath(cursor)}/explore.json`);
  return { ...snapshot, question, finding: findings[cursor.finding] };
}

function applyReply(dir, state, contents, reply) {
  const { stage, revision } = state;
  const files = { ...state.files };
  let next = stage, rev = revision, note, cursor = state.cursor, followups = state.followups, recovery;
  let { blockerCount = 0, designRevisions = 0, evidenceRevisions = 0 } = state;
  const save = (name, value) => {
    const parents = name.split('/').slice(0, -1);
    let parent = dir;
    for (const part of parents) parent = safeDir(join(parent, part), true);
    files[name] = atomic(dir, name, value);
  };
  const saveJson = (name, value) => save(name, json(value));
  const block = (reason, recover) => {
    next = 'blocked'; note = reason;
    const path = ++blockerCount === 1 ? 'BLOCKED.md' : `blockers/${blockerCount}.md`;
    save(path, reason + '\n');
    if (recover && (state.supplements ?? 0) < MAX_SUPPLEMENTS) recovery = { stage, feedback: path, ...recover };
  };
  const evidenceRoute = request => {
    const reopened = reopenResearch(state, contents, request);
    next = reopened.stage; cursor = reopened.cursor; followups = reopened.followups;
    rev++; evidenceRevisions++; note = 'Evidence revision requested; researching the new questions';
  };
  if (reply.blocked) {
    block(reply.blocked, {});
  } else if (stage === 'intake') {
    saveJson('intake.json', reply);
    if (reply.questions.length) {
      next = 'explore'; cursor = { question: 0, attempt: 1, finding: 0 };
      note = `Intake identified ${reply.questions.length} research question(s)`;
    } else {
      next = 'synthesize'; note = 'Intake found no open research questions';
    }
  } else if (stage === 'explore') {
    saveJson(`${researchPath(cursor)}/explore.json`, reply);
    next = 'cross_check'; note = 'Exploration recorded; findings await cross-check';
  } else if (stage === 'cross_check') {
    const tasks = researchTasks(state, contents);
    const questionId = tasks[cursor.question].question.id;
    const path = checkPath(cursor, cursor.finding);
    // A blocker is not a completed check; leave this slot free for a later attempt.
    if (reply.verdict !== 'blocked') saveJson(path, reply);
    if (reply.verdict === 'blocked') {
      block(`${questionId}: ${reply.notes}`, {});
    } else if (reply.verdict === 'revise') {
      if (cursor.attempt >= MAX_EXPLORATIONS) {
        block(`${questionId}: exploration revision budget exhausted. ${reply.notes}`);
      } else {
        next = 'explore'; note = `${questionId}: cross-check requested re-exploration`;
        cursor = { question: cursor.question, attempt: cursor.attempt + 1, finding: 0, feedback: path };
      }
    } else {
      const { findings } = readArtifact(contents, `${researchPath(cursor)}/explore.json`);
      if (cursor.finding + 1 < findings.length) {
        cursor = { ...cursor, finding: cursor.finding + 1 };
        note = `${questionId}: finding accepted; more findings to cross-check`;
      } else {
        saveJson(acceptedPath(cursor.question), {
          questionId,
          findings: findings.map((finding, i) => ({
            ...finding, notes: i === cursor.finding ? reply.notes : readArtifact(contents, checkPath(cursor, i)).notes,
          })),
        });
        note = `${questionId}: all findings accepted`;
        if (cursor.question + 1 < tasks.length) {
          next = 'explore'; cursor = { question: cursor.question + 1, attempt: 1, finding: 0 };
        } else {
          next = 'synthesize'; cursor = undefined;
        }
      }
    }
  } else if (stage === 'draft' || stage === 'synthesize') {
    save(`r${revision}/design.md`, reply.design + '\n');
    saveJson(`r${revision}/plan.json`, reply.plan);
    next = 'review'; note = 'Structural plan checks passed';
  } else {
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
    } else {
      const requested = reply.missingPaths?.length ? `; requested files: ${reply.missingPaths.join(', ')}` : '';
      block(`See ${path} for the blocker and required operator input${requested}`, { questions: reply.questions, missingPaths: reply.missingPaths, feedback: path });
    }
  }
  return { ...state, stage: next, revision: rev, failures: 0, files, note, cursor, followups, recovery, blockerCount, designRevisions, evidenceRevisions };
}

function lock(db) {
  try { db.exec('BEGIN IMMEDIATE'); } catch (e) {
    if (e.errcode === 5 || e.errcode === 6) throw new Error('This run is already active in another command');
    throw e;
  }
}

function supplement(db, root, dir, paths) {
  lock(db);
  try {
    const state = latest(db), checked = inspect(root, dir, state);
    if (checked.stale) throw new Error(staleState(state, checked).note);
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
    let reopened = { stage: recovery.stage };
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
  } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; }
}

async function step(db, root, dir, worker, observe) {
  // The writer lock spans one worker stage. Process exit rolls it back; status readers stay independent.
  lock(db);
  try {
    const state = latest(db), checked = inspect(root, dir, state);
    if (checked.stale || ['ready','blocked'].includes(state.stage)) { db.exec('ROLLBACK'); return false; }
    const { contents } = checked, { revision, stage, cursor } = state;
    if (stage === 'shared' || (stage !== 'draft' && !Object.hasOwn(promptFiles, stage))) throw new Error(`Unrecognized stage: ${stage}`);
    const pack = readArtifact(contents, 'prompts.json');
    const input = stageInput(state, contents);
    const focus = cursor ? ` · ${input.question.id} · exploration ${cursor.attempt}${stage === 'cross_check' ? ` · finding ${cursor.finding + 1}` : ''}` : '';
    observe?.(`${stage}${focus} · revision ${revision} · attempt ${state.failures + 1}`);
    const inspection = input.inspectionScope && ['explore', 'cross_check', 'review'].includes(stage)
      ? createInspection(root, input.inspectionScope, state.observations)
      : undefined;
    if (inspection) state.observations = inspection.observations;
    let reply;
    try {
      const text = await worker({ stage, system: `${pack.shared}\n${pack[stage]}`, input, inspection: inspection?.tools });
      reply = parseReply(text, stage, { legacyReview: state.reviewContract !== REVIEW_CONTRACT });
      if (stage === 'review' && reply.questions?.length) {
        const used = new Set(researchTasks(state, contents).map(task => task.question.id));
        if (reply.questions.some(question => used.has(question.id))) throw new Error('Invalid worker result: follow-up question IDs must be new');
      }
    } catch (e) {
      const failures = state.failures + 1, exhausted = failures >= MAX_ATTEMPTS;
      record(db, 'stage_error', { ...state, failures, stage: exhausted ? 'blocked' : stage, note: `${String(e?.message || e).slice(0, 500)}. ${exhausted ? 'Attempt budget exhausted; start a new run.' : 'Use resume to retry.'}` });
      db.exec('COMMIT'); return false;
    }
    // A valid verdict cannot bless evidence changed while the worker was active.
    if (changedObservation(root, state.observations)) {
      record(db, 'workspace_changed', state);
      db.exec('COMMIT'); return false;
    }
    const result = applyReply(dir, state, contents, reply);
    record(db, `${stage}_result`, result);
    db.exec('COMMIT'); return !['ready', 'blocked'].includes(result.stage);
  } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; }
}
export async function advance(cwd, id, worker, observe, { evidencePaths = [] } = {}) {
  const root = realpathSync(cwd), dir = directory(root, id), db = database(dir);
  try {
    if (evidencePaths.length) supplement(db, root, dir, evidencePaths);
    while (await step(db, root, dir, worker, observe)) { /* run the next eligible stage */ }
  } finally { db.close(); }
  return status(cwd, id);
}
