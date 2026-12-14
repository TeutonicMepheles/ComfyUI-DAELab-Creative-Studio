import {bindBusinessService} from '../../frontend/src/contracts/business.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {attachGenerationTasks} from '../../frontend/src/features/generation/table_generation_tasks.mjs';

test('an exhausted original request stays readable without sending recover or a new submit',async t=>{
 const stable={documentId:'doc',tableId:'table',nodeId:'node'},source={...stable,recordId:'r',fieldId:'g'},inputDigest='a'.repeat(64);
 const ref={requestId:'original',source,inputDigest,model:'GPT Image 2'};
 const table={fields:[{id:'g',presentation:'generation',readonly:true}],meta:{},records:[{id:'r',values:{},meta:{studioGenerationRefs:{g:[ref]}}}]};
 const report={requestId:'original',source,inputFingerprint:inputDigest,version:9,state:'unknown',phase:'needs_recovery',error:'remote_execution_interrupted_unknown',recovery:{available:false,reason:'recovery_limit_reached',message:'原任务核对次数已用尽，远端结果仍待确认',attempts:3,limit:3}};
 const calls=[],notices=[];
 t.after(bindBusinessService('generation',{request:async action=>{calls.push(action);return {ok:true,json:async()=>({jobs:[report]})};}}));
 const tasks=attachGenerationTasks({getTable:()=>table,editor:{taskIdentity:stable,nativeDocument:{},root:{querySelectorAll:()=>[]}},notify:message=>notices.push(message)});
 t.after(()=>tasks.destroy());
 await tasks.generate('g','r',true);
 assert.deepEqual(calls,['status']);
 assert.equal(tasks.stateFor(table.records[0],'g').error,'remote_execution_interrupted_unknown');
 assert.equal(tasks.stateFor(table.records[0],'g').recovery.attempts,3);
 assert.deepEqual(notices,[report.recovery.message]);
});

test('synchronized and orphaned receipts never poll or create history edits; owning columns still recover',async t=>{
 t.mock.timers.enable({apis:['setInterval']});
 const ref=(fieldId,requestId)=>({requestId,source:{recordId:'r',fieldId}});
 const calls=[],table={fields:[{id:'copy',presentation:'generation',readonly:true},{id:'owned',presentation:'generation',readonly:true}],meta:{liveSource:{fields:{copy:'upstream'}}},records:[{id:'r',values:{},meta:{studioGenerationRefs:{orphan:[ref('orphan','upstream-missing')],copy:[ref('copy','upstream-copy')],owned:[ref('owned','own')]},generationColumns:{orphan:{phase:'complete',requestId:'upstream-missing'},copy:{phase:'running',requestId:'upstream-copy'},owned:{phase:'running',requestId:'own'}}}}]};
 t.after(bindBusinessService('generation',{request:async(_action,options)=>{calls.push(JSON.parse(options.body));return {ok:true,json:async()=>({jobs:[]})};}}));
 let edits=0;const tasks=attachGenerationTasks({getTable:()=>table,editor:{root:{querySelectorAll:()=>[]},change(){edits++;}},notify(){}});t.after(()=>tasks.destroy());
 t.mock.timers.tick(3000);await new Promise(setImmediate);
 assert.deepEqual(calls,[{contractVersion:1,requestIds:['own']}]);assert.equal(edits,0);
 table.fields=table.fields.filter(f=>f.id!=='owned');t.mock.timers.tick(3000);await new Promise(setImmediate);
 assert.equal(calls.length,1);assert.equal(edits,0);assert.equal(table.records[0].meta.generationColumns.orphan.phase,'complete');
});

