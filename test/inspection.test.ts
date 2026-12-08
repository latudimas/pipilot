import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { advance, start, status } from '../lib/run.ts';
import type { WorkerStage } from '../lib/contract.ts';
import { changedObservation, createInspection, INSPECTION_CALL_LIMIT } from '../lib/inspection.ts';

function workspace(t: TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(),'pipilot-inspection-')));
  t.after(() => rmSync(cwd,{recursive:true,force:true}));
  mkdirSync(join(cwd,'src'));
  writeFileSync(join(cwd,'brief.md'),'Keep drafts');
  writeFileSync(join(cwd,'src/storage.txt'),'Store drafts locally.\nRecover on reload.\n');
  return cwd;
}

const requirements = [{id:'R1',text:'Keep drafts'}];
const questions = [{id:'Q1',question:'Where are drafts stored?',scope:'src/storage.txt'}];
const fixtures: Partial<Record<WorkerStage, object>> = {
  intake:{requirements,questions},
  explore:{findings:[{text:'Use local storage',citations:[{path:'src/storage.txt',quote:'Store drafts locally.'}],assumptions:[],gaps:[]}]},
  cross_check:{verdict:'accept',notes:'Verified locally'},
  synthesize:{design:'Keep drafts in local storage',plan:{requirements,invariants:[],units:[{id:'save',summary:'Persist drafts',requires:['R1'],invariants:[],scope:['src/storage.ts'],dependsOn:[],checks:['Reopen and read saved draft']}] }},
  review:{verdict:'approve',report:'Checks cover restart'},
};
const reply = (stage: WorkerStage) => JSON.stringify(fixtures[stage] ?? assert.fail(`Unexpected stage: ${stage}`));

test('inspection rejects escapes, symlinks, hidden files and out-of-scope access', t => {
  const cwd = workspace(t);
  writeFileSync(join(cwd,'src/.env'),'SECRET');
  writeFileSync(join(cwd,'src/binary'),Buffer.from([1,0,2]));
  symlinkSync(cwd,join(cwd,'src/link'));
  symlinkSync('/etc/hosts',join(cwd,'src/external'));
  symlinkSync(join(cwd,'src/storage.txt'),join(cwd,'src/internal'));
  symlinkSync(join(cwd,'src'),join(cwd,'link'));
  for (const inspectPath of ['..','.git',join(cwd,'src'),'link']) {
    assert.throws(() => start(cwd,'brief.md',[],{inspectPath}), /path|scope|symlink/i);
  }
  const {tools,observations} = createInspection(cwd,'src');
  for (const name of ['brief.md','src/../brief.md',join(cwd,'src/storage.txt'),'src/link/brief.md','src/.env','src/internal','src/external','src/binary']) {
    assert.throws(() => tools.readFile(name));
  }
  assert.deepEqual(observations,{});
  assert.deepEqual(tools.listDir('src').entries,[{name:'binary',kind:'file'},{name:'storage.txt',kind:'file'}]);
  assert.equal(tools.readFile('src/storage.txt').text,'Store drafts locally.\nRecover on reload.\n');
});

test('inspection imposes source size, call, and byte limits', t => {
  const cwd = workspace(t);
  writeFileSync(join(cwd,'src/big.txt'),'x'.repeat(64*1024+1));
  const {tools,observations} = createInspection(cwd,'src');
  assert.throws(() => tools.readFile('src/big.txt'),/64 KiB/);
  for (let i = 1; i < INSPECTION_CALL_LIMIT; i++) tools.searchText('src/storage.txt','nothing');
  assert.throws(() => tools.listDir('src'),/call budget/);
  assert.deepEqual(Object.keys(observations),['file:src/storage.txt']);
  const large = createInspection(cwd,'src').tools;
  writeFileSync(join(cwd,'src/large.txt'),'x'.repeat(64*1024));
  for (let i = 0; i < 3; i++) large.readFile('src/large.txt');
  assert.throws(() => large.readFile('src/large.txt'),/byte budget/);
});

test('inspected directory listing is pinned and ignores hidden entries', t => {
  const cwd = workspace(t);
  const {tools,observations} = createInspection(cwd,'src');
  tools.listDir('src');
  writeFileSync(join(cwd,'src/.env'),'SECRET');
  assert.equal(changedObservation(cwd,observations),undefined);
  writeFileSync(join(cwd,'src/new.txt'),'New');
  assert.equal(changedObservation(cwd,observations),'src');
  assert.throws(() => tools.listDir('src'),/evidence changed/);
});

test('resume preserves scope and pins searches with no matches', async t => {
  const cwd = workspace(t), id = start(cwd,'brief.md',[],{inspectPath:'src/'});
  const first = await advance(cwd,id,({stage,input,inspection}) => {
    assert.equal(input.inspectionScope,'src');
    if (stage === 'intake') assert.equal(inspection,undefined);
    if (stage === 'explore') assert.deepEqual(inspection?.searchText('src/storage.txt','network').matches,[]);
    if (stage === 'cross_check') throw new Error('Pause');
    return reply(stage);
  });
  assert.equal(first.stage,'cross_check',first.note);
  assert.ok(first.observations?.['file:src/storage.txt']);
  writeFileSync(join(cwd,'src/storage.txt'),'network');
  assert.equal(status(cwd,id).stage,'stale');
  assert.equal((await advance(cwd,id,() => assert.fail('called with stale file evidence'))).stage,'stale');
});

test('review cannot approve a file changed during the model call', async t => {
  const cwd = workspace(t), id = start(cwd,'brief.md',[],{inspectPath:'src'});
  const result = await advance(cwd,id,({stage,input,inspection}) => {
    if (stage === 'synthesize') {
      assert.equal(input.inspectionScope,undefined);
      assert.equal(inspection,undefined);
    }
    if (stage === 'review') {
      assert.ok(inspection);
      inspection.readFile('src/storage.txt');
      rmSync(join(cwd,'src/storage.txt'));
    }
    return reply(stage);
  });
  assert.equal(result.stage,'stale',result.note);
  assert.match(result.note,/inspected workspace path: src\/storage.txt/);
  assert.equal(result.files['r1/REVIEW.md'],undefined);
});

test('a failed attempt does not pin the paths it inspected', async t => {
  const cwd = workspace(t), id = start(cwd,'brief.md',[],{inspectPath:'src'});
  const failed = await advance(cwd,id,({stage,inspection}) => {
    if (stage !== 'explore') return reply(stage);
    inspection?.readFile('src/storage.txt');
    throw new Error('Provider failed after reading');
  });
  assert.equal(failed.stage,'explore',failed.note);
  assert.equal(failed.failures,1);
  assert.equal(failed.observations,undefined);
  writeFileSync(join(cwd,'src/storage.txt'),'Store drafts locally.\nChanged before retry.\n');
  assert.equal(status(cwd,id).stage,'explore');
});
