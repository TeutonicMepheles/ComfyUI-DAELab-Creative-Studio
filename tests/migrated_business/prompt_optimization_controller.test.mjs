import {createOptimizationComposer} from '../../frontend/src/features/prompt/prompt_optimization_composer.mjs';
import {Element,installDom} from './prompt_optimization_dom.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createOptimizationController,attachPromptOptimization} from '../../frontend/src/features/prompt/prompt_optimization_controller.mjs';
import {DEFAULT_REQUIREMENTS,OptimizationRevisions,freezeSnapshot,NAMESPACE} from '../../frontend/src/features/prompt/prompt_optimization_model.mjs';

const clone=value=>structuredClone(value);
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const flush=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
const makeTable=()=>({fields:[{id:'p',name:'提示词',type:'text'}],records:[{id:'r',values:{p:'一只白猫，白色的猫。'}},{id:'r2',values:{p:'女孩先合上书，然后站起来。'}}],meta:{}});

test('R01/R02 complete historical unknown set is displayed and confirmed after consecutive attempts and remount',async t=>{
 const s=fakeService(),originalEstimate=s.api.estimate,originalRecover=s.api.recover;
 const risks=()=>[...s.batches.values()].flatMap(b=>b.rows.filter(r=>r.status==='unknown').map(r=>({requestId:r.requestId,batchId:b.batchId,target:r.snapshot.target,model:r.snapshot.model})));
 s.api.estimate=async p=>({...await originalEstimate(p),unknownRequests:risks()});
 s.api.recover=async p=>({...await originalRecover(p),unknownRequests:risks()});
 s.hooks.advance=async(b,r)=>{r.status='unknown';};
 const {controller:c,table,revisions}=harness(t,{service:s});await flush();
 await c.estimate();await c.submit();t.mock.timers.tick(1200);await flush();
 await c.retry({acknowledgeUnknown:true});await c.submit({acknowledgeUnknown:true});t.mock.timers.tick(1200);await flush();
 assert.equal(risks().length,2);const last=c.getState().batchId;c.destroy();
 const fresh=createOptimizationController({getTable:()=>table,identity:{documentId:'doc',tableId:'table'},revisions:new OptimizationRevisions(revisions.serialize()),persist(){},change(){},api:s.api,scope:'cell',fieldId:'p',recordId:'r',instanceId:'same-view'});t.after(()=>fresh.destroy());
 await flush();await fresh.recover(last);assert.equal(fresh.getState().unknownRequests.length,2);
 await fresh.estimate();await fresh.submit();assert.equal(s.count('submit'),2);
 await fresh.submit({acknowledgeUnknown:true});assert.equal(s.count('submit'),3);
 assert.deepEqual(new Set(s.calls.filter(c=>c.name==='submit').at(-1).p.acknowledgeUnknownRequestIds),new Set(risks().map(r=>r.requestId)));
 assert.equal(s.count('advance'),2);
});

for(const direction of ['cell-to-column','column-to-cell'])test(`R03/R04 mismatched authoritative range cannot be restored or persisted: ${direction}`,async t=>{
 const scope=direction==='cell-to-column'?'column':'cell';
 const {controller:c,service:s,savedBatches}=harness(t,{scope,recordId:scope==='cell'?'r':null});await flush();
 s.hooks.submit=p=>({...p,reusedExisting:true,range:scope==='cell'?{scope:'column',fieldId:'p'}:{scope:'cell',fieldId:'p',recordId:'r'}});
 await c.estimate();await c.submit();assert.match(c.getState().error,/范围.*不同/);assert.deepEqual(savedBatches,[]);assert.equal(s.count('recover'),0);assert.equal(s.count('advance'),0);
});

test('R06 500-row state refresh scans once; edits and undo still invalidate cached matches',async t=>{
 const table={fields:[{id:'p',name:'提示词',type:'text'}],records:Array.from({length:500},(_,i)=>({id:`r${i}`,values:{p:`白猫在窗台上。${i}`}})),meta:{}};
 const {controller:c,service:s,revisions}=harness(t,{table,scope:'column',recordId:null});await flush();await c.estimate();await c.submit();
 const batch=[...s.batches.values()][0];for(const row of batch.rows){row.status='succeeded';row.suggestion={status:'valid',text:'白猫。'};}
 await c.recover(batch.batchId);assert.equal(c.getState().rows.filter(r=>r.canApply).length,500);
 let scans=0;const original=revisions.observe.bind(revisions);revisions.observe=t=>{scans++;return original(t);};
 c.setRequirements('只更改编辑要求');assert.equal(scans,1);
 const before=table.records[0].values.p;table.records[0].values.p='用户新文本';scans=0;c.observe();assert.equal(scans,1);assert.equal(c.getState().rows[0].canApply,false);
 table.records[0].values.p=before;c.observe();assert.equal(c.getState().rows[0].canApply,false,'Undo must not make old suggestions current again');
 assert.equal(c.getState().rows[1].canApply,true);
});

// No network or model provider is involved. The fake preserves the service's
// per-table lease, reusedExisting and queued/preparing protocol boundaries.
function fakeService(){
 const calls=[],batches=new Map(),hooks={},leases=new Map();let n=0;
 const record=(name,p)=>calls.push({name,p:clone(p)});
 const api={
  capabilities:async p=>{record('capabilities',p);return {available:true,models:['gpt-4.1-mini']};},
  estimate:async p=>{record('estimate',p);await hooks.estimate?.(p);return {status:'ready',quoteId:`quote-${++n}`,expiresAt:Date.now()+300000,budgetUpperCredits:1,estimatedCredits:0.2};},
  lease:async p=>{record('lease',p);await hooks.lease?.(p);const key=JSON.stringify(p.target),old=leases.get(key);if(old&&old.instanceId!==p.instanceId)throw Error('此表格已由另一个视图控制');const value={leaseId:old?.leaseId||`lease-${++n}`,instanceId:p.instanceId};leases.set(key,value);return clone(value);},
  submit:async p=>{record('submit',p);const supplied=await hooks.submit?.(p);if(supplied)return clone(supplied);const value={...clone(p),stopped:false,paused:false,rows:p.rows.map(r=>({...clone(r),status:'queued'}))};batches.set(p.batchId,value);return clone(value);},
  query:async p=>{record('query',p);return clone(batches.get(p.batchId));},
  recover:async p=>{record('recover',p);return clone(batches.get(p.batchId));},
  permit:async p=>{record('permit',p);batches.get(p.batchId).rows.find(r=>r.requestId===p.requestId).status='preparing';await hooks.permit?.(p);return {permitId:`permit-${++n}`};},
  advance:async p=>{record('advance',p);const batch=batches.get(p.batchId),row=batch.rows.find(r=>r.requestId===p.requestId);row.status='submitted';await hooks.advance?.(batch,row);return clone(batch);},
  continue:async p=>{record('continue',p);const batch=batches.get(p.batchId);batch.paused=false;batch.stopped=false;batch.quoteId=p.quoteId;return clone(batch);},
  skip:async p=>{record('skip',p);const batch=batches.get(p.batchId);batch.rows.find(r=>r.requestId===p.requestId).status='skipped';return clone(batch);},
  stop:async p=>{record('stop',p);const batch=batches.get(p.batchId);batch.paused=true;batch.stopped=true;for(const row of batch.rows)if(['queued','preparing'].includes(row.status))row.status='stopped';return clone(batch);},
 };
 return {api,calls,batches,hooks,count:name=>calls.filter(c=>c.name===name).length};
}

