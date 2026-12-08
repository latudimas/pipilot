import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as Effect from 'effect/Effect';
import { apply as applyRun, type ApplyOptions, type AuditCallback, type AuditRequest, type UnitCallback, type UnitRequest } from '../lib/apply.ts';
import type { Plan, WorkerStage } from '../lib/contract.ts';
import { advance, start, status } from '../lib/run.ts';
import { runCommand } from '../lib/verify.ts';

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

async function readyRun(t: TestContext, setup?: (cwd: string) => void, replies = designReplies) {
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
  const run = await advance(cwd, id, ({ stage }) => replies[stage] ?? assert.fail(`Unexpected stage ${stage}`));
  assert.equal(run.stage, 'ready', run.note);
  return { cwd, id };
}

const audit = (verdict: 'pass' | 'fail', findings: Array<{ path?: string; detail: string }> = [], notes: string[] = []) =>
  JSON.stringify({ verdict, findings, notes });
const approve: AuditCallback = () => audit('pass');
const apply = (cwd: string, id: string, implement: UnitCallback, options: ApplyOptions & { readonly audit?: AuditCallback; readonly signal?: AbortSignal } = {}) => {
  const { audit: auditor = approve, ...rest } = options;
  return applyRun(cwd, id, { implement, audit: auditor }, rest);
};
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
  assert.ok(report.warnings.some((warning: { detail: string }) => /plan ID INV1/.test(warning.detail)), JSON.stringify(report.warnings));
  assert.ok(report.warnings.some((warning: { gate: string }) => warning.gate === 'run'));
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
    const gated = rows.filter(row => row.event === 'unit_audited').at(-1);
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

const checkScript = [
  "import { existsSync, readFileSync } from 'node:fs';",
  "const text = existsSync('src/store.ts') ? readFileSync('src/store.ts', 'utf8') : '';",
  "if (text.includes('broken')) { console.log('noise\\n'.repeat(5000)); console.error('expected a saved draft, got nothing'); process.exit(3); }",
  "console.log('all checks passed');",
].join('\n');
const withCheck = (cwd: string) => writeFileSync(join(cwd, 'check.mjs'), checkScript + '\n');
const gateReport = (dir: string, unit: string, attempt: number) => JSON.parse(readFileSync(join(dir, `apply/${unit}/gates-${attempt}.json`), 'utf8'));

test('verify commands run after each unit, and their results are recorded with the gates', async t => {
  const { cwd, id } = await readyRun(t, withCheck);
  const seen: UnitRequest[] = [];
  const run = await apply(cwd, id, request => { seen.push(request); return happyWorker(request); }, { verify: ['node check.mjs'], verifyTimeout: 60 });
  assert.equal(run.apply?.status, 'applied', run.apply?.note);
  assert.deepEqual(run.apply?.verify, ['node check.mjs']);
  assert.equal(run.apply?.verifyTimeout, 60);
  assert.deepEqual(seen[0]?.input.verifyCommands, ['node check.mjs']);
  assert.deepEqual(seen[0]?.checks?.commands, ['node check.mjs']);
  const report = gateReport(run.dir, 'store', 1);
  assert.equal(report.runs.length, 1);
  assert.equal(report.runs[0].exitCode, 0);
  assert.match(report.runs[0].outputTail, /all checks passed/);
  assert.ok(!report.warnings.some((warning: { gate: string }) => warning.gate === 'run'));
});

