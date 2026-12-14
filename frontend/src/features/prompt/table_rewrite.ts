import {chooseRewriteTemplate, imageExpansionRule, REWRITE_TASKS, REWRITE_TEMPLATES, rewriteOptions, rewriteTemplateId} from './rewrite_templates.js';

type Config = {kind?:string,mode?:string,settings?:{duration?:number}};
type Choice = {template?:string,task?:string,duration?:number};
const modes:Record<string,string> = {
    image2image:'image-edit',omni2video:'reference',image2video:'reference',mixed2video:'reference',audio2video:'reference'
};
export function tableRewriteChoice(configs:Config[], choice:Choice={}) {
    const kinds=new Set(configs.map(c=>c.kind));
    const inferred=kinds.size===1?REWRITE_TEMPLATES.find(t=>t.purpose===configs[0]?.kind):undefined;
    const template=REWRITE_TEMPLATES.find(t=>t.id===choice.template)??inferred??REWRITE_TEMPLATES[0];
    const state:Parameters<typeof chooseRewriteTemplate>[0]={};
    chooseRewriteTemplate(state,template.id);
    const linked=configs.filter(c=>c.kind===template.purpose);
    const tasks=new Set(linked.map(c=>modes[c.mode||'']||c.mode));
    const task=choice.task||(tasks.size===1?[...tasks][0]:undefined);
    if(task&&REWRITE_TASKS.some(t=>t.purpose===template.purpose&&t.id===task))state.rewriteTask=task;
    const durations=new Set(linked.map(c=>c.settings?.duration));
    const duration=choice.duration??(durations.size===1?[...durations][0]:undefined);
    if(template.purpose==='video'&&duration!==undefined)state.rewriteDuration=Number(duration);
    return {template:rewriteTemplateId(state),purpose:template.purpose,...rewriteOptions(state)!};
}

const instructions:Record<string,string>={
    text2image:'用自然段描述单幅画面，按主体、空间布局、材质颜色、光线和构图组织，画面文字保留原语言。',
    'image-edit':'用编辑指令明确修改对象、位置和效果，保持其余内容和身份不变。',
};
// Keep legacy image requests intact. MiniMax shares the standalone rewrite protocol.
export function tableRewriteInput(configs:Config[],choice:Choice,extra:string){
    const profile=tableRewriteChoice(configs,choice);
    const {task,duration,purpose,strength,version}=profile;
    const timed=['frames2video','lastImage2video'].includes(task);
    if((timed||duration!==undefined)&&!(duration&&duration>0&&duration<=120))
        throw new Error('请填写实际目标视频时长（大于 0 且不超过 120 秒）');
    if(purpose==='video'){
        return {purpose,requirements:extra.trim(),rewrite:{version,task,strength,...(duration!==undefined?{duration}:{})}};
    }
    const label=REWRITE_TEMPLATES.find(t=>t.id===profile.template)!.label;
    const rule=strength==='expand'?imageExpansionRule(task):'仅整理已有信息、消除重复，保留原意，不新增画面事实。';
    const requirements=[label,REWRITE_TASKS.find(t=>t.id===task)!.label,instructions[task],duration?'目标时长 '+duration+' 秒。':'',rule,extra.trim()].filter(Boolean).join('\n');
    return {purpose,requirements};
}