function harness(t,{service=fakeService(),table=makeTable(),revisions=new OptimizationRevisions(),scope='cell',recordId='r',instanceId='same-view'}={}){
 t.mock.timers.enable({apis:['setTimeout']});
 const history=[],savedBatches=[];
 const controller=createOptimizationController({getTable:()=>table,identity:{documentId:'doc',tableId:'table'},revisions,persist(){},
  change(fn){history.push(clone(table));fn(table);},api:service.api,scope,fieldId:'p',recordId,instanceId,
  onBatch:(batchId,range)=>savedBatches.push({batchId,...range})});
 t.after(()=>controller.destroy());
 return {controller,service,table,revisions,history,savedBatches};
}

test('opening and estimating never calls submit, permit or remote advance',async t=>{
 const {controller:c,service:s}=harness(t);await flush();await c.estimate();
 assert.equal(c.getState().range.processable,1);assert.equal(c.getState().permissions.canSubmit,true);
 assert.deepEqual(s.calls.map(call=>call.name),['capabilities','estimate']);
});

test('V05 column preflight freezes all records despite presentation and selection, with explicit invalid-row counts',async t=>{
 const table=makeTable();table.fields[0].hidden=true;table.view='cards';
 table.records[0].selected=true;table.records[1].selected=false;table.records[1].hidden=true;
 // A filtered/virtualized view may expose a subset, but the controller receives
 // the full model. These view hints must never replace the records collection.
 table.meta.visibleRecordIds=['r'];table.meta.collapsedRecordIds=['r2'];
 table.records.push({id:'empty',values:{p:''}},{id:'invalid',values:{p:{kind:'column-template',version:1,segments:[{type:'column',fieldId:'missing'}]}}});
 const {controller:c,service:s}=harness(t,{table,scope:'column',recordId:null});await flush();await c.estimate();
 assert.equal(c.getState().range.total,4);assert.equal(c.getState().range.processable,2);
 assert.deepEqual(c.getState().range.skipped.map(x=>x.recordId),['empty','invalid']);
 assert.ok(c.getState().range.skipped.every(x=>typeof x.reason==='string'&&x.reason.length>0));
 const quote=s.calls.find(x=>x.name==='estimate').p;
 assert.deepEqual(quote.rows.map(x=>x.target.recordId),['r','r2']);
 assert.equal(s.count('advance'),0);await c.submit();
 const submitted=s.calls.find(x=>x.name==='submit').p;
 assert.deepEqual(submitted.range,{scope:'column',fieldId:'p'});
 assert.deepEqual(submitted.rows.map(x=>x.snapshot),quote.rows);
});

test('V05 adding a row while the first frozen row is running never adds it to the batch or sends it',async t=>{
 const {controller:c,service:s,table}=harness(t,{scope:'column',recordId:null}),entered=deferred(),release=deferred();
 s.hooks.advance=async(batch,row)=>{if(row.snapshot.target.recordId==='r'){entered.resolve();await release.promise;}row.status='succeeded';};
 await flush();await c.estimate();await c.submit();const original=clone([...s.batches.values()][0].rows);
 t.mock.timers.tick(1200);await entered.promise;
 table.records.push({id:'added-during-run',values:{p:'这一行必须等待下一次用户开始的新批次。'}});c.observe();
 release.resolve();await flush();t.mock.timers.tick(1200);await flush();t.mock.timers.tick(2400);await flush();
 const stored=[...s.batches.values()][0];
 assert.deepEqual(stored.rows.map(x=>({requestId:x.requestId,snapshot:x.snapshot})),original.map(x=>({requestId:x.requestId,snapshot:x.snapshot})));
 assert.deepEqual(s.calls.filter(x=>x.name==='advance').map(x=>x.p.requestId),original.map(x=>x.requestId));
 assert.equal(s.count('submit'),1);assert.equal(s.count('skip'),0);
 assert.equal(c.getState().range.total,2);assert.equal(table.records.length,3);
});

for(const mutation of ['delete','edit'])test(`V05 ${mutation} of an unsent row during another row's execution is skipped before permit and never sent`,async t=>{
 const {controller:c,service:s,table}=harness(t,{scope:'column',recordId:null}),entered=deferred(),release=deferred();
 s.hooks.advance=async(batch,row)=>{entered.resolve();await release.promise;row.status='succeeded';};
 await flush();await c.estimate();await c.submit();const stored=[...s.batches.values()][0],originalSecond=clone(stored.rows[1]);
 t.mock.timers.tick(1200);await entered.promise;
 if(mutation==='delete')table.records.splice(1,1);else table.records[1].values.p='用户在排队期间写入的新正文，不得替换进旧请求。';
 c.observe();release.resolve();await flush();t.mock.timers.tick(1200);await flush();t.mock.timers.tick(2400);await flush();
 assert.deepEqual(stored.rows.map(x=>x.status),['succeeded','skipped']);
 assert.deepEqual(stored.rows[1].snapshot,originalSecond.snapshot,'The skipped task retains its original frozen input');
 const skipped=s.calls.filter(x=>x.name==='skip');assert.equal(skipped.length,1);
 assert.equal(skipped[0].p.requestId,originalSecond.requestId);assert.match(skipped[0].p.reason,/变化/);
 assert.deepEqual(s.calls.filter(x=>x.name==='permit').map(x=>x.p.requestId),[stored.rows[0].requestId]);
 assert.deepEqual(s.calls.filter(x=>x.name==='advance').map(x=>x.p.requestId),[stored.rows[0].requestId]);
 if(mutation==='edit')assert.equal(table.records[1].values.p,'用户在排队期间写入的新正文，不得替换进旧请求。');
});

