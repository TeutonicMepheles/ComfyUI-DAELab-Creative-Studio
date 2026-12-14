import {taskRail} from './prompt_task_rail.js';
import {REWRITE_TASKS,REWRITE_TEMPLATES} from './rewrite_templates.js';
import {createTableButton as button,tableIcon} from '../../ui/table_controls.mjs';
import {optimizationProvider,DEFAULT_REQUIREMENTS} from './prompt_optimization_model.mjs';
import {optimizationSummary,unexpanded} from './prompt_optimization_summary.mjs';
import {modelSourceBadge,modelSourceKind} from '../models/source_badge.js';
import {getModelCatalog} from '../models/model_catalog.mjs';

const el=(tag,parent,text,cls)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;parent?.append(e);return e;};
export function composerStyle(){if(document.getElementById('prompt-opt-composer-style'))return;const link=el('link',document.head);link.id='prompt-opt-composer-style';link.rel='stylesheet';link.href=new URL('./prompt_optimization_composer.css',import.meta.url).href;}
const logo=(button,name)=>{button.style.setProperty('--model-logo',`url("${new URL(name==='openai'?'../../design/vendor/remixicon/openai-fill.svg':`../../design/vendor/model-icons/${name}.svg`,import.meta.url).href}")`);};
const icon=(label,name,action,primary=false)=>{const b=button(label,action,primary);tableIcon(b,name,label);b.classList.add('opt-icon');return b;};
export function optimizationCostSummary(state){
 const q=state.quote,amount=n=>Number.isFinite(n)?n.toLocaleString('zh-CN',{maximumFractionDigits:6}):'—';
 if(state.provider==='qwen')return '本地运行 · 不产生 API 费用';
 if(q?.status==='estimating')return '正在估算…';
 if(q?.status!=='ready')return state.provider==='comfy'?'使用 Comfy 账户积分':'';
 if(q.expiresAt<=Date.now())return '估算已失效，请重新估算';
 return state.provider==='deepseek'?`预计 $${amount(q.estimatedCredits)} · 预算上界 $${amount(q.budgetUpperCredits)}`:`预计 ${amount(q.estimatedCredits)} 积分 · 预算上界 ${amount(q.budgetUpperCredits)} 积分`;
}