test('a failing verify command sends its output back for one repair, then the fix is committed', async t => {
  const { cwd, id } = await readyRun(t, withCheck);
  const attempts: UnitRequest['input'][] = [];
  const run = await apply(cwd, id, request => {
    if (request.input.unit.id !== 'store') return happyWorker(request);
    attempts.push(request.input);
    const source = attempts.length === 1 ? 'export const broken = true;\n' : 'export const save = (text: string) => text;\n';
    request.editing.writeFile('src/store.ts', source);
    return reply('Persist drafts', 'Persist drafts');
  }, { verify: ['node check.mjs'] });
  assert.equal(run.apply?.status, 'applied', run.apply?.note);
  assert.equal(attempts.length, 2);
  const finding = attempts[1]?.findings?.find(entry => entry.gate === 'run');
  assert.match(finding?.detail ?? '', /^exit 3: node check\.mjs/);
  assert.match(finding?.detail ?? '', /expected a saved draft, got nothing/);
  assert.ok((finding?.detail.length ?? 0) < 4200);
  const failed = gateReport(run.dir, 'store', 1);
  assert.equal(failed.passed, false);
  assert.equal(failed.runs[0].exitCode, 3);
  assert.ok(failed.runs[0].outputBytes > 20000);
  assert.match(failed.runs[0].outputDigest, /^[0-9a-f]{64}$/);
  assert.equal(git(cwd, 'show', 'HEAD~1:src/store.ts'), 'export const save = (text: string) => text;');
});

test('verify commands stop at the first failure', async t => {
  const { cwd, id } = await readyRun(t, withCheck);
  const run = await apply(cwd, id, ({ editing }) => {
    editing.writeFile('src/store.ts', 'export const broken = true;\n');
    return reply('Persist drafts', 'Persist drafts');
  }, { verify: ['node check.mjs', 'node -e "process.exit(0)"'] });
  assert.equal(run.apply?.status, 'blocked');
  assert.equal(gateReport(run.dir, 'store', 2).runs.length, 1);
  assert.equal(subjects(cwd)[0], 'Add brief');
});

test('the worker can run the verify commands itself, within a budget', async t => {
  const { cwd, id } = await readyRun(t, withCheck);
  let attempts = 0;
  const run = await apply(cwd, id, async request => {
    if (request.input.unit.id !== 'store') return happyWorker(request);
    attempts++;
    assert.ok(request.checks);
    request.editing.writeFile('src/store.ts', 'export const broken = true;\n');
    const failing = await request.checks.run();
    assert.deepEqual(failing.runs.map(entry => [entry.passed, entry.exitCode]), [[false, 3]]);
    assert.match(failing.runs[0]?.outputTail ?? '', /expected a saved draft/);
    request.editing.writeFile('src/store.ts', 'export const save = (text: string) => text;\n');
    const fixed = await request.checks.run();
    assert.equal(fixed.runs[0]?.passed, true);
    for (let call = 3; call <= 8; call++) await request.checks.run();
    await assert.rejects(request.checks.run(), /run_checks budget exhausted/);
    return reply('Persist drafts', 'Persist drafts');
  }, { verify: ['node check.mjs'] });
  assert.equal(run.apply?.status, 'applied', run.apply?.note);
  assert.equal(attempts, 1);
});

test('without verify commands the worker gets no checks and the gates warn that nothing ran', async t => {
  const { cwd, id } = await readyRun(t);
  const run = await apply(cwd, id, request => {
    assert.equal(request.checks, undefined);
    assert.equal(request.input.verifyCommands, undefined);
    return happyWorker(request);
  });
  assert.equal(run.apply?.status, 'applied');
  const report = gateReport(run.dir, 'store', 1);
  assert.deepEqual(report.runs, []);
  assert.match(report.warnings[0].detail, /no verify commands were given/);
});

test('a verify command that runs too long is stopped, with its child processes, and fails the gate', async t => {
  const { cwd, id } = await readyRun(t);
  const begun = Date.now();
  const run = await apply(cwd, id, ({ editing }) => {
    editing.writeFile('src/store.ts', 'export const save = (text: string) => text;\n');
    return reply('Persist drafts', 'Persist drafts');
  }, { verify: ['node -e "setInterval(() => {}, 1000)" & node -e "setInterval(() => {}, 1000)"'], verifyTimeout: 1 });
  assert.ok(Date.now() - begun < 20000);
  assert.equal(run.apply?.status, 'blocked');
  const report = gateReport(run.dir, 'store', 2);
  assert.equal(report.runs[0].timedOut, true);
  assert.match(report.findings[0].detail, /^timed out: /);
});