for(const stage of ['lease','submit','permit'])test(`pause while awaiting ${stage} cannot be cleared by its late response`,async t=>{
 const {controller:c,service:s}=harness(t),entered=deferred(),release=deferred();
 s.hooks[stage]=async()=>{entered.resolve();await release.promise;};
 await flush();await c.estimate();const submitting=c.submit();
 if(stage==='permit'){await submitting;t.mock.timers.tick(1200);await flush();}
 await entered.promise;c.pause();release.resolve();await submitting;await flush();
 t.mock.timers.tick(2400);await flush();
 assert.equal(s.count('advance'),0,'A late response must not resume the paused lifecycle');
});

test('editing while lease is pending rejects the original quote without submission',async t=>{
 const {controller:c,service:s,table}=harness(t),entered=deferred(),release=deferred();
 s.hooks.lease=async()=>{entered.resolve();await release.promise;};
 await flush();await c.estimate();const submitting=c.submit();await entered.promise;
 table.records[0].values.p='已人工修改';c.observe();release.resolve();await submitting;
 assert.equal(s.count('submit'),0);assert.match(c.getState().error,/变化/);
});

test('two target controllers in the same view share the table lease identity',async t=>{
 const service=fakeService(),table=makeTable(),revisions=new OptimizationRevisions();
 const {controller:a}=harness(t,{service,table,revisions,recordId:'r'});
 // A second harness would enable mock timers twice, so construct its sibling directly.
 const b=createOptimizationController({getTable:()=>table,identity:{documentId:'doc',tableId:'table'},revisions,persist(){},change(){},
  api:service.api,scope:'cell',fieldId:'p',recordId:'r2',instanceId:'same-view'});t.after(()=>b.destroy());
 await flush();await a.estimate();await a.submit();await b.estimate();await b.submit();
 assert.equal(service.count('submit'),2);assert.equal(b.getState().error,'');
 assert.equal(new Set(service.calls.filter(c=>c.name==='lease').map(c=>c.p.instanceId)).size,1);
});

test('reused active batch restores only its authoritative request IDs without incrementing sequence',async t=>{
 const {controller:a,service:s,table,revisions}=harness(t);await flush();await a.estimate();await a.submit();
 const original=clone([...s.batches.values()][0]),seq=revisions.current(table,'r','p').requestSeq;a.destroy();
 s.hooks.submit=async()=>({...original,reusedExisting:true});
 const b=createOptimizationController({getTable:()=>table,identity:{documentId:'doc',tableId:'table'},revisions,persist(){},change(){},api:s.api,scope:'cell',fieldId:'p',recordId:'r',instanceId:'same-view'});t.after(()=>b.destroy());
 await flush();await b.estimate();await b.submit();
 assert.equal(b.getState().batchId,original.batchId);
 assert.deepEqual(b.getState().rows.map(r=>r.requestId),original.rows.map(r=>r.requestId));
 assert.equal(revisions.current(table,'r','p').requestSeq,seq);assert.equal(s.count('advance'),0);
});

test('unknown retry requires acknowledgment and sends original unknown request ID in the new submission',async t=>{
 const {controller:c,service:s}=harness(t);s.hooks.advance=async(batch,row)=>{row.status='unknown';};
 await flush();await c.estimate();await c.submit();t.mock.timers.tick(1200);await flush();
 const old=c.getState().rows[0].requestId,before=s.count('estimate');
 await c.retry();assert.equal(s.count('estimate'),before);assert.match(c.getState().error,/重复收费/);
 await c.retry({acknowledgeUnknown:true});await c.submit();
 const submissions=s.calls.filter(x=>x.name==='submit');assert.equal(submissions.length,2);
 assert.deepEqual(submissions[1].p.acknowledgeUnknownRequestIds,[old]);
 assert.notEqual(submissions[1].p.rows[0].requestId,old);
});

test('refresh recovery of preparing rows remains paused until explicit budget confirmation and continue',async t=>{
 const {controller:first,service:s,table,revisions}=harness(t);await flush();await first.estimate();await first.submit();
 const stored=[...s.batches.values()][0];stored.rows[0].status='preparing';stored.paused=true;stored.preflightSkipped=[{recordId:'empty',reason:'提示词为空'}];first.destroy();
 const c=createOptimizationController({getTable:()=>table,identity:{documentId:'doc',tableId:'table'},revisions:new OptimizationRevisions(revisions.serialize()),persist(){},change(){},api:s.api,scope:'cell',fieldId:'p',recordId:'r',instanceId:'same-view'});t.after(()=>c.destroy());
 await flush();await c.recover(stored.batchId);t.mock.timers.tick(1200);await flush();assert.equal(s.count('advance'),0);
 assert.equal(c.getState().permissions.canContinue,true);
 assert.deepEqual(c.getState().range,{total:2,processable:1,skipped:stored.preflightSkipped});
 await c.continue();assert.equal(s.count('continue'),0,'Fresh quote must be displayed before confirmation');
 await c.continue();t.mock.timers.tick(1200);await flush();assert.equal(s.count('advance'),1);
});

test('continue never reuses a new-attempt quote for the recovered frozen batch',async t=>{
 const {controller:c,service:s}=harness(t);await flush();await c.estimate();await c.submit();
 const stored=[...s.batches.values()][0];stored.paused=true;
 await c.recover(stored.batchId);assert.equal(c.getState().quote,null);
 await c.estimate();const newAttempt=s.calls.filter(x=>x.name==='estimate').at(-1).p.rows;
 assert.notDeepEqual(newAttempt,stored.rows.map(x=>x.snapshot));
 await c.continue();assert.equal(s.count('continue'),0);
 const original=s.calls.filter(x=>x.name==='estimate').at(-1).p.rows;
 assert.deepEqual(original,stored.rows.map(x=>x.snapshot));
 await c.continue();assert.equal(s.count('continue'),1);
});

