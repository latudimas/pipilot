import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseReply, type Finding, type IntakeReply, type Question, type WorkerStage } from '../lib/contract.ts';
import { advance, start, status, type Worker } from '../lib/run.ts';

const requirements = [{id:'R1',text:'Retain drafts'}];
const plan = { requirements, invariants: [], units:[{id:'save',summary:'Persist drafts',requires:['R1'],invariants:[],scope:['src/drafts.ts'],dependsOn:[],checks:['Reload a saved draft']}] };
const draft = JSON.stringify({design:'Use local storage.',plan});
const question = (id: string, text: string): Question => ({id,question:text,scope:'Draft storage and recovery'});
const initial = question('Q1','Where is the draft stored?');
const followup = question('Q2','How can writes fail without losing a draft?');
const intake = (...questions: Question[]) => JSON.stringify({requirements,questions});
const review = (verdict: string, fields?: Record<string, unknown>) => JSON.stringify({verdict,report:'Check storage and failure recovery.',...fields});
const explore = (text: string) => JSON.stringify({findings:[{text,citations:[],assumptions:[],gaps:[]}]});
const checked = JSON.stringify({verdict:'accept',notes:'Checked.'});
const defaults: Partial<Record<WorkerStage, string>> = {intake:intake(),synthesize:draft,review:review('approve')};
const ordinary = (stage: WorkerStage) => defaults[stage] ?? assert.fail(`Unexpected stage: ${stage}`);

function workspace(t: TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(),'pipilot-revision-')));
  t.after(() => rmSync(cwd,{recursive:true,force:true}));
  writeFileSync(join(cwd,'brief.md'),'Retain drafts');
  return cwd;
}
function readJson<T>(run: { dir: string }, path: string): T {
  const decoded: unknown = JSON.parse(readFileSync(join(run.dir,path),'utf8'));
  return decoded as T;
}
const add = (cwd: string, id: string, worker: Worker, ...evidencePaths: string[]) => advance(cwd,id,worker,undefined,{evidencePaths});

test('evidence revision appends research, then design revision reuses all accepted findings',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');
  const calls: [WorkerStage, string | undefined, number][]=[];
  const result=await advance(cwd,id,({stage,input})=>{
    const checkpoint=status(cwd,id);
    calls.push([stage,input.question?.id,checkpoint.revision]);
    if(stage==='intake') return intake(initial);
    if(stage==='explore') {
      assert.ok(input.question);
      if(input.question.id==='Q2') assert.match(input.requestFeedback ?? '',/Verdict: revise_evidence/);
      return explore(input.question.question);
    }
    if(stage==='cross_check') {
      assert.equal(input.requestFeedback,undefined);
      return checked;
    }
    if(stage==='synthesize') {
      assert.deepEqual(input.research?.map(r=>r.questionId),checkpoint.revision===1?['Q1']:['Q1','Q2']);
      if(checkpoint.revision>1) assert.match(input.previous?.feedback ?? '',new RegExp(`Verdict: revise_${checkpoint.revision===2?'evidence':'design'}`));
    }
    if(stage==='review') {
      assert.deepEqual(input.researchQuestions,checkpoint.revision===1?[initial]:[initial,followup]);
      if(checkpoint.revision===1) return review('revise_evidence',{questions:[followup]});
      if(checkpoint.revision===2) return review('revise_design');
    }
    return ordinary(stage);
  });
  assert.equal(result.stage,'ready',result.note);
  assert.equal(result.revision,3);
  assert.deepEqual(calls,[
    ['intake',undefined,1],['explore','Q1',1],['cross_check','Q1',1],['synthesize',undefined,1],['review',undefined,1],
    ['explore','Q2',2],['cross_check','Q2',2],['synthesize',undefined,2],['review',undefined,2],
    ['synthesize',undefined,3],['review',undefined,3],
  ]);
  assert.deepEqual(readJson<IntakeReply>(result,'intake.json').questions,[initial]);
  assert.deepEqual(readJson<{ questions: Question[] }>(result,'r1/review-result.json').questions,[followup]);
  assert.equal(readJson<{ findings: Finding[] }>(result,'research/q1/accepted.json').findings[0].text,initial.question);
  assert.equal(readJson<{ questionId: string }>(result,'research/q2/accepted.json').questionId,'Q2');
  assert.equal(readJson<{ verdict: string }>(result,'r3/review-result.json').verdict,'approve');
});