export function createOptimizationSourceView({container,source,onLocate}){
 composerStyle();container.classList.add('prompt-opt-popover');container.replaceChildren();
 el('strong',container,source.synchronized===false?'只读列不可直接优化':'同步列不可直接优化');el('p',container,source.reason);
 if(source.synchronized===false)return {destroy(){container.replaceChildren();}};
 el('p',container,'请在上游原始列优化并应用结果，当前列会随之同步。','opt-muted');
 el('p',container,`上游来源：${source.title}${source.nodeId!=null?` · #${source.nodeId}`:''} → ${source.fieldName}`,'opt-source');
 const locate=button('定位上游列',onLocate);locate.disabled=!source.available;container.append(locate);
 return {destroy(){container.replaceChildren();}};
}

function previewText(state) {
 const labels={stale:'已过期',unchanged:'未改动',applied:'已应用',reverted:'已撤销'};
 return state.rows.filter(row=>row.status==='succeeded' && row.after &&
  (row.suggestionStatus==='valid' || Object.hasOwn(labels,row.suggestionStatus))).map(row=>{
   if(state.scope==='cell')return row.after;
   const status=unexpanded(row)?'未扩写':labels[row.suggestionStatus];
   return row.label+(status?' · '+status:'')+'\n'+row.after;
  }).join('\n\n');
}

// This is only a view. The existing controller owns snapshots, transport, leases,
// recovery and the single editor history transaction used to apply results.
export function createOptimizationComposer({controller,container,fieldName}){
 composerStyle();container.classList.add('prompt-opt-popover');container.replaceChildren();
 let alive=true,composing=false,acting=false,state=controller.getState(),estimateTimer,settleTimer,localError='',riskSignature='';
 const view=el('section',container,undefined,'opt-composer'),head=el('header',view,undefined,'opt-head');
 const tabs=el('div',head,undefined,'prompt-segments'),scope=el('span',head,'','opt-muted');
 tabs.setAttribute('role','group');tabs.setAttribute('aria-label','改写视图');
 const purposes=el('div',view,undefined,'prompt-segments opt-purposes');
 purposes.setAttribute('role','group');purposes.setAttribute('aria-label','提示词用途');
 const purposeButtons=[['video','视频提示词'],['image','图片提示词']].map(([value,name])=>{
  const control=button(name,()=>{
   if(state.batchId)editingBatch=state.batchId;
   if(control.getAttribute('aria-pressed')==='true'){render(state);return;}
   const strength=state.profile?.strength||'faithful';
   const template=REWRITE_TEMPLATES.find(t=>t.purpose===value&&t.strength===strength);
   changeRewrite({template:template.id});
  });
  control.dataset.purpose=value;purposes.append(control);return control;
 });
 const rail=el('div',view,undefined,'llm-io-task-rail');
 const original=el('textarea',view,undefined,'opt-original');original.readOnly=true;original.setAttribute('aria-label','当前任务原文');
 let selectedId='';
 const updateRail=taskRail(rail,button,id=>{selectedId=id;render(state);});
 if(state.scope==='column')container.classList.add('opt-column');

 const controls=el('div',view,undefined,'opt-rewrite');
 const template=el('select',controls),task=el('select',controls),time=el('label',controls,'时长（秒）','opt-time'),duration=el('input',time);
 for(const [control,name] of [[template,'改写模板'],[task,'生成任务'],[duration,'目标时长（秒）']])control.setAttribute('aria-label',name);
 duration.type='number';duration.min='0.01';duration.max='120';duration.step='any';duration.placeholder='必填';
 function options(control,key,entries){
  if(control.dataset.choices===key)return;
  control.dataset.choices=key;
  control.replaceChildren(...entries.map(({id,label})=>{const option=el('option',null,label);option.value=id;return option;}));
 }
 function changeRewrite(value){if(controller.setRewrite(value))scheduleEstimate();}
 template.onchange=()=>changeRewrite({...state.rewrite,template:template.value});
 task.onchange=()=>changeRewrite({template:state.profile.template,task:task.value});
 duration.oninput=()=>changeRewrite({template:state.profile.template,task:state.profile.task,duration:duration.valueAsNumber||0});
 const requirements=el('textarea',view,undefined,'opt-requirements');requirements.setAttribute('aria-label','改写要求');requirements.placeholder=DEFAULT_REQUIREMENTS;requirements.rows=4;
 const preview=el('textarea',view,undefined,'opt-requirements opt-preview');
 preview.setAttribute('aria-label','改写结果');preview.readOnly=true;preview.rows=4;
 const reviewDetails=el('div',view,'','opt-review-details');
 reviewDetails.setAttribute('aria-label','本行改写说明');
 let editingBatch=null;
 function changeView(edit){
  editingBatch=edit?state.batchId:null;
  render(state);
  (preview.hidden?requirements:preview).focus();
 }
 const editTab=button('改写要求',()=>changeView(true)),resultTab=button('改写结果',()=>changeView(false));
 tabs.append(editTab,resultTab);
 const progressArea=el('div',view,undefined,'opt-progress-area'),progressLabel=el('div',progressArea,undefined,'opt-progress-label');
 const progressText=el('span',progressLabel),progressDetail=el('span',progressLabel,undefined,'opt-muted');
 const progress=el('div',progressArea,undefined,'opt-progress');progress.setAttribute('role','progressbar');progress.setAttribute('aria-label','整列改写进度');progress.setAttribute('aria-valuemin','0');progress.setAttribute('aria-valuemax','100');const bar=el('div',progress);
 const summary=el('p',progressArea,'','opt-muted');summary.setAttribute('role','status');summary.setAttribute('aria-live','polite');
 const acknowledge=el('label',view,undefined,'opt-ack'),ack=el('input',acknowledge);ack.type='checkbox';const ackLabel=el('span',acknowledge);ack.addEventListener('change',()=>render(state));
 const message=el('p',view,'','opt-message');message.setAttribute('role','status');message.setAttribute('aria-live','polite');
 const footer=el('footer',view,undefined,'opt-footer'),modelControls=el('div',footer,undefined,'opt-model-controls'),modelArea=el('div',modelControls,undefined,'opt-model-area');
 const model=button('选择优化模型',()=>{menu.hidden=!menu.hidden;model.setAttribute('aria-expanded',String(!menu.hidden));if(!menu.hidden)menu.querySelector('[aria-selected="true"]')?.focus();});model.classList.add('opt-model');model.setAttribute('aria-haspopup','listbox');model.setAttribute('aria-expanded','false');
 model.setAttribute('aria-label','选择优化模型');model.title='选择优化模型';model.replaceChildren();el('span',model,undefined,'opt-logo');const modelName=el('span',model),sourceBadge=el('span',model,'','opt-model-source');modelArea.append(model);
 const menu=el('div',modelArea,undefined,'opt-model-menu');menu.hidden=true;menu.setAttribute('role','listbox');menu.setAttribute('aria-label','优化模型');el('span',menu,'模型','opt-muted');
 const modelCatalog=getModelCatalog();let modelButtons=[],modelMenuSignature='';
 function optimizationModels(){return modelCatalog.snapshot({family:'optimization'}).filter(model=>!['qwen-image-2.1-pe','qwen3.8-27b-w4a8'].includes(model.id)).map(item=>({...item,logo:item.provider==='comfy'?'openai':item.provider}));}
 function rebuildModelMenu(){
  const discovered=optimizationModels(),signature=JSON.stringify(discovered.map(item=>[item.id,item.label,item.provider]));
  if(signature===modelMenuSignature)return;
  modelMenuSignature=signature;modelButtons=[];
  for(const element of [...menu.children])if(element!==menu.firstElementChild)element.remove();
  for(const item of discovered){const b=button(item.label,()=>{if(controller.setModel(item.id)){menu.hidden=true;model.setAttribute('aria-expanded','false');model.focus();scheduleEstimate();}});b.replaceChildren();b.classList.add('opt-model-option');b.setAttribute('role','option');logo(b,item.logo);el('span',b,undefined,'opt-logo');el('span',b,item.label);el('span',b,'✓','opt-model-check');menu.append(b);modelButtons.push({b,item});}
 }
 menu.addEventListener('keydown',e=>{if(['ArrowDown','ArrowUp'].includes(e.key)){e.preventDefault();const buttons=modelButtons.filter(v=>!v.b.disabled).map(v=>v.b),index=buttons.indexOf(document.activeElement);if(buttons.length)buttons[(index+(e.key==='ArrowDown'?1:buttons.length-1))%buttons.length].focus();}});
 function closeNested(){if(!menu.hidden){menu.hidden=true;model.setAttribute('aria-expanded','false');model.focus();return true;}return false;}
 const outside=e=>{if(!menu.contains(e.target)&&!model.contains(e.target)){menu.hidden=true;model.setAttribute('aria-expanded','false');}};view.addEventListener('pointerdown',outside);
 const actions=el('div',footer,undefined,'opt-actions');
 async function run(action){if(acting||composing)return;acting=true;localError='';render(state);try{await action();}catch(error){localError=error.message||String(error);}finally{acting=false;clearTimeout(settleTimer);settleTimer=setTimeout(()=>alive&&render(controller.getState()),0);}}
 const start=icon('开始改写','sparkling-line',()=>run(async()=>{clearTimeout(estimateTimer);if(state.permissions.canContinue){await controller.continue();return;}if(!state.permissions.canSubmit)await controller.estimate();if(controller.getState().permissions.canSubmit)await controller.submit({acknowledgeUnknown:ack.checked});}),true);
 start.classList.add('opt-start');
 const startLabel=el('span',start,'优化');
 const stop=button('停止剩余行',()=>run(()=>controller.stop()),true);stop.replaceChildren();stop.title='停止剩余行';stop.setAttribute('aria-label','停止剩余行');stop.classList.add('opt-icon','opt-stop');el('span',stop);
 const regenerate=icon('重新生成','restart-line',()=>run(async()=>{clearTimeout(estimateTimer);await controller.retry({acknowledgeUnknown:ack.checked});if(controller.getState().permissions.canSubmit)await controller.submit({acknowledgeUnknown:ack.checked});}));
 const apply=button('应用结果',()=>run(()=>controller.applyAll()),true);tableIcon(apply,'check-line','应用结果');const applyLabel=el('span',apply,'应用结果');apply.classList.add('opt-apply');
 actions.append(start,stop,regenerate,apply);
 const fence=button('封存原批次',()=>run(()=>controller.fenceOriginalBatch()));fence.classList.add('opt-recover');view.insertBefore(fence,footer);
 const recover=icon('查询原任务','arrow-go-back-line',()=>run(()=>controller.recover()));actions.insertBefore(recover,start);
 function scheduleEstimate(){clearTimeout(estimateTimer);estimateTimer=setTimeout(()=>{if(alive&&!composing&&controller.getState().permissions.canEstimate)void controller.estimate();},400);}
 requirements.addEventListener('compositionstart',()=>{composing=true;clearTimeout(estimateTimer);render(state);});
 requirements.addEventListener('compositionend',()=>{composing=false;controller.setRequirements(requirements.value);scheduleEstimate();});
 requirements.addEventListener('input',()=>{if(!composing){controller.setRequirements(requirements.value);scheduleEstimate();}});
 function render(next){
  if(!alive)return;state=next;rebuildModelMenu();const s=optimizationSummary(state),p=state.permissions||{},hasBatch=Boolean(state.batchId),waiting=s.pending>0&&!state.paused&&!state.stopped,locked=p.canChangeProvider===false;
  const legacy=!modelButtons.some(m=>m.item.id===state.model),selected=modelButtons.find(m=>m.item.id===state.model)?.item;
  const tasks=controller.columnTasks?.()||[];
  const current=tasks.find(task=>task.id===selectedId)||tasks[0];
  selectedId=current?.id||'';
  rail.hidden=!current;
  const status={failed:'失败',unknown:'结果未知',skipped:'已跳过',stopped:'已停止',unchanged:'未改动',applied:'已应用',valid:'待应用',stale:'已过期',reverted:'已撤销',invalid:'无效'};
  const label=row=>unexpanded(row)?'未扩写':status[row?.suggestionStatus]||status[row?.status];
  if(current)updateRail(tasks.map(t=>({...t,name:t.name+(label(t.result)?' · '+label(t.result):'')})),selectedId);
  const row=current?current.result:state.rows?.[0];
  const result=hasBatch&&!waiting&&!s.inflight?(current?
   (row&&previewText({...state,rows:[row]}))||[label(row)||'未生成',row?.reason||state.range?.skipped?.find(r=>r.recordId===selectedId)?.reason].filter(Boolean).join(' · ')
   :previewText(state)||[label(row),row?.reason].filter(Boolean).join(' · ')):'';
  if(preview.value!==result){preview.value=result;preview.scrollTop=0;}
  preview.hidden=!result||editingBatch===state.batchId;
  const review=preview.hidden||row?.suggestionStatus==='invalid'?null:row?.review;
  const details=[
   ...(Array.isArray(review?.added_details)?review.added_details.map(text=>'新增 · '+text):[]),
   ...(Array.isArray(review?.warnings)?review.warnings.map(text=>'注意 · '+text):[])
  ].join('\n');
  if(reviewDetails.textContent!==details){reviewDetails.textContent=details;reviewDetails.scrollTop=0;}
  reviewDetails.hidden=!details;
  editTab.setAttribute('aria-pressed',String(preview.hidden));
  resultTab.setAttribute('aria-pressed',String(!preview.hidden));
  resultTab.disabled=!result;
  original.hidden=!current||!preview.hidden;
  if(current&&original.value!==current.text){original.value=current.text;original.scrollTop=0;}
  requirements.hidden=!preview.hidden;
  purposes.hidden=!controller.setRewrite;
  const profile=state.profile||{},kind=profile.purpose;
  controls.hidden=!preview.hidden||!controller.setRewrite||!kind;
  for(const control of [...purposeButtons,template,task,duration])control.disabled=locked;
  for(const control of purposeButtons)control.setAttribute('aria-pressed',String(control.dataset.purpose===kind));
  template.hidden=task.hidden=!kind;
  time.hidden=duration.hidden=!['frames2video','lastImage2video'].includes(profile.task);
  if(document.activeElement!==duration)duration.value=profile.duration||'';
  if(kind){
   options(template,kind,REWRITE_TEMPLATES.filter(t=>t.purpose===kind));
   options(task,kind,REWRITE_TASKS.filter(t=>t.purpose===kind));
   template.value=profile.template;task.value=profile.task;
  }
  requirements.placeholder=kind?'补充要求（可选）':DEFAULT_REQUIREMENTS;
  scope.textContent=`${fieldName} · ${s.total} ${state.scope==='cell'?'格':'行'}`;
  if(!composing&&document.activeElement!==requirements)requirements.value=state.requirements||'';
  requirements.disabled=locked&&!composing;model.disabled=locked;modelName.textContent=selected?.label.replace(/（(?:本地|Comfy)）$/,'')||'未识别模型';
  sourceBadge.hidden=!selected;
  sourceBadge.dataset.source=modelSourceKind(selected);
  sourceBadge.textContent=selected?.provider==='comfy'?'Comfy':modelSourceBadge(selected);
  model.title=selected?`选择优化模型：${selected.label}`:'当前模型不在宿主目录中';logo(model,selected?.logo||'qwen');
  for(const {b,item} of modelButtons){b.setAttribute('aria-selected',String(state.model===item.id));b.disabled=locked||item.status==='unavailable';b.dataset.modelStatus=item.status;b.setAttribute('aria-label',item.status==='checking'?`正在检测此模型：${item.label}`:item.status==='unavailable'?`不可用：${item.label}`:item.label);}
  const applicationDetail=[[s.applied,'已应用'],[s.reverted,'已撤销']].filter(([n])=>n).map(([n,label])=>`${label} ${n} 行`).join(' · ');
  progressArea.hidden=!hasBatch;progressText.textContent=`${s.completed} / ${s.total} 行已完成`;progressDetail.textContent=waiting?`${s.percent}%`:applicationDetail||'尚未应用';bar.style.width=s.percent+'%';progress.setAttribute('aria-valuenow',String(s.percent));progress.setAttribute('aria-valuetext',`${s.completed} 行完成，${s.failed} 行失败，${s.skipped} 行跳过`);
  summary.textContent=[[s.failed,'失败'],[s.skipped,'跳过'],[s.stale,'过期'],[s.unknown,'结果未知'],[s.stopped,'停止'],[s.unexpanded,'未扩写'],[s.unchanged-s.unexpanded,'未改动']].filter(([n])=>n).map(([n,label])=>`${label} ${n} 行`).join(' · ')||(waiting?'完成后可统一应用结果。':s.valid?`待应用 ${s.valid} 行`:'');summary.hidden=!summary.textContent;
  const riskKey=JSON.stringify((state.unknownRequests||[]).map(r=>r.requestId).sort());if(riskKey!==riskSignature){riskSignature=riskKey;ack.checked=false;}
  const unknown=state.unknownRequests?.length>0;acknowledge.hidden=!unknown;ackLabel.textContent=(state.unknownRequests||[]).some(r=>optimizationProvider(r.model)!=='qwen')?'我了解历史请求结果未知，重新生成可能重复计费':'我了解历史本地请求结果未知，将显式重新生成';
  const reason=localError||state.error||state.inactiveReason||state.quote?.reason;
  message.textContent=reason||(s.reverted?'本次应用已撤销，可使用重做恢复结果。':(!hasBatch||state.draftActive)&&state.provider!=='deepseek'?optimizationCostSummary(state):'');message.hidden=!message.textContent;message.dataset.error=String(Boolean(reason));
  stop.hidden=!p.canStop;stop.disabled=acting||state.busy;start.hidden=Boolean(p.canStop)||hasBatch&&!p.canContinue;regenerate.hidden=!hasBatch||Boolean(p.canStop)||Boolean(p.canContinue);apply.hidden=!hasBatch||waiting||s.inflight>0||Boolean(result&&preview.hidden);
  start.title=p.canContinue?(state.continuationReady?'继续剩余行':'核对继续任务'):'开始改写';start.setAttribute('aria-label',start.title);startLabel.textContent=p.canContinue?'继续':current?'优化整列':'优化';
  start.disabled=acting||state.busy||composing||Boolean(state.inactiveReason)||legacy||unknown&&!ack.checked||(!p.canSubmit&&!p.canEstimate&&!p.canContinue);
  regenerate.disabled=acting||state.busy||composing||locked||legacy||unknown&&!ack.checked;apply.disabled=preview.hidden||acting||state.busy||s.inflight>0||s.pending>0&&!state.paused||!p.canApplyAll;applyLabel.textContent=s.valid?`应用 ${s.valid} 行`:applicationDetail||'应用结果';
  fence.hidden=!p.canFence;fence.disabled=acting||state.busy||composing;
  recover.hidden=!hasBatch||!(s.unknown||state.paused&&(s.inflight||state.error));recover.disabled=acting||state.busy;
  view.setAttribute('aria-busy',String(acting||state.busy||waiting));
 }
 const unsubscribe=controller.subscribe(render);
 return {root:view,closeNested,destroy(){alive=false;clearTimeout(estimateTimer);clearTimeout(settleTimer);view.removeEventListener('pointerdown',outside);unsubscribe();view.remove();}};
}
