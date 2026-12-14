import {TEXT_TEMPLATES,DEFAULT_TEXT_INSTRUCTION,processingInstruction} from './text_templates.js';
export const REWRITE_TEMPLATES = [
    {id:'qwen-faithful',label:'Qwen Image · 润色提示词',purpose:'image',strength:'faithful'},
    {id:'qwen-expand',label:'Qwen Image · 扩写提示词',purpose:'image',strength:'expand'},
    {id:'minimax-faithful',label:'MiniMax H3 · 润色提示词',purpose:'video',strength:'faithful'},
    {id:'minimax-expand',label:'MiniMax H3 · 扩写提示词',purpose:'video',strength:'expand'},
] as const;

export const REWRITE_TASKS = [
    {id:'text2image',label:'文生图',purpose:'image'},
    {id:'image-edit',label:'图片编辑',purpose:'image'},
    {id:'text2video',label:'文生视频',purpose:'video'},
    {id:'singleImage2video',label:'首帧',purpose:'video'},
    {id:'frames2video',label:'首尾帧',purpose:'video'},
    {id:'lastImage2video',label:'尾帧',purpose:'video'},
    {id:'reference',label:'全能参考',purpose:'video'},
] as const;

interface RewriteState {
    purpose?:string;videoTarget?:string;rewriteStrength?:string;rewriteTask?:string;rewriteDuration?:number;
    instruction?:string;manualInstruction?:string;slotInstruction?:string;
}

export function rewriteTemplateId(state:RewriteState) {
    if(!state.rewriteStrength)return '';
    return REWRITE_TEMPLATES.find(t=>t.purpose===state.purpose&&t.strength===state.rewriteStrength&&
        (t.purpose==='image'||state.videoTarget==='minimax'))?.id||'';
}

export function chooseRewriteTemplate(state:RewriteState,id:string) {
    const template=REWRITE_TEMPLATES.find(t=>t.id===id);
    if(!template)return;
    const previous=state.purpose;
    const field=state.slotInstruction===undefined?'instruction':'manualInstruction';
    const old=state[field];
    const defaults={...state};delete defaults.instruction;delete defaults.rewriteStrength;
    if(!state.rewriteStrength&&(old===DEFAULT_TEXT_INSTRUCTION||TEXT_TEMPLATES.some(t=>t.text===old)||old===TEXT_TEMPLATES.map(t=>t.text).join('\n')||old===processingInstruction(defaults)))state[field]='';
    // On the first explicit switch, keep the user's saved requirements intact.
    state.purpose=template.purpose;
    if(template.purpose==='video')state.videoTarget='minimax';
    state.rewriteStrength=template.strength;
    if(previous!==state.purpose||!REWRITE_TASKS.some(t=>t.purpose===state.purpose&&t.id===state.rewriteTask))
        state.rewriteTask=state.purpose==='image'?'text2image':'text2video';
}

export function rewriteOptions(state:RewriteState) {
    if(!rewriteTemplateId(state))return undefined;
    const task=state.rewriteTask||(state.purpose==='image'?'text2image':'text2video');
    return {version:1,strength:state.rewriteStrength,task,
        ...(state.rewriteDuration!==undefined&&state.purpose==='video'?{duration:state.rewriteDuration}:{})};
}

// Request-only guidance. Keep user drafts, linked instructions and restored snapshots untouched.
export function imageExpansionRule(task:string) {
    const target=task==='text2image'
        ? '仅围绕已明确的主体，具体描述主体在画面中的位置、受光方向或已知材质的表面质感，至少选一项。'
        : task==='image-edit'
        ? '仅细化指定对象的目标效果，说明修改边界、与周围的衔接或如何保留原有明暗层次，至少选一项。不得扩大修改范围。'
        : '';
    return target ? '原文和用户补充要求中的限制优先。允许扩写时，在正文中至少补充一条具体可见的细节，不能只改写措辞或重复限制。'
        +target+'不新增人物、物体或产品特征，不推测未见画面或引用内容。只有引用、信息不足或限制不允许时，不强行增补。' : '';
}
