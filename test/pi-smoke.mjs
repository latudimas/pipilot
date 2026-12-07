// Run with `node test/pi-smoke.mjs`. Uses only a loopback model fixture and a temporary Pi profile.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { status } from '../lib/run.mjs';

const dir = mkdtempSync(join(tmpdir(),'pipilot-smoke-'));
const profile = join(dir,'profile'); mkdirSync(profile);
writeFileSync(join(dir,'my brief.md'),'Keep drafts.');
writeFileSync(join(dir,'storage.md'),'Store drafts locally. Scratch notes.');
const requests=[];
const server=createServer(async(req,res)=>{
  let data=''; for await(const chunk of req)data+=chunk;
  const payload=JSON.parse(data);
  requests.push(payload);
  const plan={requirements:[{id:'R1',text:'Keep drafts'}],units:[{id:'save',summary:'Store drafts',requires:['R1'],dependsOn:[],checks:['Draft survives reload']}]};
  const replies=[
    {requirements:plan.requirements,questions:[{id:'Q1',question:'How are drafts stored?',scope:'storage.md'}]},
    {findings:[{text:'Use local storage.',citations:[{path:'storage.md',quote:'Store drafts locally.'}],assumptions:[],gaps:[]}]},
    {verdict:'accept',notes:'Verified against storage.md.'},
    {design:'Persist drafts.',plan},
    {verdict:'approve',report:'R1 has a reload check.'},
  ];
  const content=JSON.stringify(replies[requests.length-1]);
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  for(const [delta,finish_reason] of [[{role:'assistant',content},null],[{},'stop']]){
    res.write(`data: ${JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta,finish_reason}]})}\n\n`);
  }
  res.end('data: [DONE]\n\n');
});
server.listen(0,'127.0.0.1'); await once(server,'listening');
const provider={baseUrl:`http://127.0.0.1:${server.address().port}/v1`,api:'openai-completions',apiKey:'local-fixture',models:[{id:'fixture'}]};
writeFileSync(join(profile,'models.json'),JSON.stringify({providers:{loopback:provider}}));
const pi=spawn('pi',['--agent-dir',profile,'--mode','rpc','--provider','loopback','--model','fixture','--offline','--no-session','--no-extensions','--no-mcp','--no-context-files','-e',fileURLToPath(new URL('../extension.ts',import.meta.url))],{cwd:dir,stdio:['pipe','pipe','pipe']});
const exit=once(pi,'exit');let stderr='';pi.stderr.on('data',c=>stderr+=c);
const timer=setTimeout(()=>pi.kill('SIGKILL'),30000);
try {
  pi.stdin.write(JSON.stringify({id:'start',type:'prompt',message:'/pipilot start "my brief.md" storage.md'})+'\n');
  for await (const line of createInterface({input:pi.stdout})) {
    const msg=JSON.parse(line); if(msg.id==='start') {assert.equal(msg.success,true,JSON.stringify(msg));break;}
  }
  const [id]=readdirSync(join(dir,'.pipilot/runs'));const r=status(dir,id);
  assert.equal(r.stage,'ready',r.note);assert.equal(requests.length,5);
  const signals=[/Normalize the brief/,/Investigate only/,/Independently cross-check/,/smallest coherent design/,/Independently review/];
  for(const [i,request] of requests.entries()){
    assert.ok(!request.tools?.length);
    assert.deepEqual(request.messages.map(m=>m.role),['system','user']);
    assert.match(JSON.stringify(request.messages[0].content),/PiPilot design worker/);
    assert.match(JSON.stringify(request.messages[0].content),signals[i]);
  }
  assert.match(JSON.stringify(requests[3].messages[1]),/Verified against storage.md/);
  assert.doesNotMatch(JSON.stringify(requests[3].messages[1]),/Scratch notes/);
  console.log('PASS: installed Pi → intake → exploration → cross-check → synthesis → review → ready');
} catch(e){console.error(stderr);throw e;}
finally{pi.stdin.end();await exit;clearTimeout(timer);server.close();rmSync(dir,{recursive:true,force:true});}
