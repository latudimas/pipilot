import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { status } from '../lib/run.ts';

const plan = {requirements:[{id:'R1',text:'Keep drafts'}],invariants:[{id:'INV1',text:'A saved draft is never lost'}],units:[{id:'save',summary:'Store drafts',requires:['R1'],invariants:['INV1'],scope:['src/drafts'],dependsOn:[],checks:['Draft survives reload']}]};
const tool = (name: string, args: Record<string, string>) => ({name,arguments:JSON.stringify(args)});
interface FixtureRequest {
  model: string;
  reasoning_effort?: string;
  messages: { role: string; content: unknown }[];
  tools?: { function: { name: string } }[];
}

async function smoke(scoped: boolean, supplement = false) {
  const dir = mkdtempSync(join(tmpdir(),'pipilot-smoke-'));
  const profile = join(dir,'profile'); mkdirSync(profile);
  mkdirSync(join(dir,'repo scope'));
  writeFileSync(join(dir,'my brief.md'),'Keep drafts.');
  writeFileSync(join(dir,'AGENTS.md'),'UNPINNED_CONTEXT_MARKER');
  const storage = scoped ? 'repo scope/storage.md' : 'storage.md';
  writeFileSync(join(dir,storage),'Store drafts locally. Scratch notes.');
  writeFileSync(join(dir,'repo scope/checks.md'),'Verify reload.');
  writeFileSync(join(dir,'decision note.md'),'Local-only operation is mandatory.');
  const requests: FixtureRequest[] = [];
  const replies = [
    {requirements:plan.requirements,questions:[{id:'Q1',question:'How are drafts stored?',scope:storage}]},
    ...(scoped ? [tool('list_dir',{path:'repo scope'}),tool('read_file',{path:storage})] : []),
    {findings:[{text:'Use local storage.',citations:[{path:storage,quote:'Store drafts locally.'}],assumptions:[],gaps:[]}]},
    ...(scoped ? [tool('search_text',{path:storage,query:'Store drafts locally.'})] : []),
    {verdict:'accept',notes:`Verified against ${storage}.`},
    {design:'Persist drafts.',plan},
    ...(scoped ? [tool('read_file',{path:'repo scope/checks.md'})] : []),
    ...(supplement ? [
      {verdict:'revise_evidence',report:'Need the operator’s storage decision.',missingPaths:['decision note.md']},
      {findings:[{text:'Do not sync.',citations:[{path:'decision note.md',quote:'Local-only operation is mandatory.'}],assumptions:[],gaps:[]}]},
      {verdict:'accept',notes:'Verified the local-only decision.'},
      {design:'Persist only locally.',plan},
    ] : []),
    {verdict:'approve',report:'R1 has a reload check.'},
  ];
  const server = createServer(async (req,res) => {
    req.setEncoding('utf8');
    let data=''; for await (const chunk of req as AsyncIterable<string>) data+=chunk;
    const payload: unknown = JSON.parse(data);
    const reply=replies[requests.length];
    requests.push(payload as FixtureRequest);
    if (!reply) { res.writeHead(400); res.end('Unexpected extra model request'); return; }
    const toolCall = 'name' in reply;
    const delta=toolCall
      ? {tool_calls:[{index:0,id:`call_${requests.length}`,type:'function',function:reply}]}
      : {content:requests.length===1?'```json\n'+JSON.stringify(reply)+'\n```':JSON.stringify(reply)};
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    for(const [change,finish_reason] of [[{role:'assistant',...delta},null],[{},toolCall?'tool_calls':'stop']]) {
      res.write(`data: ${JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta:change,finish_reason}]})}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const provider={baseUrl:`http://127.0.0.1:${address.port}/v1`,api:'openai-completions',apiKey:'local-fixture',models:[{id:'fixture',reasoning:true},{id:'fixture-review',reasoning:true}]};
  writeFileSync(join(profile,'models.json'),JSON.stringify({providers:{loopback:provider}}));
  const pi=spawn('pi',['--agent-dir',profile,'--mode','rpc','--provider','loopback','--model','fixture','--offline','--no-session','--no-extensions','--no-mcp','--no-context-files','-e',fileURLToPath(new URL('../extension.ts',import.meta.url))],{cwd:dir,stdio:['pipe','pipe','pipe']});
  const exit=once(pi,'exit');let stderr='';pi.stderr.on('data',c=>stderr+=c);
  const timer=setTimeout(()=>pi.kill('SIGKILL'),30000);
  try {
    const dispatched = !scoped && !supplement;
    const message = scoped ? '/pipilot start --inspect "repo scope" "my brief.md"'
      : dispatched ? '/pipilot start --model review=loopback/fixture-review:high --thinking synthesize=low "my brief.md" storage.md'
      : '/pipilot start "my brief.md" storage.md';
    const lines = createInterface({input:pi.stdout})[Symbol.asyncIterator]();
    const output: string[] = [];
    async function prompt(id: string, message: string) {
      pi.stdin.write(JSON.stringify({id,type:'prompt',message})+'\n');
      for (;;) {
        const line=await lines.next();
        if (line.done) assert.fail('Pi exited before replying');
        output.push(line.value);
        const decoded: unknown = JSON.parse(line.value);
        const msg = decoded as { id?: string; success?: boolean };
        if(msg.id===id) { assert.equal(msg.success,true,JSON.stringify(msg)); return; }
      }
    }
    await prompt('start',message);
    const [id]=readdirSync(join(dir,'.pipilot/runs'));
    if (supplement) {
      assert.equal(status(dir,id).stage,'blocked');
      assert.equal(requests.length,5);
      await prompt('resume',`/pipilot resume ${id} "decision note.md"`);
    }
    const run=status(dir,id);
    assert.equal(run.stage,'ready',run.note); assert.equal(requests.length,replies.length);
    assert.ok(output.some(line=>line.includes(`Starting PiPilot run ${id}`)));
    assert.ok(!output.some(line=>line.includes('Resume with')));
    await prompt('list','/pipilot list');
    assert.ok(output.some(line=>line.includes('PiPilot runs, newest first') && line.includes(`${id} · ready · r${run.revision}`)));
    const stages=scoped?[0,1,4,6,7]:[0,1,2,3,4];
    const signals=[/Normalize the brief/,/Investigate only/,/Independently cross-check/,/smallest coherent design/,/Independently review/];
    for(const [i,index] of stages.entries()) {
      const request=requests[index];
      assert.deepEqual(request.messages.map(m=>m.role),['system','user']);
      assert.match(JSON.stringify(request.messages[0].content),/PiPilot design worker/);
      assert.match(JSON.stringify(request.messages[0].content),signals[i]);
    }
    const inspectedRequests=[1,2,3,4,5,7,8];
    for (const [i,request] of requests.entries()) {
      assert.deepEqual((request.tools??[]).map(t=>t.function.name).sort(),scoped&&inspectedRequests.includes(i)?['list_dir','read_file','search_text']:[]);
      assert.doesNotMatch(JSON.stringify(request.messages),/UNPINNED_CONTEXT_MARKER/);
    }
    assert.match(JSON.stringify(requests[stages[3]].messages[1]),/Verified against/);
    assert.doesNotMatch(JSON.stringify(requests[stages[3]].messages[1]),/Scratch notes/);
    if (dispatched) {
      assert.deepEqual(requests.map(r=>r.model),['fixture','fixture','fixture','fixture','fixture-review']);
      assert.deepEqual(requests.map(r=>r.reasoning_effort),['medium','medium','medium','low','high']);
      assert.deepEqual(run.producedBy?.['r1/REVIEW.md'],{provider:'loopback',id:'fixture-review',thinking:'high'});
      assert.deepEqual(run.producedBy?.['r1/plan.json'],{provider:'loopback',id:'fixture',thinking:'low'});
    }
    if (scoped) {
      const results = (index: number) => JSON.stringify(requests[index].messages.filter(m=>m.role==='tool'));
      assert.match(results(2),/checks\.md/);
      assert.match(results(3),/Scratch notes/);
      assert.match(results(5),/Store drafts locally/);
      assert.match(results(8),/Verify reload/);
      assert.ok(run.observations?.['file:repo scope/checks.md']);
      assert.ok(run.observations?.['file:repo scope/storage.md']);
      writeFileSync(join(dir,'repo scope/checks.md'),'Changed after approval.');
      assert.equal(status(dir,id).stage,'stale');
    }
    if (supplement) {
      assert.equal(run.revision,2);
      assert.ok(run.files['input-s1.json']);
      assert.match(JSON.stringify(requests[5].messages[1]),/Local-only operation is mandatory/);
      assert.match(JSON.stringify(requests[7].messages[1]),/Verified the local-only decision/);
    }
    console.log(`PASS: installed Pi → ${scoped ? 'scoped in-memory inspection' : supplement ? 'blocked and resumed with a decision note' : 'tool-free snapshot'} → reviewed plan`);
  } catch(e) { console.error(stderr); throw e; }
  finally { pi.stdin.end(); await exit; clearTimeout(timer); server.close(); rmSync(dir,{recursive:true,force:true}); }
}

await smoke(false);
await smoke(true);
await smoke(false,true);

async function smokeApply() {
  const dir = mkdtempSync(join(tmpdir(),'pipilot-smoke-apply-'));
  const profile = join(dir,'profile'), repo = join(dir,'repo');
  mkdirSync(profile); mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git',args,{cwd:repo,encoding:'utf8'}).trim();
  git('init','-q','-b','main'); git('config','user.name','Smoke'); git('config','user.email','smoke@example.com'); git('config','commit.gpgsign','false');
  writeFileSync(join(repo,'my brief.md'),'Keep drafts.');
  writeFileSync(join(repo,'check.mjs'),"import { existsSync } from 'node:fs';\nif (!existsSync('src/drafts.ts')) { console.error('drafts module missing'); process.exit(1); }\nconsole.log('drafts ok');\n");
  git('add','-A'); git('commit','-q','-m','Add brief');
  const unitPlan = {requirements:plan.requirements,invariants:[],units:[{id:'save',summary:'Store drafts',requires:['R1'],invariants:[],scope:['src/drafts.ts'],dependsOn:[],checks:['Draft survives reload']}]};
  const requests: FixtureRequest[] = [];
  const replies = [
    {requirements:plan.requirements,questions:[]},
    {design:'Persist drafts in src/drafts.ts.',plan:unitPlan},
    {verdict:'approve',report:'R1 has a reload check.'},
    tool('run_checks',{}),
    tool('write_file',{path:'src/drafts.ts',content:'export const drafts: string[] = [];\n'}),
    tool('run_checks',{}),
    {outcome:'changed',summary:'Added an in-memory draft list.',commitMessage:'Keep drafts in memory'},
    tool('read_file',{path:'src/drafts.ts'}),
    {verdict:'pass',findings:[],notes:['No reload test yet.']},
    {verdict:'pass',findings:[],notes:[]},
  ];
  const server = createServer(async (req,res) => {
    req.setEncoding('utf8');
    let data=''; for await (const chunk of req as AsyncIterable<string>) data+=chunk;
    const payload: unknown = JSON.parse(data);
    const reply=replies[requests.length];
    requests.push(payload as FixtureRequest);
    if (!reply) { res.writeHead(400); res.end('Unexpected extra model request'); return; }
    const toolCall = 'name' in reply;
    const delta=toolCall ? {tool_calls:[{index:0,id:`call_${requests.length}`,type:'function',function:reply}]} : {content:JSON.stringify(reply)};
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    for(const [change,finish_reason] of [[{role:'assistant',...delta},null],[{},toolCall?'tool_calls':'stop']]) {
      res.write(`data: ${JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta:change,finish_reason}]})}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  writeFileSync(join(profile,'models.json'),JSON.stringify({providers:{loopback:{baseUrl:`http://127.0.0.1:${address.port}/v1`,api:'openai-completions',apiKey:'local-fixture',models:[{id:'fixture'}]}}}));
  const pi=spawn('pi',['--agent-dir',profile,'--mode','rpc','--provider','loopback','--model','fixture','--offline','--no-session','--no-extensions','--no-mcp','--no-context-files','-e',fileURLToPath(new URL('../extension.ts',import.meta.url))],{cwd:repo,stdio:['pipe','pipe','pipe']});
  const exit=once(pi,'exit');let stderr='';pi.stderr.on('data',c=>stderr+=c);
  const timer=setTimeout(()=>pi.kill('SIGKILL'),30000);
  try {
    const lines = createInterface({input:pi.stdout})[Symbol.asyncIterator]();
    const output: string[] = [];
    async function prompt(id: string, message: string) {
      pi.stdin.write(JSON.stringify({id,type:'prompt',message})+'\n');
      for (;;) {
        const line=await lines.next();
        if (line.done) assert.fail('Pi exited before replying');
        output.push(line.value);
        const decoded: unknown = JSON.parse(line.value);
        const msg = decoded as { id?: string; success?: boolean };
        if(msg.id===id) { assert.equal(msg.success,true,JSON.stringify(msg)); return; }
      }
    }
    await prompt('start','/pipilot start "my brief.md"');
    const [id]=readdirSync(join(repo,'.pipilot/runs'));
    assert.equal(status(repo,id).stage,'ready');
    assert.ok(output.some(line=>line.includes(`Apply it with /pipilot apply ${id}`)));
    await prompt('apply',`/pipilot apply ${id} --verify "node check.mjs" --verify-timeout 60`);
    const run=status(repo,id);
    assert.equal(run.apply?.status,'applied',run.apply?.note);
    assert.equal(requests.length,replies.length);
    assert.match(JSON.stringify(requests[3].messages[0].content),/implement one work unit/);
    assert.deepEqual((requests[3].tools??[]).map(t=>t.function.name).sort(),['delete_file','edit_file','list_dir','read_file','run_checks','search_text','write_file']);
    assert.match(JSON.stringify(requests[4].messages),/drafts module missing/);
    assert.match(JSON.stringify(requests[6].messages),/drafts ok/);
    assert.equal(status(repo,id).apply?.verify?.[0],'node check.mjs');
    assert.match(JSON.stringify(requests[7].messages[0].content),/You audit code changes/);
    assert.deepEqual((requests[7].tools??[]).map(t=>t.function.name).sort(),['list_dir','read_file','search_text']);
    assert.match(JSON.stringify(requests[7].messages),/"kind\\":\\"unit/);
    assert.match(JSON.stringify(requests[8].messages),/export const drafts/);
    assert.match(JSON.stringify(requests[9].messages),/"kind\\":\\"final/);
    assert.equal(run.apply?.final?.status,'passed');
    assert.equal(git('log','-1','--format=%s'),'Keep drafts in memory');
    assert.equal(readFileSync(join(repo,'src/drafts.ts'),'utf8'),'export const drafts: string[] = [];\n');
    assert.equal(git('status','--porcelain','--','src'),'');
    assert.ok(output.some(line=>line.includes('Apply: applied · 1 of 1 units done · final check passed · verify: node check.mjs')));
    console.log('PASS: installed Pi → reviewed plan → applied, verified, audited and committed one unit');
  } catch(e) { console.error(stderr); throw e; }
  finally { pi.stdin.end(); await exit; clearTimeout(timer); server.close(); rmSync(dir,{recursive:true,force:true}); }
}

await smokeApply();