test('the command runner reports exit codes, output, and a missing program', async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'pipilot-verify-')));
  try {
    const ok = await Effect.runPromise(runCommand(cwd, 'node -e "console.log(process.env.CI)"', 30));
    assert.deepEqual([ok.exitCode, ok.timedOut, ok.outputTail.trim()], [0, false, '1']);
    const missing = await Effect.runPromise(runCommand(cwd, 'definitely-not-a-real-program-xyz', 30));
    assert.notEqual(missing.exitCode, 0);
    assert.match(missing.outputTail, /not found/);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('files a verify command creates outside the scope block the unit and point at .gitignore', async t => {
  const { cwd, id } = await readyRun(t);
  const run = await apply(cwd, id, ({ editing }) => {
    editing.writeFile('src/store.ts', 'export const save = (text: string) => text;\n');
    return reply('Persist drafts', 'Persist drafts');
  }, { verify: ['node -e "require(\'fs\').writeFileSync(\'coverage.txt\', \'x\')"'] });
  assert.equal(run.apply?.status, 'blocked');
  assert.match(run.apply?.note ?? '', /coverage\.txt.*ignore them in \.gitignore/);
});

test('verify settings are fixed when apply starts and are validated', async t => {
  const { cwd, id } = await readyRun(t, withCheck);
  await assert.rejects(apply(cwd, id, () => assert.fail(), { verify: ['a\nb'] }), /--verify commands/);
  await assert.rejects(apply(cwd, id, () => assert.fail(), { verify: Array.from({ length: 9 }, () => 'true') }), /at most 8/);
  await assert.rejects(apply(cwd, id, () => assert.fail(), { verifyTimeout: 30 }), /needs at least one --verify/);
  await assert.rejects(apply(cwd, id, () => assert.fail(), { verify: ['true'], verifyTimeout: 0 }), /from 1 to 3600/);
  assert.equal(status(cwd, id).apply, undefined);
  const blocked = await apply(cwd, id, ({ editing }) => {
    editing.writeFile('src/store.ts', 'export const broken = true;\n');
    return reply('Persist drafts', 'Persist drafts');
  }, { verify: ['node check.mjs'] });
  assert.equal(blocked.apply?.status, 'blocked');
  await assert.rejects(apply(cwd, id, () => assert.fail(), { verify: ['true'] }), /model, verify and parallel settings are fixed/);
  await assert.rejects(apply(cwd, id, () => assert.fail(), { verify: ['node check.mjs'], verifyTimeout: 5 }), /settings are fixed/);
  const run = await apply(cwd, id, request => {
    if (request.input.unit.id === 'store') request.editing.writeFile('src/store.ts', 'export const save = (text: string) => text;\n');
    return request.input.unit.id === 'store' ? reply('Persist drafts', 'Persist drafts') : happyWorker(request);
  }, { verify: ['node check.mjs'] });
  assert.equal(run.apply?.status, 'applied', run.apply?.note);
  assert.deepEqual(run.apply?.verify, ['node check.mjs']);
});

test('each unit is audited before its commit, then the whole change gets a final audit', async t => {
  const { cwd, id } = await readyRun(t);
  const audits: AuditRequest[] = [];
  const run = await apply(cwd, id, happyWorker, {
    audit: request => {
      audits.push(request);
      assert.equal('writeFile' in request.reading, false);
      assert.match(request.reading.readFile('README.md').text, /Drafts/);
      return audit('pass', [], [`looked at ${request.input.kind}`]);
    },
  });
  assert.equal(run.apply?.status, 'applied', run.apply?.note);
  assert.deepEqual(audits.map(request => [request.input.kind, request.input.units.map(unit => unit.id).join()]), [['unit', 'store'], ['unit', 'cli'], ['final', 'store,cli']]);
  const [store, , final] = audits.map(request => request.input);
  assert.deepEqual(store?.requirements, [{ id: 'R1', text: 'Save drafts' }]);
  assert.deepEqual(store?.invariants, [{ id: 'INV1', text: 'A saved draft is never lost' }]);
  assert.deepEqual(store?.changedFiles, ['src/store.ts', 'test/store.test.ts']);
  assert.match(store?.diff ?? '', /\+export const save/);
  assert.equal(store?.units[0]?.report, 'Persist drafts in memory');
  assert.deepEqual(store?.warnings.map(warning => warning.gate), ['run', 'leakage']);
  assert.match(store?.warnings[1]?.detail ?? '', /plan ID store/);
  assert.equal(final?.requirements.length, 2);
  assert.deepEqual(final?.units.map(unit => unit.outcome), ['committed', 'committed']);
  assert.match(final?.diff ?? '', /src\/cli\.ts[\s\S]*src\/store\.ts|src\/store\.ts[\s\S]*src\/cli\.ts/);
  assert.doesNotMatch(final?.diff ?? '', /\.pipilot/);
  assert.equal(final?.diffTruncated, false);
  assert.ok(existsSync(join(run.dir, 'apply/store/audit-1.json')));
  const finalReport = JSON.parse(readFileSync(join(run.dir, 'apply/final-1.json'), 'utf8'));
  assert.equal(finalReport.passed, true);
  assert.ok(finalReport.warnings.some((warning: { detail: string }) => warning.detail === 'looked at final'));
  assert.equal(run.apply?.final?.status, 'passed');
  assert.match(run.apply?.note ?? '', /final check passed/);
});

test('audit findings go back to the implementer once, and a second failed audit blocks the unit', async t => {
  const { cwd, id } = await readyRun(t);
  const findings: UnitRequest['input'][] = [];
  const blocked = await apply(cwd, id, request => {
    if (request.input.unit.id === 'store') findings.push(request.input);
    return happyWorker(request);
  }, {
    audit: ({ input }) => input.kind === 'unit' && input.units[0]?.id === 'store'
      ? audit('fail', [{ path: 'test/store.test.ts', detail: 'the test never calls save' }])
      : audit('pass'),
  });
  assert.equal(findings.length, 2);
  assert.deepEqual(findings[1]?.findings, [{ gate: 'audit', path: 'test/store.test.ts', detail: 'the test never calls save' }]);
  assert.equal(blocked.apply?.status, 'blocked');
  assert.match(blocked.apply?.note ?? '', /store: audit failed after a repair attempt; see apply\/store\/audit-2\.json/);
  assert.equal(subjects(cwd)[0], 'Add brief');
  assert.equal(git(cwd, 'diff', '--cached', '--name-only'), '');
  assert.ok(existsSync(join(cwd, 'test/store.test.ts')));
  const run = await apply(cwd, id, happyWorker);
  assert.equal(run.apply?.status, 'applied', run.apply?.note);
});

test('an audit that fails to answer is retried without implementing the unit again', async t => {
  const { cwd, id } = await readyRun(t);
  let implemented = 0;
  const counting: UnitCallback = request => { implemented++; return happyWorker(request); };
  const first = await apply(cwd, id, counting, { audit: () => { throw new Error('audit provider down'); } });
  assert.equal(first.apply?.units[0]?.status, 'auditing');
  assert.match(first.apply?.note ?? '', /store audit: audit provider down/);
  const invalid = await apply(cwd, id, counting, { audit: () => JSON.stringify({ verdict: 'fail', findings: [], notes: [] }) });
  assert.equal(invalid.apply?.status, 'blocked');
  assert.match(invalid.apply?.note ?? '', /Worker failure budget exhausted/);
  const run = await apply(cwd, id, counting);
  assert.equal(run.apply?.status, 'applied', run.apply?.note);
  assert.equal(implemented, 2);
});

test('a failed final check blocks, and apply reruns only the final check after you commit a fix', async t => {
  const { cwd, id } = await readyRun(t);
  const log = join(cwd, '..', `${id}-verify.log`);
  t.after(() => rmSync(log, { force: true }));
  const verify = [`node -e "require('fs').appendFileSync(process.argv[1], 'x')" ${log}`];
  let finals = 0;
  const finalAudit = (verdict: 'pass' | 'fail'): AuditCallback => ({ input }) => {
    if (input.kind !== 'final') return audit('pass');
    finals++;
    return verdict === 'pass' ? audit('pass') : audit('fail', [{ detail: 'printing ignores saved drafts' }]);
  };
  const blocked = await apply(cwd, id, happyWorker, { verify, audit: finalAudit('fail') });
  assert.equal(blocked.apply?.status, 'blocked');
  assert.equal(blocked.apply?.final?.status, 'failed');
  assert.match(blocked.apply?.note ?? '', /Final audit found 1 problem\(s\); see apply\/final-1\.json\. Fix and commit/);
  assert.equal(readFileSync(log, 'utf8'), 'xxx');

  writeFileSync(join(cwd, 'src', 'cli.ts'), 'console.log("draft");\n');
  await assert.rejects(apply(cwd, id, () => assert.fail('units are done')), /before the final check: src\/cli\.ts/);
  writeFileSync(join(cwd, 'src', 'cli.ts'), '// TODO: read the store\nconsole.log("draft");\n');
  git(cwd, 'commit', '-q', '-am', 'Print the draft');
  const flagged = await apply(cwd, id, () => assert.fail('units are done'), { audit: finalAudit('pass') });
  assert.equal(flagged.apply?.status, 'blocked');
  assert.equal(finals, 1);
  const report = JSON.parse(readFileSync(join(flagged.dir, 'apply/final-2.json'), 'utf8'));
  assert.deepEqual(report.findings.map((finding: { gate: string; path?: string }) => [finding.gate, finding.path]), [['static', 'src/cli.ts']]);

  writeFileSync(join(cwd, 'src', 'cli.ts'), 'import { save } from "./store.ts";\nconsole.log(save("draft"));\n');
  git(cwd, 'commit', '-q', '-am', 'Read the draft from the store');
  const run = await apply(cwd, id, () => assert.fail('units are done'), { audit: finalAudit('pass') });
  assert.equal(run.apply?.status, 'applied', run.apply?.note);
  assert.equal(run.apply?.final?.attempts, 3);
  assert.equal(finals, 2);
  assert.equal(readFileSync(log, 'utf8'), 'xxxxx');
});

test('the final check fails when a commit message in the range names the planning tool', async t => {
  const { cwd, id } = await readyRun(t);
  const blocked = await apply(cwd, id, happyWorker, { audit: ({ input }) => input.kind === 'final' ? audit('fail', [{ detail: 'missing reload' }]) : audit('pass') });
  assert.equal(blocked.apply?.status, 'blocked');
  writeFileSync(join(cwd, 'src', 'cli.ts'), 'console.log("ok");\n');
  git(cwd, 'commit', '-q', '-am', 'Fix what PiPilot flagged');
  const run = await apply(cwd, id, () => assert.fail('units are done'), { audit: () => assert.fail('code findings skip the audit') });
  assert.equal(run.apply?.status, 'blocked');
  assert.match(run.apply?.note ?? '', /Final check failed with 1 finding/);
});

const widePlan: Plan = {
  requirements: [{ id: 'R1', text: 'Save drafts' }, { id: 'R2', text: 'Print drafts' }, { id: 'R3', text: 'Sign in' }],
  invariants: [],
  units: [
    { id: 'store', summary: 'Persist drafts', requires: ['R1'], invariants: [], scope: ['src/store.ts'], dependsOn: [], checks: ['A reopened draft matches'] },
    { id: 'auth', summary: 'Sign users in', requires: ['R3'], invariants: [], scope: ['src/auth.ts'], dependsOn: [], checks: ['A wrong password is refused'] },
    { id: 'cli', summary: 'Print saved drafts', requires: ['R2'], invariants: [], scope: ['src/cli.ts'], dependsOn: ['store'], checks: ['Printing shows the saved draft'] },
  ],
};
const wideReplies: Partial<Record<WorkerStage, string>> = {
  ...designReplies,
  intake: JSON.stringify({ requirements: widePlan.requirements, questions: [] }),
  synthesize: JSON.stringify({ design: 'Store, auth, and a CLI.', plan: widePlan }),
};
const wideSources: Record<string, string> = {
  store: 'export const save = (text: string) => text;\n',
  auth: 'export const signIn = (password: string) => password.length > 8;\n',
  cli: 'import { save } from "./store.ts";\nconsole.log(save("draft"));\n',
};
const wideSubjects: Record<string, string> = { store: 'Persist drafts', auth: 'Check passwords on sign-in', cli: 'Print drafts from the command line' };
const wideWorker: UnitCallback = ({ input, editing }) => {
  const id = input.unit.id;
  editing.writeFile(`src/${id === 'store' ? 'store' : id === 'auth' ? 'auth' : 'cli'}.ts`, wideSources[id] ?? '');
  return reply(`Add ${id}`, wideSubjects[id] ?? '');
};

function barrier(size: number) {
  let waiting = 0, release = () => {};
  const opened = new Promise<void>(resolve => { release = resolve; });
  return async () => {
    if (++waiting >= size) release();
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the other worker never started')), 5000).unref());
    await Promise.race([opened, timeout]);
  };
}

test('with --parallel, independent units are implemented and audited at the same time, and committed one by one', async t => {
  const { cwd, id } = await readyRun(t, undefined, wideReplies);
  const implementing = barrier(2), auditing = barrier(2);
  const order: string[] = [];
  const run = await apply(cwd, id, async request => {
    order.push(`implement ${request.input.unit.id}`);
    if (request.input.unit.id !== 'cli') await implementing();
    return wideWorker(request);
  }, {
    parallel: 2,
    audit: async ({ input }) => {
      if (input.kind === 'unit' && input.units[0]?.id !== 'cli') {
        assert.deepEqual(input.changedFiles, [`src/${input.units[0]?.id}.ts`]);
        await auditing();
      }
      return audit('pass');
    },
  });
  assert.equal(run.apply?.status, 'applied', run.apply?.note);
  assert.equal(run.apply?.parallel, 2);
  assert.deepEqual(order, ['implement store', 'implement auth', 'implement cli']);
  assert.deepEqual(subjects(cwd).slice(0, 3), ['Print drafts from the command line', 'Check passwords on sign-in', 'Persist drafts']);
  for (const [ref, file] of [['HEAD~2', 'src/store.ts'], ['HEAD~1', 'src/auth.ts'], ['HEAD', 'src/cli.ts']]) {
    assert.equal(git(cwd, 'show', '--name-only', '--format=', ref ?? ''), file);
  }
});

test('without --parallel, units run one at a time', async t => {
  const { cwd, id } = await readyRun(t, undefined, wideReplies);
  let running = 0, peak = 0;
  const run = await apply(cwd, id, async request => {
    peak = Math.max(peak, ++running);
    await new Promise(resolve => setTimeout(resolve, 20));
    running--;
    return wideWorker(request);
  });
  assert.equal(run.apply?.status, 'applied', run.apply?.note);
  assert.equal(peak, 1);
  assert.equal(run.apply?.parallel, undefined);
});

test('a unit that blocks does not hold back a unit from the same wave that passed', async t => {
  const { cwd, id } = await readyRun(t, undefined, wideReplies);
  const blocked = await apply(cwd, id, request => {
    if (request.input.unit.id !== 'auth') return wideWorker(request);
    request.editing.writeFile('src/auth.ts', '// TODO: check the password\nexport const signIn = () => true;\n');
    return reply('Add auth', 'Check passwords on sign-in');
  }, { parallel: 2 });
  assert.equal(blocked.apply?.status, 'blocked');
  assert.deepEqual(blocked.apply?.units.map(unit => [unit.id, unit.status]), [['store', 'committed'], ['auth', 'blocked'], ['cli', 'pending']]);
  assert.equal(subjects(cwd)[0], 'Persist drafts');
  assert.match(readFileSync(join(cwd, 'src/auth.ts'), 'utf8'), /TODO/);
  const gates = JSON.parse(readFileSync(join(blocked.dir, 'apply/auth/gates-2.json'), 'utf8'));
  assert.deepEqual(gates.findings.map((finding: { gate: string }) => finding.gate), ['static']);
  const run = await apply(cwd, id, wideWorker);
  assert.equal(run.apply?.status, 'applied', run.apply?.note);
  assert.deepEqual(subjects(cwd).slice(0, 3), ['Print drafts from the command line', 'Check passwords on sign-in', 'Persist drafts']);
});

test('an interrupted wave keeps every worker\'s files, and the next apply continues both units from them', async t => {
  const { cwd, id } = await readyRun(t, undefined, wideReplies);
  const controller = new AbortController();
  const started = barrier(2);
  await assert.rejects(apply(cwd, id, async ({ input, editing, signal }) => {
    editing.writeFile(`src/${input.unit.id}.ts`, wideSources[input.unit.id] ?? '');
    await started();
    if (input.unit.id === 'auth') return reply('Add auth', 'Check passwords on sign-in');
    setTimeout(() => controller.abort(), 10);
    return new Promise<string>((_, reject) => signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true }));
  }, { parallel: 2, signal: controller.signal }));
  const interrupted = status(cwd, id);
  assert.deepEqual(interrupted.apply?.units.map(unit => unit.status), ['pending', 'pending', 'pending']);
  const resumed: Array<[string, ReadonlyArray<string> | undefined]> = [];
  const run = await apply(cwd, id, request => {
    resumed.push([request.input.unit.id, request.input.pendingChanges]);
    return wideWorker(request);
  });
  assert.equal(run.apply?.status, 'applied', run.apply?.note);
  assert.deepEqual(resumed, [['store', ['src/store.ts']], ['auth', ['src/auth.ts']], ['cli', undefined]]);
});