test('continuation estimate cannot authorize a new request for a stopped batch',async t=>{
 const {controller:c,service:s}=harness(t);await flush();await c.estimate();await c.submit();await c.stop();
 await c.estimate();assert.equal(c.getState().permissions.canSubmit,true);
 await c.continue();assert.equal(c.getState().permissions.canSubmit,false);
 await c.submit();assert.equal(s.count('submit'),1);
});

test('leaving during continuation re-estimate discards the late quote',async t=>{
 const {controller:c,service:s}=harness(t);await flush();await c.estimate();await c.submit();
 await c.recover([...s.batches.keys()][0]);const entered=deferred(),release=deferred();
 s.hooks.estimate=async()=>{entered.resolve();await release.promise;};
 const pending=c.continue();await entered.promise;c.pause();release.resolve();await pending;
 assert.equal(c.getState().quote,null);assert.equal(s.count('continue'),0);assert.equal(s.count('advance'),0);
});

test('applied suggestion cannot be reapplied after undo/redo and request sequence never rewinds',async t=>{
 const {controller:c,service:s,table,revisions,history}=harness(t);s.hooks.advance=async(batch,row)=>{row.status='succeeded';row.suggestion={status:'valid',text:'一只白猫。'};};
 await flush();await c.estimate();await c.submit();t.mock.timers.tick(1200);await flush();
 const row=c.getState().rows[0];assert.equal(row.canApply,true);await c.apply(row.requestId);
 assert.equal(c.getState().rows[0].reason,'');assert.equal(c.getState().rows[0].suggestionStatus,'applied');
 const applied=clone(table),high=revisions.current(table,'r','p'),count=history.length;
 Object.assign(table,clone(history[0]));c.observe();const undo=revisions.current(table,'r','p');
 assert.equal(c.getState().rows[0].suggestionStatus,'reverted');assert.match(c.getState().rows[0].reason,/已撤销/);
 assert.ok(undo.revision>high.revision);assert.equal(undo.requestSeq,high.requestSeq);
 await c.apply(row.requestId);assert.equal(history.length,count);
 Object.assign(table,applied);c.observe();assert.ok(revisions.current(table,'r','p').revision>undo.revision);
 assert.equal(c.getState().rows[0].suggestionStatus,'applied');
 table.records[0].values.p='后来手动修改的内容';c.observe();assert.equal(c.getState().rows[0].suggestionStatus,'stale');
 assert.equal(s.count('advance'),1);
});

function mountHarness(t,{references=[],discovered=[],discoveryGate=null}={}){
 const doc=installDom(t);
 const table=makeTable(),identity={documentId:crypto.randomUUID(),tableId:crypto.randomUUID()},graph={};
 const node={graph,properties:{[NAMESPACE]:{tableId:identity.tableId,revisions:{},batches:clone(references)}}},calls=[];
 const fetchApi=async(url,options)=>{
  const action=url.split('/').at(-1),payload=JSON.parse(options.body);calls.push({action,payload});
  if(action==='query'&&discoveryGate)await discoveryGate;
  const result=action==='query'?{batches:clone(discovered)}:action==='recover'?{batchId:payload.batchId,rows:[]}
   :action==='capabilities'?{available:true,deepseekKeyConfigured:true,models:['gpt-4.1-mini','deepseek-flash']}:{status:'ready',quoteId:'estimate',expiresAt:Date.now()+300000};
  return {ok:true,json:async()=>result};
 };
 const mounts=[];
 function mount(){
  // Skip rendering the panel; exercise actual attach/discovery/recovery code.
  const editor={nativeDocument:{},beginAsync:(target,requestId)=>({...target,requestId}),canAsync:()=>true,releaseAsync(){},root:new Element('div'),change(){},onTableChange(){return()=>{};}};
  const lifecycle=attachPromptOptimization({node,graph,editor,getTable:()=>table,identity,fetchApi});mounts.push(lifecycle);
  editor.openPromptOptimization({scope:'cell',fieldId:'p',recordId:'r'});return lifecycle;
 }
 t.after(()=>{mounts.forEach(m=>m.destroy());doc.restore();});
 return {node,calls,mount,identity};
}

test('native history cannot restore task facts: remount discovers them from the ledger without rewriting workflow properties',async t=>{
 const reference={batchId:'durable-reference',scope:'cell',fieldId:'p',recordId:'r'};
 const {node,calls,mount,identity}=mountHarness(t,{references:[reference],discovered:[reference]});const first=mount();await flush();
 const before=calls.filter(c=>c.action==='recover').length;assert.ok(before>=1);first.destroy();
 node.properties[NAMESPACE]={tableId:identity.tableId,revisions:{},batches:[]};
 mount();await flush();
 const after=calls.filter(c=>c.action==='recover');assert.ok(after.length>before);
 assert.ok(after.every(c=>c.payload.batchId==='durable-reference'));
 assert.deepEqual(node.properties[NAMESPACE].batches,[]);
 assert.equal(calls.filter(call=>['submit','advance'].includes(call.action)).length,0);
});

test('server target discovery recovers batches absent from workflow references',async t=>{
 const summary={batchId:'server-only',scope:'cell',fieldId:'p',recordId:'r',updatedAt:100};
 const {node,calls,mount,identity}=mountHarness(t,{discovered:[summary]});mount();await flush();
 assert.deepEqual(calls.find(c=>c.action==='query').payload.target,identity);
 assert.deepEqual(calls.filter(c=>c.action==='recover').map(c=>c.payload.batchId),['server-only']);
 assert.deepEqual(node.properties[NAMESPACE].batches,[]);
 assert.equal(calls.filter(c=>['submit','advance'].includes(c.action)).length,0);
});

test('newest server-discovered batch is recovered when summaries are newest-first',async t=>{
 const newer={batchId:'newer',scope:'cell',fieldId:'p',recordId:'r',updatedAt:200};
 const older={...newer,batchId:'older',updatedAt:100};
 const {calls,mount}=mountHarness(t,{discovered:[newer,older]});mount();await flush();
 assert.deepEqual(calls.filter(c=>c.action==='recover').map(c=>c.payload.batchId),['newer']);
});

