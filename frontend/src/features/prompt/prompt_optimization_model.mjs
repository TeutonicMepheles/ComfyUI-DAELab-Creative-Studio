import {tableRewriteInput} from './table_rewrite.js';
import {effectivePrompt,columnValue,validateColumnPrompt,isColumnPrompt} from './table_prompt_template.mjs';
import {validatePrompt,resolvePromptAsset} from './table_prompt_model.mjs';
import {generationFrames,rowGenerationConfig} from '../generation/table_generation_model.mjs';
import {copiesReferenceContext,CONTEXT_COPY_REASON} from './prompt_optimization_context_copy.mjs';
import {isTextColumn} from './table_prompt_source.mjs';
import {OPTIMIZATION_MODEL_DEFINITIONS} from '../models/model_catalog.mjs';

export const CONTRACT_VERSION=1;
export const INSTRUCTION_VERSION='daelab.prompt-opt.v5';
export const INSTRUCTION_DIGEST='884d16375c0a13a42a245700df64b1c15d48c5b69dc621fabf4d0d77de4d1ecb';
export const INPUT_VERSION='daelab.prompt-opt.input.v1';
export const DEFAULT_REQUIREMENTS='提升清晰度和可执行性，消除重复与含混表达，保持原意，不主动扩写。';
export const NAMESPACE='daelabPromptOptimizationV1';
// Provider remains derivable from the frozen model, including old snapshots.
export const QWEN_MODEL=OPTIMIZATION_MODEL_DEFINITIONS.find(model=>model.provider==='qwen').id;
export const COMFY_GPT_MODEL=OPTIMIZATION_MODEL_DEFINITIONS.find(model=>model.provider==='comfy').id;
export const OPTIMIZATION_MODELS=OPTIMIZATION_MODEL_DEFINITIONS.map(model=>({id:model.id,label:model.label,logo:model.provider==='comfy'?'openai':model.provider}));
export const optimizationProvider=model=>model===QWEN_MODEL?'qwen':String(model||'').startsWith('deepseek-')?'deepseek':'comfy';
// Workflow properties can be Vue proxies. These snapshots are JSON data;
// clone through the same serialization boundary used by workflow save/load.
const copy=v=>JSON.parse(JSON.stringify(v));
const uuid=()=>crypto.randomUUID();
const workflowIdentities=new Map();
const ownedIdentityNode=node=>['DAELAB.Table','DAELAB.ScriptParser','DAELAB.StoryboardImport'].includes(node?.type);
export function canonical(value){
 if(Array.isArray(value))return '['+value.map(v=>canonical(v??null)).join(',')+']';
 if(value&&typeof value==='object')return '{'+Object.keys(value).filter(k=>value[k]!==undefined).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
 return JSON.stringify(value);
}
export async function digest(value){const bytes=new TextEncoder().encode(typeof value==='string'?value:canonical(value));return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(n=>n.toString(16).padStart(2,'0')).join('');}
export function ensureIdentity(graph,node,{duplicate=false}={}){
 graph.extra||={};const remembered=workflowIdentities.get(graph.id);
 graph.extra[NAMESPACE]||=remembered?copy(remembered.document):{version:1,documentId:uuid(),nativeWorkflowId:graph.id};node.properties||={};
 if(!duplicate&&!node.properties[NAMESPACE]&&remembered?.tables.has(node.id))node.properties[NAMESPACE]=copy(remembered.tables.get(node.id));
 if(duplicate||!node.properties[NAMESPACE])node.properties[NAMESPACE]={version:1,tableId:uuid(),revisions:{},batches:[]};
 if(graph.id){const record=remembered||{document:copy(graph.extra[NAMESPACE]),tables:new Map()};record.tables.set(node.id,copy(node.properties[NAMESPACE]));workflowIdentities.set(graph.id,record);}
 return {documentId:graph.extra[NAMESPACE].documentId,tableId:node.properties[NAMESPACE].tableId};
}
export function forkDocumentIdentity(graph,nodes=[]){graph.extra||={};graph.extra[NAMESPACE]={version:1,documentId:uuid()};for(const node of nodes)if(node.properties?.[NAMESPACE])node.properties[NAMESPACE]={version:1,tableId:uuid(),revisions:{},batches:[]};}
// Native 1.52.7 Save As / Duplicate generates graphData.id before this public hook.
// An unchanged serialized file retains that ID; names and file paths never decide ownership.
export function prepareWorkflowIdentity(data){
 data.extra||={};const remembered=workflowIdentities.get(data.id);
 if(!data.extra[NAMESPACE]&&remembered){data.extra[NAMESPACE]=copy(remembered.document);for(const node of data.nodes||[])if(ownedIdentityNode(node)&&!node.properties?.[NAMESPACE]&&remembered.tables.has(node.id)){node.properties||={};node.properties[NAMESPACE]=copy(remembered.tables.get(node.id));}}
 const old=data.extra[NAMESPACE];
 if(old?.nativeWorkflowId&&data.id&&old.nativeWorkflowId!==data.id){
  data.extra[NAMESPACE]={version:1,documentId:uuid(),nativeWorkflowId:data.id};
  for(const node of data.nodes||[])if(ownedIdentityNode(node)&&node.properties?.[NAMESPACE])node.properties[NAMESPACE]={version:1,tableId:uuid(),revisions:{},batches:[]};
 }else if(old&&data.id)old.nativeWorkflowId=data.id;
}
const editable=(table,f)=>f&&!f.readonly&&isTextColumn(table,f);
const safeLabel=text=>String(text||'引用').replace(/(?:https?:\/\/|file:\/\/|[A-Z]:[\\/])\S+/gi,'[位置已隐藏]');

