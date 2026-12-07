import {adapterFor} from '../../../canvas/creative_contract.mjs';
import {visibleTasks} from '../../../features/tasks/creative_tasks_model.mjs';

export function bindCanvasQueueTasks(host, active){
    const section=document.createElement('section');
    section.className='dae-ui dae-canvas-queue-tasks';
    section.setAttribute('aria-label','创作画布任务');
    const title=document.createElement('h3');
    title.textContent='创作画布任务';
    const list=document.createElement('ul');
    section.append(title,list);
    let signature='';
    function sync(){
        const popup=document.querySelector('[data-testid="queue-progress-overlay"], [data-testid="job-history-sidebar"]');
        if(!active()||!popup?.getClientRects().length){section.remove();return;}
        const tasks=[];
        for(const node of host.nodes(host.graph())){
            for(const task of adapterFor(node)?.tasks?.(node)||[]){
                if(['queued','running','paused','recovery','error'].includes(task.state)){
                    tasks.push({...task,id:node.id+':'+task.id,nodeTitle:node.title,detail:task.detail||({queued:'等待派发',running:'处理中',paused:'已暂停',recovery:'待核实',error:'失败'})[task.state]});
                }
            }
        }
        const names=new Map(tasks.map(task=>[task.id,task.nodeTitle]));
        const rows=visibleTasks(tasks);
        const next=JSON.stringify(rows.map(row=>[row,names.get(row.id)]));
        if(next!==signature){
            signature=next;
            list.replaceChildren(...rows.map(row=>{
                const item=document.createElement('li'),tag=document.createElement('strong'),detail=document.createElement('span');
                const name=names.get(row.id);
                tag.textContent=name&&name!==row.label?name+' · '+row.label:row.label;
                detail.textContent=row.text;
                item.append(tag,detail);
                return item;
            }));
        }
        if(!rows.length){section.remove();return;}
        if(section.parentElement!==popup)popup.insertBefore(section,popup.firstElementChild?.nextSibling??null);
    }
    const timer=setInterval(sync,500);
    return ()=>{clearInterval(timer);section.remove();};
}
