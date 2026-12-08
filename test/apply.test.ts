import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { apply, type UnitCallback, type UnitRequest } from '../lib/apply.ts';
import type { Plan, WorkerStage } from '../lib/contract.ts';
import { advance, start, status } from '../lib/run.ts';

const plan: Plan = {
  requirements: [{ id: 'R1', text: 'Save drafts' }, { id: 'R2', text: 'Print drafts' }],
  invariants: [{ id: 'INV1', text: 'A saved draft is never lost' }],
  units: [
    { id: 'cli', summary: 'Print saved drafts', requires: ['R2'], invariants: [], scope: ['src/cli.ts'], dependsOn: ['store'], checks: ['Printing shows the saved draft'] },
    { id: 'store', summary: 'Persist drafts', requires: ['R1'], invariants: ['INV1'], scope: ['src', 'test/store.test.ts'], dependsOn: [], checks: ['A reopened draft matches'] },
  ],
};
const designReplies: Partial<Record<WorkerStage, string>> = {
  intake: JSON.stringify({ requirements: plan.requirements, questions: [] }),
  synthesize: JSON.stringify({ design: 'Store drafts in a file, print them from the CLI.', plan }),
  review: JSON.stringify({ verdict: 'approve', report: 'Checks cover persistence.' }),
};

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

async function readyRun(t: TestContext, setup?: (cwd: string) => void) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'pipilot-apply-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'config', 'user.name', 'Test');
  git(cwd, 'config', 'user.email', 'test@example.com');
  git(cwd, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(cwd, 'README.md'), '# Drafts\n');
  setup?.(cwd);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'Initial commit');
  writeFileSync(join(cwd, 'brief.md'), 'Save and print drafts');
  git(cwd, 'add', 'brief.md');
  git(cwd, 'commit', '-q', '-m', 'Add brief');
  const id = start(cwd, 'brief.md');
  const run = await advance(cwd, id, ({ stage }) => designReplies[stage] ?? assert.fail(`Unexpected stage ${stage}`));
  assert.equal(run.stage, 'ready', run.note);
  return { cwd, id };
}

const reply = (summary: string, commitMessage = summary) => JSON.stringify({ outcome: 'changed', summary, commitMessage });
const happyWorker: UnitCallback = ({ input, editing }) => {
  if (input.unit.id === 'store') {
    editing.writeFile('src/store.ts', 'export const save = (text: string) => text;\n');
    editing.writeFile('test/store.test.ts', 'import { save } from "../src/store.ts";\n');
    return reply('Persist drafts in memory', 'Persist drafts\n\nAdd a save function and its test.');
  }
  editing.writeFile('src/cli.ts', 'import { save } from "./store.ts";\nconsole.log(save("draft"));\n');
  return reply('Print drafts', 'Print saved drafts');
};
const subjects = (cwd: string) => git(cwd, 'log', '--format=%s').split('\n');

test('apply commits each unit in dependency order on the current branch', async t => {
  const { cwd, id } = await readyRun(t);
  git(cwd, 'checkout', '-q', '-b', 'feature');
  const seen: UnitRequest['input'][] = [];
  const run = await apply(cwd, id, request => { seen.push(request.input); return happyWorker(request); });
  assert.equal(run.apply?.status, 'applied', run.apply?.note);
  assert.deepEqual(seen.map(input => input.unit.id), ['store', 'cli']);
  assert.deepEqual(seen[0]?.unit.invariants, [{ id: 'INV1', text: 'A saved draft is never lost' }]);
  assert.deepEqual(seen[1]?.completed, [{ summary: 'Persist drafts in memory', outcome: 'committed' }]);
  assert.equal(git(cwd, 'branch', '--show-current'), 'feature');
  assert.deepEqual(subjects(cwd).slice(0, 3), ['Print saved drafts', 'Persist drafts', 'Add brief']);
  assert.deepEqual(git(cwd, 'show', '--name-only', '--format=', 'HEAD~1').split('\n'), ['src/store.ts', 'test/store.test.ts']);
  assert.equal(run.apply?.units.map(unit => unit.commit).join(), [git(cwd, 'rev-parse', 'HEAD~1'), git(cwd, 'rev-parse', 'HEAD')].join());
  assert.equal(git(cwd, 'status', '--porcelain', '--', 'src', 'test'), '');
  const again = await apply(cwd, id, () => assert.fail('an applied run never calls the worker again'));
  assert.equal(again.apply?.status, 'applied');
});