// Only the fixed primitive-string stamp fragment is shared within one observe
// call. Every target still runs the inspector, and every later pass starts empty.
const observationContentKeys=new Set(['field','hasOverride','overridePresent','original','template','dependencies','configs','purpose']);
const observationFieldKeys=new Set(['id','type','presentation','readonly']);
const emptyObservationArray=value=>Array.isArray(value)&&Object.getPrototypeOf(value)===Array.prototype&&Reflect.ownKeys(value).length===1&&value.length===0;
function observationStamp(content,field,pass){
 if(!pass)return canonical(content);
 let entry=pass.get(field);
 if(!entry){
  let safe=false;
  try{const prototype=Object.getPrototypeOf(field);safe=(prototype===Object.prototype||prototype===null)&&!('toJSON' in field)&&Object.values(Object.getOwnPropertyDescriptors(field)).every(d=>'value' in d);}catch{}
  entry={safe,signature:null,prefix:null};pass.set(field,entry);
 }
 const f=content.field,keys=Object.keys(content),fieldKeys=Object.keys(f);
 if(!entry.safe||keys.length!==8||!keys.every(key=>observationContentKeys.has(key))||
    typeof content.original!=='string'||content.template!==null||content.purpose!=='general'||
    typeof content.hasOverride!=='boolean'||typeof content.overridePresent!=='boolean'||
    !emptyObservationArray(content.dependencies)||!emptyObservationArray(content.configs)||
    fieldKeys.length!==4||!fieldKeys.every(key=>observationFieldKeys.has(key))||typeof f.id!=='string'||typeof f.type!=='string'||
    !(f.presentation===undefined||typeof f.presentation==='string')||typeof f.readonly!=='boolean')return canonical(content);
 const previous=entry.signature;
 if(!previous||previous.id!==f.id||previous.type!==f.type||previous.presentation!==f.presentation||previous.readonly!==f.readonly){
  entry.signature={...f};entry.prefix='{"configs":[],"dependencies":[],"field":'+canonical(f)+',"hasOverride":';
 }
 return entry.prefix+content.hasOverride+',"original":'+JSON.stringify(content.original)+',"overridePresent":'+content.overridePresent+',"purpose":"general","template":null}';
}

