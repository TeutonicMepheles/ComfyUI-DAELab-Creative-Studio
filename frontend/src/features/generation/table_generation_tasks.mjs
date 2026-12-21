import {generationErrorText} from './control_labels.js';
import {generationTaskSnapshots,trackTaskCompletion} from './task_snapshots.mjs';
import {createTableButton as button,tableIcon} from '../../ui/table_controls.mjs';
import {GenerationSession,generationInputDigest} from './generation_session.js';
import {request,modelCapabilities} from './table_generation_api.mjs';
import {COMFY_VIDEO_MODELS,generationReportNeedsApply,generationReceipt,recoveryJob,isLocalGenerationModel,needsGenerationProject,isGeneration,generationRows,generationConfigField,rowGenerationConfig,generationInput,generationAttempts,applyGenerationResult,appendGenerationResult} from './table_generation_model.mjs';
const el=(tag,parent,text)=>{const node=document.createElement(tag);if(text!==undefined)node.textContent=text;parent?.append(node);return node;};
const phaseNames={checking:'正在读取任务状态',waiting:'等待提交',running:'生成中',pausing:'中止中',interrupting:'中止中',paused:'原任务已停止',interrupted:'已中止',stopped:'已停止后续提交',failed:'生成失败',needs_input:'待补充',needs_recovery:'执行状态待核实',complete:'已完成',stale:'输入已变化'};
const stageNames={local_queued:'本机排队',local_generating:'本机生成',preparing:'准备中',submitting:'提交平台',writing_back:'等待写回',verifying:'核对原任务',downloading:'下载中'};
export function stageText(report,phase){
 if(phase==='pausing')return '正在中断本地任务';
 const count=report?.source?.groupCount,index=report?.source?.groupIndex,attempt=Number.isInteger(count)&&count>1?`第 ${Number(index)+1}/${count} 次 · `:'';
 if(phase==='waiting'||!report?.stage)return attempt+(phase==='running'?'启动中':'排队中');
 if(report.stage==='generating')return attempt+(Number.isFinite(report.progress)?`平台生成 ${report.progress}%`:'平台生成');
 return attempt+(stageNames[report.stage]||'生成中');
}
export function liveLabel(report,phase,now=Date.now()){
 const age=report?.updatedAt?Math.max(0,Math.round((now-report.updatedAt)/1000)):null;
 return [stageText(report,phase),report?.taskId&&'任务 '+report.taskId,report?.detail,age!==null&&`最近确认 ${age} 秒前`].filter(Boolean).join(' · ');
}
export const generationTaskStyle=`
.dae-ui .generation-cell-state{position:absolute;right:8px;top:8px;z-index:3;display:flex;gap:4px;align-items:center;width:max-content;padding:4px;border-radius:22px;background:var(--dae-surface,#242424);color:var(--dae-text,#fff);box-shadow:0 1px 5px #0005}
.dae-ui .generation-cell-state :is(button,.generation-state-icon){display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;width:32px!important;height:32px!important;min-width:32px!important;min-height:32px!important;padding:6px!important;border:0!important;border-radius:50%!important;background:transparent!important}
.dae-ui .generation-cell-state button:is(:hover,:focus-visible){background:var(--dae-surface-high,#383838)!important}
.dae-ui .generation-cell-state .dae-table-icon{display:block;width:20px;height:20px;background:currentColor;mask:var(--table-icon) center/contain no-repeat}
.dae-ui .generation-cell-state[data-error=true]{color:var(--dae-error,#ffb4ab)}
.dae-ui .generation-cell-state[data-phase=complete] .generation-state-icon{color:var(--dae-success,#98d7ad)}
.dae-ui .generation-cell-state{max-width:calc(100% - 16px);box-sizing:border-box}
.dae-ui .generation-stage{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:0 8px 0 2px;font:500 12px/1.5 var(--dae-font-family,inherit);font-variant-numeric:tabular-nums}
.dae-ui .generation-progress{flex:none;margin-left:6px;box-sizing:border-box;width:20px;height:20px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:dae-generation-spin 1s linear infinite}
@keyframes dae-generation-spin{to{transform:rotate(360deg)}}
@media(prefers-reduced-motion:reduce){.dae-ui .generation-progress{animation:none;border-style:dashed}}
`;

