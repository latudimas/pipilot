import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import { parseReply } from '../lib/contract.ts';
import { WorkerTruncated } from '../lib/errors.ts';
import { advance, advanceEffect, list, RunObserver, StageWorker, start, status } from '../lib/run.ts';

const intake = { requirements: [{ id: 'R1', text: 'Keep drafts' }], questions: [] };
const intakeJson = JSON.stringify(intake, null, 2);

function workspace(t: TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'pipilot-hardening-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'brief.md'), 'Keep drafts');
  return cwd;
}

for (const [label, text] of [
  ['json fence', '```json\n' + intakeJson + '\n```'],
  ['bare fence with surrounding whitespace', '\n  ```\n' + intakeJson + '\n```  \n'],
  ['uppercase fence with CRLF', '```JSON\r\n' + intakeJson + '\r\n```'],
] as const) test(`accept a reply wrapped in one outer fence: ${label}`, () => assert.deepEqual(parseReply(text, 'intake'), intake));

for (const [label, text] of [
  ['prose before the fence', 'Here is the result:\n```json\n' + intakeJson + '\n```'],
  ['two fenced blocks', '```json\n' + intakeJson + '\n```\n```json\n' + intakeJson + '\n```'],
  ['unclosed fence', '```json\n' + intakeJson],
  ['fence on the same line as JSON', '```json ' + intakeJson + '```'],
] as const) test(`reject a reply that is not exactly one fenced object: ${label}`, () => assert.throws(() => parseReply(text, 'intake'), /malformed JSON/));

test('a truncated reply never spends a retry and says what to change', async t => {
  const cwd = workspace(t), id = start(cwd, 'brief.md');
  const truncating = StageWorker.of({
    describe: () => Effect.succeed(undefined),
    run: () => Effect.fail(new WorkerTruncated({ message: 'fixture/model reply was cut off at its 4096-token output limit' })),
  });
  const once = () => Effect.runPromise(advanceEffect(cwd, id).pipe(
    Effect.provideService(StageWorker, truncating),
    Effect.provideService(RunObserver, () => {}),
  ));
  for (let attempt = 0; attempt < 3; attempt++) {
    const run = await once();
    assert.equal(run.stage, 'intake');
    assert.equal(run.failures, 0);
    assert.match(run.note, /cut off at its 4096-token output limit\. No retry was spent/);
  }
  const recovered = await advance(cwd, id, ({ stage }) => stage === 'intake' ? '```json\n' + intakeJson + '\n```' : 'not json');
  assert.equal(recovered.stage, 'synthesize');
  assert.equal(recovered.failures, 1);
});

test('list shows every run newest first and reports unreadable runs without failing', async t => {
  const cwd = workspace(t);
  assert.deepEqual(list(cwd), []);
  const first = start(cwd, 'brief.md');
  await new Promise(resolve => setTimeout(resolve, 5));
  const second = start(cwd, 'brief.md');
  const broken = '00000000-0000-4000-8000-000000000000';
  mkdirSync(join(cwd, '.pipilot', 'runs', broken));
  writeFileSync(join(cwd, '.pipilot', 'runs', 'notes.txt'), 'not a run');
  const runs = list(cwd);
  assert.deepEqual(runs.map(run => run.id), [second, first, broken]);
  assert.ok('stage' in runs[0] && runs[0].stage === 'intake' && runs[0].startedAt === status(cwd, second).startedAt);
  assert.ok('error' in runs[2]);
});

test('list refuses a symlinked runs directory', t => {
  const cwd = workspace(t);
  mkdirSync(join(cwd, '.pipilot'));
  symlinkSync(tmpdir(), join(cwd, '.pipilot', 'runs'));
  assert.throws(() => list(cwd), /Unsafe run directory/);
});