for (const [label, prepare, pattern] of [
  ['uncommitted changes', (cwd: string) => writeFileSync(join(cwd, 'notes.txt'), 'scratch'), /Commit or stash these changes before applying: notes\.txt/],
  ['a staged edit', (cwd: string) => { writeFileSync(join(cwd, 'README.md'), 'changed'); git(cwd, 'add', 'README.md'); }, /README\.md/],
] as const) test(`apply refuses to start with ${label}`, async t => {
  const { cwd, id } = await readyRun(t);
  prepare(cwd);
  await assert.rejects(apply(cwd, id, () => assert.fail('worker must not run')), pattern);
  assert.equal(status(cwd, id).apply, undefined);
});

test('apply refuses a run that is not ready, a workspace that is not a repository, or a subdirectory workspace', async t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'pipilot-apply-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'brief.md'), 'Save drafts');
  const draft = start(cwd, 'brief.md');
  await assert.rejects(apply(cwd, draft, () => assert.fail('worker must not run')), /Run is at intake; apply needs a reviewed run at ready/);
  const ready = await readyRun(t);
  const nested = join(ready.cwd, 'packages', 'app');
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, 'brief.md'), 'Save and print drafts');
  git(ready.cwd, 'add', '-A');
  git(ready.cwd, 'commit', '-q', '-m', 'Add package');
  const inner = start(nested, 'brief.md');
  await advance(nested, inner, ({ stage }) => designReplies[stage] ?? assert.fail());
  await assert.rejects(apply(nested, inner, () => assert.fail()), /Run apply from the repository root/);
  const plain = realpathSync(mkdtempSync(join(tmpdir(), 'pipilot-norepo-')));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  writeFileSync(join(plain, 'brief.md'), 'Save and print drafts');
  const outside = start(plain, 'brief.md');
  await advance(plain, outside, ({ stage }) => designReplies[stage] ?? assert.fail());
  await assert.rejects(apply(plain, outside, () => assert.fail()), /needs the workspace to be a git repository/);
});

test('the worker cannot write outside its unit scope or into hidden paths', async t => {
  const { cwd, id } = await readyRun(t);
  const run = await apply(cwd, id, request => {
    const { editing, input } = request;
    if (input.unit.id === 'store') {
      assert.throws(() => editing.writeFile('README.md', 'x'), /outside this unit's scope/);
      assert.throws(() => editing.writeFile('lib/other.ts', 'x'), /outside this unit's scope/);
      assert.throws(() => editing.writeFile('../escape.ts', 'x'), /Hidden paths and parent traversal/);
      assert.throws(() => editing.readFile('.pipilot/runs'), /Hidden paths/);
      assert.match(editing.readFile('README.md').text, /Drafts/);
    }
    return happyWorker(request);
  });
  assert.equal(run.apply?.status, 'applied');
  assert.equal(existsSync(join(cwd, 'lib/other.ts')), false);
});

test('a gate failure is repaired once with the findings, and a second failure blocks with changes left for review', async t => {
  const { cwd, id } = await readyRun(t);
  const attempts: UnitRequest['input'][] = [];
  const blocked = await apply(cwd, id, ({ input, editing }) => {
    attempts.push(input);
    editing.writeFile('src/store.ts', '// TODO: persist to disk\nexport const save = (text: string) => text;\n');
    return reply('Persist drafts', 'Persist drafts');
  });
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1]?.findings?.map(finding => [finding.gate, finding.path]), [['static', 'src/store.ts']]);
  assert.equal(blocked.apply?.status, 'blocked');
  assert.equal(blocked.apply?.units.find(unit => unit.id === 'store')?.status, 'blocked');
  assert.match(blocked.apply?.note ?? '', /gates failed after a repair attempt; see apply\/store\/gates-2\.json/);
  assert.match(readFileSync(join(cwd, 'src/store.ts'), 'utf8'), /TODO/);
  assert.equal(subjects(cwd)[0], 'Add brief');
  assert.equal(git(cwd, 'diff', '--cached', '--name-only'), '');

  const resumed: UnitRequest['input'][] = [];
  const run = await apply(cwd, id, request => {
    resumed.push(request.input);
    if (request.input.unit.id === 'store') {
      assert.deepEqual(request.input.pendingChanges, ['src/store.ts']);
      request.editing.editFile('src/store.ts', '// TODO: persist to disk\n', '');
      request.editing.writeFile('test/store.test.ts', 'import { save } from "../src/store.ts";\n');
      return reply('Persist drafts without markers', 'Persist drafts');
    }
    return happyWorker(request);
  });
  assert.equal(run.apply?.status, 'applied', run.apply?.note);
  assert.equal(resumed[0]?.findings?.[0]?.gate, 'static');
  assert.ok(existsSync(join(run.dir, 'apply/store/gates-3.json')));
  assert.deepEqual(subjects(cwd).slice(0, 2), ['Print saved drafts', 'Persist drafts']);
});

