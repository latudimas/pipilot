import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { advance, start, status } from '../lib/run.ts';
import { parseReply, validatePlan, type LegacyPlan, type Plan, type Question, type WorkerStage } from '../lib/contract.ts';

const plan: Plan = { requirements: [{id:'R1',text:'Keep drafts'}], invariants: [{id:'INV1',text:'A saved draft is never lost'}], units:[{id:'save', summary:'Persist drafts',requires:['R1'],invariants:['INV1'],scope:['src/drafts'],dependsOn:[],checks:['Reopen the app and read the same draft']}] };
const synthesis = JSON.stringify({design:'Store drafts locally.',plan});
const legacyPlan: LegacyPlan = { requirements: plan.requirements, units:[{id:'save', summary:'Persist drafts',requires:['R1'],dependsOn:[],checks:['Reopen the app and read the same draft']}] };
const legacySynthesis = JSON.stringify({design:'Store drafts locally.',plan:legacyPlan});
const intake = (questions: Question[] = []) => JSON.stringify({ requirements: plan.requirements, questions });
const review = (verdict: string) => JSON.stringify({verdict,report:'R1: check persistence on reopen.'});
const defaults: Partial<Record<WorkerStage, string>> = { intake: intake(), synthesize: synthesis, review: review('approve') };
const happyPath = (stage: WorkerStage) => defaults[stage] ?? assert.fail(`Unexpected stage: ${stage}`);
function workspace(t: TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'pipilot-test-')));
  t.after(() => rmSync(cwd,{recursive:true,force:true}));
  writeFileSync(join(cwd,'brief.md'),'Keep drafts');
  return cwd;
}
test('zero-question intake fast-path uses the immutable brief and evidence, then reviews the exact plan', async t => {
  const cwd = workspace(t);
  writeFileSync(join(cwd,'notes.md'),'Use local storage');
  const id = start(cwd,'brief.md',['notes.md']);
  writeFileSync(join(cwd,'brief.md'),'new source');
  writeFileSync(join(cwd,'notes.md'),'changed evidence');
  const stages: WorkerStage[] = [];
  const result = await advance(cwd,id,async ({stage,input}) => {
    stages.push(stage); assert.equal(input.brief.text,'Keep drafts');
    assert.deepEqual(input.evidence,[{path:'notes.md',text:'Use local storage'}]);
    if (stage === 'synthesize') {
      assert.deepEqual(input.requirements,plan.requirements);
      assert.deepEqual(input.research,[]);
    }
    if (stage === 'review') {
      assert.deepEqual(input.plan,plan);
      assert.equal(input.previous,undefined);
      assert.equal(input.research,undefined);
    }
    return happyPath(stage);
  });
  assert.equal(result.stage,'ready',result.note); assert.deepEqual(stages,['intake','synthesize','review']);
  const storedPlan: unknown = JSON.parse(readFileSync(join(result.dir,'r1/plan.json'),'utf8'));
  assert.deepEqual(storedPlan,plan);
  assert.equal((await advance(cwd,id,()=>assert.fail('terminal state must not call model'))).stage,'ready');
});
test('changed accepted artifact makes status and resume stale', async t => {
  const cwd=workspace(t), id=start(cwd,'brief.md');
  const result=await advance(cwd,id,({stage})=>happyPath(stage));
  writeFileSync(join(result.dir,'r1/plan.json'),'{}');
  assert.equal(status(cwd,id).stage,'stale');
  assert.equal((await advance(cwd,id,()=>assert.fail())).stage,'stale');
});
test('rejected design routes once with feedback, preserving original revision',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');const stages: WorkerStage[]=[];
  const result=await advance(cwd,id,({stage,input})=>{
    stages.push(stage);
    if(stage==='synthesize' && stages.length===4) assert.match(input.previous?.feedback ?? '',/Verdict: revise/);
    return stages.length===3?review('revise_design'):happyPath(stage);
  });
  assert.deepEqual(stages,['intake','synthesize','review','synthesize','review']);
  assert.equal(result.stage,'ready',result.note);assert.equal(result.revision,2);
  assert.match(readFileSync(join(result.dir,'r1/REVIEW.md'),'utf8'),/revise/);
});
test('persistent rejection blocks rather than looping',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');
  const r=await advance(cwd,id,({stage})=>stage==='review'?review('revise_design'):happyPath(stage));
  assert.equal(r.stage,'blocked');assert.match(r.note,/budget/);
});
test('invalid responses are bounded and do not advance to review',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');let n=0;
  const bad=()=>{n++;return '{"plan":{}}'};
  assert.equal((await advance(cwd,id,bad)).stage,'intake');
  assert.equal((await advance(cwd,id,bad)).stage,'blocked');
  await advance(cwd,id,bad);assert.equal(n,2);
});
test('transient provider failure during review retries only review',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');
  const first=await advance(cwd,id,({stage})=>{if(stage==='review')throw new Error('provider unavailable');return happyPath(stage)});
  assert.equal(first.stage,'review');assert.match(first.note,/provider unavailable/);
  const calls: WorkerStage[]=[];const final=await advance(cwd,id,({stage})=>{calls.push(stage);return review('approve')});
  assert.deepEqual(calls,['review']);assert.equal(final.stage,'ready');
});
test('a missing decision is a blocker, not an execution error',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');
  const r=await advance(cwd,id,()=>JSON.stringify({blocked:'Which storage backend?'}));
  assert.equal(r.stage,'blocked');assert.match(readFileSync(join(r.dir,'BLOCKED.md'),'utf8'),/backend/);
});
test('process exit during review releases lock; resume skips accepted synthesis',async t=>{
  const cwd=workspace(t), id=start(cwd,'brief.md');
  const code=`import {advance} from ${JSON.stringify(new URL('../lib/run.ts',import.meta.url).href)}; await advance(${JSON.stringify(cwd)},${JSON.stringify(id)},({stage})=>{if(stage==='review')process.exit(42);return stage==='intake'?${JSON.stringify(intake())}:${JSON.stringify(synthesis)}})`;
  const p=spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8'});
  assert.equal(p.status,42,p.stderr); assert.equal(status(cwd,id).stage,'review');
  const r=await advance(cwd,id,({stage})=>{assert.equal(stage,'review');return review('approve')});assert.equal(r.stage,'ready');
});
test('cancelling an in-flight review aborts the worker, releases the writer lock and preserves the checkpoint', { timeout: 5000 }, async t => {
  const cwd = workspace(t), id = start(cwd, 'brief.md');
  const controller = new AbortController();
  t.after(() => controller.abort());
  const entered = Promise.withResolvers<AbortSignal>();
  const pending = Promise.withResolvers<string>();
  const first = advance(cwd, id, ({ stage, signal }) => {
    if (stage !== 'review') return happyPath(stage);
    entered.resolve(signal);
    return pending.promise;
  }, undefined, { signal: controller.signal });
  const outcome = assert.rejects(first, /interrupt/i);
  const workerSignal = await Promise.race([entered.promise, first.then(() => assert.fail('Expected a pending review'))]);
  assert.equal(status(cwd, id).stage, 'review');
  assert.equal(workerSignal.aborted, false);
  controller.abort();
  await outcome;
  assert.equal(workerSignal.aborted, true);
  const checkpoint = status(cwd, id);
  assert.equal(checkpoint.stage, 'review');
  assert.equal(checkpoint.failures, 0);
  assert.ok(checkpoint.files['r1/plan.json']);
  assert.equal(checkpoint.files['r1/REVIEW.md'], undefined);

  const calls: WorkerStage[] = [];
  const resumed = await advance(cwd, id, ({ stage }) => {
    calls.push(stage);
    return happyPath(stage);
  });
  pending.resolve(review('blocked'));
  await Promise.resolve();
  assert.deepEqual(calls, ['review']);
  assert.equal(resumed.stage, 'ready');
  assert.deepEqual(status(cwd, id), resumed);
});

