import {generationNodeKind} from './node_families.js';
import {uploadMedia} from '../../application/media_upload.js';
import {generationErrorText} from './control_labels.js';
import {businessHost,businessFetch} from '../../contracts/business.js';
import {requirePromptSource} from '../prompt/table_prompt_source.mjs';
import {replaceLinkedTaskText,bindLinkedTaskReference,clearLinkedTaskInput,linkedTaskTexts,mergeLinkedTaskDuplicates} from './video_task_linked_prompt.mjs';
import {syncApprovedTaskRows} from './video_task_rows.mjs';
import {appliedSnapshot} from '../prompt/llm_slot_model.mjs';
import {createTableButton as button,tableIcon,tableTheme} from '../../ui/table_controls.mjs';
import {tableHistory} from '../../application/table_host_history.mjs';
import {attachGenerationColumns} from './table_generation_panel.mjs';
import {createPromptEditor} from '../prompt/table_prompt_editor.mjs';
import {createPromptSettingsBar} from '../prompt/table_prompt_settings.mjs';
import {createTextSide} from '../../ui/text_side.mjs';
import {isTableSource,readTableSnapshot,previewTableRow,writeTablePrompts,deselectTableRow} from '../../application/table_exchange.mjs';
import {effectivePrompt,toColumnPrompt,promptContent} from '../prompt/table_prompt_template.mjs';
import {tableAssets,promptText} from '../prompt/table_prompt_model.mjs';
import {rowGenerationConfig,setRowGenerationConfig,promptColumns,syncGenerationFrameTags,generationFrames,generationInput,isComfyGenerationModel} from './table_generation_model.mjs';
import {videoResultAssets} from './libtv_video_model.mjs';
import {addField,uid,normalizeTable} from '../../application/table_model.mjs';
import {fillMaterialCell,removeMaterialItem} from '../../application/table_material_columns.mjs';
import {createVideoTasks,importVideoTasks,activeVideoTask,videoTaskAssets,videoTaskHistoryRows,syncVideoTaskInputs,syncVideoTaskPromptWriteback,syncVideoTaskReferences} from './video_tasks_model.mjs';
import {stopCanvasPropagation} from '../../ui/list_editor_controls.mjs';
import {bindMaterialThumbnail} from '../../application/table_content_view.mjs';
import {generationInputKind,generationInputRole} from './generation_input.js';
import {videoTaskResultPreviews} from './video_task_results.js';

const widget=(node,name)=>node.widgets?.find(w=>w.name===name);
const element=(tag,parent,cls,text)=>{const el=document.createElement(tag);if(cls)el.className=cls;if(text!==undefined)el.textContent=text;parent?.append(el);return el;};
const phases={waiting:'排队中',running:'生成中',pausing:'中止中',interrupting:'中止中',interrupted:'已中止',paused:'原任务已停止',complete:'已完成',failed:'失败',needs_input:'待补充',needs_recovery:'执行状态待核实',stopped:'已停止',stale:'输入已变化'};