/** Read only. Keep editable text separate from protected structural anchors. */
export function inspectTarget(table,recordId,fieldId,known={}){
 const field=known.field||table.fields.find(f=>f.id===fieldId),row=known.row||table.records.find(r=>r.id===recordId);
 if(!editable(table,field)||!row)throw new Error(field?.readonly?'此列由上游同步，请在上游原始列优化':'目标行或可编辑文本列已删除');
 return inspectEditableTarget(table,fieldId,row,field);
}
// Only callers that just checked this table's field eligibility enter here.
// Content/reference validation and stamps still run for every target.
function inspectEditableTarget(table,fieldId,row,field,pass){
 const original=effectivePrompt(table,row,fieldId);
 if(original==null||original==='')throw new Error('提示词为空');
 if(typeof original==='string'){if(!original.trim())throw new Error('提示词为空');}
 else if(isColumnPrompt(original))validateColumnPrompt(original);else validatePrompt(original);
 const segments=typeof original==='string'?[{type:'text',text:original}]:original.segments;
 const dependencies=[],anchors=[];
 for(const s of segments){
  if(s.type==='text')continue;
  let context;
  if(s.type==='column'){
   const value=columnValue(table,row,s.fieldId,s.assetIndex,s.assetId);
   dependencies.push({segment:s,field:{id:value.field.id,type:value.field.type,name:value.field.name},value:value.asset||value.text});
   context=value.asset?{kind:'asset',label:safeLabel(value.asset.name||value.field.name)}:{kind:'text',label:safeLabel(value.field.name),text:value.text};
  }else if(s.type==='ref'){
   const ref=original.references.find(r=>r.refId===s.refId),asset=resolvePromptAsset(table,row,ref);
   if(!ref?.included||!asset)throw new Error('引用素材已删除或已排除');
   dependencies.push({ref,asset});context={kind:'asset',label:safeLabel(asset.name)};
  }else if(s.type==='frame'){
   const generation=table.fields.find(f=>f.id===s.generationFieldId);
   if(!generation?.generation)throw new Error('首尾帧生成配置已删除');
   const config=rowGenerationConfig(row,generation.id,generation.generation),frame=generationFrames(table,row,generation.id,config).find(f=>f.role===s.role);
   if(!frame?.asset||frame.error)throw new Error((s.role==='first'?'首帧':'尾帧')+'引用不完整');
   dependencies.push({segment:s,generation:config,asset:frame.asset,frames:row.meta?.generationFrames?.[s.generationFieldId]??null,tags:row.meta?.generationFrameTags?.[s.generationFieldId]??null});
   context={kind:'frame',label:s.role==='first'?'首帧':'尾帧',role:s.role};
  }else throw new Error('不支持的提示词结构');
  anchors.push({segment:copy(s),context});
 }
 const configs=table.fields.filter(f=>f.generation?.promptFieldId===fieldId).map(f=>({id:f.id,config:row.meta?.generationSettings?.[fieldId]?.[f.id]||f.generation}));
 const kinds=new Set(configs.map(f=>f.config.kind));const purpose=kinds.size===1&&['image','video'].includes([...kinds][0])?[...kinds][0]:'general';
 const content={field:{id:field.id,type:field.type,presentation:field.presentation,readonly:!!field.readonly},hasOverride:!!row.values[fieldId],overridePresent:Object.hasOwn(row.values,fieldId),original,template:field.promptTemplate??null,dependencies,configs,purpose};
 // Primitive text is immutable and its text segment array was created above
 // for this call. Structured prompts still need both independent snapshots.
 const plainText=typeof original==='string';
 return {original:plainText?original:copy(original),segments:plainText?segments:copy(segments),anchors,content,stamp:observationStamp(content,field,pass),purpose};
}

