import test from 'node:test';
import assert from 'node:assert/strict';
import {bindGenerationHttp} from '../../web/integrations/comfyui/business/business_http.js';
import {createBusinessDocument} from '../../web/application/business_document.js';
import {tableInputStamp} from '../../web/integrations/comfyui/business/business_document_host.js';
import {createMaterialTable} from '../../web/features/table/table_material_columns.mjs';
import {attachGenerationTasks} from '../../web/features/generation/table_generation_tasks.mjs';
import {generationInputDigest} from '../../web/features/generation/generation_session.js';
import {addGenerationColumn,COMFY_VIDEO_MODELS,generationInput} from '../../web/features/generation/table_generation_model.mjs';

function complete(job){
 const id=job.requestId,item={asset_id:'asset-'+id,reference_id:'ref-'+id};
 return {...job,state:'succeeded',phase:'complete',version:8,recovery:{available:false},receipt:{kind:'assets',items:[item]},
  result:{...item,url:'/view?filename='+id+'.mp4&type=output',kind:'video'}};
}

async function restored(t,count=1){
 t.mock.timers.enable({apis:['setInterval']});
 let table=createMaterialTable(),steps=0,epoch=0;
 table.records=table.records.slice(0,1);
 const row=table.records[0],field=addGenerationColumn(table,{name:'synthetic'});
 Object.assign(field.generation,{kind:'video',mode:'text2video',model:COMFY_VIDEO_MODELS[0],attempts:count,settings:{duration:5}});
 row.values[field.generation.promptFieldId]='synthetic input';
 const native=createBusinessDocument({read:()=>table,write:value=>{table=value;},current:()=>true,stamp:tableInputStamp,
  identity:()=>({workflowSession:'reopened',epoch,documentId:'node'}),history:{begin(){steps++;},end(){},amend(fn){fn();},undo(){},redo(){}}});
 const editor={root:{querySelectorAll:()=>[]},nativeDocument:native,taskIdentity:{documentId:'document',tableId:'table',nodeId:'node'},
  change:(fn,options)=>native.edit('edit',fn,options),beginAsync:(target,id)=>native.beginRequest(id,target),
  canAsync:native.canApply,releaseAsync:native.releaseRequest,applyAsync:(tickets,fn,options)=>native.controller.applyResults(tickets,'apply',fn,options)};
 const inputDigest=await generationInputDigest(generationInput(table,field.id,row.id)),model=field.generation.model;
 const refs=Array.from({length:count},(_,index)=>({requestId:'original-'+index,inputDigest,model,
  source:{...editor.taskIdentity,recordId:row.id,fieldId:field.id,inputDigest,workflowSession:'previous',epoch:0,
   model,createdAt:333,inputVersion:1,groupIndex:index,groupCount:count}}));
 row.meta||={};row.meta.studioGenerationRefs={[field.id]:refs};
 const calls=[],notices=[],jobs=refs.map(ref=>({...ref,phase:'needs_recovery',state:'needs_recovery',version:3,
  recovery:{available:true,comfyVideo:true},inputFingerprint:'a'.repeat(64)}));
 const actions={recover:async selected=>selected.map(complete)};
 const unbind=bindGenerationHttp(async(url,options)=>{
  const action=url.split('/').at(-1),body=JSON.parse(options.body),ids=body.requestIds;
  calls.push({action,body});
  const selected=jobs.filter(job=>!ids||ids.includes(job.requestId));
  const response=ids&&actions[action]?await actions[action](selected):selected;
  if(response instanceof Response)return response;
  return Response.json({jobs:response,nextOffset:null});
 });
 const tasks=attachGenerationTasks({editor,getTable:()=>table,notify:message=>notices.push(message),prepareGeneration:async()=>{}});
 t.after(()=>{tasks.destroy();native.dispose();unbind();});
 async function tick(){t.mock.timers.tick(3000);await new Promise(resolve=>setImmediate(resolve));}
 await tick();
 return {jobs,actions,calls,notices,tick,tasks,editor,field,
  change:()=>editor.change(value=>{value.records[0].values[field.generation.promptFieldId]='edited';}),
  get steps(){return steps;},get state(){return tasks.stateFor(table.records[0],field.id);},
  get values(){return table.records[0].values[field.id]||[];},
  check:()=>tasks.generate(field.id,row.id,true),generate:()=>tasks.generate(field.id,row.id),
  switch:()=>{epoch++;editor.taskIdentity={...editor.taskIdentity,documentId:'different'};},
  finish:()=>jobs.splice(0,jobs.length,...jobs.map(complete))};
}

test('an explicit check recovers every original draw with one native edit',async t=>{
 const f=await restored(t,2);
 await f.check();
 const probes=f.calls.filter(call=>call.action==='recover');
 assert.deepEqual(probes.flatMap(call=>call.body.requestIds).sort(),['original-0','original-1']);
 assert.ok(probes.every(call=>call.body.comfyVideo===true));
 assert.deepEqual(f.values.map(v=>v.provenance.requestId).sort(),['original-0','original-1'],f.notices.join());
 assert.equal(f.steps,1);
 f.finish();await f.tick();
 assert.equal(f.values.length,2);
 assert.equal(f.steps,1);
});

