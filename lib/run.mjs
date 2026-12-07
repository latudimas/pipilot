import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseReply } from './contract.mjs';

const hash = s => createHash('sha256').update(s).digest('hex');
const json = obj => JSON.stringify(obj, null, 2) + '\n';
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MAX_ATTEMPTS = 2, MAX_REVISION = 2;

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
  return Object.fromEntries(['shared','draft','review'].map(name => [name, readFileSync(new URL(`../prompts/${name}.md`, import.meta.url), 'utf8')]));
}
export function start(cwd, briefPath, evidencePaths = []) {
  if (evidencePaths.length > 8) throw new Error('Supply at most 8 evidence files');
  const root = realpathSync(cwd), brief = source(root, briefPath), evidence = evidencePaths.map(p => source(root, p));
  if (!brief.text.trim() || Buffer.byteLength(json([brief, ...evidence])) > 96 * 1024) throw new Error('Empty brief or input exceeds 96 KiB');
  const id = randomUUID();
  let dir = root;
  for (const part of ['.pipilot','runs',id]) dir = safeDir(join(dir, part), true);
  const files = { 'input.json': atomic(dir, 'input.json', json({ brief, evidence })), 'prompts.json': atomic(dir, 'prompts.json', json(promptPack())) };
  const db = database(dir);
  try {
    db.exec('CREATE TABLE events(seq INTEGER PRIMARY KEY, at TEXT NOT NULL, event TEXT NOT NULL, state TEXT NOT NULL)');
    record(db, 'created', { stage: 'draft', revision: 1, failures: 0, files, note: 'Brief and prompt pack snapshotted' });
  } finally { db.close(); }
  return id;
}
function inspect(dir, state) {
  const contents = {};
  for (const [name, digest] of Object.entries(state.files)) {
    const path = resolve(dir, name);
    if (!inside(dir, path) || !existsSync(path) || realpathSync(path) !== path) return { stale: name };
    const value = readFileSync(path, 'utf8');
    if (hash(value) !== digest) return { stale: name };
    contents[name] = value;
  }
  return { contents };
}
function staleState(state, file) {
  return { ...state, stage: 'stale', note: `Changed or missing artifact: ${file}. Start a new run.` };
}
export function status(cwd, id) {
  const dir = directory(cwd, id), db = database(dir, true);
  try {
    const state = latest(db), checked = inspect(dir, state);
    return { id, dir, ...(checked.stale ? staleState(state, checked.stale) : state) };
  } finally { db.close(); }
}
function artifacts(contents, rev) {
  return { design: contents[`r${rev}/design.md`], plan: JSON.parse(contents[`r${rev}/plan.json`]) };
}
async function step(db, dir, worker, observe) {
  // The SQLite writer lock spans this one model call. Other runs and status readers stay independent.
  // Process exit releases the lock and rolls back this stage; only committed revisions are authoritative.
  try { db.exec('BEGIN IMMEDIATE'); } catch (e) {
    if (e.errcode === 5 || e.errcode === 6) throw new Error('This run is already active in another command');
    throw e;
  }
  try {
    const state = latest(db), checked = inspect(dir, state);
    if (checked.stale || ['ready','blocked'].includes(state.stage)) { db.exec('ROLLBACK'); return false; }
    const { contents } = checked, { revision, stage } = state;
    if (!['draft','review'].includes(stage)) throw new Error(`Unrecognized stage: ${stage}`);
    const pack = JSON.parse(contents['prompts.json']);
    const input = JSON.parse(contents['input.json']);
    if (stage === 'review') Object.assign(input, artifacts(contents, revision));
    if (stage === 'draft' && revision > 1) input.previous = { ...artifacts(contents, revision-1), feedback: contents[`r${revision-1}/REVIEW.md`] };
    observe?.(`${stage} · revision ${revision} · attempt ${state.failures + 1}`);
    let reply;
    try { reply = parseReply(await worker({ stage, system: `${pack.shared}\n${pack[stage]}`, input }), stage); }
    catch (e) {
      const failures = state.failures + 1, exhausted = failures >= MAX_ATTEMPTS;
      record(db, 'stage_error', { ...state, failures, stage: exhausted ? 'blocked' : stage, note: `${String(e.message || e).slice(0, 500)}. ${exhausted ? 'Attempt budget exhausted; start a new run.' : 'Use resume to retry.'}` });
      db.exec('COMMIT'); return false;
    }
    const files = { ...state.files };
    let next = stage, rev = revision, note;
    if (reply.blocked) {
      next = 'blocked'; note = reply.blocked;
      files['BLOCKED.md'] = atomic(dir, 'BLOCKED.md', note + '\n');
    } else {
      const prefix = `r${revision}/`;
      safeDir(join(dir, `r${revision}`), true);
      const save = (name, value) => { files[prefix + name] = atomic(dir, prefix + name, value); };
      if (stage === 'draft') {
        save('design.md', reply.design + '\n'); save('plan.json', json(reply.plan));
        next = 'review'; note = 'Structural plan checks passed';
      } else {
        save('REVIEW.md', `# Verdict: ${reply.verdict}\n\n${reply.report}\n`);
        if (reply.verdict === 'approve') { next = 'ready'; note = 'Approved for planning handoff; nothing was applied'; }
        else if (reply.verdict === 'revise' && revision < MAX_REVISION) { next = 'draft'; rev++; note = 'Design revision requested'; }
        else { next = 'blocked'; note = `See ${prefix}REVIEW.md${reply.verdict === 'revise' ? '; revision budget exhausted' : ''}`; }
      }
    }
    record(db, `${stage}_result`, { stage: next, revision: rev, failures: 0, files, note });
    db.exec('COMMIT'); return next === 'draft' || next === 'review';
  } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; }
}
export async function advance(cwd, id, worker, observe) {
  const dir = directory(cwd, id), db = database(dir);
  try { while (await step(db, dir, worker, observe)) { /* run the next eligible stage */ } }
  finally { db.close(); }
  return status(cwd, id);
}