/** Registry lives outside table and native history. Saved counters are only lower bounds. */
export class OptimizationRevisions{
 constructor(saved={}){this.entries=new Map(Object.entries(saved).map(([k,v])=>[k,{...v}]));}
 key(recordId,fieldId){return JSON.stringify([recordId,fieldId]);}
 read(r,f){return this.entries.get(this.key(r,f));}
 observeTarget(table,r,f,known={}){
  const key=this.key(r,f),old=this.entries.get(key);
  const row=known.row||table.records.find(row=>row.id===r),field=known.field||table.fields.find(field=>field.id===f);
  if(!row||!editable(table,field)){if(old&&old.stamp!=='deleted')this.entries.set(key,{...old,stamp:'deleted',revision:old.revision+1});return this.read(r,f);}
  return this.#observeEditableTarget(table,r,f,row,field);
 }
 #observeEditableTarget(table,r,f,row,field,pass){
  const key=this.key(r,f),old=this.entries.get(key);let stamp;
  try{stamp=inspectEditableTarget(table,f,row,field,pass).stamp;}catch(e){stamp='invalid:'+e.message;}
  if(!old||old.stamp!==stamp)this.entries.set(key,{stamp,revision:(old?.revision||0)+1,requestSeq:old?.requestSeq||0});
  return this.entries.get(key);
 }
 observe(table){
  // Eligibility depends on all rows for content columns. Reuse only within this
  // synchronous pass; the next observation rechecks the current table in full.
  const live=new Set(),fields=table.fields.filter(f=>editable(table,f)),pass=new Map();for(const row of table.records)for(const field of fields){
   live.add(this.key(row.id,field.id));this.#observeEditableTarget(table,row.id,field.id,row,field,pass);
  }
  for(const [key,old] of this.entries)if(!live.has(key)&&old.stamp!=='deleted')this.entries.set(key,{...old,stamp:'deleted',revision:old.revision+1});
 }
 current(table,r,f){return this.observeTarget(table,r,f);}
 begin(table,r,f){const item=this.current(table,r,f);if(!item)throw new Error('目标不存在');item.requestSeq++;return {...item};}
 merge(saved){for(const [key,value] of Object.entries(saved||{})){const old=this.entries.get(key);if(!old)this.entries.set(key,{...value});else{if((value.revision||0)>old.revision)old.stamp=value.stamp;old.revision=Math.max(old.revision,value.revision||0);old.requestSeq=Math.max(old.requestSeq,value.requestSeq||0);}}}
 serialize(){return Object.fromEntries([...this.entries].map(([k,v])=>[k,{...v}]));}
}

export async function freezeSnapshot(table,target,revisions,{model=COMFY_GPT_MODEL,requirements='',rewrite,restoredPurpose,restoredRewrite,maxOutputTokens,begin=false,nonce=uuid().replaceAll('-','')}={}){
 const local=inspectTarget(table,target.recordId,target.fieldId),revision=(begin?revisions.begin(table,target.recordId,target.fieldId):revisions.current(table,target.recordId,target.fieldId));
 if(canonical(local.content).includes(`DAE_REF_${nonce}_`))throw new Error('保护标记与输入冲突');
 let n=0;const protected_tokens=[],reference_context=[],mapping=[];
 const prompt_text=local.segments.map(s=>{if(s.type==='text')return s.text;const token=`⟦DAE_REF_${nonce}_${String(++n).padStart(4,'0')}⟧`,anchor=local.anchors[n-1];protected_tokens.push(token);reference_context.push({token,...anchor.context});mapping.push({token,segment:anchor.segment});return token;}).join('');
 const profile=rewrite&&tableRewriteInput(local.content.configs.map(c=>c.config),rewrite,requirements);
 const purpose=restoredPurpose??profile?.purpose??local.purpose;
 const options=restoredRewrite??profile?.rewrite;
 const req=profile?.requirements??(options?requirements:requirements.trim()||DEFAULT_REQUIREMENTS);
 maxOutputTokens??=options&&model===COMFY_GPT_MODEL?2048:1024;
 const input={purpose,optimization_requirements:req,prompt_text,protected_tokens,reference_context};
 const base={contractVersion:1,target:copy(target),revision:revision.revision,requestSeq:revision.requestSeq,model,requirements:req,purpose,...(options?{rewrite:copy(options)}:{}),instructionVersion:INSTRUCTION_VERSION,instructionDigest:INSTRUCTION_DIGEST,inputVersion:INPUT_VERSION,maxOutputTokens,input,inputText:JSON.stringify(input)};
 const snapshotDigest=await digest({content:local.content,...base});
 return {wire:{...base,snapshotDigest},local:{...local,mapping,display:displaySuggestion({wire:{input},local:{mapping}},prompt_text)}};
}