test('recovery without trustworthy revision metadata keeps suggestions stale and non-applicable',async t=>{
 const table=makeTable(),sourceRevisions=new OptimizationRevisions();
 const frozen=await freezeSnapshot(table,{documentId:'doc',tableId:'table',recordId:'r',fieldId:'p'},sourceRevisions,{begin:true});
 const service=fakeService();service.batches.set('untrusted-revision',{batchId:'untrusted-revision',paused:true,rows:[{
  requestId:'old-request',snapshot:frozen.wire,status:'succeeded',suggestion:{status:'valid',text:'一只白猫。'},
 }]});
 const {controller:c,history}=harness(t,{service,table,revisions:new OptimizationRevisions()});await flush();await c.recover('untrusted-revision');
 assert.equal(c.getState().rows[0].suggestionStatus,'stale');assert.equal(c.getState().rows[0].canApply,false);
 await c.applyAll();assert.equal(history.length,0);assert.equal(table.records[0].values.p,'一只白猫，白色的猫。');
 assert.equal(service.count('advance'),0);
});

// A real newly-created batch starts with a minimal reference. Delayed discovery
// after native Undo must not turn a read into a new serializable edit.
test('late discovery preserves existing serialized references and excludes mutable summaries',async t=>{
 const reference={batchId:'new-live-batch',scope:'cell',fieldId:'p',recordId:'r',updatedAt:10};
 let release;const discoveryGate=new Promise(resolve=>release=resolve);
 const summary={...reference,updatedAt:99,rowCount:1,statusCounts:{succeeded:1},paused:true,stopped:false};
 const {node,mount}=mountHarness(t,{references:[reference],discovered:[summary],discoveryGate});
 mount();await flush();const before=JSON.stringify(node.properties[NAMESPACE]);
 release();await flush();
 assert.equal(JSON.stringify(node.properties[NAMESPACE]),before,'query completion must not create an edit that could clear redo');
 assert.deepEqual(node.properties[NAMESPACE].batches,[reference]);
});

test('retired DeepSeek cannot be selected and exposes no key setter',async t=>{
 const {controller:c}=harness(t);await flush();const before=c.getState().model;assert.equal(c.setProvider('deepseek'),false);assert.equal(c.getState().model,before);assert.equal(c.setDeepSeekKey,undefined);
});

test('recovery restores frozen Qwen provider, history currency and local query hints',async t=>{
 const {controller:c,service:s}=harness(t);
 const estimate=s.api.estimate;s.api.estimate=async p=>({...await estimate(p),price:{currency:p.model.startsWith('qwen3.5:')?'local':'credits'}});
 s.hooks.submit=undefined;
 await flush();c.setProvider('qwen');await c.estimate();await c.submit();
 const stored=[...s.batches.values()][0];stored.price={currency:'local',version:'historic-rate'};stored.currency='local';stored.provider='qwen';
 stored.rows[0].status='succeeded';stored.rows[0].actualCredits=4;stored.rows[0].usageCostUSD=0.002;
 await c.recover(stored.batchId);
 assert.equal(c.getState().model,'qwen3.5:9b-q4_K_M');assert.equal(c.getState().batchProvider,'qwen');
 assert.equal(c.getState().batchPrice.version,'historic-rate');assert.equal(c.getState().batchCurrency,'local');
 assert.equal(c.getState().rows[0].actualCredits,4);assert.equal(c.getState().rows[0].usageCostUSD,null);
 assert.equal(c.setProvider('comfy'),true);await c.estimate();assert.equal(c.getState().quote.price.currency,'credits');
 assert.equal(c.getState().rows[0].currency,'local','old result never relabeled with new quote currency');
 await c.submit();assert.equal(c.getState().rows.length,1);assert.equal(c.getState().rows[0].currency,'credits');
 assert.equal(c.getState().batchProvider,'comfy');
});

test('Qwen tick routes advance/query/recover by frozen model',async t=>{
 const {controller:c,service:s}=harness(t);
 await flush();c.setProvider('qwen');await c.estimate();await c.submit();
 t.mock.timers.tick(1200);await flush();
 assert.equal(s.calls.find(x=>x.name==='advance').p.provider,'qwen');
 t.mock.timers.tick(1200);await flush();
 assert.ok(s.calls.filter(x=>['query','recover'].includes(x.name)).every(x=>x.p.provider==='qwen'));
});

for(const originalProvider of ['comfy','qwen'])test(`cross-provider reusedExisting restores ${originalProvider} frozen routing and currency`,async t=>{
 const {controller:a,service:s,table,revisions}=harness(t);
 const estimate=s.api.estimate;s.api.estimate=async p=>({...await estimate(p),price:{currency:p.model.startsWith('qwen3.5:')?'local':'credits'}});
 await flush();a.setProvider(originalProvider);await a.estimate();await a.submit();
 const original=[...s.batches.values()][0];original.provider=originalProvider;original.currency=originalProvider==='qwen'?'local':'credits';original.price={currency:original.currency};
 const sequence=revisions.current(table,'r','p').requestSeq;a.destroy();
 s.hooks.submit=async()=>({...original,reusedExisting:true});
 const b=createOptimizationController({getTable:()=>table,identity:{documentId:'doc',tableId:'table'},revisions,persist(){},change(){},api:s.api,scope:'cell',fieldId:'p',recordId:'r',instanceId:'same-view'});t.after(()=>b.destroy());
 await flush();b.setProvider(originalProvider==='qwen'?'comfy':'qwen');await b.estimate();await b.submit();
 assert.equal(b.getState().provider,originalProvider);assert.equal(b.getState().model,original.rows[0].snapshot.model);
 assert.equal(b.getState().batchCurrency,original.currency);assert.equal(b.getState().rows[0].currency,original.currency);
 assert.equal(b.getState().quote,null);assert.equal(revisions.current(table,'r','p').requestSeq,sequence);
 assert.deepEqual(b.getState().rows.map(r=>r.requestId),original.rows.map(r=>r.requestId));
 t.mock.timers.tick(1200);await flush();assert.equal(s.count('advance'),0,'Reused batch waits for explicit continuation');
 await b.continue();assert.equal(b.getState().quote.price.currency,original.currency);await b.continue();
 t.mock.timers.tick(1200);await flush();assert.equal(s.calls.find(x=>x.name==='advance').p.provider,originalProvider);
 assert.ok(s.calls.filter(x=>['query','recover'].includes(x.name)&&x.p.provider).every(x=>x.p.provider===originalProvider));
});