test('discovery settles a reloaded reference once and only active rows need frequent queries',async t=>{
 t.mock.timers.enable({apis:['setInterval']});
 const identity={documentId:'doc',tableId:'table',nodeId:'node'},digest='a'.repeat(64);
 const refs=['done','active'].map(requestId=>({requestId,source:{...identity,recordId:requestId,fieldId:'g',inputDigest:digest,model:'local'},model:'local',inputDigest:digest}));
 const reports=refs.map((r,i)=>({requestId:r.requestId,source:r.source,inputFingerprint:digest,version:1,state:i?'running':'succeeded',phase:i?'running':'complete'}));
 const table={fields:[{id:'g',presentation:'generation'}],records:refs.map(ref=>({id:ref.source.recordId,meta:{studioGenerationRefs:{g:[ref]}}}))};
 const calls=[];let offline=false;
 t.after(bindBusinessService('generation',{request:async(action,opts)=>{assert.equal(action,'status');const b=JSON.parse(opts.body);calls.push(b);if(offline)throw new Error('network unavailable');return {ok:true,json:async()=>({jobs:b.source?reports:reports.filter(r=>b.requestIds.includes(r.requestId))})};}}));
 const changes=[],tasks=attachGenerationTasks({getTable:()=>table,editor:{taskIdentity:identity,root:{querySelectorAll:()=>[]}},notify(){},onReports:rows=>changes.push(...rows.map(r=>r.phase))});t.after(()=>tasks.destroy());
 assert.equal(tasks.stateFor(table.records[0],'g').phase,'checking');assert.deepEqual(tasks.tasks(),[]);
 t.mock.timers.tick(3000);await new Promise(setImmediate);assert.ok(calls[0].source);assert.equal(calls.length,1);
 t.mock.timers.tick(3000);await new Promise(setImmediate);assert.deepEqual(calls[1].requestIds,['active']);assert.equal(calls.length,2);
 offline=true;t.mock.timers.tick(3000);await new Promise(setImmediate);
 assert.equal(tasks.stateFor(table.records[0],'g').phase,'complete');assert.equal(tasks.stateFor(table.records[1],'g').phase,'running');assert.ok(!changes.includes('needs_recovery'));
});

test('interrupt sends only interruptible, nonterminal identities and deduplicates references',async t=>{
 const calls=[],notes=[];t.after(bindBusinessService('generation',{request:async(action,opts)=>{calls.push({action,body:JSON.parse(opts.body)});return {ok:true,json:async()=>({jobs:[]})};}}));
 const tasks=attachGenerationTasks({getTable:()=>({fields:[],records:[]}),editor:{root:{querySelectorAll:()=>[]}},notify:m=>notes.push(m)});t.after(()=>tasks.destroy());
 const queued={requestId:'queued',phase:'waiting',state:'pending',controls:{interrupt:true}},remote={requestId:'remote',phase:'running',state:'running',controls:{interrupt:false}};
 await tasks.interrupt([queued,remote,queued,{...queued,requestId:'done',state:'cancelled'}]);
 assert.deepEqual(calls,[{action:'interrupt',body:{contractVersion:1,requestIds:['queued']}}]);await tasks.interrupt([remote]);assert.equal(calls.length,1);assert.match(notes.at(-1),/无法中止/);
});

test('explicit restart retains the original and projects its permitted successor across reverse ledger order',async t=>{
 t.mock.timers.enable({apis:['setInterval']});const stable={documentId:'doc',tableId:'table',nodeId:'node'},source={...stable,recordId:'r',fieldId:'g',inputDigest:'a'.repeat(64),model:'synthetic',createdAt:1};
 const old={requestId:'old',source,inputFingerprint:source.inputDigest,version:9,state:'cancelled',phase:'interrupted',controls:{restart:true}};
 const ref={requestId:'old',inputDigest:source.inputDigest,source,model:source.model},table={fields:[{id:'g',presentation:'generation'}],records:[{id:'r',values:{},meta:{studioGenerationRefs:{g:[ref]}}}]};let next;const calls=[];
 t.after(bindBusinessService('generation',{request:async(action,opts)=>{const body=JSON.parse(opts.body);calls.push(action);if(action==='restart'){assert.equal(body.jobs[0].requestId,old.requestId);next={...old,requestId:body.jobs[0].newRequestId,source:{...source,previous_request_id:'old'},phase:'waiting',state:'pending',version:0};return {ok:true,json:async()=>({jobs:[next]})}}return {ok:true,json:async()=>({jobs:next?[next,old]:[old]})};}}));
 const editor={taskIdentity:stable,root:{querySelectorAll:()=>[]},beginAsync:(_target,requestId)=>({requestId}),canAsync:()=>true,releaseAsync(){},applyAsync:(tickets,fn)=>{assert.equal(tickets.length,1,'standalone native adapter expects a ticket array');fn(table);return true}};
 const tasks=attachGenerationTasks({getTable:()=>table,editor,notify:m=>assert.fail(m)});t.after(()=>tasks.destroy());
 await tasks.restartOriginal('g','r',{...old,controls:{restart:false}});assert.deepEqual(calls,[]);
 await tasks.restartOriginal('g','r',old);assert.notEqual(next.requestId,old.requestId);assert.deepEqual(table.records[0].meta.studioGenerationRefs.g.map(r=>r.requestId),['old',next.requestId]);
 table.records[0].meta.studioGenerationRefs.g=[];t.mock.timers.tick(3000);await new Promise(setImmediate);
 assert.equal(tasks.stateFor(table.records[0],'g').requestId,next.requestId);assert.deepEqual(calls,['restart','status']);
});