test('only one controller may work on a run at once',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');let release: () => void = () => assert.fail('Gate not initialized');
  const gate=new Promise<void>(resolve=>{release=resolve});
  const first=advance(cwd,id,async ({stage})=>{await gate;return happyPath(stage)});
  try { assert.equal(status(cwd,id).stage,'intake');await assert.rejects(advance(cwd,id,()=>assert.fail()),/already active/); }
  finally {release();}assert.equal((await first).stage,'ready');
});
const question = (id: string, name: string | number): Question => ({ id, question: `What is the ${name} behavior?`, scope: 'storage.md' });
const questions = [question('Q1','save'), question('Q2','delete')];
const finding = (text: string) => ({ text, citations: [{path:'storage.md',quote:'Draft save and delete'}], assumptions: [], gaps: [] });
const explore = (...findings: unknown[]) => JSON.stringify({findings, transcript:'Untrusted exploration transcript'});
const crossCheck = (verdict: string, notes: string) => JSON.stringify({verdict,notes,transcript:'Untrusted cross-check transcript'});

test('content rejection reruns only its question; synthesis sees only the accepted research and notes',async t=>{
  const cwd = workspace(t);
  writeFileSync(join(cwd,'storage.md'),'Draft save and delete; unrelated notes.');
  const id = start(cwd,'brief.md',['storage.md']);
  const calls: [WorkerStage, string | undefined][] = [];
  const result = await advance(cwd,id,({stage,input,system})=>{
    calls.push([stage,input.question?.id]);
    if (stage === 'intake') return intake(questions);
    if (stage === 'explore') {
      if (input.question?.id === 'Q1') return explore(finding('save observed'));
      if (input.feedback) {
        assert.equal(input.feedback,'Check deletion at restart');
        return explore(finding('correct delete'));
      }
      return explore({...finding('superseded delete claim'), privateNotes:'Not part of the contract'}, finding('disputed delete'));
    }
    if (stage === 'cross_check') {
      assert.match(system,/Independently cross-check/);
      assert.equal(input.evidence?.[0].text,'Draft save and delete; unrelated notes.');
      assert.deepEqual(Object.keys(input).sort(),['brief','evidence','finding','question']);
      assert.ok(input.finding);
      assert.ok(!Object.hasOwn(input.finding,'privateNotes'));
      if (input.finding.text === 'disputed delete') return crossCheck('revise','Check deletion at restart');
      return crossCheck('accept',`Verified: ${input.finding.text}`);
    }
    if (stage === 'synthesize') {
      assert.deepEqual(input,{
        brief:{path:'brief.md',text:'Keep drafts'}, requirements:plan.requirements,
        research:[
          {questionId:'Q1',findings:[{...finding('save observed'),notes:'Verified: save observed'}]},
          {questionId:'Q2',findings:[{...finding('correct delete'),notes:'Verified: correct delete'}]},
        ],
        ...(input.previous && {previous:{design:'Store drafts locally.\n',plan,feedback:'# Verdict: revise_design\n\nR1: check persistence on reopen.\n'}}),
      });
    }
    if (stage === 'review' && calls.length === 10) return review('revise_design');
    return happyPath(stage);
  });
  assert.equal(result.stage,'ready',result.note);
  assert.equal(result.revision,2);
  assert.deepEqual(calls,[
    ['intake',undefined], ['explore','Q1'], ['cross_check','Q1'],
    ['explore','Q2'], ['cross_check','Q2'], ['cross_check','Q2'], ['explore','Q2'], ['cross_check','Q2'],
    ['synthesize',undefined], ['review',undefined], ['synthesize',undefined], ['review',undefined],
  ]);
  assert.ok(result.files['research/q2/a1/cross-check-f2.json']);
  assert.ok(result.files['research/q2/accepted.json']);
});