test('parallel workers never run the verify commands at the same time', async t => {
  const { cwd, id } = await readyRun(t, undefined, wideReplies);
  const lock = join(cwd, '..', `${id}-verify.lock`);
  t.after(() => rmSync(lock, { force: true }));
  const verify = [`node -e "const f = require('fs'); try { f.writeFileSync(process.argv[1], '', { flag: 'wx' }) } catch { process.exit(9) } setTimeout(() => f.unlinkSync(process.argv[1]), 200)" ${lock}`];
  const together = barrier(2);
  const results: boolean[] = [];
  const run = await apply(cwd, id, async request => {
    if (request.input.unit.id !== 'cli') {
      await together();
      const checked = await request.checks?.run();
      results.push(checked?.runs.every(entry => entry.passed) ?? false);
    }
    return wideWorker(request);
  }, { parallel: 2, verify });
  assert.equal(run.apply?.status, 'applied', run.apply?.note);
  assert.deepEqual(results, [true, true]);
});

test('a verify failure during a wave names the other units\' files that were present', async t => {
  const { cwd, id } = await readyRun(t, undefined, wideReplies);
  const verify = [`node -e "process.exit(require('fs').existsSync('src/auth.ts') ? 4 : 0)"`];
  const run = await apply(cwd, id, wideWorker, { parallel: 2, verify });
  assert.equal(run.apply?.status, 'blocked');
  const gates = JSON.parse(readFileSync(join(run.dir, 'apply/store/gates-1.json'), 'utf8'));
  assert.match(gates.findings[0].detail, /^exit 4: [\s\S]*Other units in this wave also had uncommitted changes during this run: src\/auth\.ts/);
});

test('--parallel is validated and fixed when apply starts', async t => {
  const { cwd, id } = await readyRun(t, undefined, wideReplies);
  for (const parallel of [0, 9, 1.5]) {
    await assert.rejects(apply(cwd, id, () => assert.fail(), { parallel }), /Expected --parallel from 1 to 8/);
  }
  const blocked = await apply(cwd, id, () => 'not json', { parallel: 3 });
  assert.equal(blocked.apply?.parallel, 3);
  await assert.rejects(apply(cwd, id, () => assert.fail(), { parallel: 2 }), /parallel settings are fixed/);
  const run = await apply(cwd, id, wideWorker, { parallel: 3 });
  assert.equal(run.apply?.status, 'applied', run.apply?.note);
});