test('a lost restart acknowledgement keeps the successor and prevents a second restart',async t=>{
 const stable={documentId:'doc',tableId:'table',nodeId:'node'},source={...stable,recordId:'r',fieldId:'g',inputDigest:'a'.repeat(64),model:'local'};
 const ref={requestId:'original',source,inputDigest:source.inputDigest,model:source.model},old={...ref,state:'cancelled',phase:'interrupted',controls:{restart:true}};
 const row={id:'r',values:{},meta:{studioGenerationRefs:{g:[ref,{...ref,requestId:'foreign',source:{...source,nodeId:'foreign'}}]}}},table={fields:[{id:'g',presentation:'generation'}],records:[row]};
 const calls=[],notes=[];t.after(bindBusinessService('generation',{request:async(action,opts)=>{calls.push({action,body:JSON.parse(opts.body)});throw new Error('connection reset after write');}}));
 const tasks=attachGenerationTasks({getTable:()=>table,editor:{taskIdentity:stable,root:{querySelectorAll:()=>[]},beginAsync:(_scope,requestId)=>({requestId}),canAsync:()=>true,releaseAsync(){},applyAsync:(_tickets,edit)=>{edit(table);return true}},notify:m=>notes.push(m)});t.after(()=>tasks.destroy());
 await tasks.restartOriginal('g','r',old);const current=tasks.stateFor(row,'g');
 assert.equal(current.requestId,calls[0].body.jobs[0].newRequestId);assert.equal(current.phase,'needs_recovery');assert.equal(current.needsOriginalFence,false);assert.deepEqual(current.history.map(r=>r.requestId),['original']);
 await tasks.restartOriginal('g','r',old);assert.equal(calls.length,1);assert.match(notes.at(-1),/后续请求/);
});

test('a new request missing during registration stays checking until the original appears',async t=>{
 const stable={documentId:'doc',tableId:'table',nodeId:'node'},inputDigest='a'.repeat(64);
 const source={...stable,recordId:'r',fieldId:'g',createdAt:Date.now()-77000,inputDigest};
 const ref={requestId:'original',source,inputDigest,model:'local'};
 const table={fields:[{id:'g',presentation:'generation',readonly:true}],meta:{},records:[{id:'r',values:{},meta:{studioGenerationRefs:{g:[ref]}}}]};
 let found=false;const calls=[];
 t.after(bindBusinessService('generation',{request:async action=>{
  calls.push(action);
  return found?{ok:true,json:async()=>({jobs:[{requestId:'original',source,inputFingerprint:inputDigest,version:1,state:'running',phase:'running'}]})}:{ok:false,status:404,json:async()=>({code:'record_not_found'})};
 }}));
 const tasks=attachGenerationTasks({getTable:()=>table,editor:{taskIdentity:stable,nativeDocument:{},root:{querySelectorAll:()=>[]}},notify(){}});
 t.after(()=>tasks.destroy());
 const check=()=>tasks.generate('g','r',true),state=()=>tasks.stateFor(table.records[0],'g');
 await check();assert.equal(state().phase,'checking');assert.equal(state().needsOriginalFence,false);
 t.mock.method(Date,'now',()=>source.createdAt+137000);await check();assert.equal(state().needsOriginalFence,true);
 found=true;await check();assert.equal(state().phase,'running');assert.equal(state().needsOriginalFence,false);
 assert.deepEqual(calls,['status','status','status','recover']);
});