for (const [label, fail] of Object.entries({
  'a provider error': () => { throw new Error('provider unavailable'); },
  'a malformed verdict': () => crossCheck('approve','Wrong verdict for research'),
})) test(`cross-check resumes the same pending finding after ${label}`,async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');
  const first=await advance(cwd,id,({stage,input})=>{
    if(stage==='intake')return intake([questions[0]]);
    if(stage==='explore')return explore(finding('first'),finding('second'));
    if(input.finding?.text==='first')return crossCheck('accept','First checked');
    return fail();
  });
  assert.equal(first.stage,'cross_check');
  assert.equal(first.failures,1);
  assert.ok(first.files['research/q1/a1/cross-check-f1.json']);
  assert.equal(first.files['research/q1/accepted.json'],undefined);
  const calls: WorkerStage[]=[];
  const result=await advance(cwd,id,({stage,input})=>{
    calls.push(stage);
    if(stage==='cross_check') {
      assert.equal(input.finding?.text,'second');
      return crossCheck('accept','Second checked');
    }
    if(stage==='synthesize') assert.deepEqual(input.research?.[0].findings.map(f=>f.notes),['First checked','Second checked']);
    return happyPath(stage);
  });
  assert.equal(result.stage,'ready',result.note);
  assert.deepEqual(calls,['cross_check','synthesize','review']);
});