for (const verdict of ['revise_evidence','blocked']) test(`${verdict} can wait for operator evidence and resume the same run`,async t=>{
  const cwd=workspace(t);
  writeFileSync(join(cwd,'seed.md'),'Seed context');
  writeFileSync(join(cwd,'not-authorized.md'),'Never auto-read this file');
  const id=start(cwd,'brief.md',['seed.md']);
  const first=await advance(cwd,id,({stage})=>stage==='review'?review(verdict,{missingPaths:['not-authorized.md']}):ordinary(stage));
  assert.equal(first.stage,'blocked',first.note);
  assert.equal(first.revision,1);
  assert.deepEqual(first.recovery?.missingPaths,['not-authorized.md']);
  assert.equal(first.inputSnapshot,undefined);
  assert.equal((await advance(cwd,id,()=>assert.fail('plain resume invoked model'))).stage,'blocked');
  await assert.rejects(add(cwd,id,()=>assert.fail(),'seed.md'),/only new evidence paths/);
  symlinkSync('/etc/hosts',join(cwd,'outside'));
  await assert.rejects(add(cwd,id,()=>assert.fail(),'outside'),/workspace text file/);
  writeFileSync(join(cwd,'decision note.md'),'Local mode is mandatory.');
  const paused=await add(cwd,id,({stage,input})=>{
    assert.equal(stage,'explore');
    assert.match(input.requestFeedback ?? '',new RegExp(`Verdict: ${verdict}`));
    assert.deepEqual(input.evidence?.map(f=>f.path),['seed.md','decision note.md']);
    assert.deepEqual(input.requestedPaths,['not-authorized.md']);
    assert.equal(input.inspectionScope,undefined);
    throw new Error('Pause after committing input');
  },'decision note.md');
  assert.equal(paused.stage,'explore',paused.note);
  assert.equal(paused.revision,2);
  assert.match(paused.note,/Pause after committing input/);
  assert.equal(paused.files['input.json'],first.files['input.json']);
  assert.ok(paused.files['input-s1.json']);
  const db=new DatabaseSync(join(paused.dir,'journal.sqlite'),{readOnly:true});
  try {
    const events=db.prepare('SELECT event FROM events ORDER BY seq DESC LIMIT 2').all();
    assert.deepEqual(events.map(row=>row.event),['stage_error','evidence_supplemented']);
  } finally { db.close(); }
  writeFileSync(join(cwd,'decision note.md'),'Changed after snapshot');
  const calls: WorkerStage[]=[];
  const result=await advance(cwd,id,({stage,input})=>{
    calls.push(stage);
    if(stage==='explore' || stage==='cross_check' || stage==='review') {
      assert.deepEqual(input.evidence?.map(f=>f.text),['Seed context','Local mode is mandatory.']);
    }
    if(stage==='explore') return explore('Local mode mandatory.');
    if(stage==='cross_check') return checked;
    if(stage==='synthesize') {
      assert.equal(input.evidence,undefined);
      assert.equal(input.research?.[0].findings[0].text,'Local mode mandatory.');
    }
    return ordinary(stage);
  });
  assert.equal(result.stage,'ready',result.note);
  assert.deepEqual(calls,['explore','cross_check','synthesize','review']);
  assert.equal(result.designRevisions,0);
  assert.equal(result.evidenceRevisions,verdict==='revise_evidence'?1:0);
  await assert.rejects(add(cwd,id,()=>assert.fail(),'not-authorized.md'),/only accepted for a blocked run/);
});

test('cross-check blocker resumes the same finding without replacing accepted artifacts',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');
  const first=await advance(cwd,id,({stage})=>{
    if(stage==='intake') return intake(initial);
    if(stage==='explore') return explore('Draft persists');
    return JSON.stringify({verdict:'blocked',notes:'Need an operator decision'});
  });
  assert.equal(first.stage,'blocked',first.note);
  assert.equal(first.recovery?.stage,'cross_check');
  assert.equal(first.files['research/q1/a1/cross-check-f1.json'],undefined);
  writeFileSync(join(cwd,'decision.md'),'Keep draft on this device');
  const result=await add(cwd,id,({stage,input})=>{
    if(stage==='cross_check') {
      assert.equal(input.finding?.text,'Draft persists');
      assert.equal(input.evidence?.[0].text,'Keep draft on this device');
      return checked;
    }
    return ordinary(stage);
  },'decision.md');
  assert.equal(result.stage,'ready',result.note);
  assert.equal(result.revision,1);
  assert.equal(result.files['research/q1/a1/explore.json'],first.files['research/q1/a1/explore.json']);
  assert.equal(result.files['BLOCKED.md'],first.files['BLOCKED.md']);
});