for(const oldFailure of [false,true])test(`provider switch abandons pending Comfy quote including late ${oldFailure?'failure':'success'}`,async t=>{
 const {controller:c,service:s}=harness(t),oldGate=deferred(),newGate=deferred();await flush();
 s.hooks.estimate=async p=>{await (p.model==='gpt-4.1-mini'?oldGate.promise:newGate.promise);if(p.model==='gpt-4.1-mini'&&oldFailure)throw Error('obsolete Comfy price failure');};
 const estimate=s.api.estimate;s.api.estimate=async p=>({...await estimate(p),price:{currency:p.model.startsWith('qwen3.5:')?'local':'credits'}});
 const old=c.estimate();await flush();assert.equal(c.getState().busy,true);assert.equal(c.getState().permissions.canChangeProvider,true);
 assert.equal(c.setProvider('qwen'),true);assert.equal(c.getState().busy,false);assert.equal(c.getState().permissions.canEstimate,true);
 const current=c.estimate();await flush();assert.equal(c.getState().busy,true);
 oldGate.resolve();await old;assert.equal(c.getState().busy,true,'Old finally must not release the new quote busy state');assert.equal(c.getState().quote.status,'estimating');assert.equal(c.getState().error,'');
 newGate.resolve();await current;assert.equal(c.getState().busy,false);assert.equal(c.getState().model,'qwen3.5:9b-q4_K_M');assert.equal(c.getState().quote.price.currency,'local');assert.equal(c.getState().error,'');
 assert.equal(s.count('submit'),0);assert.equal(s.count('advance'),0);
});

test('slow initial Comfy capabilities never blocks provider or overwrites current Qwen capabilities',async t=>{
 const s=fakeService(),old=deferred();s.api.capabilities=async p=>p.model==='gpt-4.1-mini'?old.promise:{available:true,models:[{id:'qwen3.5:9b-q4_K_M',provider:'qwen'}],};
 const {controller:c}=harness(t,{service:s});assert.equal(c.getState().busy,false);assert.equal(c.getState().permissions.canChangeProvider,true);
 c.setProvider('qwen');await flush();assert.equal(c.getState().provider,'qwen');
 old.resolve({available:false,reason:'obsolete pricing unavailable',models:['gpt-4.1-mini']});await flush();
 assert.equal(c.getState().model,'qwen3.5:9b-q4_K_M');assert.equal(c.getState().provider,'qwen');assert.equal(c.getState().models[0].id,'qwen3.5:9b-q4_K_M');assert.equal(c.getState().error,'');
});

test('reopening the same controller observes Active mode without discarding its quote',async t=>{
 const doc=installDom(t);
 const table=makeTable(),identity={documentId:crypto.randomUUID(),tableId:crypto.randomUUID()},graph={},node={graph,mode:4,properties:{[NAMESPACE]:{tableId:identity.tableId,revisions:{},batches:[]}}};
 let container,cleanup,estimates=0;const estimated=deferred();
 const editor={nativeDocument:{},beginAsync:(target,requestId)=>({...target,requestId}),canAsync:()=>true,releaseAsync(){},root:new Element('div'),change(){},onTableChange(){return()=>{};}};
 const fetchApi=async(url)=>{const action=url.split('/').at(-1);if(action==='estimate'){estimates++;estimated.resolve();}return {ok:true,json:async()=>action==='query'?{batches:[]}:action==='capabilities'?{available:true,models:['gpt-4.1-mini','qwen3.5:9b-q4_K_M']}:{status:'ready',quoteId:'retained',estimatedCredits:1,expiresAt:Date.now()+300000}};};
 const lifecycle=attachPromptOptimization({node,graph,editor,getTable:()=>table,identity,fetchApi});t.after(()=>{cleanup?.();lifecycle.destroy();doc.restore();});
 const target={scope:'cell',fieldId:'p',recordId:'r'},find=(root,test)=>test(root)?root:root.children.map(e=>find(e,test)).find(Boolean);
 editor.openPromptOptimization(target);container=doc.body;await estimated.promise;await flush();assert.equal(estimates,1);
 assert.equal(find(container,e=>e['aria-label']==='开始改写').disabled,true);assert.ok(find(container,e=>e.className==='opt-message'&&e.textContent?.includes('停用')));
 node.mode=0;editor.openPromptOptimization(target);await flush();assert.equal(estimates,1,'Mode refresh preserves the existing quote');
 assert.equal(find(container,e=>e['aria-label']==='开始改写').disabled,false);
 const inactive=find(container,e=>e.className==='opt-message');assert.ok(!inactive.textContent.includes('停用'));
});


test('pending permit and blocking model response publish immediate stages and clear on settlement',async t=>{
 const {controller:c,service:s}=harness(t),permit=deferred(),response=deferred();
 s.hooks.permit=()=>permit.promise;
 s.hooks.advance=async(_batch,row)=>{await response.promise;row.status='succeeded';};
 await flush();await c.estimate();await c.submit();assert.equal(c.getState().draftActive,false);
 t.mock.timers.tick(1200);await flush();
 assert.equal(c.getState().requestActivity.phase,'prepare');assert.equal(c.getState().permissions.canEstimate,false);
 permit.resolve();await flush();assert.equal(c.getState().requestActivity.phase,'request');
 assert.equal(c.getState().permissions.canSubmit,false);assert.equal(c.getState().permissions.canStop,true);
 response.resolve();await flush();assert.equal(c.getState().requestActivity,null);assert.equal(c.getState().rows[0].status,'succeeded');
 c.setRequirements('更简洁');assert.equal(c.getState().draftActive,true);
});

test('advance failure exits waiting display and pauses without automatic resubmission',async t=>{
 const {controller:c,service:s}=harness(t);s.hooks.advance=()=>{throw Error('模拟连接中断');};
 await flush();await c.estimate();await c.submit();t.mock.timers.tick(1200);await flush();
 assert.equal(c.getState().requestActivity,null);assert.equal(c.getState().paused,true);assert.match(c.getState().error,/连接中断/);
 t.mock.timers.tick(1200);await flush();assert.equal(s.count('advance'),1);
});