for (const verdict of ['revise','blocked']) test(`cross-check ${verdict} cannot bypass the research gate`,async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');
  const calls: WorkerStage[]=[];
  const result=await advance(cwd,id,({stage})=>{
    calls.push(stage);
    if(stage==='intake')return intake([questions[0]]);
    if(stage==='explore')return explore(finding('claim'));
    return crossCheck(verdict,'Source does not support the claim');
  });
  assert.equal(result.stage,'blocked');
  assert.deepEqual(calls,['intake','explore','cross_check',...(verdict==='revise'?['explore','cross_check']:[])]);
  assert.match(readFileSync(join(result.dir,'BLOCKED.md'),'utf8'),/Q1: .*Source does not support the claim/);
  assert.equal(result.files['research/q1/accepted.json'],undefined);
});

test('changing accepted research prevents synthesis on resume',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');
  const result=await advance(cwd,id,({stage})=>{
    if(stage==='intake')return intake([questions[0]]);
    if(stage==='explore')return explore(finding('claim'));
    if(stage==='cross_check')return crossCheck('accept','Checked');
    throw new Error('Pause synthesis');
  });
  assert.equal(result.stage,'synthesize');
  writeFileSync(join(result.dir,'research/q1/accepted.json'),'{}');
  assert.equal((await advance(cwd,id,()=>assert.fail('worker invoked with stale research'))).stage,'stale');
});

test('legacy draft runs still use their frozen prompts and revision route',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');
  const {dir,id: _id,reviewContract: _reviewContract,planContract: _planContract,...current}=status(cwd,id);
  const oldPack=JSON.stringify({shared:'old shared',draft:'old draft',review:'old review'});
  writeFileSync(join(dir,'prompts.json'),oldPack);
  const state={...current,stage:'draft',files:{...current.files,'prompts.json':createHash('sha256').update(oldPack).digest('hex')}};
  const db=new DatabaseSync(join(dir,'journal.sqlite'));
  try { db.prepare('UPDATE events SET state=? WHERE seq=1').run(JSON.stringify(state)); } finally { db.close(); }
  const stages: WorkerStage[]=[];
  const result=await advance(cwd,id,({stage,system})=>{
    stages.push(stage);
    assert.equal(system,`old shared\nold ${stage}`);
    return stage==='draft'?legacySynthesis:review(stages.length===2?'revise':'approve');
  });
  assert.equal(result.stage,'ready',result.note);
  assert.deepEqual(stages,['draft','review','draft','review']);
});

test('runs snapshotted before the plan contract accept their legacy plan shape',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');
  const {dir,id: _id,planContract: _planContract,...current}=status(cwd,id);
  const db=new DatabaseSync(join(dir,'journal.sqlite'));
  try { db.prepare('UPDATE events SET state=? WHERE seq=1').run(JSON.stringify(current)); } finally { db.close(); }
  const result=await advance(cwd,id,({stage,input})=>{
    if(stage==='review')assert.deepEqual(input.plan,legacyPlan);
    return stage==='synthesize'?legacySynthesis:happyPath(stage);
  });
  assert.equal(result.stage,'ready',result.note);
});

test('new runs reject a plan without invariants or write scopes',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');
  const result=await advance(cwd,id,({stage})=>stage==='synthesize'?legacySynthesis:happyPath(stage));
  assert.equal(result.stage,'synthesize');
  assert.match(result.note,/Invalid worker result/);
});

