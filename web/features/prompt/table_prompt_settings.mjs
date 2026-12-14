import {updateModelNote} from '../models/model_notes.js';
import {abovePopoverLayout} from './settings_popover_layout.js';
import {getModelCatalog} from '../models/model_catalog.mjs';
import {modelSourceBadge,modelSourceKind} from '../models/source_badge.js';
import {LOCAL_IMAGE_MODEL,LOCAL_VIDEO_MODEL,MAX_GENERATION_ATTEMPTS,generationAttempts,isLocalImageModel,isLocalVideoModel,isComfyGenerationModel,isLocalGenerationModel,textOnlyVideoInput} from '../generation/table_generation_model.mjs';
import {localVideoResolutionPresets} from '../generation/local_video_sizes.js';
import {localImageSizePresets} from '../generation/local_image_sizes.js';
import {createTableButton} from '../../ui/table_controls.mjs';
import {stopCanvasPropagation} from '../../ui/list_editor_controls.mjs';
import {generationModelIconURL,generationModelLabel} from '../generation/generation_model_icons.mjs';

// Shared setting entries for table cells and standalone generation nodes.
export const PROMPT_SETTINGS_TEMPLATE=Object.freeze([
 {key:'kind',label:'生成类型',icon:'video-line'},
 {key:'model',label:'选择模型',icon:'box-3-line'},
 {key:'mode',label:'生成方式',icon:'film-line'},
 {key:'attempts',label:'抽卡次数',icon:'file-copy-line'},
 {key:'size',label:'比例／分辨率',icon:'aspect-ratio-line',settings:['ratio','resolution','width','height']},
 {key:'duration',label:'时间',icon:'time-line',settings:['duration']},
]);
export const generationModeLabels={omni2video:'全能参考',text2video:'文生视频',singleImage2video:'首帧',frames2video:'首尾帧',image2video:'全能参考',mixed2video:'全能参考',text2image:'文生图',image2image:'参考图',audio2video:'音频参考'};
function sizeLabel(settings,config){
 if(settings.ratio==='auto'||settings.size==='auto'||settings.ratio==='adaptive')return '自动比例';
 const explicit=config.kind==='image'&&isComfyGenerationModel(config.model)?String(settings.size||'').match(/^(\d+)[x×](\d+)$/i):null;
 const width=Number(settings.size==='Custom'?settings.custom_width:explicit?.[1]??settings.width),height=Number(settings.size==='Custom'?settings.custom_height:explicit?.[2]??settings.height);
 const videoSchema=getModelCatalog().get(config.model)?.capability?.schema;
 const knownVideoRatio=isLocalVideoModel(config.model)&&localVideoRatio(settings,videoSchema||defaultLocalVideoSizeSchema)?.ratio;
 let ratio=settings.ratio||knownVideoRatio;
 if(!ratio&&width>0&&height>0&&Number.isInteger(width)&&Number.isInteger(height)){let a=width,b=height;while(b){[a,b]=[b,a%b];}ratio=`${width/a}:${height/a}`;}
 return ratio||'比例';
}
export function generationParametersSummary(config,showAttempts=true){
 const settings=config.settings||{},sound=settings.enableSound,attempts=showAttempts?generationAttempts(config):1;
 return [config.kind==='image'?'全能参考':'',sizeLabel(settings,config),config.kind==='image'&&isComfyGenerationModel(config.model)&&settings.quality?`质量 ${settings.quality}`:'',config.kind==='video'?(settings.resolution||(isLocalVideoModel(config.model)&&settings.width&&settings.height?`${settings.width}×${settings.height}`:'')):'',config.kind==='video'&&settings.duration!=null?`${settings.duration}s`:'',attempts>1?`抽卡 ${attempts} 次`:'',sound!==undefined?(['on',true,1].includes(sound)?'音频开启':'音频关闭'):''].filter(Boolean).join(' · ');
}
export function promptSettingsItems(config,{combined=false,showAttempts=true}={}){
 const settings=config.settings||{},video=config.kind==='video',attempts=showAttempts?generationAttempts(config):1;
 const labels={kind:video?'视频生成':'图片生成',model:generationModelLabel(config.model)||'选择模型',mode:generationModeLabels[video?generationModeChoice(config.mode,getModelCatalog().get(config.model)?.capability?.schema,config.model):config.mode]||config.mode||'选择方式',attempts:`${attempts} 次`,size:sizeLabel(settings,config),duration:settings.duration!=null&&settings.duration!==''?`${settings.duration}s`:'设置时长'};
 const items=PROMPT_SETTINGS_TEMPLATE.map(item=>({...item,icon:item.key==='kind'&&!video?'image-line':item.icon,text:labels[item.key],hidden:item.key==='duration'&&!video||item.key==='attempts'&&!showAttempts}));
 return combined?[...items.slice(0,2),{...items[2],hidden:!video},{key:'parameters',label:'生成参数',icon:'settings-3-line',text:generationParametersSummary(config,showAttempts)}]:items;
}
export function createPromptSettingsBar(onActivate,{combined=false,fixedKind=null}={}){
 const root=document.createElement('div');root.className='generation-prompt-settings';root.setAttribute('role','group');
 const controls=new Map();let signature='';
 for(const item of promptSettingsItems({settings:{}},{combined})){
  const control=createTableButton(item.label,()=>onActivate(item.key,control)),icon=document.createElement('span'),label=document.createElement('span');
  control.className='generation-prompt-setting';control.dataset.setting=item.key;control.setAttribute('aria-haspopup','dialog');
  icon.className='dae-table-icon';icon.setAttribute('aria-hidden','true');label.className='generation-prompt-setting-label';const badge=document.createElement('span');badge.className='generation-model-source';badge.hidden=item.key!=='model';control.replaceChildren(icon,label,badge);root.append(control);controls.set(item.key,{control,icon,label,badge});
 }
 for(const event of ['pointerdown','mousedown','dblclick','keydown'])root.addEventListener(event,stopCanvasPropagation);
 return {root,update(config,name,scope='cell'){
  const suffix=scope==='all'?'同步全部任务':'只修改当前单元格';
  const next=JSON.stringify([config,name,scope,getModelCatalog().get(config.model)?.provider,getModelCatalog().get(config.model)?.capability]);if(next===signature)return;signature=next;root.setAttribute('aria-label',name+' · 生成设置（'+suffix+'）');
  for(const item of promptSettingsItems(config,{combined,showAttempts:scope!=='all'})){const {control,icon,label,badge}=controls.get(item.key);const title=`${name} · ${item.label}：${item.text}（${item.key==='attempts'?'只修改当前任务':suffix}）`;
   label.textContent=item.key==='model'?item.text.replace(/（(?:本地|Comfy|来源未知)）$/,''):item.text;badge.textContent=item.key==='model'?modelSourceBadge(getModelCatalog().get(config.model)):'';badge.dataset.source=modelSourceKind(getModelCatalog().get(config.model));if(item.key==='model')updateModelNote(control,getModelCatalog().get(config.model));control.hidden=Boolean(item.hidden)||item.key==='kind'&&!!fixedKind;control.title=title;control.setAttribute('aria-label',title);icon.style.setProperty('--table-icon',`url("${item.key==='model'?generationModelIconURL(config.model):new URL('../../design/vendor/remixicon/'+item.icon+'.svg',import.meta.url).href}")`);
  }
 }};
}
export const promptSettingsStyle=`
.dae-ui.generation-settings-popover[data-limited=true]>strong{display:none}

.dae-ui .generation-model-source[data-source=local]{color:var(--dae-success,#a2d5ba);background:color-mix(in srgb,var(--dae-success,#a2d5ba) 18%,transparent)}
.dae-ui .generation-model-source[data-source=api]{color:var(--dae-info,#b8c4ff);background:color-mix(in srgb,var(--dae-info,#b8c4ff) 18%,transparent)}
.dae-ui.generation-settings-popover.generation-model-popover button{font:var(--generation-model-weight,400) var(--generation-model-font-size,14px)/1.5 var(--dae-font-family,sans-serif)!important;gap:var(--generation-model-gap,7px)}
.dae-ui.generation-settings-popover.generation-model-popover .generation-model-source{font-size:var(--generation-model-badge-font-size,11px);padding:calc(2px * var(--generation-model-scale,1)) calc(7px * var(--generation-model-scale,1))}
.dae-ui.generation-settings-popover.generation-model-popover .generation-model-icon{width:var(--generation-model-icon-size,18px);height:var(--generation-model-icon-size,18px);flex:0 0 var(--generation-model-icon-size,18px)}

.dae-ui .generation-prompt-settings [hidden]{display:none!important}

.dae-ui .generation-model-source{flex:none;display:inline-flex;align-items:center;border-radius:999px;padding:2px 7px;font-size:11px;line-height:1.4;background:color-mix(in srgb,var(--dae-text) 12%,transparent);color:var(--dae-text-muted);white-space:nowrap}
.dae-ui .generation-model-source[hidden]{display:none}
.dae-ui.generation-model-popover .generation-file-report{contain:inline-size;margin:2px 12px 0;padding:8px 0 4px;border-top:1px solid color-mix(in srgb,var(--dae-border-control,#555) 60%,transparent);color:var(--dae-text-muted);font-size:12px}
.dae-ui.generation-model-popover .generation-file-report summary{cursor:pointer}
.dae-ui.generation-model-popover .generation-file-profile{padding:6px 0;overflow-wrap:anywhere}

.dae-ui.generation-settings-popover .generation-model-icon{display:block;flex:0 0 20px;width:20px;height:20px;background:currentColor;mask:var(--table-icon) center/contain no-repeat}
.dae-ui.generation-settings-popover.generation-parameters-popover{width:400px;gap:0;padding:18px;border-radius:20px}
.dae-ui.generation-parameters-popover>strong{display:none}
.dae-ui.generation-settings-popover .generation-scope-note{display:grid;gap:2px;margin-block-start:6px;padding-block-start:10px;border-top:1px solid var(--dae-border-control,#555);font-size:12px;line-height:1.55;color:var(--dae-text-muted,#bbb)}
.dae-ui.generation-parameters-popover .generation-scope-note{margin-block-start:16px}
.dae-ui.generation-settings-popover .generation-scope-note strong{margin-bottom:2px;font-size:inherit;font-weight:600;color:var(--dae-text,#ededed)}
.dae-ui .generation-parameter-sections{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:22px;min-width:0}
.dae-ui .generation-parameter-sections>section{grid-column:1/-1}
.dae-ui .generation-parameter-sections:has(>[data-parameter=height])>[data-parameter=width],.dae-ui .generation-parameter-sections:has(>[data-parameter=width])>[data-parameter=height]{grid-column:auto}
.dae-ui .generation-parameter-section{display:flex;flex-direction:column;gap:8px;min-width:0}
.dae-ui .generation-parameter-title{font-size:14px;font-weight:400;color:var(--dae-text-muted)}
.dae-ui .generation-parameter-choices{display:flex;flex-wrap:wrap;gap:2px;padding:3px}
.dae-ui :is(.generation-parameter-choices,.generation-duration-viewport){border-radius:10px;background:color-mix(in srgb,var(--dae-surface-high,#303030) 97%,var(--dae-text,#ededed))}
:is(.dae-ui.generation-form,.dae-ui .generation-form) .generation-parameter-choices button{flex:1 1 60px;width:auto;min-width:0;min-height:42px;justify-content:center;text-align:center;padding:8px!important;border-radius:8px;white-space:normal}
:is(.dae-ui.generation-form,.dae-ui .generation-form) .generation-parameter-choices button[aria-pressed]+button[aria-pressed]{margin:0}
:is(.dae-ui.generation-form,.dae-ui .generation-form) .generation-parameter-choices button[aria-pressed=true]{background:color-mix(in srgb,var(--dae-surface-high,#303030) 88%,var(--dae-text,#ededed))!important}
:is(.dae-ui.generation-form,.dae-ui .generation-form) .generation-parameter-choices button[aria-pressed=true]::after{content:none}
:is(.dae-ui.generation-form,.dae-ui .generation-form) .generation-ratio-choices button{flex-direction:column;gap:6px;flex-basis:42px;font-size:14px!important}
.dae-ui .generation-ratio-shape{box-sizing:border-box;display:block;width:var(--ratio-width);height:var(--ratio-height);border:1.5px solid currentColor;border-radius:2px;opacity:.8}
.dae-ui .generation-image-size-choices{display:grid;grid-template-columns:repeat(auto-fit,minmax(72px,1fr))}
.dae-ui .generation-image-size-choices button{justify-content:center;text-align:center}
.dae-ui .generation-image-size-choices small{display:block;font-size:10px;line-height:1.2;white-space:nowrap;opacity:.7}
.dae-ui.generation-settings-popover .generation-parameter-choices button[aria-pressed]{box-sizing:border-box;border:0!important;box-shadow:none}
.dae-ui.generation-settings-popover .generation-parameter-choices button[aria-pressed=false]{background:transparent!important}
.dae-ui:is(.generation-settings-popover,.generation-form) button[aria-pressed=false],.dae-ui .generation-form button[aria-pressed=false]{border-color:transparent!important;box-shadow:none}
.dae-ui .generation-duration-viewport{--duration-width:48px;position:relative;min-width:0;overflow:hidden}
.dae-ui .generation-duration-viewport:has(button)::before{content:"";position:absolute;inset-block:3px;left:3px;width:var(--duration-width);border-radius:8px;background:color-mix(in srgb,var(--dae-surface-high,#303030) 88%,var(--dae-text,#ededed));pointer-events:none}
.dae-ui.generation-settings-popover .generation-duration-choices{position:relative;flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;padding-inline:3px;gap:2px;background:transparent;user-select:none;touch-action:pan-y pinch-zoom;overscroll-behavior-x:contain;mask-image:linear-gradient(to right,#000 85%,transparent)}
.dae-ui .generation-duration-choices::after{content:'';flex:0 0 max(0px,calc(100% - var(--duration-width) - 2px))}
.dae-ui.generation-settings-popover .generation-duration-choices[data-dragging] button[aria-pressed]{cursor:grabbing}
.dae-ui.generation-settings-popover .generation-duration-choices::-webkit-scrollbar{display:none}
.dae-ui.generation-settings-popover .generation-duration-choices button[aria-pressed]{flex:0 0 var(--duration-width);min-width:0;white-space:nowrap;font-variant-numeric:tabular-nums;cursor:grab}
.dae-ui.generation-settings-popover .generation-duration-choices button[aria-pressed=true],.dae-ui.generation-settings-popover .generation-duration-choices[data-dragging] button[aria-pressed]:hover{background:transparent!important}
.dae-ui.generation-settings-popover .generation-parameter-section>label{margin:0}
.dae-ui.generation-settings-popover .generation-parameter-section input[type=checkbox]{width:20px;height:20px;min-height:20px}
.dae-ui.generation-settings-popover button:disabled{opacity:.45;cursor:default}
.dae-ui.generation-settings-popover{position:fixed;z-index:100100;display:flex;flex-direction:column;gap:10px;width:340px;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);overflow:auto;box-sizing:border-box;padding:14px;border:1px solid var(--dae-border-control,#555);border-radius:16px;background:var(--dae-surface,#262626);color:var(--dae-text,#ededed);box-shadow:0 12px 36px #0006;font:400 14px/1.5 var(--dae-font-family,sans-serif);scrollbar-width:thin;scrollbar-color:var(--dae-border-control,#555) transparent}
.dae-ui.generation-settings-popover>strong{padding:0 10px;font-size:15px!important;font-weight:600!important;line-height:1.5;color:var(--dae-text-muted,#b5b5b5)!important;opacity:.65}
.dae-ui.generation-settings-popover .generation-settings-fields{min-width:0;padding:0 10px}
.dae-ui.generation-settings-popover label{display:flex;flex-direction:column;gap:6px;margin:10px 0}
.dae-ui.generation-settings-popover :is(input,select){box-sizing:border-box;width:100%;min-height:36px;padding:6px;border:1px solid var(--dae-border-control,#555);border-radius:6px;color:inherit;background:var(--dae-surface-low,#202020);font:inherit}
.dae-ui.generation-settings-popover button{display:flex;align-items:center;gap:10px;width:100%;min-height:42px;text-align:left;padding:10px!important;border:0;border-radius:10px;background:transparent;color:inherit;font:400 14px/1.5 var(--dae-font-family,sans-serif)!important;cursor:pointer}
.dae-ui.generation-settings-popover button[aria-pressed]+button[aria-pressed]{margin-top:4px}
.dae-ui.generation-settings-popover button:hover:not([aria-pressed=true]){background:color-mix(in srgb,var(--dae-surface-high,#383838) 55%,var(--dae-surface,#262626))}
.dae-ui.generation-settings-popover button[aria-pressed=true]{background:var(--dae-surface-high,#383838)}
.dae-ui.generation-settings-popover button[aria-pressed=true]::after{content:"✓";margin-left:auto}
.dae-ui.generation-settings-popover :focus-visible{outline:2px solid var(--dae-focus,#b8c4ff);outline-offset:-2px}
.dae-ui.generation-settings-popover [role=status]{margin:0;color:var(--dae-text-muted,#bbb)}
.dae-ui.generation-settings-popover [role=status]:empty{display:none}
.dae-ui.generation-settings-popover:is(.generation-mode-popover,.generation-model-popover,.generation-parameters-popover){border:none;border-radius:12px;background:var(--dae-surface,#262626);box-shadow:0 4px 14px #0004}
.dae-ui.generation-settings-popover:is(.generation-mode-popover,.generation-model-popover){width:200px;padding:4px;gap:3px}
.dae-ui.generation-settings-popover.generation-model-popover{width:max-content;min-width:min(200px,100%)}
.dae-ui.generation-mode-popover>strong{display:none}
.dae-ui.generation-model-popover>strong{padding:5px 12px 3px;font-size:12px!important}
.dae-ui.generation-mode-popover>div{display:grid;gap:3px}
.dae-ui.generation-model-popover>div:has(>button[data-model-id]){display:grid;gap:6px}
.dae-ui.generation-mode-popover button[data-generation-mode],.dae-ui.generation-settings-popover.generation-model-popover button[data-model-id]{gap:9px;min-height:35px;padding:6px 12px!important;border:0!important;border-radius:8px;font-size:13px!important}
.dae-ui.generation-mode-popover button[data-generation-mode]+button[data-generation-mode],.dae-ui.generation-model-popover button[data-model-id]+button[data-model-id]{margin:0}
.dae-ui.generation-mode-popover button[data-generation-mode][aria-pressed=false],.dae-ui.generation-model-popover button[data-model-id][aria-pressed=false]{background:transparent!important}
.dae-ui.generation-settings-popover :is(button[data-generation-mode],button[data-model-id],.generation-parameter-choices button[aria-pressed]):enabled:hover{background:color-mix(in srgb,var(--dae-surface-high,#383838) 84%,var(--dae-accent,#b8c4ff))!important;color:var(--dae-accent,#b8c4ff)!important}
.dae-ui.generation-mode-popover button[data-generation-mode]::before{content:"";width:16px;height:16px;flex:none;background:currentColor;mask:var(--mode-icon) center/contain no-repeat}
.dae-ui.generation-mode-popover button[data-generation-mode=frames2video]{--mode-icon:url("${new URL('../../design/vendor/remixicon/film-line.svg',import.meta.url).href}")}
.dae-ui.generation-mode-popover button[data-generation-mode=omni2video]{--mode-icon:url("${new URL('../../design/vendor/remixicon/sparkling-line.svg',import.meta.url).href}")}
.dae-ui.generation-mode-popover button[data-generation-mode][aria-pressed=true]::after,.dae-ui.generation-model-popover button[data-model-id][aria-pressed=true]::after{content:"";width:18px;height:18px;margin-left:auto;background:currentColor;mask:url("${new URL('../../design/vendor/remixicon/check-line.svg',import.meta.url).href}") center/contain no-repeat}
.dae-ui .generation-prompt-setting:is([data-setting=model],[data-setting=mode],[data-setting=parameters])::after{content:"";width:6px;height:6px;border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:rotate(45deg);flex:none}
.dae-ui .generation-prompt-setting[aria-expanded=true]::after{transform:rotate(225deg)}


.dae-ui .generation-duration{min-width:0;margin:4px 0}
.dae-ui .generation-duration-caption{display:block;margin-bottom:10px;font-size:12px;color:var(--dae-text-muted,#b5b5b5);opacity:.65}
.dae-ui.generation-settings-popover .generation-duration-caption{display:none}
.dae-ui .generation-duration-row{display:grid;grid-template-columns:minmax(0,1fr) 80px;gap:20px;align-items:start}
.dae-ui .generation-duration-track{--duration-thumb-width:4px;min-width:0;padding-top:2px}
.dae-ui input.generation-duration-slider{appearance:none!important;-webkit-appearance:none!important;display:block;width:100%;height:24px!important;min-height:24px!important;margin:0!important;padding:0!important;border:0!important;box-shadow:none!important;background:transparent!important;cursor:pointer}
.dae-ui input.generation-duration-slider::-webkit-slider-runnable-track{height:12px;border:0;border-radius:4px;background:linear-gradient(to right,#626262 var(--duration-fill),#383838 var(--duration-fill))}
.dae-ui input.generation-duration-slider::-webkit-slider-thumb{-webkit-appearance:none;width:var(--duration-thumb-width);height:18px;margin-top:-3px;border:0;border-radius:2px;background:#f5f5f5;box-shadow:none}
.dae-ui input.generation-duration-slider::-moz-range-track{height:12px;border:0;border-radius:4px;background:linear-gradient(to right,#626262 var(--duration-fill),#383838 var(--duration-fill))}
.dae-ui input.generation-duration-slider::-moz-range-thumb{width:var(--duration-thumb-width);height:18px;border:0;border-radius:2px;background:#f5f5f5;box-shadow:none}
.dae-ui .generation-duration-ticks{pointer-events:none;position:relative;height:14px;margin:0 calc(var(--duration-thumb-width)/2);font:400 10px/1.4 var(--dae-font-family,sans-serif);color:var(--dae-text-muted,#aaa);opacity:.55}
.dae-ui .generation-duration-ticks span{position:absolute;top:0;transform:translateX(-50%)}
.dae-ui .generation-duration-ticks span:first-child{transform:none}
.dae-ui .generation-duration-ticks span:last-child{transform:translateX(-100%)}
.dae-ui .generation-duration-ticks span:not(:first-child):not(:last-child)::before{content:'';position:absolute;left:50%;transform:translateX(-50%);top:-12px;height:4px;width:1px;background:currentColor;pointer-events:none}
.dae-ui .generation-duration-value{position:relative}
.dae-ui .generation-duration-value input{box-sizing:border-box;width:100%;min-height:36px;height:36px;padding:6px 26px 6px 10px!important;border:0!important;border-radius:6px;background:var(--dae-surface-high,#383838)!important;color:var(--dae-text,#eee);font:400 14px var(--dae-font-family,sans-serif);font-variant-numeric:tabular-nums;appearance:textfield;-moz-appearance:textfield}
.dae-ui .generation-duration-value input::-webkit-inner-spin-button,.dae-ui .generation-duration-value input::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}
.dae-ui .generation-duration-value>span{position:absolute;right:10px;top:50%;transform:translateY(-50%);font-size:12px;color:var(--dae-text-muted,#aaa);opacity:.65;pointer-events:none}

.dae-ui .dae-table td[data-generation-settings]{position:relative;padding-bottom:calc(var(--generation-settings-height) + 14px)!important}
.dae-ui .dae-table td[data-generation-settings]>textarea{bottom:calc(var(--generation-settings-height) + 8px);height:calc(100% - var(--generation-settings-height) - 17px)!important}
.dae-ui .dae-table[data-view=cards] td[data-generation-settings]>textarea{height:calc(100% - var(--generation-settings-height) - 38px)!important}
.dae-ui .generation-prompt-settings-list{container:prompt-settings / inline-size;position:absolute;left:10px;right:10px;bottom:6px;display:flex;flex-direction:column;gap:2px;min-width:0;max-width:calc(100% - 20px)}
.dae-ui .generation-prompt-settings{display:flex;align-items:center;gap:4px;height:32px;min-width:0;overflow:hidden;white-space:nowrap}
.dae-ui .generation-prompt-settings button.generation-prompt-setting{display:inline-flex;align-items:center;justify-content:flex-start;gap:4px;flex:0 1 auto;width:max-content;min-width:24px;min-height:28px;height:28px;margin:0!important;padding:3px 4px!important;border:0!important;border-radius:4px!important;background:transparent!important;color:var(--dae-text-muted,#b5b5b5)!important;font:400 11px/1.5 var(--dae-font-family)!important;white-space:nowrap;cursor:pointer}
.dae-ui .generation-prompt-settings button.generation-prompt-setting[data-setting=model]{flex-shrink:2}
.dae-ui .generation-prompt-settings button.generation-prompt-setting:is(:hover,[aria-expanded=true]):not(:disabled){background:var(--dae-surface-high,#383838)!important}
.dae-ui .generation-prompt-settings button.generation-prompt-setting:focus-visible{outline:2px solid var(--dae-focus,#b8c4ff);outline-offset:-2px}
.dae-ui .generation-prompt-settings .dae-table-icon{display:block;flex:none;width:12px;height:12px;background:currentColor;mask:var(--table-icon) center/contain no-repeat}
.dae-ui .generation-prompt-setting-label{min-width:0;overflow:hidden;text-overflow:ellipsis}
.dae-ui .generation-prompt-settings button:disabled{opacity:.45;cursor:default}
@container prompt-settings (max-width:135px){
 .dae-ui .generation-prompt-settings{gap:2px}
 .dae-ui .generation-prompt-settings button.generation-prompt-setting{min-width:12px;padding:3px 0!important;gap:0}
 .dae-ui .generation-prompt-setting-label{display:none}
}
`;

