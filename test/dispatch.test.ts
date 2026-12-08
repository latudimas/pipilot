import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import { checkDispatch, resolveDispatch, type DispatchSetting, type ModelCatalog, type WorkerModel } from '../lib/dispatch.ts';
import { advance, start, status } from '../lib/run.ts';
import type { WorkerStage } from '../lib/contract.ts';

const models = [
  { provider: 'anthropic', id: 'claude-opus-5-5' },
  { provider: 'openrouter', id: 'qwen/qwen3-coder:exacto' },
  { provider: 'local', id: 'no-credentials' },
];
const catalog: ModelCatalog = {
  find: (provider, id) => models.find(model => model.provider === provider && model.id === id),
  usable: model => model.provider !== 'local',
};
const resolve = (...settings: DispatchSetting[]) => Effect.runSync(resolveDispatch(settings, catalog));
const model = (value: string): DispatchSetting => ({ flag: '--model', value });
const thinking = (value: string): DispatchSetting => ({ flag: '--thinking', value });

test('no dispatch flags leave every stage on the session model', () => assert.equal(resolve(), undefined));

test('a thinking suffix is split from the model only when the full id is unknown', () => {
  assert.deepEqual(resolve(model('review=anthropic/claude-opus-5-5:high'), model('explore=openrouter/qwen/qwen3-coder:exacto')), {
    review: { model: { provider: 'anthropic', id: 'claude-opus-5-5' }, thinking: 'high' },
    explore: { model: { provider: 'openrouter', id: 'qwen/qwen3-coder:exacto' } },
  });
});

test('thinking-only settings keep the session model and accept the cross-check spelling', () => {
  assert.deepEqual(resolve(thinking('cross-check=low'), thinking('synthesize=max'), model('synthesize=anthropic/claude-opus-5-5')), {
    cross_check: { thinking: 'low' },
    synthesize: { model: { provider: 'anthropic', id: 'claude-opus-5-5' }, thinking: 'max' },
  });
});

for (const [label, settings, pattern] of [
  ['unknown stage', [model('draft=anthropic/claude-opus-5-5')], /stage of intake/],
  ['missing provider', [model('review=claude-opus-5-5')], /provider>\/<model-id>/],
  ['unknown model', [model('review=anthropic/claude-haiku')], /Unknown model/],
  ['missing credentials', [model('review=local/no-credentials')], /no configured credentials/],
  ['invalid thinking level', [thinking('review=extreme')], /thinking level of off/],
  ['duplicate model', [model('review=anthropic/claude-opus-5-5'), model('review=anthropic/claude-opus-5-5')], /Duplicate --model/],
  ['thinking set twice', [model('review=anthropic/claude-opus-5-5:high'), thinking('review=low')], /set twice/],
] as const) test(`reject dispatch: ${label}`, () => assert.throws(() => resolve(...settings), pattern));

test('resume refuses a run whose dispatched model lost its credentials', () => {
  const dispatch = { review: { model: { provider: 'local', id: 'no-credentials' } } };
  assert.throws(() => Effect.runSync(checkDispatch(dispatch, catalog)), /no longer available/);
  Effect.runSync(checkDispatch({ review: { model: models[0] } }, catalog));
});

const plan = { requirements: [{ id: 'R1', text: 'Keep drafts' }], invariants: [], units: [{ id: 'save', summary: 'Persist drafts', requires: ['R1'], invariants: [], scope: ['src/drafts.ts'], dependsOn: [], checks: ['Reload a saved draft'] }] };
const replies: Partial<Record<WorkerStage, string>> = {
  intake: JSON.stringify({ requirements: plan.requirements, questions: [] }),
  synthesize: JSON.stringify({ design: 'Store drafts locally.', plan }),
  review: JSON.stringify({ verdict: 'approve', report: 'R1 has a reload check.' }),
};

test('frozen dispatch reaches each stage and every artifact records the model that wrote it', async t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'pipilot-dispatch-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'brief.md'), 'Keep drafts');
  const reviewer = { model: { provider: 'anthropic', id: 'claude-opus-5-5' }, thinking: 'high' as const };
  const id = start(cwd, 'brief.md', [], { dispatch: { review: reviewer, synthesize: { thinking: 'max' } } });
  const session: WorkerModel = { provider: 'session', id: 'default', thinking: 'medium' };
  const describe = (dispatch?: { model?: { provider: string; id: string }; thinking?: WorkerModel['thinking'] }): WorkerModel => ({
    ...(dispatch?.model ?? session), thinking: dispatch?.thinking ?? session.thinking,
  });
  const seen: Array<[WorkerStage, unknown]> = [];
  const run = await advance(cwd, id, ({ stage, dispatch }) => {
    seen.push([stage, dispatch]);
    return replies[stage] ?? assert.fail(`Unexpected stage ${stage}`);
  }, undefined, { describe });
  assert.equal(run.stage, 'ready', run.note);
  assert.deepEqual(seen, [['intake', undefined], ['synthesize', { thinking: 'max' }], ['review', reviewer]]);
  assert.deepEqual(run.producedBy?.['intake.json'], session);
  assert.deepEqual(run.producedBy?.['r1/plan.json'], { ...session, thinking: 'max' });
  assert.deepEqual(run.producedBy?.['r1/REVIEW.md'], { provider: 'anthropic', id: 'claude-opus-5-5', thinking: 'high' });
  assert.deepEqual(run.lastWorker, run.producedBy?.['r1/REVIEW.md']);
  assert.match(readFileSync(join(run.dir, 'r1/REVIEW.md'), 'utf8'),
    /^# Verdict: approve\n\nDesign: session\/default · thinking max\. Review: anthropic\/claude-opus-5-5 · thinking high\.\n\nR1/);
});

test('a failed stage records the model that failed without attributing artifacts to it', async t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'pipilot-dispatch-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'brief.md'), 'Keep drafts');
  const id = start(cwd, 'brief.md');
  const failing: WorkerModel = { provider: 'session', id: 'flaky' };
  const run = await advance(cwd, id, () => { throw new Error('provider overloaded'); }, undefined, { describe: () => failing });
  assert.equal(run.stage, 'intake');
  assert.match(run.note, /provider overloaded/);
  assert.deepEqual(run.lastWorker, failing);
  assert.equal(run.producedBy, undefined);
  assert.equal(status(cwd, id).failures, 1);
});