for (const [label,text,stage] of [
  ['malformed JSON','{"requirements":','intake'],
  ['missing questions',JSON.stringify({requirements:plan.requirements}),'intake'],
  ['duplicate question IDs',intake([questions[0],question('Q1','reload')]),'intake'],
  ['duplicate question text',intake([questions[0],{...questions[1],question:'  WHAT is the  SAVE behavior?'}]),'intake'],
  ['no scope',intake([{...questions[0],scope:''}]),'intake'],
  ['too many questions',intake(Array.from({length:9},(_,i)=>question(`Q${i}`,i))),'intake'],
  ['empty findings',explore(),'explore'],
  ['too many findings',explore(...Array.from({length:5},()=>finding('claim'))),'explore'],
  ['missing citation quote',explore({...finding('claim'),citations:[{path:'storage.md'}]}),'explore'],
  ['missing assumptions',explore({...finding('claim'),assumptions:undefined}),'explore'],
  ['missing discrepancy notes',crossCheck('revise',''),'cross_check'],
] as const) test(`reject invalid research result: ${label}`,()=>assert.throws(()=>parseReply(text,stage),/Invalid worker result/));

test('reject paths escaping the workspace or run root',t=>{
  const cwd=workspace(t);symlinkSync('/etc/hosts',join(cwd,'link'));
  assert.throws(()=>start(cwd,'link'),/workspace text file/);assert.throws(()=>status(cwd,'../oops'),/Invalid run ID/);
  symlinkSync(tmpdir(),join(cwd,'.pipilot'));assert.throws(()=>start(cwd,'brief.md'),/Unsafe run directory/);
});
const unit=plan.units[0];
for(const [label,corrupt] of Object.entries({
  cycle:{...plan,units:[{...unit,dependsOn:['save']}]}, dangling:{...plan,units:[{...unit,dependsOn:['other']}]},
  uncovered:{...plan,requirements:[...plan.requirements,{id:'R2',text:'Other'}]}, missingCheck:{...plan,units:[{...unit,checks:[]}]},
  duplicate:{...plan,units:[unit,unit]}, unknownRequirement:{...plan,units:[{...unit,requires:['Rx']}]},
  unknownInvariant:{...plan,units:[{...unit,invariants:['INVx']}]}, unmappedInvariant:{...plan,units:[{...unit,invariants:[]}]},
  duplicateInvariant:{...plan,invariants:[...plan.invariants,...plan.invariants]}, emptyScope:{...plan,units:[{...unit,scope:[]}]},
  escapingScope:{...plan,units:[{...unit,scope:['../src']}]}, trailingSlashScope:{...plan,units:[{...unit,scope:['src/']}]},
  sameScope:{...plan,units:[unit,{...unit,id:'load'}]},
  nestedScope:{...plan,units:[unit,{...unit,id:'load',scope:['src/drafts/load.ts']}]},
} satisfies Record<string, Plan>))test(`reject invalid plan: ${label}`,()=>assert.throws(()=>validatePlan(corrupt),/Invalid worker result/));

test('overlapping write scopes name both units',()=>assert.throws(
  ()=>validatePlan({...plan,units:[unit,{...unit,id:'load',scope:['src/drafts/load.ts']}]}),
  /units save and load share write scope src\/drafts \/ src\/drafts\/load\.ts/,
));

for(const [label,valid] of Object.entries({
  disjointScopes:{...plan,units:[unit,{...unit,id:'load',scope:['src/drafts-legacy']}]},
  directlyOrdered:{...plan,units:[unit,{...unit,id:'load',dependsOn:['save']}]},
  transitivelyOrdered:{...plan,units:[unit,{...unit,id:'index',scope:['src/index.ts'],dependsOn:['save']},{...unit,id:'load',dependsOn:['index']}]},
  noInvariants:{...plan,invariants:[],units:[{...unit,invariants:[]}]},
} satisfies Record<string, Plan>))test(`accept valid plan: ${label}`,()=>validatePlan(valid));