function savedSetting(spec,value){
 if(spec.name==='enableSound'&&spec.type==='boolean'&&(value==='on'||value==='off'))return value==='on';
 return value;
}
export function generationSettingSpecs(schema,mode){
 const props=schema.properties||{},config=schema.config||{};
 if(mode==='omni2video')mode=['mixed2video','image2video','text2video'].find(key=>Object.hasOwn(props.modeType?.items||{},key));
 return ['settings','advancedSettings'].flatMap(bucket=>{const keys=config[bucket]||[];return (Array.isArray(keys)?keys:keys[mode]||[]).filter(key=>props[key]).map(key=>({...props[key],name:props[key].originalField||key}));});
}
const generationParameterOrder=['ratio','resolution','width','height','size','custom_width','custom_height','quality','background','duration','enableSound','sound','generateAudio'];
export function generationParameterSpecs(schema,mode){
 const seen=new Set();return generationSettingSpecs(schema,mode).filter(spec=>{if(!generationParameterOrder.includes(spec.name)||seen.has(spec.name))return false;seen.add(spec.name);return true;}).sort((a,b)=>generationParameterOrder.indexOf(a.name)-generationParameterOrder.indexOf(b.name));
}
export function generationDurationOptions(spec,current){
 const min=Math.max(1,Math.ceil(Number(spec.min??1))),max=Math.floor(Number(spec.max??30));
 const declared=(spec.enum||[]).map(item=>Number(typeof item==='object'?item.value:item)).filter(value=>Number.isInteger(value)&&value>=min&&value<=max);
 if(spec.enum?.length)return [...new Set(declared)].sort((a,b)=>a-b);
 return Array.from({length:Math.max(0,Math.min(1000,max-min+1))},(_,index)=>min+index);
}
export function generationParameterModes(config,schema){
 if(config.kind!=='video'&&isLocalGenerationModel(config.model))return Object.keys(schema.properties?.modeType?.items||{});
 return generationModes(schema,config.kind);
}
export const LOCAL_VIDEO_SIZE_PRESETS=Object.freeze([
 {ratio:'16:9',width:512,height:288},{ratio:'9:16',width:288,height:512},
 {ratio:'1:1',width:384,height:384},{ratio:'4:3',width:512,height:384},{ratio:'3:4',width:384,height:512},
].map(Object.freeze));
export function localVideoSizePresets(schema){
 return LOCAL_VIDEO_SIZE_PRESETS.filter(preset=>['width','height'].every(key=>{
  const spec=schema.properties?.[key];return spec&&preset[key]>=(spec.min??0)&&preset[key]<=(spec.max??Infinity)&&(!spec.step||preset[key]%spec.step===0);
 }));
}
function parameterChoices(parent,name,items,value,select){
 const group=document.createElement('div');group.className='generation-parameter-choices';group.setAttribute('role','group');group.setAttribute('aria-label',name);parent.append(group);
 for(const [id,label] of items){const control=createTableButton(label,()=>select(id));control.dataset.focusKey=name+':'+String(id);control.setAttribute('aria-pressed',String(id===value));group.append(control);}
 return group;
}
function decorateRatioChoices(group,options){
 group.classList.add('generation-ratio-choices');
 [...group.children].forEach((control,index)=>{const ratio=String(options[index][0]).match(/^(\d+):(\d+)$/);if(!ratio)return;const shape=document.createElement('span'),r=Number(ratio[1])/Number(ratio[2]);shape.className='generation-ratio-shape';shape.setAttribute('aria-hidden','true');shape.style.setProperty('--ratio-width',`${r>=1?20:20*r}px`);shape.style.setProperty('--ratio-height',`${r>=1?20/r:20}px`);control.prepend(shape);});
}
function decorateImageSizeChoices(group,options){
 group.classList.add('generation-ratio-choices','generation-image-size-choices');
 [...group.children].forEach((control,index)=>{
  const value=String(options[index][0]),size=value.match(/^(\d+)[x×](\d+)$/i);
  if(!size){control.textContent=({auto:'自动',Custom:'自定义'})[value]||options[index][1];return;}
  const width=Number(size[1]),height=Number(size[2]),gcd=(a,b)=>b?gcd(b,a%b):a,unit=gcd(width,height),shape=document.createElement('span'),label=document.createElement('span'),ratio=width/height;
  shape.className='generation-ratio-shape';shape.setAttribute('aria-hidden','true');shape.style.setProperty('--ratio-width',`${ratio>=1?20:20*ratio}px`);shape.style.setProperty('--ratio-height',`${ratio>=1?20/ratio:20}px`);
  label.textContent=`${width/unit}:${height/unit}`;control.replaceChildren(shape,label);control.setAttribute('aria-label',label.textContent);
 });
}
const defaultLocalVideoSizeSchema={properties:{width:{step:32},height:{step:32}}};
function localVideoRatio(settings,schema){
 const matches=({width,height})=>width===settings.width&&height===settings.height;
 return localVideoSizePresets(schema).find(preset=>matches(preset)||localVideoResolutionPresets(schema,preset).some(matches));
}
const resolutionLabel=(label,width,height)=>label===`${width}×${height}`?label:`${label} · ${width}×${height}`;
export function createLocalVideoSizePicker(config,schema,onChange){
 const root=document.createElement('section'),title=document.createElement('div');root.className='generation-parameter-section';root.dataset.parameter='ratio';title.className='generation-parameter-title';title.textContent='比例';root.append(title);
 const presets=localVideoSizePresets(schema),settings=config.settings||{};
 const matches=({width,height})=>width===settings.width&&height===settings.height;
 const current=localVideoRatio(settings,schema);
 const ratio=current||presets[0];
 if(!ratio)return root;
 const sizes=localVideoResolutionPresets(schema,ratio);
 const resolution=sizes.find(matches)?.label;
 const apply=({width,height})=>{if(!matches({width,height}))onChange({width,height});};
 const options=presets.map(preset=>[preset.ratio,preset.ratio]);
 const group=parameterChoices(root,'比例',options,current?.ratio,id=>{
  const preset=presets.find(option=>option.ratio===id);
  const size=localVideoResolutionPresets(schema,preset).find(option=>option.label===resolution);
  apply(size||preset);
 });
 decorateRatioChoices(group,options);
 if(sizes.length){
  const block=document.createElement('section'),heading=document.createElement('div');
  block.className='generation-parameter-section';block.dataset.parameter='resolution';
  heading.className='generation-parameter-title';heading.textContent='分辨率';block.append(heading);
  const supported=[{label:`${ratio.width}×${ratio.height}`,width:ratio.width,height:ratio.height},...sizes];
  const controls=parameterChoices(block,'分辨率',supported.map(size=>[size.label,size.label]),supported.find(matches)?.label,id=>apply(supported.find(size=>size.label===id)));
  [...controls.children].forEach((control,index)=>{
   const {label,width,height}=supported[index];
   control.setAttribute('aria-label',resolutionLabel(label,width,height));
   control.title=resolutionLabel(label,width,height);
  });
  root.append(block);
 }
 return root;
}
export function createLocalImageSizePicker(config,schema,onChange){
 const root=document.createElement('section'),title=document.createElement('div');root.className='generation-parameter-section';root.dataset.parameter='ratio';title.className='generation-parameter-title';title.textContent='比例';root.append(title);
 const presets=localImageSizePresets(schema),size=schema.config?.imageSize,settings=config.settings||{};
 if(!presets.length){const warning=document.createElement('p');warning.setAttribute('role','status');warning.textContent='模型尺寸选项尚未就绪，请重新检测模型。';root.append(warning);return root;}
 const current=settings.ratio||presets.find(p=>p.width===settings.width&&p.height===settings.height)?.ratio;
 const options=[['auto','自动'],...presets.map(p=>[p.ratio,p.ratio])];
 const group=parameterChoices(root,'比例',options,current,id=>{
  if(id==='auto')onChange({ratio:'auto',width:size.defaultWidth,height:size.defaultHeight});
  else{const preset=presets.find(p=>p.ratio===id);if(preset)onChange({ratio:id,width:preset.width,height:preset.height});}
 });decorateRatioChoices(group,options);group.classList.add('generation-image-size-choices');
 return root;
}
// One view over the existing schema and setting editor. It never saves or submits by itself.
export function createGenerationParameters(config,schema,{onMode,onSetting,onSettings,onAttempts=()=>{},showAttempts=true,showMode=true}){
 const root=document.createElement('div');root.className='generation-parameter-sections';
 const cleanups=[];root.dispose=()=>{for(const cleanup of cleanups.splice(0))cleanup();};
 const section=(name,parent=root)=>{const block=document.createElement('section'),title=document.createElement('div');block.className='generation-parameter-section';title.className='generation-parameter-title';title.textContent=name;block.append(title);parent.append(block);return block;};
 const choices=parameterChoices;
  if(showAttempts){const attemptSection=section('抽卡次数');
   choices(attemptSection,'抽卡次数',Array.from({length:MAX_GENERATION_ATTEMPTS},(_,index)=>[index+1,`${index+1} 次`]),generationAttempts(config),id=>onAttempts(id));}
 if(showMode){
  const modes=generationParameterModes(config,schema),modeSection=section('生成方式');
  const selectedMode=generationModeChoice(config.mode,schema,config.model);
  choices(modeSection,'生成方式',modes.map(id=>[id,generationModeLabels[id]||id||'默认']),selectedMode,id=>{if(id!==config.mode)return onMode(id);});
  if(config.mode&&!modes.includes(selectedMode)){
   const warning=document.createElement('p');warning.setAttribute('role','status');warning.textContent='当前模型不支持已保存的生成方式，请重新选择。';modeSection.append(warning);
  }
 }
 const localVideo=isLocalVideoModel(config.model),localImage=isLocalImageModel(config.model);
 if(localVideo)root.append(createLocalVideoSizePicker(config,schema,onSettings));
 if(localImage)root.append(createLocalImageSizePicker(config,schema,onSettings));
 for(const spec of generationParameterSpecs(schema,config.mode).filter(spec=>!(localVideo||localImage)||!['width','height','ratio','resolution'].includes(spec.name))){
  if(['custom_width','custom_height'].includes(spec.name)&&config.settings?.size!=='Custom')continue;
  const title=({resolution:'清晰度',duration:'生成时长',enableSound:'生成音频',sound:'生成音频',generateAudio:'生成音频'})[spec.name]||spec.displayName||spec.title||spec.name,block=section(title);block.dataset.parameter=spec.name;
  const value=savedSetting(spec,config.settings?.[spec.name])??spec.default,items=spec.enum?.map(item=>typeof item==='object'?[item.value,String(item.displayName||item.label||item.value)]:[item,String(item)]);
  if(spec.name==='duration'){
   const viewport=document.createElement('div');viewport.className='generation-duration-viewport';block.append(viewport);
   const seconds=generationDurationOptions(spec,value);
   const group=choices(viewport,title,seconds.map(id=>[id,id+'s']),value,id=>select(seconds.indexOf(id),true));group.classList.add('generation-duration-choices');
   if(!seconds.length)continue;
   const buttons=group.children;
   let selected=seconds.indexOf(Number(value)),committed=Number(value),timer,sliding=false;
   const position=index=>buttons[index].offsetLeft-buttons[0].offsetLeft;
   const nearest=()=>buttons.length===1?0:Math.max(0,Math.min(buttons.length-1,Math.round((group.scrollLeft-position(0))/(buttons[1].offsetLeft-buttons[0].offsetLeft))));
   function highlight(index){
    if(selected>=0)buttons[selected].setAttribute('aria-pressed','false');
    selected=index;buttons[index].setAttribute('aria-pressed','true');
   }
   function select(index,animate=false){
    clearTimeout(timer);highlight(index);
    const left=position(index);
    sliding=animate&&Math.abs(group.scrollLeft-left)>1&&!window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    group.scrollTo({left,behavior:sliding?'smooth':'instant'});
    if(seconds[index]!==committed){committed=seconds[index];onSetting(spec.name,committed);}
   }
   let drag=null,dragged=false;
   group.addEventListener('scroll',()=>{
    if(sliding){if(Math.abs(group.scrollLeft-position(selected))<=1)sliding=false;return;}
    const index=nearest();if(index!==selected)highlight(index);
    clearTimeout(timer);
    if(!drag)timer=setTimeout(()=>{if(group.isConnected)select(nearest());},140);
   },{passive:true});
   const sizeObserver=new ResizeObserver(()=>{if(!drag&&selected>=0)group.scrollLeft=position(selected);});
   sizeObserver.observe(group);cleanups.push(()=>{sizeObserver.disconnect();clearTimeout(timer);});
   group.addEventListener('pointerdown',event=>{
    if(!event.isPrimary||event.button!==0)return;
    dragged=false;
    if(seconds.length<2)return;
    clearTimeout(timer);
    if(sliding){group.scrollTo({left:group.scrollLeft,behavior:'instant'});sliding=false;}
    if(event.pointerType==='mouse'){event.preventDefault();event.target.focus({preventScroll:true});}
    drag={pointer:event.pointerId,x:event.clientX,left:group.scrollLeft,scale:group.getBoundingClientRect().width/group.offsetWidth};
    event.target.setPointerCapture(event.pointerId);
   });
   group.addEventListener('pointermove',event=>{
    if(drag?.pointer!==event.pointerId)return;
    const distance=event.clientX-drag.x;
    if(!dragged&&Math.abs(distance)<4)return;
    dragged=true;group.dataset.dragging='true';
    group.scrollLeft=drag.left-distance/drag.scale;
   });
   group.addEventListener('pointercancel',event=>{
    if(drag?.pointer!==event.pointerId)return;
    group.scrollLeft=drag.left;drag=null;delete group.dataset.dragging;
   });
   group.addEventListener('lostpointercapture',event=>{
    if(drag?.pointer!==event.pointerId)return;
    drag=null;delete group.dataset.dragging;
    if(dragged)select(nearest());
   });
   group.addEventListener('click',event=>{
    if(dragged&&event.detail){event.preventDefault();event.stopImmediatePropagation();}
   },true);
   group.addEventListener('wheel',event=>{
    if(event.ctrlKey||event.metaKey||group.scrollWidth<=group.clientWidth)return;
    const delta=Math.abs(event.deltaX)>Math.abs(event.deltaY)?event.deltaX:event.deltaY;
    if(!delta)return;
    sliding=false;
    event.preventDefault();event.stopPropagation();
    const pixels=delta*(event.deltaMode===1?16:event.deltaMode===2?group.clientWidth:1);
    const step=buttons.length>1?buttons[1].offsetLeft-buttons[0].offsetLeft:0;
    group.scrollLeft+=Math.abs(event.deltaY)>Math.abs(event.deltaX)?Math.sign(pixels)*Math.min(Math.abs(pixels),step):pixels;
   },{passive:false});
  }else if(items?.length||spec.type==='boolean'||spec.component==='switch'){
   const options=items||((spec.component==='switch'&&spec.type!=='boolean')?[[1,'开启'],[0,'关闭']]:[[true,'开启'],[false,'关闭']]);
   if(spec.name==='ratio')for(const item of options){if(item[0]==='adaptive')item[1]='自动';}
   if(spec.name==='enableSound')for(const item of options){if(item[0]==='on')item[1]='开启';if(item[0]==='off')item[1]='关闭';}
   if(spec.name==='background')for(const item of options)item[1]=({auto:'自动',opaque:'不透明',transparent:'透明'})[item[0]]||item[1];
   const group=choices(block,title,options,value,id=>{
    if(spec.name==='ratio')options.forEach(([ratio],i)=>group.children[i].setAttribute('aria-pressed',String(ratio===id)));
    onSetting(spec.name,id);
   });
   if(spec.name==='ratio')decorateRatioChoices(group,options);
   if(spec.name==='size'&&config.kind==='image')decorateImageSizeChoices(group,options);
  }else{
   const edit=structuredClone(config),control=createGenerationSetting(spec,edit,()=>onSetting(spec.name,edit.settings[spec.name]),!isLocalGenerationModel(config.model));
   if(control.tagName==='LABEL'&&control.firstChild?.nodeType===3)control.firstChild.remove();block.append(control);
  }
  block.querySelectorAll('input,select').forEach((input,index)=>input.dataset.focusKey=spec.name+':input:'+index);
 }
 return root;
}
export function generationModeChoice(mode,schema,model){
 const modes=schema?.properties?.modeType?.items;
 if(['text2video','omni2video'].includes(mode)&&textOnlyVideoInput({kind:'video',mode:'omni2video',model},modes))return 'text2video';
 if(['text2video','image2video','mixed2video'].includes(mode))return 'omni2video';
 return ['singleImage2video','lastImage2video'].includes(mode)?'frames2video':mode;
}
export function generationModes(schema,kind){
 const modes=Object.keys(schema.properties?.modeType?.items||{});
 if(kind!=='video')return modes;
 const available=modes.map(mode=>generationModeChoice(mode,schema));
 return ['text2video','omni2video','frames2video'].filter(mode=>available.includes(mode));
}
// Use the same local preset transition in column and cell configuration.
export function normalizeLocalGenerationConfig(config,schema){
 const modes=generationModes(schema,config.kind);
 const chosen=generationModeChoice(config.mode,schema,config.model);
 config.mode=modes.includes(chosen)?chosen:modes[0]||'';
 const previous=config.settings||{},settings={};
 for(const spec of generationSettingSpecs(schema,config.mode)){
  const value=savedSetting(spec,previous[spec.name]),choices=spec.enum?.map(v=>typeof v==='object'?v.value:v);
  const valid=value!==undefined&&(!choices||choices.includes(value))&&
   (spec.type==='boolean'?typeof value==='boolean':
    ['integer','number'].includes(spec.type)?typeof value==='number'&&Number.isFinite(value)&&
     value>=(spec.min??-Infinity)&&value<=(spec.max??Infinity)&&
     (spec.type!=='integer'||Number.isInteger(value))&&(!spec.step||value%spec.step===0):true);
  if(valid)settings[spec.name]=value;
  else if(spec.default!==undefined)settings[spec.name]=structuredClone(spec.default);
 }
 if(isLocalVideoModel(config.model)&&previous.width===undefined&&previous.height===undefined){const preset=localVideoSizePresets(schema)[0];if(preset)Object.assign(settings,{width:preset.width,height:preset.height});}
 if(isLocalImageModel(config.model)&&schema.config?.imageSize&&previous.width===undefined&&previous.height===undefined&&previous.ratio===undefined)settings.ratio='auto';
 config.settings=settings;return config;
}
export function promptSettingSpecs(schema,mode,key,settings={}){
 const names=key==='duration'?['duration']:['ratio','resolution','width','height','size','quality','background',...(settings.size==='Custom'?['custom_width','custom_height']:[])],specs=generationSettingSpecs(schema,mode),properties=Object.entries(schema.properties||{}).map(([key,spec])=>({...spec,name:spec.originalField||key}));
 return names.flatMap(name=>{
  const spec=specs.find(item=>item.name===name)||properties.find(item=>item.name===name);
  if(spec)return [spec];
  if(!schema.properties&&Object.hasOwn(settings,name))return [{name,displayName:({ratio:'比例',resolution:'分辨率',width:'宽度',height:'高度',duration:'时长（秒）'})[name],type:typeof settings[name]==='number'?'number':'string'}];
  return [];
 });
}
export function generationSettingWarning(config,schema){
 const modes=Object.keys(schema.properties?.modeType?.items||{}),warnings=[];
 if(config.mode&&!modes.includes(config.mode)&&!generationModes(schema,config.kind).includes(generationModeChoice(config.mode,schema,config.model)))warnings.push('生成方式“'+(generationModeLabels[config.mode]||config.mode)+'”');
 const specs=generationSettingSpecs(schema,config.mode);
 for(const [key,value] of Object.entries(config.settings||{})){
  const spec=specs.find(item=>item.name===key),choices=spec?.enum?.map(item=>typeof item==='object'?item.value:item)||[];
  if(!spec||choices.length&&!choices.includes(value)||typeof value==='number'&&(value<(spec.min??-Infinity)||value>(spec.max??Infinity)||(spec.type==='integer'&&!Number.isInteger(value))))warnings.push(spec?.displayName||spec?.title||({ratio:'比例',resolution:'分辨率',duration:'时长',width:'宽度',height:'高度'})[key]||key);
 }
 return warnings.length?'已保存。当前模型未声明支持或参数超出建议范围：'+warnings.join('、')+'；生成可能失败，请按需切换模型或调整配置。':'';
}
export function createGenerationSetting(spec,config,onChange,unrestricted=false){
 if(spec.name==='duration'){
  const wrapper=document.createElement('div'),caption=document.createElement('span'),row=document.createElement('div'),track=document.createElement('div'),ticks=document.createElement('div'),input=document.createElement('input'),valueBox=document.createElement('div'),number=document.createElement('input'),unit=document.createElement('span');
  const values=(spec.enum||[]).map(item=>Number(typeof item==='object'?item.value:item)).filter(Number.isFinite);
  const maximum=Math.floor(Number(spec.max??(isLocalVideoModel(config.model)?15:30)));
  const minimum=Math.max(1,Math.ceil(Number(spec.min??1))),step=1;
  let seconds=Number(config.settings.duration??Math.max(minimum,Math.ceil(Number(spec.default??values[0]??1))));
  wrapper.className='generation-duration';wrapper.setAttribute('role','group');wrapper.setAttribute('aria-label','视频时长');caption.className='generation-duration-caption';caption.textContent='选择视频时长';row.className='generation-duration-row';track.className='generation-duration-track';ticks.className='generation-duration-ticks';ticks.setAttribute('aria-hidden','true');
  input.type='range';input.className='generation-duration-slider';input.dataset.setting='duration';input.min=String(minimum);input.step=String(step);input.setAttribute('aria-label',`时长（秒），每格 ${step} 秒`);
  valueBox.className='generation-duration-value';number.type='number';number.min=String(minimum);number.max=String(maximum);number.step=String(step);number.setAttribute('aria-label','时长（秒）');unit.textContent='s';unit.setAttribute('aria-hidden','true');valueBox.append(number,unit);
  for(let index=0;index<4;index++){const mark=document.createElement('span');mark.style.left=index/3*100+'%';mark.textContent=String(Math.round((minimum+index*(maximum-minimum)/3)/step)*step);ticks.append(mark);}
  track.append(input,ticks);row.append(track,valueBox);wrapper.append(caption,row);
  const show=()=>{input.max=String(maximum);input.value=String(seconds);const fraction=Math.max(0,Math.min(1,(seconds-minimum)/(maximum-minimum)));input.style.setProperty('--duration-fill',`calc(${fraction*100}% + var(--duration-thumb-width) * ${.5-fraction})`);input.setAttribute('aria-valuetext',seconds+' 秒');number.value=String(seconds);};show();
  config.settings.duration=seconds;
  const commit=()=>{if(config.settings.duration!==seconds){config.settings.duration=seconds;onChange();}};
  input.oninput=()=>{seconds=Number(input.value);show();};input.onchange=commit;
  number.onchange=()=>{if(number.value===''||!number.reportValidity()){show();return;}const value=Number(number.value);if(value!==seconds)seconds=Math.max(minimum,Math.round(value/step)*step);show();commit();};
  return wrapper;
 }

 const wrapper=document.createElement('label'),choices=spec.enum||[],values=choices.map(x=>typeof x==='object'?x.value:x),select=choices.length&&!unrestricted,input=document.createElement(select?'select':'input');
 const title=spec.displayName||spec.title||spec.label||spec.name;wrapper.textContent=title;input.setAttribute('aria-label',title);input.dataset.setting=spec.name;wrapper.append(input);
 const numeric=spec.type==='integer'||spec.type==='number'||spec.component==='slider'||typeof spec.min==='number'||typeof values[0]==='number';
 if(select)choices.forEach((x,i)=>input.add(new Option(typeof x==='object'?(x.displayName||x.label||x.value):String(x),String(i))));
 else {input.type=spec.type==='boolean'?'checkbox':numeric?'number':'text';if(!unrestricted){if(spec.min!==undefined)input.min=spec.min;if(spec.max!==undefined)input.max=spec.max;}input.step=unrestricted?'any':spec.step??(spec.type==='integer'?'1':'any');
  if(choices.length){const list=document.createElement('datalist');list.id='generation-options-'+crypto.randomUUID();for(const item of choices)list.append(new Option(typeof item==='object'?(item.displayName||item.label||item.value):String(item),String(typeof item==='object'?item.value:item)));input.setAttribute('list',list.id);wrapper.append(list);}
 }
 const value=config.settings[spec.name]??spec.default;
 if(select){input.value=String(Math.max(0,values.indexOf(value)));config.settings[spec.name]=values[Number(input.value)];}
 else if(input.type==='checkbox'){input.checked=Boolean(value);config.settings[spec.name]=input.checked;}
 else if(value!==undefined){input.value=value;config.settings[spec.name]=value;}
 input.onchange=()=>{if(!input.reportValidity())return;if(unrestricted&&input.type!=='checkbox'&&input.value==='')delete config.settings[spec.name];else config.settings[spec.name]=input.type==='checkbox'?input.checked:select?values[Number(input.value)]:input.type==='number'?Number(input.value):input.value;onChange();};
 return wrapper;
}
export function createSettingsPopover(anchor,title,onClose,{placement='below',onEscape=()=>false,resolveAnchor=null,aboveBoundary=null}={}){
 const root=document.createElement('div');root.className='dae-ui generation-settings-popover generation-form';root.id='generation-setting-'+crypto.randomUUID();root.setAttribute('role','dialog');root.setAttribute('aria-label',title);
 const heading=document.createElement('strong');heading.textContent=title;root.append(heading);document.body.append(root);anchor.setAttribute('aria-expanded','true');anchor.setAttribute('aria-controls',root.id);
 const settingsBar=anchor.dataset.setting==='parameters'?anchor.closest('.generation-prompt-settings'):null;
 let closed=false,offsetInBar;
 const releaseAnchor=()=>{if(anchor.getAttribute('aria-controls')===root.id){anchor.removeAttribute('aria-controls');anchor.setAttribute('aria-expanded','false');}};
 const currentAnchor=()=>{if(closed)return null;const next=resolveAnchor?resolveAnchor():anchor;if(!next?.isConnected||!next.getClientRects().length){close();return null;}if(next!==anchor){releaseAnchor();anchor=next;anchor.setAttribute('aria-expanded','true');anchor.setAttribute('aria-controls',root.id);}return anchor;};
 const place=event=>{if(event?.type==='scroll'&&root.contains(event.target))return;const current=currentAnchor();if(!current)return;const r=current.getBoundingClientRect(),bar=settingsBar?.getBoundingClientRect(),scale=bar&&settingsBar.offsetHeight?bar.height/settingsBar.offsetHeight:current.offsetWidth?r.width/current.offsetWidth:1,modelMenu=root.classList.contains('generation-model-popover'),triggerIcon=modelMenu?current.querySelector('.dae-table-icon'):null,optionIcon=modelMenu?root.querySelector('.generation-model-icon'):null;
  root.style.transformOrigin='top left';root.style.transform=`scale(${scale})`;root.style.maxWidth=Math.max(0,(innerWidth-16)/scale)+'px';
  if(modelMenu){const style=getComputedStyle(current);root.style.setProperty('--generation-model-font-size',parseFloat(style.fontSize)+'px');root.style.setProperty('--generation-model-weight',style.fontWeight);root.style.setProperty('--generation-model-scale','1');root.style.setProperty('--generation-model-gap',(parseFloat(style.columnGap)||7)+'px');const badge=current.querySelector('.generation-model-source');if(badge)root.style.setProperty('--generation-model-badge-font-size',parseFloat(getComputedStyle(badge).fontSize)+'px');root.style.setProperty('--generation-model-icon-size',(triggerIcon?.offsetWidth||18)+'px');}
  if(placement==='above'&&aboveBoundary&&scale>0){
   const {top,ceiling}=aboveBoundary(r);
   const available=Math.max(0,top-ceiling-16);
   root.style.maxHeight=available/scale+'px';
   root.style.paddingBlock=available/scale<80?'2px':'';
   root.style.visibility=available/scale<8?'hidden':'';
   root.style.left=abovePopoverLayout(r,{width:innerWidth,height:innerHeight},{width:root.offsetWidth*scale,height:0}).left+'px';
   // Keep the lower edge fixed even when asynchronous results change the height.
   root.style.transformOrigin='bottom left';
   root.style.bottom=innerHeight-top+8+'px';
   root.style.top='auto';
  }else if(placement==='above'){
   const position={left:r.left,top:r.top};
   if(bar&&scale){offsetInBar??=(r.left-bar.left)/scale;position.left=bar.left+offsetInBar*scale;}
   const alignment=triggerIcon&&optionIcon?{anchorCenter:triggerIcon.getBoundingClientRect().left+triggerIcon.getBoundingClientRect().width/2,iconOffset:optionIcon.getBoundingClientRect().left+optionIcon.getBoundingClientRect().width/2-root.getBoundingClientRect().left}:undefined;
   let layout=abovePopoverLayout(position,{width:innerWidth,height:innerHeight},{width:root.offsetWidth*scale,height:root.offsetHeight*scale},alignment);root.style.maxHeight=layout.maxHeight/scale+'px';root.style.paddingBlock=layout.maxHeight/scale<80?'2px':'';root.dataset.limited=String(layout.maxHeight/scale<80);layout=abovePopoverLayout(position,{width:innerWidth,height:innerHeight},{width:root.offsetWidth*scale,height:root.offsetHeight*scale},alignment);root.style.left=layout.left+'px';root.style.top=layout.top+'px';
  }else{root.style.left=Math.max(8,Math.min(r.left,innerWidth-root.offsetWidth*scale-8))+'px';root.style.top=Math.max(8,Math.min(r.bottom+8,innerHeight-root.offsetHeight*scale-8))+'px';}
 };
 const outside=e=>{const current=currentAnchor();if(current&&!root.contains(e.target)&&!current.contains(e.target))close();};
 const keys=e=>{if(e.key==='Escape'&&!e.isComposing&&e.keyCode!==229){e.preventDefault();e.stopPropagation();if(onEscape())return;const current=currentAnchor();close();current?.focus({preventScroll:true});}};
 function close(){if(closed)return;closed=true;observer.disconnect();document.removeEventListener('pointerdown',outside,true);document.removeEventListener('keydown',keys,true);document.removeEventListener('scroll',place,true);window.removeEventListener('resize',place);globalThis.removeEventListener('dae-canvas-layout',place);root.remove();releaseAnchor();onClose();}
 for(const name of ['pointerdown','mousedown','click','dblclick','keydown'])root.addEventListener(name,stopCanvasPropagation);
 root.addEventListener('wheel',e=>{if(!e.ctrlKey&&!e.metaKey)e.stopPropagation();},{passive:true});
 const observer=new ResizeObserver(place);observer.observe(root);document.addEventListener('pointerdown',outside,true);document.addEventListener('keydown',keys,true);document.addEventListener('scroll',place,{capture:true,passive:true});window.addEventListener('resize',place);globalThis.addEventListener('dae-canvas-layout',place);place();
 return {root,get anchor(){return anchor;},close,reposition:place};
}