export function installVideoTasks(node,app,{documentFactory,taskIdentity,isDocumentReady=()=>true,outputNodes}={}){
 const fixedKind=generationNodeKind(node.type);
 tableTheme();
 if(!document.getElementById('dae-video-tasks-css')){const sheet=element('link',document.head);sheet.id='dae-video-tasks-css';sheet.rel='stylesheet';sheet.href=new URL('./video_tasks.css',import.meta.url).href;}
 if(!fixedKind&&['视频生成','DAELAB · 视频生成'].includes(node.title))node.title='生成节点';
 node.properties||={};
 let data=widget(node,'task_data');if(!data)data=node.addWidget('text','task_data','',()=>{},{serialize:true});
 if(!node.inputs?.some(i=>i.name==='table_json'))node.addInput('table_json','STRING');
 let state=data.value?JSON.parse(data.value):createVideoTasks(Object.fromEntries((node.widgets||[]).map(w=>[w.name,w.value])),fixedKind);
 state.table=normalizeTable(state.table);
 if(state.source)syncVideoTaskReferences(state);
 if(!data.value){const saved=videoResultAssets(node);if(saved.ready)state.table.records[0].values[state.fieldId]=saved.assets.map(a=>({...a,id:uid()}));}
 let disposed=false,frame=null,generation=null,promptUI=null,binding=null,promptStamp='',resultsStamp='',lastStored='',sourceKey='',inputError='',linkedTable=null,lastMode=node.mode,notice='';
 let highlightedNode=null,highlightedRecord='',releaseRowHighlight=null;
 function clearRowHighlight(){releaseRowHighlight?.();releaseRowHighlight=null;highlightedNode=null;highlightedRecord='';}
 function syncRowHighlight(){
  const context=globalThis[Symbol.for('DAELAB.CreativeCanvas.API.v1')]?.getPanelContext?.(root);
  const selected=context?context.selected:businessHost().isSelected(node);
  const source=selected&&!node.mode&&linkedTable&&state.source?.key===linkedTable.key&&!linkedTable.node.mode?linkedTable.node:null;
  if(source===highlightedNode&&state.currentId===highlightedRecord)return;
  clearRowHighlight();
  if(source){releaseRowHighlight=previewTableRow(source,state.currentId);if(releaseRowHighlight){highlightedNode=source;highlightedRecord=state.currentId;}}
 }
 const history=tableHistory(app),root=element('div',null,'dae-ui dae-video-tasks');
 root.dataset.fixedKind=String(!!fixedKind);
 const header=element('header',root,'video-task-heading');
 let changingType=false;
 const typeTabs=element('div',header,'dae-media-types');typeTabs.setAttribute('role','group');typeTabs.setAttribute('aria-label','生成类型');
 typeTabs.hidden=!!fixedKind;
 const typeButtons=new Map();
 for(const [kind,label,icon] of [['image','图片','image-line'],['video','视频','film-line']]){
  const control=button('',()=>changeType(kind));control.className='dae-media-type';control.title=label+'生成';typeTabs.append(control);
  const glyph=element('span',control,'dae-table-icon');glyph.setAttribute('aria-hidden','true');glyph.style.setProperty('--table-icon',`url("${new URL('../../design/vendor/remixicon/'+icon+'.svg',import.meta.url).href}")`);element('span',control,'',label);typeButtons.set(kind,control);
 }
 const importButton=tableIcon(button('重新导入表格',()=>importSource()),'restart-line','重新导入表格');importButton.classList.add('video-task-import');importButton.hidden=true;
 const rail=element('section',root,'video-task-rail');rail.setAttribute('aria-label','生成任务');rail.hidden=true;
 const railHeading=element('div',rail,'video-task-rail-heading');const totalLabel=element('span',railHeading,'video-task-total');totalLabel.setAttribute('role','status');railHeading.append(importButton);const cards=element('div',rail,'video-task-cards');cards.setAttribute('role','tablist');cards.setAttribute('aria-label','选择任务');
 const historyButton=button('任务记录',showTaskHistory);historyButton.className='video-task-history';railHeading.append(historyButton);historyButton.hidden=true;
 const body=element('section',root,'video-task-body');
 const bodyTop=element('div',body,'video-task-body-top');
 const materials=element('div',bodyTop,'video-task-materials');materials.setAttribute('aria-label','当前任务参考素材');materials.tabIndex=-1;materials.dataset.selected=String(!node.mode);
 let uploadController=null,uploadTaskId='';
 const picker=element('input',root);picker.type='file';picker.accept='.png,.jpg,.jpeg,.webp,.mp4,.webm,.mov';picker.multiple=true;picker.hidden=true;
 const emptyMaterial=button('',()=>{if(!current()||node.mode||generation.submitting||active(current()))return;uploadTaskId=state.currentId;picker.value='';picker.click();});emptyMaterial.classList.add('video-task-material-add');emptyMaterial.title='添加本地图片或视频；画布素材请连接 Slot';emptyMaterial.setAttribute('aria-label','添加图片或视频');
 const addMaterialIcon=element('span',emptyMaterial,'dae-table-icon');addMaterialIcon.setAttribute('aria-hidden','true');addMaterialIcon.style.setProperty('--table-icon',`url("${new URL('../../design/vendor/remixicon/add-line.svg',import.meta.url).href}")`);
 picker.onchange=()=>void uploadMaterials([...picker.files],uploadTaskId);
 emptyMaterial.ondragover=event=>{if(event.dataTransfer.types.includes('Files')){event.preventDefault();event.stopPropagation();}};
 emptyMaterial.ondrop=event=>{if(event.dataTransfer.files.length){event.preventDefault();event.stopPropagation();void uploadMaterials([...event.dataTransfer.files],state.currentId);}};
 let materialPreviews=[],materialLabels=[];
 function clearMaterialPreviews(){for(const dispose of materialPreviews)dispose();materialPreviews=[];materialLabels=[];releaseThumbnails(materials);}
 const prompt=element('div',body,'video-task-prompt');prompt.tabIndex=0;
 const bottom=element('footer',body,'video-task-bottom');
 const settings=createPromptSettingsBar((key,anchor)=>{if(current())void generation.chooseSetting(state.fieldId,state.currentId,key,anchor);},{combined:true,fixedKind});bottom.append(settings.root);
 const actions=element('div',bottom,'video-task-actions');
 const estimate=element('span',actions,'video-task-credit-estimate');estimate.hidden=true;estimate.setAttribute('role','status');estimate.title='当前任务单次生成的预计积分，实际扣费以平台为准';
 let priceStamp='',priceSequence=0;
 const run=button('运行',()=>runTask(),true);actions.append(run);
 const status=element('div',root,'video-task-status');status.setAttribute('role','status');
 const results=element('div',root,'video-task-results');results.setAttribute('aria-label','当前任务生成结果与历史结果');
 const side=createTextSide({root}),dialogs=new Set();
 const getTable=()=>state.table,current=()=>state.table.records.find(r=>r.id===state.currentId),field=()=>state.table.fields.find(f=>f.id===state.fieldId);
 const config=()=>rowGenerationConfig(current(),state.fieldId,field()?.generation);
 function showTaskHistory(){
  const dialog=editor.openDialog('任务记录');
  for(const {row,archived} of videoTaskHistoryRows(state)){
   const section=element('section',dialog,'video-task-history-row');section.dataset.recordId=row.id;
   element('h3',section,'',row.name||'任务');
   element('p',section,'',`源行：${row.id} · ${archived?'已移出当前选择，保留已提交记录':'当前任务'}`);
   const report=generation.stateFor(row,state.fieldId),saved=row.meta?.generationColumns?.[state.fieldId];
   const refs=[...(row.meta?.studioGenerationRefs?.[state.fieldId]||[])];
   if(saved?.requestId&&!refs.some(ref=>ref.requestId===saved.requestId))refs.push(saved);
   for(const ref of refs){
    const receipt=report?.requestId===ref.requestId?report:report?.history?.find(item=>item.requestId===ref.requestId);
    const savedTerminal=saved?.requestId===ref.requestId&&['complete','failed','interrupted','paused','stopped'].includes(saved.phase)&&receipt?.phase==='needs_recovery'&&!receipt.state;
    const phase=savedTerminal?saved.phase:receipt?.phase||(saved?.requestId===ref.requestId?saved.phase:null);
    const line=element('p',section,'video-task-history-request');line.dataset.requestId=ref.requestId;
    line.textContent=(savedTerminal?'保存记录 · ':'')+`${phases[phase]||'已记录，状态待核实'} · 请求：${ref.requestId}`+(ref.source?.createdAt?` · 批次：${ref.source.createdAt}`:'');
   }
   for(const asset of videoTaskResultPreviews(row.values[state.fieldId]||[],saved,row.meta?.generationPreviewAfter?.[state.fieldId])){
    element('small',section,'',asset.provenance?.requestId?`结果对应请求：${asset.provenance.requestId}`:'保留结果（未记录请求身份）');
    const media=element(asset.kind==='video'?'video':'img',section);media.src=asset.url;media.setAttribute('aria-label',asset.name||'历史结果');
    if(asset.kind==='video'){media.controls=true;media.preload='metadata';dialog.addEventListener('close',()=>{media.pause();media.removeAttribute('src');media.load();},{once:true});}
   }
  }
  dialog.append(button('关闭',()=>dialog.close()));
 }
 function priceRequest(row,cfg){
  if(!row||!isComfyGenerationModel(cfg?.model)||node.mode||inputError||!isDocumentReady())return null;
  try{
   const frozen=generationInput(state.table,state.fieldId,row.id,{autoImageMode:true});
   if(!frozen.segments.some(segment=>segment.type==='text'&&segment.text?.trim()))return null;
   if(['image2image','image2video','mixed2video'].includes(frozen.config.mode)&&!frozen.assets.length)return null;
   const input={model:cfg.model,kind:cfg.kind,mode:frozen.config.mode,settings:cfg.settings,media:frozen.assets.map(asset=>({kind:asset.kind}))};
   return {input,stamp:JSON.stringify(frozen)};
  }catch{return null;}
 }
 function renderPrice(row,cfg){
  const request=priceRequest(row,cfg);
  if(!request){estimate.hidden=true;priceStamp='';priceSequence++;estimate.textContent='';return;}
  const {input,stamp}=request;
  if(priceStamp===stamp)return;
  const sequence=++priceSequence;
  const currentRequest=()=>!disposed&&priceSequence===sequence&&priceStamp===stamp&&priceRequest(current(),config())?.stamp===stamp;
  priceStamp=stamp;estimate.hidden=true;estimate.textContent='';
  Promise.resolve().then(()=>currentRequest()?businessHost().estimateGenerationCredits?.(input):null).then(price=>{
   if(!currentRequest())return;
   const format=value=>new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2}).format(value);
   estimate.hidden=!price;estimate.textContent=price?format(price.min)+(price.max!==price.min?'–'+format(price.max):''):'';
   estimate.setAttribute('aria-label',price?'当前任务预计 '+estimate.textContent+' 积分':'');
  }).catch(()=>{if(currentRequest()){estimate.hidden=true;estimate.textContent='';}});
 }
 function notify(message){notice=message;status.textContent=message;status.hidden=!message;}
 function acceptMaterials(key,collection,{replace=true}={}){
  const row=state.table.records.find(r=>r.id===key);if(!row)throw new Error('任务已删除');
  if(node.mode||generation.submitting||active(row))throw new Error('请先中止当前生成');
  const existing=tableAssets(state.table,row),assets=replace?collection.assets:collection.assets.filter(asset=>!existing.some(old=>asset.nodeId&&old.sourceNodeId===asset.nodeId||old.url==='/view?'+new URLSearchParams({filename:asset.filename,subfolder:asset.subfolder||'',type:asset.type||'input'})));
  if(!assets.length)return;
  editor.change(t=>{
   const target=t.fields.find(f=>!f.readonly&&['content','assets'].includes(f.type))||addField(t,{name:'参考素材',type:'content'});if(replace)t.records.find(record=>record.id===key).values[target.id]=[];fillMaterialCell(t,key,target.id,{...collection,assets});
   const row=t.records.find(r=>r.id===key),cfg=rowGenerationConfig(row,state.fieldId,field().generation);
   bindLinkedTaskReference(t,row,state.fieldId,cfg,target,{preserveMode:true});
  });
 }
 async function uploadMaterials(files,recordId){
  const row=state.table.records.find(r=>r.id===recordId);if(!files.length||!row||disposed||node.mode||uploadController||generation.submitting||active(row))return;
  const snapshot=JSON.stringify(row),controller=new AbortController();uploadController=controller;emptyMaterial.disabled=true;notify('正在添加素材…');
  try{
   const assets=[];
   for(const file of files){
    const extension=file.name.match(/\.(png|jpe?g|webp|mp4|webm|mov)$/i)?.[0].toLowerCase();if(!extension)throw new Error('请选择 PNG、JPG、WebP、MP4、WebM 或 MOV 文件');
    const form=new FormData();form.append('image',file,crypto.randomUUID()+extension);form.append('type','input');form.append('subfolder','DAELAB/uploads');form.append('overwrite','false');
    const response=await uploadMedia(businessFetch,file,form,{signal:controller.signal});if(!response.ok)throw new Error(`上传失败（${response.status}），请重试`);
    const result=await response.json();assets.push({filename:result.name,subfolder:result.subfolder||'',type:result.type||'input',kind:/\.(mp4|webm|mov)$/.test(extension)?'video':'image',name:file.name});
   }
   if(disposed)return;
   if(state.currentId!==recordId||JSON.stringify(state.table.records.find(r=>r.id===recordId))!==snapshot)throw new Error('任务已变化，请重新添加素材');
   acceptMaterials(recordId,{version:1,assets},{replace:false});
  }catch(error){if(!disposed&&error.name!=='AbortError')notify(error.message);}
  finally{uploadController=null;if(!disposed)schedule();}
 }
 function persist(){
  const text=JSON.stringify(state);if(text===lastStored)return;data.value=text;lastStored=text;node.graph?.setDirtyCanvas?.(true,true);node.graph?.change?.();
 }
 function schedule(){if(!disposed&&frame===null)frame=requestAnimationFrame(()=>{frame=null;render();});}
 const nativeDocument=documentFactory?.(()=>state,next=>{state=next;persist();promptStamp='';schedule();});
 let hasBatchInput=false;
 const batchMode=()=>Boolean(hasBatchInput||state.source||state.approvedSource||state.table.records.length>1);
 const remainingTasks=()=>state.table.records.filter(row=>!generation?.stateFor(row,state.fieldId)&&!row.values[state.fieldId]?.length);
 const activePhase=report=>['waiting','running','pausing','interrupting'].includes(report?.phase);
 const active=row=>{
  const report=generation?.stateFor(row,state.fieldId);
  return activePhase(report)||!!report?.history?.some(activePhase);
 };
 state.sourceScope={...taskIdentity,nodeId:String(node.id)};
 let historyGroup=null;
 function mutate(update,{render:draw=true,group=null,writePrompts=false}={}){
  if(!isDocumentReady())throw new Error('工作流正在切换，请加载完成后重试');
  const before=state,next=structuredClone(state);update(next);generation?.syncPromptChanges(next.table,state.table);
  if(next.source)syncVideoTaskReferences(next);
  if(JSON.stringify(next)===JSON.stringify(state))return;
  notice='';
  const derived=['table-input-sync','approved-row-sync','input-disconnect'].includes(group),continuing=group&&group===historyGroup;
  const write=()=>{
   if(writePrompts&&linkedTable&&state.source?.key===linkedTable.key){
    const source=JSON.parse(state.source.stamp),changes=[];
    for(const row of next.table.records){
     const old=before.table.records.find(r=>r.id===row.id),origin=source.records.find(r=>r.id===row.id);if(!old||!origin)continue;
     for(const field of promptColumns(next.table)){
      const segments=promptContent(next.table,row,field.id);if(JSON.stringify(segments)===JSON.stringify(promptContent(before.table,old,field.id)))continue;
      changes.push({recordId:row.id,fieldId:field.id,segments,expected:promptContent(source,origin,field.id)});
     }
    }
    if(changes.length){writeTablePrompts(linkedTable.node,changes,{group:group||crypto.randomUUID()});linkedTable.raw=widget(linkedTable.node,'table_data').value;syncVideoTaskPromptWriteback(next,readTableSnapshot(linkedTable.node),source,changes.map(change=>change.recordId));next.source.stamp=linkedTable.raw;}
   }
   state=next;persist();
  };
  if(nativeDocument)nativeDocument.replace(next,{group,derived,afterWrite:write});
  else if((derived||continuing)&&history?.amend)history.amend(write);
  else {history?.begin();try{write();}finally{history?.end();}}
  historyGroup=group;
  if(draw)promptStamp='';schedule();
 }
 const editor={root,nativeDocument,taskIdentity:{...taskIdentity,nodeId:String(node.id)},beginAsync:(target={},id=crypto.randomUUID())=>nativeDocument?.beginRequest(id,target),canAsync:ticket=>nativeDocument?.canApply(ticket),releaseAsync:ticket=>nativeDocument?.releaseRequest(ticket),applyAsync:(tickets,update,options)=>nativeDocument?.controller.applyResults(tickets,'应用生成结果',draft=>update(draft.table),options),change:(update,options)=>mutate(next=>update(next.table),{...options,writePrompts:true}),
  refreshCells(){promptStamp='';schedule();},focusCell(id){selectTask(id);materials.scrollIntoView({block:'nearest'});},
  openTextSide:side.open,openDialog(title){const dialog=element('dialog',document.body,'dae-ui video-task-dialog');element('strong',dialog,'',title);dialogs.add(dialog);dialog.addEventListener('close',()=>{dialogs.delete(dialog);dialog.remove();});dialog.showModal();return dialog;}};
 generation=attachGenerationColumns({editor,getTable,autoImageMode:true,allowAttempts:()=>!batchMode(),getArchivedRows:()=>videoTaskHistoryRows(state).filter(item=>item.archived).map(item=>item.row),notify,kinds:fixedKind?[fixedKind]:['video','image'],observe:false,onRefresh:schedule,onPrepared:jobs=>outputNodes?.prepare(jobs,{batch:batchMode(),rows:state.table.records}),onReports:reports=>outputNodes?.update(reports),canGenerate:()=>!disposed&&isDocumentReady()&&!node.mode&&!inputError&&(!fixedKind||config()?.kind===fixedKind),editPromptTemplate:id=>promptUI.editTemplate(id,state.currentId)});
 promptUI=createPromptEditor({editor,getTable,notify,renderFrame:generation.renderFrame});
 function selectTask(id){binding?.finish();generation.close();clearRowHighlight();mutate(next=>{next.currentId=id;});syncRowHighlight();}
 async function changeType(kind){
  const row=current();if(fixedKind||!row||changingType||node.mode||generation.submitting||active(row)||config().kind===kind)return;
  binding?.finish();changingType=true;schedule();
  try{await generation.setKind(state.fieldId,row.id,kind);}catch(error){if(!disposed)notify(error.message);}
  finally{changingType=false;schedule();}
 }
 function removeTask(id){
  const row=state.table.records.find(r=>r.id===id);if(!row||node.mode)return;
  if(generation.submitting||active(row)){notify('生成中，请勿删除');return;}
  if(linkedTable&&state.source?.key===linkedTable.key){
   if(!deselectTableRow(linkedTable.node,id))return;
   syncSource();return;
  }
  binding?.finish();generation.close();
  mutate(next=>{const index=next.table.records.findIndex(r=>r.id===id);next.table.records.splice(index,1);if(next.currentId===id)next.currentId=next.table.records[Math.min(index,next.table.records.length-1)]?.id||'';});
 }
 function renameTask(){
  const row=current();if(!row||active(row)||node.mode)return;
  const dialog=editor.openDialog('任务名称'),input=element('input',dialog);input.value=row.name||'';input.setAttribute('aria-label','任务名称');
  const save=()=>{if(!input.value.trim())return;mutate(next=>next.table.records.find(r=>r.id===row.id).name=input.value.trim());dialog.close();};
  dialog.append(button('取消',()=>dialog.close()),button('保存',save,true));input.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();save();}};input.focus();input.select();
 }
 function syncSource(){
  if(app?.isGraphReady===false)return;
  const batch=(node.inputs||[]).some(input=>{
   const link=node.graph?.links[input.link],source=node.graph?.getNodeById(link?.origin_id);
   return source&&['table','rows'].includes(generationInputKind(source,link.origin_slot));
  });
  if(hasBatchInput!==batch){hasBatchInput=batch;generation.close();rail.hidden=!batch;schedule();}
  const connected=new Set((node.inputs||[]).filter(input=>input.link!=null).map(input=>{
   const link=node.graph?.links[input.link];return link?String(link.origin_id)+':'+link.origin_slot:null;
  }));
  const detachedSource=state.source&&!connected.has(state.source.key)||state.approvedSource&&!connected.has(state.approvedSource.key);
  const detachedInputs=Object.keys(state.inputs||{}).filter(name=>!node.inputs?.some(input=>input.name===name&&input.link!=null));
  if(detachedSource||detachedInputs.length){
   binding?.finish();binding?.dispose();binding=null;delete prompt.dataset.inlineEditing;
   generation.invalidate();clearRowHighlight();linkedTable=null;sourceKey='';
   mutate(next=>{
    if(detachedSource){
     const previous=config()||field()?.generation,empty=createVideoTasks();
     const output=empty.table.fields.find(field=>field.id===empty.fieldId);
     if(previous)output.generation={...structuredClone(previous),promptFieldId:output.generation.promptFieldId,mode:previous.kind==='image'?'text2image':'omni2video'};
     const scope=next.sourceScope;for(const key of Object.keys(next))delete next[key];Object.assign(next,empty,{sourceScope:scope});
    }else for(const name of detachedInputs)clearLinkedTaskInput(next,name);
   },{group:'input-disconnect'});
   resultsStamp='';generation.refresh();
  }
  let linked=null;
  inputError='';
  for(const input of node.inputs||[]){
   if(input.link==null)continue;
   const link=node.graph?.links[input.link],source=node.graph?.getNodeById(link?.origin_id);
   if(!source||source.mode){inputError='输入节点不可用或已停用';continue;}
   if(isTableSource(source)){if(link.origin_slot!==0){inputError='请连接上游的 table_json 输出';continue;}if(linked&&linked.node!==source){inputError='一次连接一个多维表格';continue;}linked={node:source,key:String(source.id)+':'+link.origin_slot,raw:widget(source,'table_data')?.value};}
  }
  const rowInputs=(node.inputs||[]).filter(input=>input.link!=null).map(input=>{const link=node.graph?.links[input.link];return {input,link,source:node.graph?.getNodeById(link?.origin_id)};}).filter(({source,link})=>source?.type==='DAELAB.LLMStylePreviewB'&&link.origin_slot===1);
  if(linked&&(node.inputs||[]).filter(input=>input.link!=null).length>1){linkedTable=null;inputError='表格与文字／图片不能混接，请断开多余连线';return;}
  if(rowInputs.length){
   linkedTable=null;importButton.hidden=true;
   try{
    if(inputError)throw new Error(inputError);
    if(rowInputs.length!==1||linked||(node.inputs||[]).filter(i=>i.link!=null).length!==1)throw new Error('逐行结果请单独连接，提示词和参考图已按镜头配对');
    const {source}=rowInputs[0],snapshot=globalThis[Symbol.for('DAELAB.CreativeCanvas.API.v1')]?.inputSnapshot?.(source)??appliedSnapshot(source);
    if(!snapshot?.ready)throw new Error('等待上游选行、优化并同意更改；已有结果保留');
    const key=String(source.id)+':1',stamp=JSON.stringify(snapshot);sourceKey=stamp;
    if(state.approvedSource?.key!==key||state.approvedSource?.stamp!==stamp){
     if(generation.submitting||state.table.records.some(active))throw new Error('任务结束后同步上游');
     mutate(next=>{syncApprovedTaskRows(next,snapshot);next.approvedSource={key,stamp};delete next.source;},{group:'approved-row-sync'});
    }
   }catch(error){inputError=error.message;}
   return;
  }
  linkedTable=linked;importButton.hidden=!linked;
  if(!linked){sourceKey='';syncLinkedMedia();return;}
  try{requirePromptSource(readTableSnapshot(linked.node));}catch(error){inputError=error.message;}
  const sourceChanged=sourceKey!==linked.raw;sourceKey=linked.raw;
  importButton.disabled=state.table.records.some(active)||generation.submitting||!!node.mode;
  importButton.title=state.source?.stamp===linked.raw?'重新导入表格':'更新表格任务';importButton.setAttribute('aria-label',importButton.title);
  if(!inputError&&state.source?.key!==linked.key&&!state.table.records.some(active))importSource();
  else if(state.source?.key===linked.key&&(sourceChanged||state.source.stamp!==linked.raw)){
   try{
    const source=readTableSnapshot(linked.node),previous=JSON.parse(state.source.stamp);
    const selected=new Set(source.records.filter(row=>row.selected).map(row=>row.id));
    const cancelled=state.table.records.filter(row=>!selected.has(row.id)).map(row=>generation.stateFor(row,state.fieldId)).filter(task=>task&&!task.legacy&&['waiting','running','pausing','needs_recovery'].includes(task.phase));
    if(cancelled.length)void generation.pause(cancelled);
    mutate(next=>{
     const skipConfig=new Set([...state.table.records,...(state.archivedTasks||[])].filter(row=>['waiting','running','pausing','paused','needs_recovery'].includes(generation.stateFor(row,state.fieldId)?.phase)).map(row=>row.id));
     syncVideoTaskInputs(next,source,previous,{skipConfig,kind:fixedKind});next.source.stamp=linked.raw;
     if(JSON.stringify(current()?.values[config()?.promptFieldId])!==JSON.stringify(next.table.records.find(r=>r.id===next.currentId)?.values[config()?.promptFieldId]))binding?.finish();
    },{group:'table-input-sync'});
   }catch(error){inputError=error.message;}
  }
 }
 function syncLinkedMedia(){
  for(const input of node.inputs||[]){
   const role=generationInputRole(input.name);
   if(input.link==null||!['text_input','first_frame','last_frame','reference_images','reference_video','table_json','group'].includes(role))continue;
   const link=node.graph?.links[input.link],source=node.graph?.getNodeById(link?.origin_id);if(!source||source.mode)continue;
   try{
    const kind=generationInputKind(source,link.origin_slot);
    if(input.name==='table_json'||kind==='table'||kind==='rows')throw new Error('表格任务接口请连接多维表格，文字和图片使用对应入口');
    let snapshot=globalThis[Symbol.for('DAELAB.CreativeCanvas.API.v1')]?.inputSnapshot?.(source);
    if(!snapshot&&source.type==='LoadImage'){const file=widget(source,'image')?.value;if(file)snapshot={assets:[{filename:file,type:'input',kind:'image',name:file}]};}
    if(!snapshot){const value=source.getOutputData?.(link.origin_slot)??widget(source,'value')?.value;if(typeof value==='string')snapshot=role==='text_input'?{texts:[value]}:{assets:[{url:value,kind:role==='reference_video'?'video':'image'}]};}
    if(!snapshot||snapshot.ready===false)throw new Error('等待上游素材就绪');
    const stamp=JSON.stringify([2,String(source.id),snapshot]),previous=state.inputs?.[input.name];if(previous?.stamp===stamp&&(role!=='text_input'||previous.texts))continue;
    const row=state.table.records.find(r=>r.id===previous?.recordId)||current();if(!row||active(row))continue;
    mutate(next=>{
     const target=next.table.records.find(r=>r.id===row.id),output=next.table.fields.find(f=>f.id===next.fieldId),cfg=structuredClone(rowGenerationConfig(target,next.fieldId,output.generation));
     next.inputs||={};
     const key=String(source.id)+':'+link.origin_slot,order=previous?.key===key?previous.order:Math.max(0,...Object.values(next.inputs).map(input=>input.order||0))+1;
     next.inputs[input.name]={stamp,recordId:target.id,key,order,...(['text_input','group'].includes(role)?{texts:snapshot.texts||[]}:{})};
     if(['text_input','group'].includes(role)){if(role==='text_input'&&!snapshot.texts)throw new Error('此接口需要文字');replaceLinkedTaskText(next.table,target,cfg,linkedTaskTexts(next,target.id));}
     if(role!=='text_input'){
      const incoming=snapshot.assets||[];if(!incoming.length&&role!=='group')throw new Error('上游没有可用素材');
      if(incoming.some(asset=>asset.missing))throw new Error('素材组中有缺失素材，请补充后重试');
      let column=next.table.fields.find(f=>f.videoInput===input.name);if(!column)column=addField(next.table,{name:({first_frame:'输入首帧',last_frame:'输入尾帧',reference_images:'参考图片',reference_video:'参考视频',group:'素材组'})[role],type:'content',videoInput:input.name});
      const old=target.values[column.id]||[];target.values[column.id]=incoming.map(a=>{const url=a.url||'/view?'+new URLSearchParams({filename:a.filename,subfolder:a.subfolder||'',type:a.type||'input'});if(!url.startsWith('/view?'))throw new Error('请连接本地 Comfy 素材');return {id:old.find(item=>item.url===url)?.id||uid(),kind:a.kind||'image',url,name:a.name||a.filename||'参考素材'};});
      mergeLinkedTaskDuplicates(next.table,target,column);
      bindLinkedTaskReference(next.table,target,next.fieldId,cfg,column,{preserveMode:true});
     }
    });
   }catch(error){inputError=error.message;}
  }
 }
 function importSource(){
  if(!linkedTable||state.table.records.some(active)||generation.submitting)return;
  try{const sameSource=state.source?.key===linkedTable.key,next=importVideoTasks(readTableSnapshot(linkedTable.node),sameSource?state.source.promptId:'',state,{kind:fixedKind});
   next.source={key:linkedTable.key,stamp:linkedTable.raw,promptId:next.table.fields.find(f=>f.id===next.fieldId).generation.promptFieldId};
   if(sameSource){
    for(const row of next.table.records){const old=state.table.records.find(r=>r.id===row.id);if(!old)continue;
     // Keep results, but the imported table binding owns all new task inputs.
     row.values[next.fieldId]=structuredClone(old.values[state.fieldId]||[]);
     if(old.meta?.generationColumns?.[state.fieldId])row.meta.generationColumns={[next.fieldId]:structuredClone(old.meta.generationColumns[state.fieldId])};
    }
    if(next.table.records.some(r=>r.id===state.currentId))next.currentId=state.currentId;
   }
   binding?.finish();delete prompt.dataset.inlineEditing;generation.invalidate();if(nativeDocument)nativeDocument.replace({...next,sourceScope:state.sourceScope});else{history?.begin();try{state=next;persist();}finally{history?.end();}}promptStamp='';resultsStamp='';notice='';generation.refresh();schedule();
   }catch(error){inputError=error.message;notify(error.message);}
 }
 const thumbnails=new IntersectionObserver(entries=>{for(const {target,isIntersecting} of entries)if(isIntersecting){thumbnails.unobserve(target);target.src=target.dataset.thumbnailSrc;delete target.dataset.thumbnailSrc;}});
 function videoThumb(asset,parent){
  const video=element('video',parent);video.draggable=false;video.muted=true;video.playsInline=true;video.preload='metadata';video.setAttribute('aria-label',asset.name||'视频');
  if(asset.thumbnailUrl||asset.poster)video.poster=asset.thumbnailUrl||asset.poster;
  video.onloadedmetadata=()=>{if(video.paused&&video.currentTime===0&&Number.isFinite(video.duration)&&video.duration>0)video.currentTime=Math.min(.1,video.duration/2);};
  video.dataset.thumbnailSrc=asset.url;thumbnails.observe(video);
  return video;
 }
 function mediaThumb(asset,parent){
  const poster=asset.thumbnailUrl||asset.poster;
  if(asset.kind==='video'&&!poster){videoThumb(asset,parent);return;}
  const image=element('img',parent);image.src=poster||asset.url;image.alt=asset.name||'图片';image.loading='lazy';image.decoding='async';image.draggable=false;
  image.onerror=()=>{image.onerror=null;if(asset.kind==='video'){image.remove();videoThumb(asset,parent);}else if(poster)image.src=asset.url;};
  return image;
 }
 function releaseThumbnails(parent){for(const image of parent.querySelectorAll('img'))image.onerror=null;for(const video of parent.querySelectorAll('video')){thumbnails.unobserve(video);video.onloadedmetadata=null;video.pause();video.removeAttribute('src');video.load();}}
 function renderCards(){
  const existing=new Map([...cards.children].map(card=>[card.dataset.record,card]));
  for(const [index,row] of state.table.records.entries()){
   let card=existing.get(row.id);if(!card){card=element('div',null,'video-task-card');card.dataset.record=row.id;}
   existing.delete(row.id);const cfg=rowGenerationConfig(row,state.fieldId,field().generation),assets=tableAssets(state.table,row).filter(a=>a.fieldId!==state.fieldId).slice(0,3),phase=generation.stateFor(row,state.fieldId)?.phase||(linkedTable?'unsubmitted':'');
   let text='';try{text=promptText(effectivePrompt(state.table,row,cfg.promptFieldId),state.table,row);}catch{text='引用已失效';}
   const stamp=JSON.stringify([index,row.name,assets,phase]);
   if(card.dataset.stamp!==stamp){
    card.dataset.stamp=stamp;releaseThumbnails(card);card.replaceChildren();
    const select=button('',()=>selectTask(row.id));select.className='video-task-select';select.setAttribute('role','tab');select.ondblclick=()=>{selectTask(row.id);renameTask();};card.append(select);
    element('span',select,'video-task-number',String(index+1));const thumbnails=element('span',select,'video-task-thumbs');if(!linkedTable)for(const asset of assets)mediaThumb(asset,thumbnails);const label=element('span',select,'video-task-card-label');element('strong',label,'',row.name||`任务${index+1}`);element('span',label,'video-task-card-prompt');if(phase)element('small',label,'',phase==='unsubmitted'?'未提交':phases[phase]||phase);
    const remove=tableIcon(button('删除任务',()=>removeTask(row.id)),'delete-bin-line',`删除${row.name||`任务${index+1}`}`);remove.classList.add('video-task-remove');card.append(remove);
   }
   const summary=card.querySelector('.video-task-card-prompt'),summaryText=text||'输入提示词…';if(summary.textContent!==summaryText)summary.textContent=summaryText;summary.hidden=Boolean(linkedTable);
   const selected=row.id===state.currentId,select=card.querySelector('[role=tab]');card.dataset.selected=String(selected);select.setAttribute('aria-selected',String(selected));select.tabIndex=selected?0:-1;select.title=row.name||`任务${index+1}`;
   card.querySelector('.video-task-remove').disabled=!!node.mode;
   if(cards.children[index]!==card)cards.insertBefore(card,cards.children[index]||null);
  }
  for(const card of existing.values()){releaseThumbnails(card);card.remove();}
 }
 function renderPrompt(){
  const row=current(),cfg=config();if(!row||!cfg||!state.table.fields.some(f=>f.id===cfg.promptFieldId)){binding?.dispose();binding=null;prompt.replaceChildren();clearMaterialPreviews();materials.replaceChildren();return;}
  const externalBatch=Boolean(state.source||state.approvedSource);
  const stamp=JSON.stringify([row.id,cfg.promptFieldId,effectivePrompt(state.table,row,cfg.promptFieldId),tableAssets(state.table,row).filter(a=>a.fieldId!==state.fieldId),externalBatch]);
  if(promptStamp===stamp||!externalBatch&&prompt.dataset.inlineEditing==='true'&&prompt.dataset.record===row.id)return;promptStamp=stamp;binding?.dispose();delete prompt.dataset.inlineEditing;prompt.replaceChildren();
  prompt.dataset.record=row.id;prompt.dataset.field=cfg.promptFieldId;
  const promptField=state.table.fields.find(f=>f.id===cfg.promptFieldId);
  prompt.dataset.readonly=String(externalBatch||!!promptField.readonly);
  binding=promptUI.mountEditor({cell:prompt,row,field:{...promptField,readonly:externalBatch||promptField.readonly}});
  clearMaterialPreviews();materials.replaceChildren();const assets=tableAssets(state.table,row).filter(a=>a.fieldId!==state.fieldId);materials.append(emptyMaterial);
  for(const [index,asset] of assets.entries()){
   const removeMaterial=()=>{if(node.mode||generation.submitting||active(current()))return;editor.change(t=>{removeMaterialItem(t,row.id,asset.fieldId,asset.id);});};
   const thumb=element('div',materials,'video-task-material');thumb.title=asset.name;thumb.setAttribute('aria-label',asset.name||'参考素材');
   const media=asset.kind==='video'?videoThumb(asset,thumb):mediaThumb(asset,thumb);if(asset.kind==='video'){media.onloadedmetadata=null;if(asset.poster||asset.thumbnailUrl)media.poster=asset.poster||asset.thumbnailUrl;}
   materialPreviews.push(bindMaterialThumbnail(thumb,media,index,{cell:materials,remove:removeMaterial,previewAbove:true}));
   materialLabels.push({asset,index,badge:thumb.querySelector('.dae-table-material-index')});
   const openPreview=()=>{const dialog=editor.openDialog(asset.name||'参考素材'),preview=element(asset.kind==='video'?'video':'img',dialog);preview.src=asset.url;if(asset.kind==='video'){preview.controls=true;preview.preload='metadata';dialog.addEventListener('close',()=>{preview.pause();preview.removeAttribute('src');preview.load();},{once:true});}const remove=button('移除素材',()=>{removeMaterial();dialog.close();});remove.disabled=active(current())||generation.submitting||!!node.mode;dialog.append(remove,button('关闭',()=>dialog.close()));};
   const face=thumb.querySelector('.dae-table-material-face');
   // A removal can reflow the strip before the second click lands.
   const hitsThumbnail=target=>target===thumb||face.contains(target);
   let imageClickCount=0;
   thumb.onclick=event=>{
    imageClickCount=hitsThumbnail(event.target)&&(event.detail===1||event.detail===2&&imageClickCount===1)?event.detail:0;
   };
   thumb.ondblclick=event=>{
    const fromHoverPreview=event.target===thumb&&event.detail===0;
    const fromThumbnail=imageClickCount===2&&hitsThumbnail(event.target);
    imageClickCount=0;
    if(fromHoverPreview||fromThumbnail)openPreview();
   };
   thumb.onkeydown=event=>{if(event.target===thumb&&event.key==='Enter'){event.preventDefault();openPreview();}};
  }
 }
 function render(){
  if(disposed)return;
  if(!current())state.currentId=state.table.records[0]?.id||'';
  const row=current(),cfg=config(),receipt=generation.stateFor(row,state.fieldId),busy=batchMode()?state.table.records.some(active):!!row&&active(row);
  renderPrice(row,cfg);
  header.hidden=!!fixedKind;
  if(!rail.hidden)renderCards();else if(cards.children.length){releaseThumbnails(cards);cards.replaceChildren();}
  const phasesNow=state.table.records.map(item=>generation.stateFor(item,state.fieldId)?.phase);
  const completedCount=phasesNow.filter(phase=>phase==='complete').length,stoppedCount=phasesNow.filter(phase=>['interrupted','paused','stopped'].includes(phase)).length,failedCount=phasesNow.filter(phase=>['failed','needs_input','needs_recovery'].includes(phase)).length;
  totalLabel.textContent=linkedTable?'当前列表 '+state.table.records.length+' 个任务'+(completedCount?' · 已完成 '+completedCount:'')+(stoppedCount?' · 已中止 '+stoppedCount:'')+(failedCount?' · 异常 '+failedCount:''):'';totalLabel.hidden=!linkedTable;
  const historyRows=videoTaskHistoryRows(state),archivedCount=historyRows.filter(item=>item.archived).length;
  historyButton.hidden=!historyRows.length;historyButton.textContent=`任务记录 ${historyRows.length} 行`+(archivedCount?`（归档 ${archivedCount}）`:'');
  renderPrompt();syncRowHighlight();body.hidden=!row;bodyTop.hidden=!linkedTable&&!state.source&&!materials.children.length;
  const frames=row&&cfg?generationFrames(state.table,row,state.fieldId,cfg):[];
  for(const {asset,index,badge} of materialLabels){
   const roles=frames.filter(frame=>frame.asset?.id===asset.id&&frame.asset.fieldId===asset.fieldId).map(frame=>frame.role);
   const label=roles.length===2?'首尾帧':roles[0]==='first'?'首帧':roles[0]==='last'?'尾帧':String(index+1);
   if(badge.textContent!==label)badge.textContent=label;
  }
  const locked=busy||!!node.mode||generation.submitting||changingType;
  emptyMaterial.disabled=locked||!!uploadController||!row;
  root.dataset.kind=cfg?.kind||'video';typeTabs.setAttribute('aria-busy',String(changingType));for(const [kind,control] of typeButtons){control.disabled=locked||!row;control.setAttribute('aria-pressed',String(cfg?.kind===kind));}
  prompt.inert=locked;
  const sharedSettings=batchMode(),settingsLocked=locked||['paused','needs_recovery'].includes(generation.stateFor(row,state.fieldId)?.phase);
  typeTabs.setAttribute('aria-label',sharedSettings?'全部任务生成类型':'生成类型');typeTabs.title=sharedSettings?'修改后同步全部任务；提示词和参考素材分别保留':'';
  for(const control of typeButtons.values())control.disabled=settingsLocked||!row;
  if(cfg)settings.update(cfg,sharedSettings?'全部任务':'当前任务',sharedSettings?'all':'cell');settings.root.hidden=!row;settings.root.inert=settingsLocked;
  const remaining=batchMode()?remainingTasks().length:0;
  const runLabel=busy?'中止':remaining?`生成剩余 ${remaining} 个任务`:receipt?.needsOriginalFence?'封存原请求':['needs_recovery','stopped'].includes(receipt?.phase)?'核对原任务':receipt?'重新生成':'运行';
  if(run.title!==runLabel)tableIcon(run,busy?'stop-line':runLabel==='重新生成'?'restart-line':'play-line',runLabel);
  const recoveryBlocked=receipt?.phase==='needs_recovery'&&receipt?.recovery?.available===false;
  run.disabled=!row||!!node.mode||generation.submitting||changingType||!!inputError&&!busy||recoveryBlocked;
  if(recoveryBlocked)run.title=receipt.recovery.message||generationErrorText(receipt.recovery.reason);
  const output=videoTaskResultPreviews(row?.values[state.fieldId]||[],receipt,row?.meta?.generationPreviewAfter?.[state.fieldId]).filter(asset=>!outputNodes?.owns(asset.provenance?.requestId)),stamp=JSON.stringify([row?.id,output]);
  if(resultsStamp!==stamp){resultsStamp=stamp;releaseThumbnails(results);results.replaceChildren();if(output.length){const open=button('查看结果（'+output.length+'）',()=>{const dialog=editor.openDialog('生成结果');for(const asset of output){const media=element(asset.kind==='image'?'img':'video',dialog);media.src=asset.url;media.style.cssText='display:block;max-width:100%;max-height:65vh;object-fit:contain';media.setAttribute('aria-label',asset.name||'生成结果');const select=button('选择此结果',()=>{for(const control of dialog.querySelectorAll('[data-result-choice]'))control.setAttribute('aria-pressed',String(control===select));results.dataset.selectedAsset=asset.assetId||asset.id||asset.url;});select.dataset.resultChoice='true';select.setAttribute('aria-pressed',String(results.dataset.selectedAsset===(asset.assetId||asset.id||asset.url)));dialog.append(select);if(asset.kind==='video'){media.controls=true;media.preload='metadata';dialog.addEventListener('close',()=>{media.pause();media.removeAttribute('src');media.load();},{once:true});}}dialog.append(button('关闭',()=>dialog.close()));});results.append(open);}results.hidden=!output.length;}

  status.textContent=inputError||notice||(receipt&&(receipt.phase!=='complete'||receipt.error)?(phases[receipt.phase]||receipt.phase)+(receipt.error?' · '+generationErrorText(receipt.error):''):'')+(recoveryBlocked?' · '+(receipt.recovery.message||generationErrorText(receipt.recovery.reason)):'');status.hidden=!status.textContent;
 }
 async function runTask(){
  syncSource();
  if(node.mode||generation.submitting||changingType)return;
  notice='';
  const row=current(),receipt=generation.stateFor(row,state.fieldId);
  if(!row)return;
  const running=(batchMode()?state.table.records:[row]).filter(active).map(item=>generation.stateFor(item,state.fieldId));
  if(running.length){
   const states=state.table.records.flatMap(item=>{const report=generation.stateFor(item,state.fieldId);return report?[report,...(report.history||[])]:[];}).filter(report=>['waiting','running','pausing','interrupting','paused'].includes(report.phase));
   return generation.interrupt(states.sort((a,b)=>Number(b.state==='pending')-Number(a.state==='pending')));
  }
  if(inputError)return;
  if(batchMode()&&remainingTasks().length){binding?.finish();return generation.generate(state.fieldId,null,false,true);}
  if(receipt?.needsOriginalFence)return generation.fenceOriginal(state.fieldId,row.id);
  if(['needs_recovery','stopped'].includes(receipt?.phase)){
   if(receipt?.recovery?.available===false){notice=receipt.recovery.message||generationErrorText(receipt.recovery.reason);schedule();return;}
   return generation.generate(state.fieldId,row.id,true);
  }
  binding?.finish();return batchMode()?generation.generateBatch(state.fieldId):generation.generate(state.fieldId,row.id);
 }
 prompt.addEventListener('click',event=>{if(!event.target.closest('.dae-prompt-ref'))binding?.start(event);});
 cards.addEventListener('keydown',event=>{if(!['ArrowLeft','ArrowRight'].includes(event.key))return;event.preventDefault();const index=state.table.records.findIndex(r=>r.id===state.currentId),row=state.table.records[index+(event.key==='ArrowLeft'?-1:1)];if(row){selectTask(row.id);requestAnimationFrame(()=>cards.querySelector('[aria-selected=true]')?.focus());}});
 for(const event of ['pointerdown','pointerup','mousedown','mouseup','click','dblclick','keydown'])root.addEventListener(event,stopCanvasPropagation);
 root.addEventListener('wheel',event=>{if(!event.ctrlKey)event.stopPropagation();});
 for(const w of node.widgets||[]){w.hidden=true;w.options={...w.options,hidden:true,canvasOnly:true};w.computeSize=()=>[0,-4];w.computeLayoutSize=()=>({minHeight:0,maxHeight:0,minWidth:0});if(w.inputEl)w.inputEl.style.display='none';}
 const panel=node.addDOMWidget('daelab_libtv_panel','custom',root,{serialize:false,hideOnZoom:false,getValue:()=>'',setValue:()=>sync()});panel.serialize=false;panel.inputEl=root;panel.__daelabLibTVPanel=true;panel.computeSize=width=>[width,560];panel.computeLayoutSize=()=>({minHeight:560,maxHeight:560,minWidth:640});
 requestAnimationFrame(()=>{if(!disposed&&node.graph)node.setSize?.([Math.max(640,node.size[0]),node.computeSize()[1]]);});
 function sync(){
  if(disposed||!isDocumentReady())return;
  if(!fixedKind&&['视频生成','DAELAB · 视频生成'].includes(node.title))node.title='生成节点';
  const before=lastStored,previousError=inputError,previousSource=sourceKey;
  if(data.value&&data.value!==lastStored){try{const next=JSON.parse(data.value);generation.invalidate();nativeDocument?.invalidate();binding?.dispose();binding=null;delete prompt.dataset.inlineEditing;state=next;lastStored=data.value;promptStamp='';resultsStamp='';}catch(error){notify(error.message);return;}}
  syncSource();syncRowHighlight();if(lastMode!==node.mode){lastMode=node.mode;generation.close();materials.dataset.selected=String(!node.mode);materials.dispatchEvent(new Event('dae-cell-selection-change'));for(const video of root.querySelectorAll('video'))video.pause();}
  if(before!==lastStored||previousError!==inputError||previousSource!==sourceKey||root.dataset.mode!==String(node.mode)){root.dataset.mode=String(node.mode);schedule();}
 }
 window.addEventListener('dae-canvas-layout',syncRowHighlight);
 persist();generation.refresh();sync();
 return {root,status,run,batchMode,creativeButtons:[],creativeFields:[],tasks:generation.tasks,sync,close:()=>{side.hide();generation.close();materials.dataset.selected='false';materials.dispatchEvent(new Event('dae-cell-selection-change'));materials.dataset.selected=String(!node.mode);materials.dispatchEvent(new Event('dae-cell-selection-change'));},assets:()=>videoTaskAssets({...state,table:generation.projectedTable()}),
  hasActiveRows:ids=>state.table.records.some(row=>ids.includes(row.id)&&active(row)),
  deletionWarning:()=>generation.submitting||state.table.records.some(active)?'生成中，请勿删除':'',
  materialTargets:()=>[],
  acceptMaterials,
  acceptResult(message){if(message.daelab_video_task_result)return;notify('原生任务已完成；新任务请使用节点内运行按钮');},
  dispose(){disposed=true;nativeDocument?.dispose();window.removeEventListener('dae-canvas-layout',syncRowHighlight);clearRowHighlight();uploadController?.abort();if(frame!==null)cancelAnimationFrame(frame);binding?.dispose();promptUI.destroy();generation.destroy();side.destroy();for(const dialog of dialogs)dialog.close();clearMaterialPreviews();releaseThumbnails(root);thumbnails.disconnect();root.remove();}
 };
}