export function attachGenerationTasks({editor,getTable,getArchivedRows=()=>[],notify,prepareGeneration,getConfig,onUpdate=()=>{},onPrepared=()=>{},onReports=()=>{},canGenerate=()=>true,autoImageMode=false}){
 let alive=true,polling=null,submitting=false,epoch=0;let discoveryKey='',discoveredAt=-Infinity;const controlling=new Set();
  const live=new Map(),localErrors=new Map(),discovered=new Map(),discoveredByTarget=new Map(),editGroups=new Map(),missingRequests=new Set(),unconfirmedSubmissions=new Set(),attemptGroups=new Map(),attemptTargets=new Map();
 const buildInput=(table,fieldId,recordId,videoModes,mediaLimits)=>generationInput(table,fieldId,recordId,{autoImageMode,videoModes,mediaLimits});
 const targetKey=(recordId,fieldId)=>JSON.stringify([recordId,fieldId]);
 const owns=(ref,stable)=>!stable||(ref.source?.documentId===stable.documentId&&ref.source?.tableId===stable.tableId&&ref.source?.nodeId===stable.nodeId);
 const targetReferences=(row,fieldId)=>{
  const stable=identity(),refs=[...(row?.meta?.studioGenerationRefs?.[fieldId]||[]),...(discoveredByTarget.get(targetKey(row?.id,fieldId))?.values()||[])];
  return [...new Map(refs.filter(ref=>ref?.source?.recordId===row?.id&&ref.source.fieldId===fieldId&&owns(ref,stable)).map(ref=>[ref.requestId,ref])).values()].sort((a,b)=>(a.source.createdAt||0)-(b.source.createdAt||0));
 };
 const currentReferences=(row,fieldId)=>{
  const refs=targetReferences(row,fieldId),superseded=new Set(refs.map(ref=>ref.source.previous_request_id).filter(Boolean));
  return refs.filter(ref=>!superseded.has(ref.requestId));
 };
 const openVideo=ref=>{
  const report=live.get(ref.requestId);
  if(!report)return COMFY_VIDEO_MODELS.includes(ref.model);
  return (report.recovery?.comfyVideo||COMFY_VIDEO_MODELS.includes(ref.model))&&!session.canReplace(ref.requestId)&&
   ['waiting','running','pausing','interrupting','checking','needs_recovery'].includes(report.phase);
 };
 const reference=(row,fieldId)=>{
  const refs=currentReferences(row,fieldId),pending=refs.filter(openVideo);
  const unresolved=pending.filter(ref=>live.get(ref.requestId)?.phase==='needs_recovery');
  return unresolved.filter(ref=>live.get(ref.requestId)?.recovery?.available!==false).at(-1)||
   unresolved.at(-1)||pending.at(-1)||refs.at(-1);
 };
 const allReferences=()=>{const table=getTable(),stable=identity(),owned=new Set(table.fields.filter(field=>isGeneration(field)&&!Object.hasOwn(table.meta?.liveSource?.fields||{},field.id)).map(field=>field.id));const rows=new Set(table.records.map(row=>row.id));const refs=[...table.records.flatMap(row=>Object.values(row.meta?.studioGenerationRefs||{}).flat()),...discovered.values()];return [...new Map(refs.filter(ref=>owned.has(ref?.source?.fieldId)&&rows.has(ref.source.recordId)&&owns(ref,stable)).map(ref=>[ref.requestId,ref])).values()];};
 const identity=()=>editor.taskIdentity;
  const applyReports=(tickets,reports)=>editor.applyAsync(tickets,table=>{
    for(const [index,ticket] of tickets.entries()){
     const report=reports[index],row=table.records.find(row=>row.id===ticket.recordId),ref=allReferences().find(ref=>ref.requestId===report.requestId);
     if(!row||!ref)throw new Error('原任务目标已删除');row.meta||={};row.meta.studioGenerationRefs||={};row.meta.studioGenerationRefs[ticket.fieldId]||=[];
     if(!row.meta.studioGenerationRefs[ticket.fieldId].some(item=>item.requestId===ref.requestId))row.meta.studioGenerationRefs[ticket.fieldId].push(structuredClone(ref));
     appendGenerationResult(table,row,ticket.fieldId,report.requestId,report.result,ref.model);
    }
   },{group:editGroups.get(reports[0].requestId)})!==false;
  const session=new GenerationSession({
  begin:(requestId,target)=>editor.beginAsync(target,requestId),current:ticket=>editor.canAsync(ticket),release:ticket=>editor.releaseAsync(ticket),
  apply:(ticket,report)=>applyReports([ticket],[report]),applyMany:applyReports,
 });
 function stateFor(row,fieldId){
  const ref=reference(row,fieldId);
  if(!ref){const old=row?.meta?.generationColumns?.[fieldId];return old?{...old,phase:old.result?.url?'stale':'needs_recovery',legacy:true,error:'旧回执仅供查看；不会恢复旧执行通道'}:null;}
  const report=live.get(ref.requestId);
  return {...ref,...report,phase:report?.preparation&&['rejected','fenced'].includes(report.preparation)&&!session.canReplace(ref.requestId)?'needs_recovery':report?.phase||(missingRequests.has(ref.requestId)||unconfirmedSubmissions.has(ref.requestId)?'needs_recovery':'checking'),needsOriginalFence:missingRequests.has(ref.requestId),...(localErrors.has(ref.requestId)?{error:localErrors.get(ref.requestId)}:{}),history:targetReferences(row,fieldId).filter(item=>item.requestId!==ref.requestId).map(item=>({...item,...live.get(item.requestId)}))};
 }
 const projectTable=source=>{const table=structuredClone(source);for(const row of table.records){row.meta||={};row.meta.generationColumns=Object.fromEntries(table.fields.filter(isGeneration).map(field=>[field.id,stateFor(row,field.id)]).filter(([,value])=>value));}return table;};
 const projectedTable=()=>projectTable(getTable());
 // No generation columns means no generation capsules; preserve the public full projection.
 const taskSnapshots=()=>{const table=getTable();if(!table.fields.some(field=>field.presentation==='generation'))return [];const ids=new Set(table.records.map(row=>row.id)),archived=getArchivedRows().filter(row=>!ids.has(row.id));return generationTaskSnapshots(projectTable(archived.length?{...table,records:[...table.records,...archived]}:table),live,editGroups);};
 function remember(ref){
  discovered.set(ref.requestId,ref);const target=targetKey(ref.source.recordId,ref.source.fieldId),bucket=discoveredByTarget.get(target)||new Map();
  bucket.set(ref.requestId,ref);discoveredByTarget.set(target,bucket);
 }
 function ingest(response,checks){
  const accepted=[],touched=new Set(),granted=[];
  for(const report of response.jobs||[])if(session.ingest(report)){
   if(/^[a-f0-9]{64}$/.test(report.source?.inputDigest||''))remember({requestId:report.requestId,inputDigest:report.source.inputDigest,source:report.source,model:report.source.model});
   live.set(report.requestId,report);unconfirmedSubmissions.delete(report.requestId);missingRequests.delete(report.requestId);localErrors.delete(report.requestId);accepted.push(report);
   const check=checks?.get(report.requestId);
   if(check&&editor.canAsync(check.ticket)&&(
      report.phase==='complete'&&report.state==='succeeded'&&report.result?.kind==='video'||
      report.phase==='running'&&['submitted','running','fetching'].includes(report.state))){
    session.watch(check.ref,check.ticket);
    checks.delete(report.requestId);
    if(!attemptTargets.has(report.requestId))granted.push(report.requestId);
   }
  }
  if(granted.length>1){
   const key='recovery:'+crypto.randomUUID();
   attemptGroups.set(key,{ids:new Set(granted),received:new Set()});
   for(const id of granted)attemptTargets.set(id,key);
  }
  for(const report of accepted){
   const target=attemptTargets.get(report.requestId);
   if(target){attemptGroups.get(target)?.received.add(report.requestId);touched.add(target);}
   else session.apply(report.requestId);
  }
  for(const target of touched){
   const group=attemptGroups.get(target),reports=[...group.received].map(id=>live.get(id)).filter(Boolean);
   if(!group||reports.length!==group.ids.size||reports.some(report=>['waiting','running','pausing'].includes(report.phase)))continue;
   const completed=reports.filter(report=>report.phase==='complete'&&session.canApply(report.requestId)).map(report=>report.requestId);
   if(completed.length>1)session.applyMany(completed);else if(completed.length===1)session.apply(completed[0]);
   attemptGroups.delete(target);for(const id of group.ids)attemptTargets.delete(id);
  }
  if(accepted.length)onReports(accepted);
  for(const status of editor.root.querySelectorAll('.generation-cell-state'))status.remove();decorate();
  return accepted;
 }
 async function fenceOriginal(fieldId,recordId){
  if(!alive||submitting)return;const captured=epoch,row=getTable().records.find(row=>row.id===recordId),ref=reference(row,fieldId),stable=identity();
  if(!ref||!stable||!['documentId','tableId','nodeId'].every(key=>ref.source?.[key]===stable[key])||ref.inputDigest!==ref.source.inputDigest){notify('原请求身份不完整，不能封存');return;}
  submitting=true;decorate();
  try{session.watch(ref);const response=await request('fence-unsubmitted',{requestId:ref.requestId,source:ref.source,inputDigest:ref.inputDigest,model:ref.model});
   if(!alive||captured!==epoch)return;ingest(response);
   notify(session.canReplace(ref.requestId)?'原请求已封存且不会执行；再次选择重新生成将创建新请求':'原任务已有提交事实，不能作为未提交请求封存；请查询原任务');
  }catch(error){if(alive&&captured===epoch)notify(error.message);}finally{submitting=false;if(alive)decorate();}
 }
 // A restored workflow can expose its references before submit finishes preflight.
 function recordMissing(ref){
  const id=ref.requestId,age=Date.now()-ref.source.createdAt;
  if(live.has(id))return '已收到任务记录，正在更新状态';
  if(age>=0&&age<120000&&!unconfirmedSubmissions.has(id)){
   localErrors.delete(id);missingRequests.delete(id);
   return '正在等待任务登记，将自动查询';
  }
  const message='本地尚未查到任务记录，可能仍在预检。将继续查询，确认放弃后可封存。';
  missingRequests.add(id);localErrors.set(id,message);
  onReports([{...ref,phase:'needs_recovery',error:message}]);
  return message;
 }
 // Only the explicit check of a restored row may write into its empty target.
 // Capture the edit before IO, but grant it only after a matching, successful reply.
 async function checkOriginals(fieldId,recordId,captured){
  const table=getTable(),stable={...identity()},checks=new Map();
  const current=()=>alive&&captured===epoch&&['documentId','tableId','nodeId'].every(key=>identity()?.[key]===stable[key]);
  const rows=table.records.filter(row=>!recordId||row.id===recordId);
  const refs=rows.flatMap(row=>{
   const candidates=currentReferences(row,fieldId),pending=candidates.filter(openVideo);
   return pending.length?pending:candidates.slice(-1);
  });
  if(!refs.length)throw new Error('旧回执只读；没有新任务账本引用');
  try{
   if(recordId&&!rows[0].values[fieldId]?.length){
    const latest=reference(rows[0],fieldId);
    for(const ref of refs){
     const report=live.get(ref.requestId);
     if(ref.source.createdAt!==latest.source.createdAt||report?.phase!=='needs_recovery'||
        !report.recovery?.comfyVideo||report.source.inputDigest!==ref.inputDigest)continue;
     const ticket=editor.beginAsync({recordId,fieldId},crypto.randomUUID());
     checks.set(ref.requestId,{ref,ticket});
    }
    if(checks.size){
     let digest;
     try{digest=await generationInputDigest(buildInput(table,fieldId,recordId));}catch{/* Keep the check read-only. */}
     for(const [id,{ref,ticket}] of checks)if(digest!==ref.inputDigest||ticket.documentId!==ref.source.nodeId){
      checks.delete(id);editor.releaseAsync(ticket);
     }
    }
   }
   const existing=[],checked=[];
   for(const ref of refs){
    if(!current())return;
    session.watch(ref);
    try{
     const response=await request('status',{requestIds:[ref.requestId]});
     if(!current())return;
     const report=ingest(response).find(item=>item.requestId===ref.requestId);
     if(!report)throw new Error('原任务身份或状态已变化，请刷新后核对');
     if(report.recovery?.available===false){
      if(report.phase==='complete'&&checks.has(ref.requestId))checked.push(report);
      else if(report.recovery.message||report.recovery.reason)notify(report.recovery.message||generationErrorText(report.recovery.reason));
     }else existing.push(report);
    }catch(error){
     if(!current())return;
     if(error.status===404&&error.code==='record_not_found')notify(recordMissing(ref));
     else throw error;
    }
   }
   // Keep independent orders separate so a failed lookup cannot grant its
   // writeback or discard a different draw's confirmed receipt.
   const ordinary=existing.filter(item=>!item.recovery?.comfyVideo).map(item=>item.requestId);
   if(ordinary.length&&current()){
    const response=await request('recover',{requestIds:ordinary});
    if(!current())return;
    ingest(response);
   }
   for(const report of existing.filter(item=>item.recovery?.comfyVideo)){
    if(!current())return;
    try{
     const response=await request('recover',{requestIds:[report.requestId],comfyVideo:true});
     if(!current())return;
     const result=response.jobs?.find(item=>item.requestId===report.requestId);
     if(result)checked.push(result);
    }catch(error){if(current())notify(error.message);}
   }
   if(current()&&checked.length)ingest({jobs:checked},checks);
  }finally{for(const {ticket} of checks.values())editor.releaseAsync(ticket);}
 }
 async function generate(fieldId,recordId=null,recover=false,unsubmittedOnly=false,allCurrentRows=false){
  if(!alive||submitting||!canGenerate())return;const captured=epoch;submitting=true;decorate();
  const guards=[];let prepared=[];
  try{
   if(!editor.nativeDocument||!identity())throw new Error('原生编辑会话尚未就绪，未提交');
   if(recover){await checkOriginals(fieldId,recordId,captured);return;}
   if(unsubmittedOnly)await poll(true);
   await prepareGeneration(fieldId,recordId);
   if(!alive||captured!==epoch||!canGenerate())return;
   const table=getTable(),candidates=unsubmittedOnly||allCurrentRows?table.records:recordId?table.records.filter(row=>row.id===recordId):generationRows(table,fieldId),rows=unsubmittedOnly?candidates.filter(row=>!reference(row,fieldId)&&!stateFor(row,fieldId)&&!row.values[fieldId]?.length):candidates,jobs=[];
   const owner=generationConfigField(table,fieldId),capabilities=new Map();
   for(const row of rows){
    const old=stateFor(row,fieldId);if(old&&!old.legacy&&['waiting','running','pausing','interrupting','checking','needs_recovery'].includes(old.phase))throw new Error('请先核对原任务，未知状态不能直接创建新任务');
    const config=rowGenerationConfig(row,owner.id,owner.generation);
    if(!capabilities.has(config.model))capabilities.set(config.model,await modelCapabilities(config));
    const capability=capabilities.get(config.model),modes=capability?.schema?.properties?.modeType?.items;
    let input;
    try{input=buildInput(table,fieldId,row.id,modes,capability?.mediaLimits);}
    catch(error){
     if(rows.length===1)throw error;
     throw new Error((row.name||'任务 '+(table.records.indexOf(row)+1))+'：'+error.message);
    }
    const attemptCount=recordId==null?1:generationAttempts(input.config),inputDigest=await generationInputDigest(input);
    for(let attemptIndex=0;attemptIndex<attemptCount;attemptIndex++){
     const requestId=crypto.randomUUID(),guard=editor.beginAsync({recordId:row.id,fieldId},requestId);guards.push(guard);
     jobs.push({requestId,input,inputDigest,attemptIndex,attemptCount});
     if(jobs.length>500)throw new Error('本次提交最多 500 次生成，请减少勾选行');
    }
   }
   if(!jobs.length)throw new Error('没有可生成的行，请补充提示词或检查任务状态');
   await poll(true);if(unsubmittedOnly&&rows.some(row=>reference(row,fieldId)||stateFor(row,fieldId)||row.values[fieldId]?.length))throw new Error('任务状态已变化，请重新检查尚未生成的任务');if(rows.some(row=>['waiting','running','pausing','interrupting','checking','needs_recovery'].includes(stateFor(row,fieldId)?.phase)))throw new Error('账本中仍有原任务，请先恢复查询');
   if(!alive||captured!==epoch||!canGenerate()||guards.some(ticket=>!editor.canAsync(ticket)))throw new Error('预检期间输入或工作流已变化，未提交');
   const stable=identity(),group='generation:'+crypto.randomUUID(),createdAt=Date.now();for(const job of jobs)editGroups.set(job.requestId,group);
   const byTarget=new Map();for(const job of jobs){const key=targetKey(job.input.recordId,fieldId);byTarget.set(key,[...(byTarget.get(key)||[]),job]);}
   for(const [key,sameTarget] of byTarget)if(sameTarget.length>1){
    const ids=new Set(sameTarget.map(job=>job.requestId));attemptGroups.set(key,{ids,received:new Set()});for(const id of ids)attemptTargets.set(id,key);
   }
   editor.change(table=>{for(const job of jobs){const row=table.records.find(row=>row.id===job.input.recordId);row.meta||={};row.meta.studioGenerationRefs||={};row.meta.studioGenerationRefs[fieldId]||=[];
    const guard=guards.find(ticket=>ticket.requestId===job.requestId);const source={...stable,nodeId:guard.documentId,workflowSession:guard.workflowSession,epoch:guard.epoch,recordId:row.id,fieldId,inputVersion:guard.inputVersion+1,inputDigest:job.inputDigest,model:job.input.config.model,createdAt,groupIndex:job.attemptIndex,groupCount:job.attemptCount};
    row.meta.studioGenerationRefs[fieldId].push({requestId:job.requestId,inputDigest:job.inputDigest,source,model:job.input.config.model});
   }},{group});
   prepared=jobs.map(job=>({...job,source:getTable().records.find(row=>row.id===job.input.recordId).meta.studioGenerationRefs[fieldId].find(ref=>ref.requestId===job.requestId).source}));
   onPrepared(prepared);
   for(const ticket of guards)editor.releaseAsync(ticket);
   for(const job of jobs){const ref=getTable().records.find(row=>row.id===job.input.recordId).meta.studioGenerationRefs[fieldId].find(ref=>ref.requestId===job.requestId),ticket=editor.beginAsync({recordId:job.input.recordId,fieldId},job.requestId);if(ref.source.inputVersion!==ticket.inputVersion)throw new Error('输入版本已变化，未提交');session.watch(ref,ticket);job.source=ref.source;}
   const response=await request('submit',{jobs:jobs.map(({requestId,input,source})=>({requestId,input,source}))});
   if(alive&&captured===epoch)ingest(response);
  }catch(error){if(alive&&captured===epoch){notify(error.message);if(prepared.length){for(const job of prepared){unconfirmedSubmissions.add(job.requestId);localErrors.set(job.requestId,error.message);}onReports(prepared.map(job=>({requestId:job.requestId,source:job.source,phase:'needs_recovery',error:error.message})));}}}finally{for(const ticket of guards)editor.releaseAsync(ticket);submitting=false;decorate();}
 }
 async function control(action,states){
  const ids=[...new Set(states.filter(state=>!state.legacy&&state?.requestId&&!controlling.has(state.requestId)).map(state=>state.requestId))];if(!ids.length)return;
  for(const id of ids)controlling.add(id);
  try{ingest(await request(action,{requestIds:ids}));}catch(error){notify(error.message);}finally{for(const id of ids)controlling.delete(id);decorate();}
 }
 async function pause(states){return control('pause',states);}
 async function interrupt(states){
  if(!states.some(state=>!state.legacy))return;
  const targets=states.filter(state=>!state.legacy&&state.controls?.interrupt!==false&&!['pausing','interrupting'].includes(state.phase)&&state.state!=='cancelled');
  if(!targets.length){notify('当前任务无法中止，继续跟踪原任务');return;}
  const label=targets.length===1?'确定中止本轮生成？已有结果与费用记录保留。':`确定中止本轮 ${targets.length} 个任务？停止后续派发，已有结果与费用记录保留。`;
  if(typeof window!=='undefined'&&typeof window.confirm==='function'&&!window.confirm(label))return;
  return control('interrupt',targets);
 }
 async function continueTasks(states){return control('continue',states);}
 async function restartOriginal(fieldId,recordId,state){
  if(!alive||submitting||!state?.requestId||state.legacy||state.controls?.restart!==true)return;
  const latest=reference(getTable().records.find(row=>row.id===recordId),fieldId);if(latest?.requestId!==state.requestId){notify('已有后续请求，请先查看当前任务');return;}
  const captured=epoch,newRequestId=crypto.randomUUID(),guard=editor.beginAsync({recordId,fieldId},newRequestId);
  const source={...state.source,previous_request_id:state.requestId},ref={requestId:newRequestId,inputDigest:source.inputDigest,source,model:source.model};
  let reserved=false;submitting=true;decorate();
  try{
   if(source.recordId!==recordId||source.fieldId!==fieldId||!identity()||!owns(ref,identity()))throw new Error('重启任务与当前工作流不匹配');
   // Record the new identity before the write. A lost HTTP acknowledgement must not authorize a second restart.
   if(editor.applyAsync([guard],table=>{const row=table.records.find(item=>item.id===recordId);row.meta||={};row.meta.studioGenerationRefs||={};row.meta.studioGenerationRefs[fieldId]||=[];row.meta.studioGenerationRefs[fieldId].push(structuredClone(ref));})===false)throw new Error('工作流已变化，未重启任务');
   reserved=true;session.watch(ref);
   const current=editor.beginAsync({recordId,fieldId},newRequestId);
   let input,matches=false;
   try{input=buildInput(getTable(),fieldId,recordId);matches=await generationInputDigest(input)===ref.inputDigest;}
   catch{/* The frozen input may differ from the current row. Keep the task reference without granting writeback. */}
   if(matches&&alive&&captured===epoch&&editor.canAsync(current)){
    session.watch(ref,current);onPrepared([{requestId:newRequestId,source,input}]);
   }else editor.releaseAsync(current);
   if(!alive||captured!==epoch)throw new Error('工作流已变化，未重启任务');
   const response=await request('restart',{jobs:[{requestId:state.requestId,newRequestId}]});
   if(!alive||captured!==epoch)return;
   const report=response.jobs?.find(item=>item.requestId===newRequestId);
   if(!report||!session.ingest(report))throw new Error('重启回执未能核实，请查询新请求');
   ingest({jobs:[report]});
  }catch(error){if(alive&&captured===epoch){if(reserved){unconfirmedSubmissions.add(newRequestId);localErrors.set(newRequestId,error.message);}notify(error.message);}}
  finally{editor.releaseAsync(guard);submitting=false;if(alive)decorate();}
 }
 function controlAllowed(state,name){
  if(state?.controls&&Object.hasOwn(state.controls,name))return state.controls[name]===true;
  if(name==='restart')return false;
  return true;
 }
 async function reviewResult(fieldId,recordId,requestId){
  const row=getTable().records.find(row=>row.id===recordId),ref=requestId?targetReferences(row,fieldId).find(ref=>ref.requestId===requestId):reference(row,fieldId);if(!ref)throw new Error('没有可审阅的新任务引用');
  const ticket=editor.beginAsync({recordId,fieldId},crypto.randomUUID());
  try{session.watch(ref);const response=await request('status',{requestIds:[ref.requestId]}),report=response.jobs.find(report=>report.requestId===ref.requestId);if(!report||!session.ingest(report))throw new Error('原任务身份不匹配');
   const digest=await generationInputDigest(buildInput(getTable(),fieldId,recordId));if(!alive||!editor.canAsync(ticket))throw new Error('输入或工作流已变化，结果只供查看');editor.releaseAsync(ticket);
   if(!session.review(ref.requestId,digest,{...identity(),nodeId:ticket.documentId}))throw new Error('原结果与当前输入不匹配或尚未完成');return true;
  }finally{editor.releaseAsync(ticket);}
 }
 async function resume(fieldId){const states=getTable().records.map(row=>stateFor(row,fieldId)).filter(state=>state?.phase==='paused'&&['pending','cancelled'].includes(state.state)&&state.controlIntent==='pause');return states.length?control('continue',states):generate(fieldId,null,true);}
 async function pollTaskIds(ids,captured){
  try{
   const response=await request('status',{requestIds:ids});
   if(alive&&captured===epoch)ingest(response);
  }catch(error){
   if(error.status!==404||error.code!=='record_not_found')throw error;
   if(!alive||captured!==epoch)return;
   if(ids.length>1){
    const middle=Math.floor(ids.length/2);
    await pollTaskIds(ids.slice(0,middle),captured);
    if(alive&&captured===epoch)await pollTaskIds(ids.slice(middle),captured);
    return;
   }
   const id=ids[0],ref=allReferences().find(item=>item.requestId===id);
   if(!ref)return;
   recordMissing(ref);
  }
 }
 async function poll(whileSubmitting=false){
  if(!alive||submitting&&!whileSubmitting)return;
  if(polling){if(!whileSubmitting)return;await polling;if(!alive)return;}
  const run=readPoll(whileSubmitting);polling=run;
  try{await run;}finally{if(polling===run)polling=null;}
 }
 async function readPoll(whileSubmitting){
  const captured=epoch;let refs=allReferences();if(!refs.length&&!getTable().fields.some(isGeneration))return;
  try{
   const stable=identity(),key=stable&&JSON.stringify([stable.documentId,stable.tableId,stable.nodeId]),seen=new Set();
   if(stable&&(whileSubmitting||discoveryKey!==key||Date.now()-discoveredAt>=60000)){
    let offset=0;
    do{
     const response=await request('status',{source:{documentId:stable.documentId,tableId:stable.tableId,nodeId:stable.nodeId},limit:500,offset});
     if(!alive||captured!==epoch)return;
     for(const report of response.jobs||[]){
      if(report.source?.documentId!==stable.documentId||report.source.tableId!==stable.tableId||report.source.nodeId!==stable.nodeId||!/^[a-f0-9]{64}$/.test(report.source.inputDigest||''))continue;
      const ref={requestId:report.requestId,inputDigest:report.source.inputDigest,source:report.source,model:report.source.model};
      session.watch(ref);seen.add(ref.requestId);
     }
     ingest(response);offset=response.nextOffset;
    }while(Number.isSafeInteger(offset)&&offset>0);
    discoveryKey=key;discoveredAt=Date.now();
   }
   refs=allReferences();
   for(const ref of refs)session.watch(ref);
   const ids=refs.map(ref=>ref.requestId).filter(id=>!seen.has(id)&&!['succeeded','failed','cancelled'].includes(live.get(id)?.state));
   for(let offset=0;offset<ids.length;offset+=500){await pollTaskIds(ids.slice(offset,offset+500),captured);if(!alive||captured!==epoch)return;}
  }catch(error){
   if(whileSubmitting)throw error;
   if(alive&&captured===epoch){for(const ref of refs)if(!live.has(ref.requestId))localErrors.set(ref.requestId,'无法同步任务状态：'+error.message);decorate();}
  }
 }
 function refreshLive(){
  for(const status of editor.root.querySelectorAll('.generation-cell-state[data-request-id]')){
   const chip=status.querySelector('.generation-stage');if(!chip)continue;
   const phase=status.dataset.phase,report=live.get(status.dataset.requestId),text=stageText(report,phase),label=(phaseNames[phase]||'')+' · '+liveLabel(report,phase);
   if(chip.textContent!==text)chip.textContent=text;
   status.title=label;status.setAttribute('aria-label',label);
   const ring=status.querySelector('.generation-progress');
   if(ring){ring.setAttribute('aria-label',label);if(Number.isFinite(report?.progress)&&report.stage==='generating')ring.setAttribute('aria-valuenow',String(report.progress));else ring.removeAttribute('aria-valuenow');}
  }
 }
 function decorate(headers){
  if(!alive)return;
  onUpdate();
  for(const run of editor.root.querySelectorAll('[data-generation-run]'))run.disabled=submitting;
  const table=getTable(),fields=table.fields.filter(isGeneration);if(!fields.length)return;
  headers||=new Map([...editor.root.querySelectorAll('th[data-column]')].map(h=>[h.dataset.column,h]));
  const rows=new Map(table.records.map(row=>[row.id,row])),cells=new Map(fields.map(f=>[f.id,[]]));
  for(const cell of editor.root.querySelectorAll('td[data-field]'))cells.get(cell.dataset.field)?.push(cell);
  let refresh=false;
  for(const field of fields){
   const header=headers.get(field.id);
   const actions=header?.querySelector('.generation-actions');
   if(actions){
    const states=table.records.flatMap(r=>{const report=stateFor(r,field.id);return report?[report,...(report.history||[])]:[];});
    const action=states.some(s=>s?.controls?.interrupt!==false&&['waiting','running'].includes(s?.phase))?'interrupt':'';
    const previous=actions.querySelector('[data-generation-control]');
    if(previous?.dataset.generationControl!==action){
     previous?.remove();
     if(action){
      const label='中止本列生成';
      const control=tableIcon(button(label,()=>interrupt(table.records.flatMap(r=>{const report=stateFor(r,field.id);return report?[report,...(report.history||[])]:[];}).filter(s=>['waiting','running','paused','pausing','interrupting'].includes(s.phase)).sort((a,b)=>Number(b.state==='pending')-Number(a.state==='pending')))),'stop-line',label);
      control.dataset.generationControl=action;control.classList.add('generation-settings');
      control.title=label+'；保留已完成结果，不自动重新生成';
      actions.insertBefore(control,actions.querySelector('[data-generation-source]'));
     }
    }
   }
   for(const cell of cells.get(field.id))if(!cell.querySelector('.generation-cell-state')){
    const row=rows.get(cell.dataset.record),state=stateFor(row,field.id);
    const preview=cell.querySelector('.content-display')||cell;
    const phase=state?.phase||'idle',busy=['waiting','running','pausing','interrupting'].includes(phase);
    const label=(busy&&state?.controls?.interrupt===false?'已提交，无法中断，等待结果':(phaseNames[phase]||'尚未生成'))+(state?.error?' · '+generationErrorText(state.error):'');
    const status=el('div',preview);status.className='generation-cell-state';status.dataset.phase=phase;status.dataset.error=String(Boolean(state?.error)&&!busy);status.setAttribute('role','status');status.setAttribute('aria-label',label);status.title=label;
    if(busy&&state?.error?.startsWith('无法同步任务状态：')){
     status.append(tableIcon(button(label,()=>notify(label)),'error-warning-line',label),tableIcon(button('刷新任务状态',()=>poll(true)),'restart-line','刷新任务状态'));
    }
    else if(busy){
     status.dataset.requestId=state.requestId;
     const ring=el('span',status);ring.className='generation-progress';ring.setAttribute('role','progressbar');ring.setAttribute('aria-valuemin','0');ring.setAttribute('aria-valuemax','100');ring.setAttribute('aria-label',label);
     el('span',status,stageText(live.get(state.requestId),phase)).className='generation-stage';
    }
    else if(state){const indicator=tableIcon(button(label,()=>notify(label)),phase==='complete'?'check-line':phase==='paused'?'pause-fill':'error-warning-line',label);indicator.classList.add('generation-state-icon');status.append(indicator);}
    if(busy&&!['pausing','interrupting'].includes(phase)&&controlAllowed(state,'interrupt')){
     status.append(tableIcon(button('中止此行',()=>interrupt([state])),'stop-line','中止当前任务；外部费用不会自动撤销'));
    }
    if(!busy&&phase!=='checking'){const pausedPending=state?.phase==='paused'&&state?.state==='pending',recover=!state?.legacy&&(phase==='needs_recovery'||phase==='stopped'),retry=Boolean(state);const actionLabel=pausedPending?'中止原序列':recover?'核对原任务':retry?'重新生成':'生成此行';const actionButton=tableIcon(button(actionLabel,()=>pausedPending?interrupt([state]):generate(field.id,row.id,recover)),retry?'restart-line':'play-line',actionLabel);if(recover&&state?.recovery?.available===false){actionButton.disabled=true;actionButton.title=state.recovery.message||generationErrorText(state.recovery.reason);}status.append(actionButton);
    }
    if(state?.needsOriginalFence&&!state?.legacy)status.append(tableIcon(button('封存原请求',()=>fenceOriginal(field.id,row.id)),'stop-line','明确阻止原请求以后提交；已执行的任务不会被覆盖'));
    if(phase==='paused'&&!state?.legacy)status.append(tableIcon(button('按当前输入重新生成',()=>generate(field.id,row.id,false)),'play-line','明确创建新任务；原任务回执保留'));
    if(!busy&&state&&['complete','failed','paused','interrupted'].includes(phase)&&!state.legacy&&controlAllowed(state,'restart'))status.append(tableIcon(button('按原输入重启',()=>restartOriginal(field.id,row.id,state)),'restart-line','使用原冻结输入创建新请求；旧回执和结果保留'));
    const completedHistory=[...(state?.history||[]),...(['stale','complete'].includes(phase)&&state?.result?[state]:[])].filter(s=>s.result?.url&&!s.legacy);
    if(completedHistory.length)status.append(tableIcon(button('已有生成结果',()=>{
     const dialog=editor.openDialog('已有生成结果');el('p',dialog,'将此前已完成的结果追加到本行，已有素材和当前任务保留；同一结果不会重复添加。');
     for(const old of completedHistory){const model=old.input?.config?.model||'原任务';dialog.append(button('添加 '+model+' · '+old.result.name,async()=>{
      const ticket=editor.beginAsync({recordId:row.id,fieldId:field.id},crypto.randomUUID());
      try{const response=await request('status',{requestIds:[old.requestId]}),report=response.jobs.find(s=>s.requestId===old.requestId);if(report?.phase!=='complete'||!report.result?.url)throw new Error(report?.error||'原结果暂不可用，请恢复原任务');
       if(!alive||!dialog.isConnected)return;
       session.ingest(report);if(!editor.canAsync(ticket))throw new Error('输入或工作流已变化');const digest=await generationInputDigest(buildInput(getTable(),field.id,row.id));if(!editor.canAsync(ticket))throw new Error('输入或工作流已变化');editor.releaseAsync(ticket);if(!session.review(old.requestId,digest,{...identity(),nodeId:ticket.documentId}))throw new Error('结果与当前输入不匹配，仅供查看');dialog.remove();
      }catch(error){notify(error.message);}finally{editor.releaseAsync(ticket);}
     }));}dialog.append(button('关闭',()=>dialog.remove()));
    }),'folder-image-line','已有生成结果'));
    status.onpointerdown=e=>e.stopPropagation();status.onmousedown=e=>e.stopPropagation();status.ondblclick=e=>e.stopPropagation();
    if(busy)refresh=true;
   }
  }
  if(refresh)refreshLive();
 }
 const timer=setInterval(()=>void poll(),3000);
  return {reviewResult,fenceOriginal,stateFor,projectedTable,tasks:trackTaskCompletion(taskSnapshots),generate,generateBatch:fieldId=>generate(fieldId,null,false,false,true),pause,interrupt,restartOriginal,resume,decorate,get submitting(){return submitting;},invalidate(){epoch++;discoveredAt=-Infinity;session.invalidate();},destroy(){alive=false;epoch++;session.dispose();clearInterval(timer);controlling.clear();live.clear();localErrors.clear();discovered.clear();discoveredByTarget.clear();editGroups.clear();missingRequests.clear();unconfirmedSubmissions.clear();attemptGroups.clear();attemptTargets.clear();}};
}