test('a change outside the scope blocks at once, since the worker cannot undo it', async t => {
  const { cwd, id } = await readyRun(t);
  let calls = 0;
  const run = await apply(cwd, id, ({ editing }) => {
    calls++;
    editing.writeFile('src/store.ts', 'export const save = (text: string) => text;\n');
    writeFileSync(join(cwd, 'notes.txt'), 'scratch');
    return reply('Persist drafts', 'Persist drafts');
  });
  assert.equal(calls, 1);
  assert.equal(run.apply?.status, 'blocked');
  assert.match(run.apply?.note ?? '', /files changed outside its scope: notes\.txt\. Revert them/);
  rmSync(join(cwd, 'notes.txt'));
  const resumed = await apply(cwd, id, happyWorker);
  assert.equal(resumed.apply?.status, 'applied', resumed.apply?.note);
});

for (const [label, act, gate] of [
  ['a dependency manifest under a directory scope', (cwd: string) => writeFileSync(join(cwd, 'src', 'package.json'), '{}'), 'manifest'],
  ['the planning tool named in code', (cwd: string) => writeFileSync(join(cwd, 'src', 'store.ts'), 'export const by = "PiPilot";\n'), 'leakage'],
  ['a lint suppression', (cwd: string) => writeFileSync(join(cwd, 'src', 'store.ts'), '// eslint-disable-next-line\nexport const x = 1;\n'), 'static'],
] as const) test(`gates reject ${label}`, async t => {
  const { cwd, id } = await readyRun(t, root => mkdirSync(join(root, 'src')));
  const run = await apply(cwd, id, ({ input, editing }) => {
    if (input.unit.id !== 'store') return assert.fail('later units must not run');
    editing.writeFile('src/store.ts', 'export const save = (text: string) => text;\n');
    act(cwd);
    return reply('Persist drafts', 'Persist drafts');
  });
  assert.equal(run.apply?.status, 'blocked');
  const report = JSON.parse(readFileSync(join(run.dir, 'apply/store/gates-2.json'), 'utf8'));
  assert.ok(report.findings.some((finding: { gate: string }) => finding.gate === gate), JSON.stringify(report));
});

test('commit messages that name the tool or a plan ID fail, while plan IDs in code only warn', async t => {
  const { cwd, id } = await readyRun(t);
  let calls = 0;
  const run = await apply(cwd, id, request => {
    if (request.input.unit.id === 'store' && ++calls === 1) {
      request.editing.writeFile('src/store.ts', 'export const save = (text: string) => text;\n');
      return reply('Persist drafts', 'Implement store for R1');
    }
    if (request.input.unit.id === 'store') {
      assert.match(request.input.findings?.[0]?.detail ?? '', /commit message mentions plan ID R1/);
      request.editing.writeFile('src/store.ts', 'export const INV1 = "kept";\n');
      return reply('Persist drafts', 'Persist drafts');
    }
    return happyWorker(request);
  });
  assert.equal(run.apply?.status, 'applied', run.apply?.note);
  const report = JSON.parse(readFileSync(join(run.dir, 'apply/store/gates-2.json'), 'utf8'));
  assert.equal(report.passed, true);
  assert.match(report.warnings[0].detail, /plan ID INV1/);
});