export function displaySuggestion(frozen,text){
 let display=text;for(let i=0;i<frozen.wire.input.protected_tokens.length;i++){const token=frozen.wire.input.protected_tokens[i],context=frozen.wire.input.reference_context[i];display=display.split(token).join('@'+context.label);}
 return display;
}
export function restoreSuggestion(frozen,text,{status='completed'}={}){
 if(status!=='completed')throw new Error('模型输出未完整完成');
 if(typeof text!=='string'||!text.trim()||text.length>100000)throw new Error('结果为空或过长');
 if(/^\s*```/.test(text)||/^\s*[{[]/.test(text)||/@(?:image|video|audio)_\d+\b|\{\{\s*Node\b/i.test(text))throw new Error('结果格式或保留语法无效');
 const {wire,local}=frozen;const expected=wire.input.protected_tokens;
 const actual=text.match(/⟦DAE_REF_[^⟦⟧]*⟧/g)||[];
 if(canonical(actual)!==canonical(expected))throw new Error('保护标记数量、内容或次序被改变');
 let remainder=text;for(const token of expected)remainder=remainder.replace(token,'');
 if(/DAE_REF_|⟦|⟧/.test(remainder))throw new Error('结果包含伪造或残缺保护标记');
 if(text===wire.input.prompt_text)return {status:'unchanged',document:copy(local.original),text};
 if(copiesReferenceContext(wire.input,text))throw new Error(CONTEXT_COPY_REASON);
 if(typeof local.original==='string')return {status:'valid',document:text,text};
 const segments=[];let pos=0;for(const {token,segment} of local.mapping){const index=text.indexOf(token,pos);if(index>pos)segments.push({type:'text',text:text.slice(pos,index)});segments.push(copy(segment));pos=index+token.length;}if(pos<text.length)segments.push({type:'text',text:text.slice(pos)});
 const document={...copy(local.original),segments};
 if(isColumnPrompt(document))validateColumnPrompt(document);else validatePrompt(document);
 // Metadata, inclusion, reference identity and frame anchors are never model-owned.
 const before=local.segments.filter(s=>s.type!=='text'),after=document.segments.filter(s=>s.type!=='text');
 if(canonical(before)!==canonical(after))throw new Error('引用结构发生变化');
 return {status:canonical(document)===canonical(local.original)?'unchanged':'valid',document,text};
}
export function matchesSnapshot(table,identity,revisions,frozen,{observed=false}={}){
 const s=frozen.wire;if(s.target.documentId!==identity.documentId||s.target.tableId!==identity.tableId)return false;
 try{const now=observed?revisions.read(s.target.recordId,s.target.fieldId):revisions.current(table,s.target.recordId,s.target.fieldId);return now.revision===s.revision&&now.requestSeq===s.requestSeq&&now.stamp===frozen.local.stamp;}catch{return false;}
}
// An application receipt is historical evidence, not the current cell state.
// Re-encode current anchors with the frozen tokens for display only. This must
// never relax matchesSnapshot or make an old suggestion applicable again.
export function appliedSuggestionStatus(table,item){
 const snapshot=item.frozen?.wire||item.snapshot;
 try{
  const current=inspectTarget(table,snapshot.target.recordId,snapshot.target.fieldId);
  const tokens=snapshot.input.protected_tokens,contexts=snapshot.input.reference_context.map(({token,...context})=>context);
  if(tokens.length!==current.anchors.length||canonical(contexts)!==canonical(current.anchors.map(a=>a.context)))return 'stale';
  if(item.frozen&&canonical(item.frozen.local.anchors.map(a=>a.segment))!==canonical(current.anchors.map(a=>a.segment)))return 'stale';
  let index=0;const text=current.segments.map(s=>s.type==='text'?s.text:tokens[index++]).join('');
  if(text===item.suggestion?.text)return 'applied';
  return text===snapshot.input.prompt_text?'reverted':'stale';
 }catch{return 'stale';}
}
export function applySuggestions({table,identity,revisions,items,change}){
 const candidates=[],conflicts=[];for(const item of items){
  if(item.applied||item.suggestion?.status!=='valid'||!matchesSnapshot(table,identity,revisions,item.frozen)){conflicts.push({requestId:item.requestId,reason:'建议已应用、无改动或目标已变化'});continue;}
  const checked=restoreSuggestion(item.frozen,item.suggestion.text);if(checked.status==='valid')candidates.push({...item,document:checked.document});
 }
 if(!candidates.length)return {applied:[],conflicts};
 const applied=[];change(next=>{for(const item of candidates){if(!matchesSnapshot(next,identity,revisions,item.frozen)){conflicts.push({requestId:item.requestId,reason:'应用前目标已变化'});continue;}const s=item.frozen.wire.target;next.records.find(r=>r.id===s.recordId).values[s.fieldId]=copy(item.document);applied.push(item.requestId);}});
 return {applied,conflicts};
}