test('synthesis blocker routes the supplement through cross-check before synthesis',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');
  const first=await advance(cwd,id,({stage})=>stage==='intake'?intake():JSON.stringify({blocked:'Need the storage decision'}));
  assert.equal(first.stage,'blocked',first.note);
  assert.equal(first.recovery?.stage,'synthesize');
  writeFileSync(join(cwd,'decision.md'),'Use local storage');
  const calls: WorkerStage[]=[];
  const result=await add(cwd,id,({stage,input})=>{
    calls.push(stage);
    if(stage==='explore') {
      assert.match(input.requestFeedback ?? '',/Need the storage decision/);
      return explore('Use local storage');
    }
    if(stage==='cross_check') return checked;
    if(stage==='synthesize') assert.equal(input.evidence,undefined);
    return ordinary(stage);
  },'decision.md');
  assert.equal(result.stage,'ready',result.note);
  assert.deepEqual(calls,['explore','cross_check','synthesize','review']);
  assert.equal(result.revision,1);
});

test('second evidence revision hits the automatic budget instead of looping',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');
  let reviews=0, researches=0;
  const result=await advance(cwd,id,({stage})=>{
    if(stage==='review') return review('revise_evidence',{questions:[question(`new-${++reviews}`,`Verify claim ${reviews}`)]});
    if(stage==='explore') { researches++; return explore('New material'); }
    if(stage==='cross_check') return checked;
    return ordinary(stage);
  });
  assert.equal(result.stage,'blocked',result.note);
  assert.match(result.note,/evidence revision budget exhausted/);
  assert.equal(result.recovery,undefined);
  assert.equal(reviews,2); assert.equal(researches,1);
});

test('operator supplements are bounded and superseded blockers remain immutable',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');
  const block=()=>JSON.stringify({blocked:'Still need a decision'});
  const first=await advance(cwd,id,block);
  for(let i=1;i<=2;i++) writeFileSync(join(cwd,`note${i}.md`),`Note ${i}`);
  const second=await add(cwd,id,block,'note1.md');
  const third=await add(cwd,id,block,'note2.md');
  assert.equal(third.stage,'blocked');
  assert.equal(third.supplements,2);
  assert.equal(third.files['BLOCKED.md'],first.files['BLOCKED.md']);
  assert.equal(third.files['blockers/2.md'],second.files['blockers/2.md']);
  assert.ok(third.files['blockers/3.md']);
  assert.equal(third.recovery,undefined);
  await assert.rejects(add(cwd,id,()=>assert.fail(),'other.md'),/only accepted for a blocked run/);
});

test('a stale blocked run cannot append evidence or start another stage',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');
  const first=await advance(cwd,id,()=>JSON.stringify({blocked:'Supply a note'}));
  assert.equal(first.stage,'blocked');
  writeFileSync(join(first.dir,'input.json'),'{}');
  writeFileSync(join(cwd,'note.md'),'Local storage');
  await assert.rejects(add(cwd,id,()=>assert.fail('stale run invoked model'),'note.md'),/Changed or missing artifact: input.json/);
  assert.equal(status(cwd,id).stage,'stale');
  assert.equal(status(cwd,id).files['input-s1.json'],undefined);
});

test('duplicate queued question IDs fail review without opening a new revision',async t=>{
  const cwd=workspace(t),id=start(cwd,'brief.md');
  const result=await advance(cwd,id,({stage})=>{
    if(stage==='intake') return intake(initial);
    if(stage==='explore') return explore('Draft persists');
    if(stage==='cross_check') return checked;
    if(stage==='review') return review('revise_evidence',{questions:[initial]});
    return ordinary(stage);
  });
  assert.equal(result.stage,'review');
  assert.equal(result.revision,1);
  assert.equal(result.failures,1);
  assert.match(result.note,/question IDs must be new/);
  assert.equal(result.files['r1/review-result.json'],undefined);
});

for(const [label,result] of [
  ['undefined evidence payload',review('revise_evidence')],
  ['invalid question',review('revise_evidence',{questions:[{id:'Q2'}]})],
  ['absolute evidence path',review('revise_evidence',{missingPaths:['/etc/hosts']})],
  ['traversing evidence path',review('revise_evidence',{missingPaths:['src/../host']})],
  ['duplicate evidence paths',review('blocked',{missingPaths:['file','file']})],
  ['design revision with evidence payload',review('revise_design',{missingPaths:['file']})],
  ['old verdict on new contract',review('revise')],
]) test(`reject malformed review: ${label}`,()=>assert.throws(()=>parseReply(result,'review'),/Invalid worker result/));