test('an unresolved earlier draw still blocks a paid replacement',async t=>{
 const f=await restored(t,2);
 f.actions.recover=async jobs=>jobs.map(job=>job.requestId==='original-1'?complete(job):job);
 await f.check();
 assert.equal(f.state.requestId,'original-0');
 assert.equal(f.state.phase,'needs_recovery');
 await f.generate();
 assert.ok(f.calls.every(c=>!['submit'].includes(c.action)&&!c.action.includes('capabilities')));
 assert.match(f.notices.at(-1),/核对原任务/);
});

for(const endpoint of ['status','recover'])test('failed '+endpoint+' cannot grant later poll a writeback',async t=>{
 const f=await restored(t);
 f.actions[endpoint]=async()=>{if(endpoint==='recover')throw Error('login failed');return Response.json({error:'busy'},{status:503});};
 await f.check();
 delete f.actions[endpoint];f.finish();await f.tick();
 assert.equal(f.state.phase,'complete');
 assert.equal(f.steps,0);
 assert.deepEqual(f.values,[]);
});

for(const action of ['destroy','invalidate','switch'])test('no recovery after '+action+' during status',async t=>{
 const f=await restored(t),entered=Promise.withResolvers(),resume=Promise.withResolvers();
 f.actions.status=async jobs=>{entered.resolve();await resume.promise;return jobs;};
 const pending=f.check();await entered.promise;
 if(action==='switch')f.switch();else f.tasks[action]();
 resume.resolve();await pending;
 assert.ok(!f.calls.some(call=>call.action==='recover'));
 assert.equal(f.steps,0);
});

test('editing while checking the original disables writeback but keeps the receipt',async t=>{
 const f=await restored(t);
 f.actions.status=async jobs=>{f.change();return jobs;};
 await f.check();
 assert.equal(f.state.phase,'complete');
 assert.deepEqual(f.values,[]);
});

test('confirmed resumed tracking can apply its later completion after reload',async t=>{
 const f=await restored(t);
 f.actions.recover=async jobs=>jobs.map(job=>({...job,phase:'running',state:'running',version:4}));
 await f.check();assert.equal(f.steps,0);
 f.finish();await f.tick();
 assert.equal(f.steps,1);
 assert.equal(f.values[0].provenance.requestId,'original-0');
});

test('wrong owner in a recovery response cannot arm a later successful poll',async t=>{
 const f=await restored(t);
 f.actions.recover=async jobs=>jobs.map(job=>({...complete(job),source:{...job.source,nodeId:'unrelated'}}));
 await f.check();f.finish();await f.tick();
 assert.equal(f.state.phase,'complete');
 assert.deepEqual(f.values,[]);
});

test('confirmed results stay with the old workflow when recovery resolves after invalidation',async t=>{
 const f=await restored(t),entered=Promise.withResolvers(),resume=Promise.withResolvers();
 f.actions.recover=async jobs=>{entered.resolve();await resume.promise;return jobs.map(complete);};
 const pending=f.check();await entered.promise;
 f.tasks.invalidate();resume.resolve();await pending;
 assert.deepEqual(f.values,[]);
 assert.equal(f.state.phase,'needs_recovery');
});

test('manual results remain untouched during explicit video recovery',async t=>{
 const f=await restored(t);
 f.editor.change(table=>{table.records[0].values[f.field.id]=[{url:'/view?filename=manual.mp4',kind:'video'}];});
 await f.check();
 assert.equal(f.state.phase,'complete');
 assert.deepEqual(f.values.map(item=>item.url),['/view?filename=manual.mp4']);
});

test('a failed draw does not discard its recovered sibling or allow a new order',async t=>{
 const f=await restored(t,2);
 f.actions.recover=async jobs=>{if(jobs.some(job=>job.requestId==='original-0'))throw Error('login');return jobs.map(complete);};
 await f.check();
 assert.deepEqual(f.values.map(item=>item.provenance.requestId),['original-1']);
 assert.equal(f.state.requestId,'original-0');
 await f.generate();
 assert.ok(!f.calls.some(call=>call.action==='submit'));
});

test('a live sibling and a completed draw write together when both are ready',async t=>{
 const f=await restored(t,2);
 f.actions.recover=async selected=>selected.map(job=>job.requestId==='original-0'?complete(job):{...job,phase:'running',state:'running',version:4});
 await f.check();
 assert.equal(f.steps,0);assert.equal(f.state.phase,'running');
 f.finish();await f.tick();
 assert.equal(f.steps,1);
 assert.deepEqual(f.values.map(item=>item.provenance.requestId).sort(),['original-0','original-1']);
});

for(const limit of [[1],[0],[0,1]])test('a draw at its recovery limit only blocks itself '+limit.join(','),async t=>{
 const f=await restored(t,2);
 for(const i of limit)Object.assign(f.jobs[i].recovery,{available:false,reason:'recovery_limit_reached',attempts:3,limit:3});
 await f.tick();
 const remaining=f.jobs.filter((_,i)=>!limit.includes(i)).map(job=>job.requestId);
 assert.equal(f.state.recovery.available,remaining.length>0);
 if(remaining.length){
  assert.equal(f.state.requestId,remaining[0]);
  await f.check();
  assert.deepEqual(f.calls.filter(c=>c.action==='recover').flatMap(c=>c.body.requestIds),remaining);
  assert.equal(f.values.length,1);
 }
 assert.equal(f.state.phase,'needs_recovery');
 assert.equal(f.state.recovery.available,false);
 await f.generate();
 assert.ok(!f.calls.some(c=>c.action==='submit'));
});