test('a unit that needs no change is skipped without a commit', async t => {
  const { cwd, id } = await readyRun(t);
  const run = await apply(cwd, id, request => request.input.unit.id === 'store'
    ? JSON.stringify({ outcome: 'unchanged', summary: 'Drafts are already persisted', commitMessage: 'Nothing to change' })
    : happyWorker(request));
  assert.equal(run.apply?.status, 'applied');
  assert.deepEqual(run.apply?.units.map(unit => unit.status), ['skipped', 'committed']);
  assert.deepEqual(subjects(cwd).slice(0, 2), ['Print saved drafts', 'Add brief']);
});

test('an interrupted worker keeps its changes and the next apply continues from them', async t => {
  const { cwd, id } = await readyRun(t);
  const first = await apply(cwd, id, ({ editing }) => {
    editing.writeFile('src/store.ts', 'export const save = (text: string) => text;\n');
    throw new Error('provider overloaded');
  });
  assert.equal(first.apply?.status, 'running');
  assert.equal(first.apply?.failures, 1);
  assert.match(first.apply?.note ?? '', /provider overloaded\. Apply again to retry/);
  const run = await apply(cwd, id, request => {
    if (request.input.unit.id === 'store') {
      assert.deepEqual(request.input.pendingChanges, ['src/store.ts']);
      request.editing.writeFile('test/store.test.ts', 'import { save } from "../src/store.ts";\n');
      return reply('Persist drafts', 'Persist drafts');
    }
    return happyWorker(request);
  });
  assert.equal(run.apply?.status, 'applied', run.apply?.note);
  assert.deepEqual(git(cwd, 'show', '--name-only', '--format=', 'HEAD~1').split('\n'), ['src/store.ts', 'test/store.test.ts']);
});

test('changes outside the next unit scope stop apply before the worker runs', async t => {
  const { cwd, id } = await readyRun(t);
  await apply(cwd, id, ({ editing }) => {
    editing.writeFile('src/store.ts', 'export const save = (text: string) => text;\n');
    throw new Error('interrupted');
  });
  writeFileSync(join(cwd, 'README.md'), 'edited by hand');
  await assert.rejects(apply(cwd, id, () => assert.fail('worker must not run')), /Uncommitted changes outside store's scope: README\.md/);
});

test('a commit that landed before the journal recorded it is adopted, not repeated', async t => {
  const { cwd, id } = await readyRun(t);
  const run = await apply(cwd, id, happyWorker);
  assert.equal(run.apply?.status, 'applied');
  const db = new DatabaseSync(join(run.dir, 'journal.sqlite'));
  try {
    const rows = db.prepare('SELECT seq, event FROM events ORDER BY seq').all();
    const gated = rows.filter(row => row.event === 'unit_gated').at(-1);
    assert.ok(gated);
    db.prepare('DELETE FROM events WHERE seq > ?').run(Number(gated.seq));
  } finally { db.close(); }
  const head = git(cwd, 'rev-parse', 'HEAD');
  const resumed = await apply(cwd, id, () => assert.fail('the worker must not run again'));
  assert.equal(resumed.apply?.status, 'applied');
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), head);
  assert.equal(resumed.apply?.units.at(-1)?.commit, head);
});

test('an invalid reply spends a worker retry and a long commit subject is rejected', async t => {
  const { cwd, id } = await readyRun(t);
  const run = await apply(cwd, id, () => reply('Persist drafts', 'x'.repeat(80)));
  assert.equal(run.apply?.failures, 1);
  assert.match(run.apply?.note ?? '', /commit subject line of 1–72 characters/);
  const exhausted = await apply(cwd, id, () => 'not json');
  assert.equal(exhausted.apply?.status, 'blocked');
  assert.match(exhausted.apply?.note ?? '', /Worker failure budget exhausted/);
});