test('editing after unknown cannot bypass acknowledgement; explicit submit carries exact prior IDs',async t=>{
 const {controller:c,service:s}=harness(t);s.hooks.advance=async(_batch,row)=>{row.status='unknown';};
 await flush();await c.estimate();await c.submit();t.mock.timers.tick(1200);await flush();
 const old=c.getState().rows[0].requestId;c.setRequirements('只去除重复');await c.estimate();
 await c.submit();assert.equal(s.count('submit'),1);assert.match(c.getState().error,/先确认全部历史未知/);
 await c.submit({acknowledgeUnknown:true});assert.equal(s.count('submit'),2);
 assert.deepEqual(s.calls.filter(x=>x.name==='submit')[1].p.acknowledgeUnknownRequestIds,[old]);
});


test('saved application receipts restore as applied and cannot become a second edit after reload',async t=>{
 const s=fakeService(),table=makeTable(),revisions=new OptimizationRevisions(),receipts=new Map();
 const original=clone(table);
 t.mock.timers.enable({apis:['setTimeout']});const identity={documentId:'doc',tableId:'table'};
 const common={getTable:()=>table,identity,revisions,persist(){},change:fn=>fn(table),api:s.api,scope:'cell',fieldId:'p',recordId:'r',instanceId:'receipt-view',getAppliedRequestIds:id=>receipts.get(id)||[],onApplied:(id,ids)=>receipts.set(id,ids)};
 const c=createOptimizationController(common);s.hooks.advance=async(_b,row)=>{row.status='succeeded';row.suggestion={status:'valid',text:'一只白猫。'};};
 await flush();await c.estimate();await c.submit();t.mock.timers.tick(1200);await flush();
 const batchId=c.getState().batchId,row=c.getState().rows[0];await c.apply(row.requestId);
 assert.deepEqual(receipts.get(batchId),[row.requestId]);c.destroy();
 let writes=0;const restored=createOptimizationController({...common,revisions:new OptimizationRevisions(revisions.serialize()),change(){writes++;}});t.after(()=>restored.destroy());
 await restored.recover(batchId);assert.equal(restored.getState().rows[0].suggestionStatus,'applied');assert.equal(restored.getState().rows[0].reason,'');
 await restored.apply(row.requestId);assert.equal(writes,0);assert.equal(s.count('advance'),1);
 restored.destroy();Object.assign(table,original);
 const undone=createOptimizationController({...common,revisions:new OptimizationRevisions(revisions.serialize()),change(){writes++;}});t.after(()=>undone.destroy());
 await undone.recover(batchId);assert.equal(undone.getState().rows[0].suggestionStatus,'reverted');
 await undone.apply(row.requestId);assert.equal(writes,0);assert.equal(s.count('advance'),1);
});


test('unconfirmed creation retains an in-memory query identity without persisting history or retrying',async t=>{
 const {controller:c,service:s,savedBatches}=harness(t);s.hooks.submit=()=>{throw Error('创建未成功');};
 await flush();await c.estimate();await c.submit();assert.deepEqual(savedBatches,[]);assert.ok(c.getState().batchId);assert.equal(c.getState().permissions.canSubmit,false);assert.equal(s.count('advance'),0);assert.equal(s.count('submit'),1);
});

test('missing saved batch stays on the original identity instead of substituting unrelated target history',async t=>{
 const {controller:c,service:s}=harness(t);await flush();await c.estimate();await c.submit();const id=c.getState().batchId;
 const recover=s.api.recover,query=s.api.query;s.api.recover=async p=>{if(p.batchId==='missing')throw Error('找不到优化任务');return recover(p);};
 s.api.query=async p=>p.target?{batches:[{batchId:'different',scope:'cell',fieldId:'other',recordId:'r',updatedAt:10},{batchId:id,scope:'cell',fieldId:'p',recordId:'r',updatedAt:1}]}:query(p);
 await c.recover('missing');assert.equal(c.getState().batchId,'missing');assert.match(c.getState().error,/暂未查到原批次/);assert.equal(c.getState().permissions.canEstimate,false);await c.estimate();await c.submit();assert.equal(s.count('submit'),1);assert.equal(s.count('advance'),0);
});

for(const scope of ['cell','column'])test(scope+' rewrites preview only, then apply once through the controller',async t=>{
 const doc=installDom(t);t.after(()=>doc.restore());
 const {controller:c,service,table,history}=harness(t,{scope,recordId:scope==='cell'?'r':null});
 const before=clone(table),count=scope==='cell'?1:2;
 service.hooks.advance=async(batch,row)=>{
  row.status='succeeded';
  row.suggestion={status:'valid',text:row.snapshot.target.recordId==='r'?'白猫。\n保留换行':'女孩合上书后站起。'};
 };
 const mount=()=>createOptimizationComposer({controller:c,container:new Element('div'),fieldName:'提示词'});
 let view=mount();t.after(()=>view.destroy());
 const find=(node,match)=>match(node)?node:node.children.map(child=>find(child,match)).find(Boolean);
 const control=label=>find(view.root,node=>node['aria-label']===label);
 const toggle=()=>find(view.root,node=>node.tagName==='button'&&node['aria-pressed']==='false'&&['改写要求','改写结果'].includes(node.textContent));
 const click=element=>element.onclick({stopPropagation(){},preventDefault(){}});
 await flush();
 if(scope==='column'){
  const rail=find(view.root,node=>node.className==='llm-io-task-rail');
  assert.equal(rail.children.length,table.records.length);
  const purpose=value=>find(view.root,node=>node.dataset.purpose===value);
  assert.equal(purpose(''),undefined);
  assert.equal(purpose('image').getAttribute('aria-pressed'),'true');
  await click(purpose('video'));
  assert.equal(control('改写模板').value,'minimax-faithful');
  await click(purpose('image'));
  assert.equal(control('改写模板').value,'qwen-faithful');
  assert.equal(purpose('video').getAttribute('aria-pressed'),'false');
  assert.equal(rail.children[0]['aria-selected'],'true');
  await click(rail.children[1]);
  assert.equal(rail.children[0]['aria-selected'],'false');
  assert.equal(control('当前任务原文').value,table.records[1].values.p);
  await click(rail.children[0]);
 }
 c.setRequirements('简化句子');await c.estimate();await c.submit();
 for(let i=0;i<count;i++){t.mock.timers.tick(1200);await flush();}
 const expected=scope==='cell'?'白猫。\n保留换行':'第 1 行\n白猫。\n保留换行';
 assert.equal(control('改写结果').value,expected);
 assert.equal(control('改写结果').readOnly,true);
 assert.equal(control('改写要求').hidden,true);
 assert.deepEqual(table,before);assert.equal(history.length,0);
 await click(toggle());assert.equal(control('改写要求').value,'简化句子');
 assert.equal(control('应用结果').disabled,true);
 await click(toggle());assert.equal(control('改写结果').hidden,false);
 assert.equal(control('应用结果').disabled,false);assert.equal(service.count('submit'),1);
 view.destroy();view=mount();
 assert.deepEqual(table,before);assert.equal(control('改写结果').value,expected);
 if(scope==='column'){
  const rail=find(view.root,node=>node.className==='llm-io-task-rail');
  assert.equal(rail.children.length,table.records.length);
  await click(rail.children[1]);
  assert.match(control('改写结果').value,/女孩合上书后站起/);
  table.records[1].values.p='手动改写';c.observe();
  assert.match(control('改写结果').value,/第 2 行 · 已过期/);
 }
 await click(control('应用结果'));t.mock.timers.tick(0);await flush();
 assert.equal(history.length,1);assert.equal(table.records[0].values.p,'白猫。\n保留换行');
 assert.equal(table.records[1].values.p,scope==='column'?'手动改写':before.records[1].values.p);
 assert.equal(control('应用结果').disabled,true);
 Object.assign(table,clone(history[0]));c.observe();
 assert.equal(table.records[0].values.p,before.records[0].values.p);
 assert.equal(control('应用结果').disabled,true);assert.equal(service.count('advance'),count);
 if(scope==='cell'){
  await click(toggle());c.setRequirements('重新改写');
  service.hooks.advance=async(batch,row)=>{row.status='succeeded';row.suggestion={status:'valid',text:'第二次建议'};};
  await click(control('重新生成'));t.mock.timers.tick(1200);await flush();
  assert.equal(control('改写结果').hidden,false);assert.equal(control('改写结果').value,'第二次建议');
  assert.deepEqual(table,before);assert.equal(history.length,1);
 }
});

