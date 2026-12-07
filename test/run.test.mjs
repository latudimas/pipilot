import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { advance, start, status } from '../lib/run.mjs';
import { validatePlan } from '../lib/contract.mjs';

const plan = { requirements: [{id:'R1',text:'Keep drafts'}], units:[{id:'save', summary:'Persist drafts',requires:['R1'],dependsOn:[],checks:['Reopen the app and read the same draft']}] };
const draft = JSON.stringify({design:'Store drafts locally.',plan});
const review = verdict => JSON.stringify({verdict,report:'R1: check persistence on reopen.'});
function workspace(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'pipilot-test-')));
  t.after(() => rmSync(cwd,{recursive:true,force:true}));
  writeFileSync(join(cwd,'brief.md'),'Keep drafts');
  return cwd;
}
test('review sees the immutable input snapshot and exact plan, with no draft conversation', async t => {
  const cwd = workspace(t), id = start(cwd,'brief.md');
  writeFileSync(join(cwd,'brief.md'),'new source');
  const stages = [];
  const result = await advance(cwd,id,async ({stage,input}) => {
    stages.push(stage); assert.equal(input.brief.text,'Keep drafts');
    if (stage === 'draft') return draft;
    assert.deepEqual(input.plan,plan); assert.equal(input.previous,undefined); return review('approve');
  });
  assert.equal(result.stage,'ready'); assert.deepEqual(stages,['draft','review']);
  assert.deepEqual(JSON.parse(readFileSync(join(result.dir,'r1/plan.json'))),plan);
  assert.equal((await advance(cwd,id,()=>assert.fail('terminal state must not call model'))).stage,'ready');
});
test('changed accepted artifact makes status and resume stale', async t => {
  const cwd=workspace(t), id=start(cwd,'brief.md');
  const result=await advance(cwd,id,({stage})=>stage==='draft'?draft:review('approve'));
  writeFileSync(join(result.dir,'r1/plan.json'),'{}');
  assert.equal(status(cwd,id).stage,'stale');
  assert.equal((await advance(cwd,id,()=>assert.fail())).stage,'stale');
});
test('rejected design routes once with feedback, preserving original revision',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');let n=0;
  const result=await advance(cwd,id,({stage,input})=>{
    n++; if(n===3) assert.match(input.previous.feedback,/Verdict: revise/);
    return stage==='draft'?draft:review(n===2?'revise':'approve');
  });
  assert.equal(n,4);assert.equal(result.stage,'ready');assert.equal(result.revision,2);
  assert.match(readFileSync(join(result.dir,'r1/REVIEW.md'),'utf8'),/revise/);
});
test('persistent rejection blocks rather than looping',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');
  const r=await advance(cwd,id,({stage})=>stage==='draft'?draft:review('revise'));
  assert.equal(r.stage,'blocked');assert.match(r.note,/budget/);
});
test('invalid responses are bounded and do not advance to review',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');let n=0;
  const bad=()=>{n++;return '{"plan":{}}'};
  assert.equal((await advance(cwd,id,bad)).stage,'draft');
  assert.equal((await advance(cwd,id,bad)).stage,'blocked');
  await advance(cwd,id,bad);assert.equal(n,2);
});
test('transient provider failure during review retries only review',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');
  const first=await advance(cwd,id,({stage})=>{if(stage==='draft')return draft;throw new Error('provider unavailable')});
  assert.equal(first.stage,'review');assert.match(first.note,/provider unavailable/);
  const calls=[];const final=await advance(cwd,id,({stage})=>{calls.push(stage);return review('approve')});
  assert.deepEqual(calls,['review']);assert.equal(final.stage,'ready');
});
test('a missing decision is a blocker, not an execution error',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');
  const r=await advance(cwd,id,()=>JSON.stringify({blocked:'Which storage backend?'}));
  assert.equal(r.stage,'blocked');assert.match(readFileSync(join(r.dir,'BLOCKED.md'),'utf8'),/backend/);
});
test('process exit during review releases lock; resume skips accepted draft',async t=>{
  const cwd=workspace(t), id=start(cwd,'brief.md');
  const code=`import {advance} from ${JSON.stringify(new URL('../lib/run.mjs',import.meta.url).href)}; await advance(${JSON.stringify(cwd)},${JSON.stringify(id)},({stage})=>{if(stage==='review')process.exit(42);return ${JSON.stringify(draft)}})`;
  const p=spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8'});
  assert.equal(p.status,42,p.stderr); assert.equal(status(cwd,id).stage,'review');
  const r=await advance(cwd,id,({stage})=>{assert.equal(stage,'review');return review('approve')});assert.equal(r.stage,'ready');
});
test('only one controller may work on a run at once',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');let release;
  const gate=new Promise(resolve=>{release=resolve});
  const first=advance(cwd,id,async ({stage})=>{await gate;return stage==='draft'?draft:review('approve')});
  try { assert.equal(status(cwd,id).stage,'draft');await assert.rejects(advance(cwd,id,()=>assert.fail()),/already active/); }
  finally {release();}assert.equal((await first).stage,'ready');
});
test('reject paths escaping the workspace or run root',t=>{
  const cwd=workspace(t);symlinkSync('/etc/hosts',join(cwd,'link'));
  assert.throws(()=>start(cwd,'link'),/workspace text file/);assert.throws(()=>status(cwd,'../oops'),/Invalid run ID/);
  symlinkSync(tmpdir(),join(cwd,'.pipilot'));assert.throws(()=>start(cwd,'brief.md'),/Unsafe run directory/);
});
for(const [label,corrupt] of Object.entries({
  cycle:p=>p.units[0].dependsOn.push('save'), dangling:p=>p.units[0].dependsOn.push('other'),
  uncovered:p=>p.requirements.push({id:'R2',text:'Other'}), missingCheck:p=>p.units[0].checks=[],
  duplicate:p=>p.units.push(p.units[0]), unknownRequirement:p=>p.units[0].requires=['Rx'],
}))test(`reject invalid plan: ${label}`,()=>{const p=structuredClone(plan);corrupt(p);assert.throws(()=>validatePlan(p),/Invalid worker result/)});