test('stored polish default does not contradict expansion, custom requirements survive',async()=>{
 for(const requirements of [DEFAULT_REQUIREMENTS,'保留雪山，使用远景。']){
  const table=makeTable(),service=fakeService();
  let rows;
  const controller=createOptimizationController({getTable:()=>table,identity:{documentId:'doc',tableId:'table'},
   revisions:new OptimizationRevisions(),persist:()=>{},scope:'column',fieldId:'p',
   preferences:{requirements,rewrite:{template:'minimax-expand',task:'reference'}},
   api:{...service.api,estimate:async input=>{rows=input.rows;return {status:'unavailable'};}}});
  try{
   await flush();await controller.estimate();
   assert.equal(rows.length,2);
   for(const row of rows){
    assert.deepEqual(row.rewrite,{version:1,strength:'expand',task:'reference'});
    assert.equal(row.requirements,requirements===DEFAULT_REQUIREMENTS?'':requirements);
    assert.equal(row.input.optimization_requirements,row.requirements);
    assert.ok(!row.requirements.includes(DEFAULT_REQUIREMENTS));
    if(requirements!==DEFAULT_REQUIREMENTS)assert.ok(row.requirements.includes(requirements));
   }
  }finally{controller.destroy();}
 }
});

test('MiniMax review survives recovery, distinguishes unchanged expansion and keeps notes out of history',async t=>{
 const doc=installDom(t);t.after(()=>doc.restore());
 const {controller:c,service,table,revisions}=harness(t,{scope:'column',recordId:null});
 await flush();c.setRewrite({template:'minimax-expand',task:'text2video'});
 const body='integrated_multimodal_description: [Shot 1] 猫在柔和光线下。\noverall_soundscape: N/A\nnon_diegetic_music: N/A';
 table.records[1].values.p=body;
 service.hooks.advance=async(batch,row)=>{
  const changed=row.snapshot.target.recordId==='r';
  row.status='succeeded';
  row.suggestion={status:changed?'valid':'unchanged',text:body,rewrite:{version:1,added_details:changed?['柔光']:[],warnings:changed?[]:['正文未变化']}};
 };
 await c.estimate();await c.submit();
 for(let i=0;i<2;i++){t.mock.timers.tick(1200);await flush();}
 const history=[],restored=createOptimizationController({getTable:()=>table,identity:{documentId:'doc',tableId:'table'},revisions,
  persist(){},change(fn){history.push(clone(table));fn(table);},api:service.api,scope:'column',fieldId:'p'});
 t.after(()=>restored.destroy());
 await restored.recover(c.getState().batchId);
 const state=restored.getState();
 assert.equal(state.profile.template,'minimax-expand');
 assert.equal(state.profile.task,'text2video');
 assert.deepEqual(state.rows.map(row=>row.canApply),[true,false]);
 const view=createOptimizationComposer({controller:restored,container:new Element('div'),fieldName:'提示词'});
 t.after(()=>view.destroy());
 const find=(el,cls)=>el.classList.contains(cls)?el:el.children.map(child=>find(child,cls)).find(Boolean);
 const details=find(view.root,'opt-review-details'),rail=find(view.root,'llm-io-task-rail');
 assert.match(details.textContent,/柔光/);
 await rail.children[1].onclick({preventDefault(){},stopPropagation(){}});
 assert.match(rail.children[1].children[1].textContent,/未扩写/);
 assert.match(details.textContent,/正文未变化/);
 assert.doesNotMatch(details.textContent,/柔光/);
 await restored.applyAll();
 assert.equal(history.length,1);
 assert.equal(table.records[0].values.p,body);
 assert.equal(service.count('advance'),2);
});

test('structured requests do not apply a response without review metadata',async t=>{
 const {controller:c,service,history}=harness(t);
 await flush();c.setRewrite({template:'minimax-faithful',task:'text2video'});
 service.hooks.advance=async(batch,row)=>{
  row.status='succeeded';row.suggestion={status:'valid',text:'普通说明'};
 };
 await c.estimate();await c.submit();t.mock.timers.tick(1200);await flush();
 assert.equal(c.getState().rows[0].suggestionStatus,'invalid');
 assert.match(c.getState().rows[0].reason,/审阅回执/);
 await c.applyAll();assert.equal(history.length,0);
});
