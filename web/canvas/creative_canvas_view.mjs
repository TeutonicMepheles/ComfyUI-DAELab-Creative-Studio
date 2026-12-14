import {creationSection,orderedCreationEntries} from './creation_menu.js';
import {collectionFor,GROUP_TYPE,expandGroupSelection,remapGroupMembers,suppressGroupSlots} from '../features/groups/material_group_model.mjs';
import {adapterFor,deletionWarning} from './creative_contract.mjs';
import {materialDropSnapshot,acceptsMaterialDrop,materialDropCount} from './creative_material_drop.mjs';
import {createTaskCapsules} from '../features/tasks/creative_tasks.mjs';
import {bindPanelContext} from '../ui/creative_panel_context.mjs?v=20260930-public-layout4';
import {isPanelActive} from '../ui/creative_panel_state.mjs?v=20261013-active-state';
import {wheelViewport,copySnapshot,readSnapshot,hasCanvasTextSelection,clearCanvasTextSelection} from './creative_navigation.mjs';
import {createCaretReveal} from './creative_focus_reveal.js';
import {UPLOAD_TYPE,mediaKind,readAsset} from '../features/assets/media_upload_model.mjs';
import {MATERIAL_SLOT,uploadKind,sourceSlots,outputSlots,resolveOutput,targetChoices,outputSelector,inputSelector,unifiedNode,inputSlots,acceptsTargetType} from './creative_connections.mjs';
import {menuItems,canConnectDefinition,matchingSlot} from './creative_canvas_catalog.mjs';
import {bindCreativeField} from '../ui/creative_field.mjs';
import {createAssetLibrary} from '../features/assets/asset_library.mjs?v=20261022-favorite1';
import {registerAsset} from '../application/asset_library_service.js';
import {assetURL} from '../features/assets/media_upload_model.mjs';
import {connectTableOutput,outputPosition} from './creative_output.mjs';
import {createCreativeButton,bindCreativeButton} from '../ui/creative_button.mjs';
import {canvasState,cardState,supportedNode,workspaceNode,cardWidth,initialCardSize,zoomAt,socketCompatible,graphLinks} from './creative_canvas_model.mjs?v=20260929-layout1';

const el=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text)e.textContent=text;return e;};
const button=(text,action)=>{const b=el('button','',text);b.type='button';b.onclick=action;return b;};
const categoryIcon=item=>{const icon=el('i','dae-creative-icon');icon.style.setProperty('--dae-icon',`url("${new URL(`../design/vendor/remixicon/${item.icon}.svg`,import.meta.url).href}")`);icon.setAttribute('aria-hidden','true');return icon;};
const value=(n,name)=>n.widgets?.find(w=>w.name===name)?.value;
// Compare live DOM/IDL values, not a cached model: outside updates still repair
// themselves on the next poll; equal serialized values need no assignment.
function setViewProperty(target,key,next){if(target[key]!==next)target[key]=next;}
function setViewAttribute(target,key,next){if(target.getAttribute(key)!==next)target.setAttribute(key,next);}
const SLOT_MAGNET_RADIUS=32;
const previewFor=n=>adapterFor(n)?.preview?.(n)||{};
// Lease the actual panel, not a clone: Vue Teleports, callbacks and editor history stay alive.
export function leasePanel(panel,target,buttons=[],fields=[]) {
    const parent=panel.parentNode, marker=document.createComment('DAELAB creative panel return');
    if(parent)parent.insertBefore(marker,panel);
    target.append(panel);
    const unbind=[...buttons.filter(b=>panel.contains(b)).map(bindCreativeButton),...fields.filter(f=>panel.contains(f)).map(bindCreativeField)];
    const cleanup=()=>unbind.forEach(release=>release());
    const release=()=>{cleanup();panel.querySelectorAll('video,audio').forEach(m=>m.pause());if(marker.parentNode)marker.replaceWith(panel);else if(parent?.isConnected)parent.append(panel);};
    release.abandon=()=>{cleanup();marker.remove();};return release;
}

// Undo recreates DOM widgets while the native graph renderer may be unmounted.
// A supplied root is ready to lease even before its first document attachment.
export function attachCardPanel(c,owner) {
    const panel=owner?.root;
    if(!panel||panel.parentNode===c.body||panel.closest('dialog'))return false;
    if(c.panel===panel)c.release?.abandon?.();else c.release?.();
    c.body.replaceChildren();c.panel=panel;c.release=leasePanel(panel,c.body,owner?.buttons,owner?.fields);
    if(c.openEditor&&owner?.workspaceControls){
        owner.workspaceControls.append(c.openEditor);
        const release=c.release;
        c.release=()=>{c.element.append(c.openEditor);release();};
        c.release.abandon=()=>{c.element.append(c.openEditor);release.abandon();};
    }
    return true;
}

/** @param {import("../contracts/canvas_host.js").CanvasHostPort} host */
export function createCreativeCanvas(host,{onExit=()=>{}}={}) {
    if(!host?.history)throw new TypeError('Creative Canvas requires the host port');
    const {history}=host;
    const root=el('section','dae-creative');root.setAttribute('aria-label','创作画布');root.tabIndex=-1;
    const grid=el('div','dae-creative-grid'),world=el('div','dae-creative-world');
    const wires=document.createElementNS('http://www.w3.org/2000/svg','svg');wires.classList.add('dae-creative-wires');world.append(wires);
    const status=el('div','dae-creative-status','中键拖动 · 左键框选 · 滚轮上下 · Shift 滚轮左右 · Ctrl 滚轮缩放 · Ctrl+G 打组 · Ctrl+Z 撤销 · Ctrl+C/V 复制粘贴 · Del 删除');status.setAttribute('role','status');
    const empty=el('div','dae-creative-empty');empty.append(el('strong','','从一个素材开始'),el('span','','拖入图片或视频，或双击空白处添加节点'));
    const marquee=el('div','dae-creative-marquee');marquee.hidden=true;root.append(marquee);
    const materialDropHint=el('div','dae-material-drop-hint','松开填入此列');materialDropHint.hidden=true;root.append(materialDropHint);
    let materialDropElements=[];
    const zoom=el('div','dae-creative-zoom'),zoomLabel=el('span','','100%');
    root.append(grid,world,status,empty,zoom);document.body.append(root);
    let graph=host.graph(),state=canvasState(graph),selected=new Set(),pending=null,picker=null,visible=false,drag=null;
    const portStarts=new WeakMap();let magneticPort=null,wireSource=null;let pointerPoint=null,pasteCount=0;
    const wirePaths=new Map(),wireGeometry=new WeakMap();
    let layoutFrame=0,viewportFrame=0,renderedZoom;
    function flushLayout(){
        cancelAnimationFrame(layoutFrame);layoutFrame=0;root.dispatchEvent(new Event('dae-canvas-layout',{bubbles:true}));
        // Layout owners restore member positions before wire anchors are measured.
        drawWires();
    }
    function queueLayout(){if(!layoutFrame&&!viewportFrame&&visible)layoutFrame=requestAnimationFrame(flushLayout);}
    const reducedMotion=matchMedia('(prefers-reduced-motion:reduce)');let wireFrame=0,hoverPoint=null;
    function animateWires(){if(!wireFrame&&visible)wireFrame=requestAnimationFrame(()=>{
        wireFrame=0;
        let paintHover=null,portShifts=null;
        if(hoverPoint&&!drag){
            const {x,y}=hoverPoint,magnet=measureMagnet(nearestPort(x,y),hoverPoint);
            const incoming=selectedLink??nearestIncoming(graphLinks(graph),x,y)?.id??null;
            portShifts=magnet.shifts;paintHover=()=>{paintMagnet(magnet);setIncomingWire(incoming);};
        }
        // Read every port/path/card before magnetic and wire styles invalidate layout.
        hoverPoint=null;drawWires(paintHover,portShifts);
    });}
    const cards=new Map(),layers=new WeakMap(),cardOwners=new WeakMap();let topLayer=1,selectedLink=null,addPoint=null,pickerConnection=null,pickerAnchor=null,workspace=null;
    const caretReveal=createCaretReveal({
        root,
        tabOcclusion(){
            if(!status.isConnected||status.parentElement!==root)return null;
            const rect=status.getBoundingClientRect();
            return rect.width>0&&rect.height>0?rect:null;
        },
        tabDockOcclusion(){
            const dock=assetLibrary.dock;
            if(!dock?.isConnected||dock.parentElement!==root||dock.hidden)return null;
            const rect=dock.getBoundingClientRect();
            return rect.width>0&&rect.height>0?rect:null;
        },
        tabTopOcclusion(){
            if(!zoom.isConnected||zoom.parentElement!==root)return null;
            const rect=zoom.getBoundingClientRect();
            return rect.width>0&&rect.height>0?rect:null;
        },
        owner(editor){
            const identity=cardOwners.get(editor.closest('.dae-creative-card')),c=identity?.card;
            if(!c)return null;
            const ownerGraph=graph,ownerState=state,ownerPanel=c.panel,ownerRelease=c.release,ownerNode=identity.node;
            return {isCurrent:()=>visible&&!workspace&&!drag&&graph===ownerGraph&&host.graph()===ownerGraph&&state===ownerState
                &&ownerGraph.extra?.daelabCreativeCanvasV1===ownerState&&cards.get(c.node.id)===c
                &&ownerNode!=null&&ownerGraph.getNodeById(c.node.id)===ownerNode
                &&cardOwners.get(c.element)===identity&&c.panel===ownerPanel&&c.release===ownerRelease
                &&isPanelActive(c.node)&&!c.body.hidden&&!c.body.inert&&c.element.contains(c.body)
                &&root.contains(c.element)&&c.body.contains(editor)};
        },
        pan({dx,dy}){state.viewport.x-=dx;state.viewport.y-=dy;navigate();},
    });
    const dirty=()=>{host.changed(graph);};
    const message=text=>{status.textContent=text;};
    const assetLibrary=createAssetLibrary(root,{
        onCreate:()=>choose({x:root.clientWidth/2,y:Math.max(32,root.clientHeight-350)},null,assetLibrary.dock.querySelector('.dae-library-create')),
        onAdd:async(entry,signal)=>{
            const owner=graph,ownerState=state,documentId=String(graph.id||'unsaved');if(!visible||owner!==host.graph())return;
            if(entry.kind!=='text'){
                const response=await host.fetchAsset(assetURL(entry.asset),{method:'HEAD',signal});
                if(!response.ok)throw new Error('原素材文件已失效，请重新上传后收藏');
            }
            const input=entry.kind==='text'?{kind:'text',name:entry.name,text:entry.text}:{kind:entry.kind,name:entry.name,asset:entry.asset};
            const registration=await registerAsset({...input,source:{operation:'favorite-reuse',documentId,sourceAssetId:entry.assetId}},signal);
            if(signal.aborted||!visible||graph!==owner||host.graph()!==owner||state!==ownerState||String(graph.id||'unsaved')!==documentId)return;
            history.begin();let node;
            try{
                node=createNode(entry.kind==='text'?'DAELAB.TextInput':UPLOAD_TYPE,{x:root.clientWidth/2-120,y:Math.max(60,root.clientHeight/4)});
                if(!node)throw new Error('素材节点未加载，请刷新 ComfyUI 后重试');
                const widget=node.widgets?.find(w=>w.name===(entry.kind==='text'?'text':'asset_data'));
                if(!widget)throw new Error('素材节点格式不兼容');
                widget.value=entry.kind==='text'?entry.text:JSON.stringify({...entry.asset,...registration.asset,id:crypto.randomUUID()});
                if(entry.kind==='text')node.properties.studioTextAsset={assetId:registration.assetId,contentSha256:registration.contentSha256,byteSize:registration.byteSize};
                widget.callback?.(widget.value);node.title=entry.name;adapterFor(node)?.refresh?.(node);
                dirty();sync();select(node);
            }catch(error){if(node){host.removeNode(graph,node);delete state.cards[node.id];dirty();sync();}throw error;}
            finally{history.end();}
        },
    });
    const canConnectOutput=node=>adapterFor(node)?.canConnectOutput?.(node)!==false;
    function compactCard(c){const limit=adapterFor(c.node)?.compactWidth,width=typeof limit==='function'?limit(c.node):limit;return Boolean(width&&c.layout.width*state.viewport.zoom<width&&workspace?.c!==c);}
    function viewport(){
        cancelAnimationFrame(viewportFrame);viewportFrame=0;
        if(magneticPort)setMagnet(null);
        const v=state.viewport;
        world.style.transform=`translate(${v.x}px,${v.y}px) scale(${v.zoom})`;
        grid.style.backgroundPosition=`${v.x}px ${v.y}px`;
        if(renderedZoom!==v.zoom){
            renderedZoom=v.zoom;
            root.style.setProperty('--dae-canvas-zoom',String(v.zoom));
            root.style.setProperty('--dae-canvas-inverse-zoom',String(1/v.zoom));
            grid.style.backgroundSize=`${24*v.zoom}px ${24*v.zoom}px`;
            setViewProperty(zoomLabel,'textContent',`${Math.round(v.zoom*100)}%`);
            for(const c of cards.values())if(c.element.dataset.compact!==String(compactCard(c)))update(c);
        }
    }
    function navigate(){
        history.updateViewport(state.viewport);
        if(viewportFrame)return;
        // A pending layout must measure the new transform, never the preceding view.
        cancelAnimationFrame(layoutFrame);layoutFrame=0;
        // Only the Studio viewport moved. hide() redraws the native canvas on return.
        viewportFrame=requestAnimationFrame(()=>{viewport();flushLayout();});
    }
    function setZoom(factor){caretReveal.suspend();state.viewport=zoomAt(state.viewport,{x:root.clientWidth/2,y:root.clientHeight/2},factor);navigate();}
    zoom.append(button('−',()=>setZoom(0.8)),zoomLabel,button('+',()=>setZoom(1.25)),button('适应',fit));
    function fit(){
        caretReveal.suspend();
        const list=[...cards.values()];if(!list.length){state.viewport={x:60,y:60,zoom:.8};navigate();return;}
        const minX=Math.min(...list.map(c=>c.layout.x-(unifiedNode(c.node||{})?60:0))),minY=Math.min(...list.map(c=>c.layout.y));
        const maxX=Math.max(...list.map(c=>c.layout.x+c.layout.width+(unifiedNode(c.node||{})?60:0))),maxY=Math.max(...list.map(c=>c.layout.y+c.element.offsetHeight));
        // Reserve restored single-line capsules even when the current zoom hides them.
        const headroom=Math.max(50,...list.map(c=>c.tasks&&!c.tasks.root.hidden?Math.max(c.tasks.root.offsetHeight,c.tasks.root.childElementCount*41+3)+40:50));
        const z=Math.max(.15,Math.min(1,(root.clientWidth-100)/(maxX-minX),(root.clientHeight-headroom-100)/(maxY-minY)));
        state.viewport={x:50-minX*z,y:headroom-minY*z,zoom:z};navigate();
    }
    function paintSelection(){
        for(const c of cards.values()){
            const active=selected.has(c.node.id);
            setViewProperty(c.element.dataset,'selected',String(active));
            if(c.surface&&c.surface.classList.contains('dae-creative-selection-active')!==active)c.surface.classList.toggle('dae-creative-selection-active',active);
            const suppressed=suppressGroupSlots(host.nodes(graph),c.node,selected);
            setViewProperty(c.element.dataset,'slotsSuppressed',String(suppressed));
            setViewProperty(c.ports,'inert',suppressed);
            if(suppressed&&c.ports.contains(magneticPort))setMagnet(null);
        }
        queueLayout();
    }
    function raise(node){
        if(layers.get(node)===topLayer)return;
        const group=node.type===GROUP_TYPE?node:host.nodes(graph).find(n=>n.type===GROUP_TYPE&&(n.properties.members||[]).includes(node.id));
        const ids=expandGroupSelection(graph,[group?.id??node.id],host.nodes(graph));
        if(group&&group!==node){ids.delete(node.id);ids.add(node.id);}
        for(const id of ids){const c=cards.get(id);if(c){layers.set(c.node,++topLayer);c.element.style.zIndex=String(topLayer);}}
    }
    function select(node,{toggle=false,preserve=false}={}){selectedLink=null;if(!node)selected.clear();else if(toggle){if(selected.has(node.id))selected.delete(node.id);else selected.add(node.id);}else if(!preserve||!selected.has(node.id)){selected.clear();selected.add(node.id);}if(node&&selected.has(node.id)){
            if(node.type===GROUP_TYPE)for(const id of node.properties.members||[])selected.delete(id);
            else for(const owner of host.nodes(graph))if(owner.type===GROUP_TYPE&&(owner.properties.members||[]).includes(node.id))selected.delete(owner.id);
            raise(node);
        }paintSelection();}
    function startCardDrag(c,e){
        if(e.button!==0||drag||e.shiftKey||e.ctrlKey||e.metaKey)return false;
        if(e.target.closest('.dae-column-divider,[role=separator]'))return false;
        if(e.target.closest('button,input,textarea,select,a,label,video,audio,[contenteditable],[role=slider],td,th,.dae-creative-ports,.dae-column-slot,.dae-creative-width-handle,.video-task-prompt,.dae-edit-stage,.dae-edit-timeline,.gr-panel,.gr-local-menu,.gr-create-selection'))return false;
        if(!selected.has(c.node.id))select(c.node);
        const ids=expandGroupSelection(graph,selected,host.nodes(graph));
        const locked=host.nodes(graph).some(node=>node.type===GROUP_TYPE&&node.properties.locked&&(ids.has(node.id)||(node.properties.members||[]).some(id=>ids.has(id))));
        if(locked){message('所选节点包含锁定素材组，未移动');return false;}
        const originals=[...ids].map(id=>cards.get(id)).filter(Boolean).map(card=>({card,x:card.layout.x,y:card.layout.y}));
        if(!originals.length)return false;
        e.preventDefault();
        raise(c.node);root.focus({preventScroll:true});
        const owners=host.nodes(graph).filter(node=>node.type===GROUP_TYPE&&!ids.has(node.id)&&(node.properties.members||[]).some(id=>ids.has(id))).map(node=>({node,members:[...node.properties.members]}));
        drag={kind:'card',x:e.clientX,y:e.clientY,pointer:e.pointerId,originals,ids,owners,moved:false};
        return true;
    }
    function finishCardDrag(cancel=false){
        const current=drag;if(current?.kind!=='card')return;
        drag=null;
        if(current.moved){
            if(cancel){
                for(const owner of current.owners)owner.node.properties.members=owner.members;
                for(const {card,x,y} of current.originals){card.layout.x=x;card.layout.y=y;}
                if(current.owners.length)paintSelection();
                syncPositions(current.ids);
            }
            else for(const item of current.originals)item.card.node.properties.daelabLayoutRevision=(item.card.node.properties.daelabLayoutRevision||0)+1;
            dirty();history.end();drawWires();
        }
        if(root.hasPointerCapture(current.pointer))root.releasePointerCapture(current.pointer);
    }
    function connect(node,index,side){
        if(side==='output'){pending={node,index};message(`已选择 ${node.title} 的 ${node.outputs[index].name}，点击目标输入连接；Esc 取消`);return;}
        if(!pending){message('请先点击来源卡片的输出接口');return;}
        const source=pending;pending=null;
        if(!canConnectOutput(source.node))return;
        const output=resolveOutput(source.node,source.index,node.inputs?.[index]?.type);
        if(source.node===node||output<0||!acceptsTargetType(source.node,node.type)){message('素材与目标接口不兼容，未更改连线');return;}
        // Replacement is explicit; existing connections are never silently discarded.
        if(node.inputs[index].link!=null&&!window.confirm('该输入已有连接，替换为新连接？'))return;
        const link=host.connect(graph,source.node,output,node,index);
        if(link&&source.node.type==='DAELAB.Table'&&['DAELAB.ImageGenerate','DAELAB.VideoGenerate','DAELAB.LibTV.VideoGenerate'].includes(node.type)){const layout=cardState(state,node);layout.attachedTableId=source.node.id;}
        message(link?'已连接，可在当前画布继续操作':'连接未建立，请检查接口类型');dirty();sync();return link;
    }
    function ports(c){
        const inputs=inputSlots(c.node),outputs=outputSlots(c.node);
        const signature=JSON.stringify([uploadKind(c.node),c.layout.portsExpanded,inputs,outputs,c.node.inputs?.map(i=>[i.name,i.type,i.link]),c.node.outputs?.map(o=>[o.name,o.type,o.links])]);
        if(c.portSignature===signature)return;c.portSignature=signature;c.ports.replaceChildren();
        for(const side of ['input','output']){
            const group=el('div');group.dataset.side=side;c.ports.append(group);
            const material=c.node.type===UPLOAD_TYPE,unified=unifiedNode(c.node);
            const indices=side==='input'?inputs:outputs;
            const entries=unified?(indices.length?[[MATERIAL_SLOT,{name:side==='input'?'输入':'输出',type:'*',link:indices.some(i=>c.node.inputs?.[i]?.link!=null)?1:null,links:c.node.outputs?.flatMap(o=>o.links||[])}]]:[]):indices.map(i=>[i,c.node[side==='input'?'inputs':'outputs'][i]]);
            for(const [i,p] of entries){
                if(side==='input'&&p.widget&&p.link==null)continue;
                if(material&&!uploadKind(c.node)&&side==='input'&&p.link==null)continue;
                const b=button(unified?'+':'',()=>{});if(unified)b.classList.add('dae-material-slot');
                b.disabled=material&&!uploadKind(c.node);
                // A magnetic hit may originate on the port wrapper; do not also start a group drag.
                const dropOutput=side==='output'&&adapterFor(c.node)?.dropOutput?.(c.node);
                const startWire=e=>{if(e.button!==0||drag||suppressGroupSlots(host.nodes(graph),c.node,selected))return;e.stopImmediatePropagation();e.preventDefault();
                    if(side==='output'&&!dropOutput&&!canConnectOutput(c.node))return;
                    const links=graphLinks(graph).filter(link=>side==='input'?link.target_id===c.node.id&&(i===MATERIAL_SLOT||link.target_slot===i):link.origin_id===c.node.id&&(i===MATERIAL_SLOT||link.origin_slot===i));
                    if(side==='input'&&links.length){const link=links.find(link=>link.id===selectedLink)||(links.length===1?links[0]:nearestIncoming(links,e.clientX,e.clientY));if(!link){message('请沿要断开的连线靠近接收端，再拖动圆点');return;}closePicker();selectWire(link.id);setMagnet(null);root.focus();drag={kind:'detach',id:link.id,x:e.clientX,y:e.clientY,point:{x:e.clientX,y:e.clientY}};setMagnet(b);root.setPointerCapture(e.pointerId);drawWires();return;}
                    closePicker();select(c.node);root.focus();drag={kind:'wire',node:c.node,index:i,side,slot:p,dropOutput,mediaKind:material?uploadKind(c.node):null,x:e.clientX,y:e.clientY};setWireSource(b);root.setPointerCapture(e.pointerId);
                };portStarts.set(b,startWire);b.addEventListener('pointerdown',startWire);
                b.dataset.side=side;b.dataset.slot=String(i);b.dataset.linked=String(side==='input'?p.link!=null:!!p.links?.length);b.title=`${p.name} · ${p.type}`;
                if(unified)b.title=b.disabled?'上传素材后可连接':side==='input'?'拖入素材，自动匹配用途':'拖到目标节点，自动匹配用途';
                if(side==='input'&&b.dataset.linked==='true'){b.textContent='●';b.title='沿目标连线靠近此接收端，拖开以断开高亮连线';}
                const outputLabel=side==='output'&&unified?adapterFor(c.node)?.outputLabel:null;
                if(outputLabel)b.title=outputLabel;
                if(dropOutput)b.title='拖出以创建生成结果节点';
                b.setAttribute('aria-label',`${c.node.title} ${side==='input'?'输入':'输出'} ${outputLabel||p.name}`);group.append(b);
            }
        }
    }
    const outputPending=new WeakSet();let suppressSourceClick=false;
    root.addEventListener('click',e=>{if(suppressSourceClick){suppressSourceClick=false;e.preventDefault();e.stopImmediatePropagation();}},true);
    function clearMaterialPorts(c){
        for(const entry of c.materialPorts?.values()||[]){entry.original.classList.remove('dae-projected-source');if(magneticPort===entry.port)setMagnet(null);entry.port.remove();}
        c.materialPorts?.clear();
        for(const original of c.suppressedColumnSources||[])original.classList.remove('dae-projected-source');
        c.suppressedColumnSources?.clear();
    }
    function projectMaterialPorts(c){
        const adapter=adapterFor(c.node),targets=typeof adapter?.projectedMaterialTargets==='function'?adapter.projectedMaterialTargets(c.node):adapter?.materialTargets?.(c.node);
        const allEntries=[...(targets||[]).map(target=>({...target,side:'input'})),...(adapter?.materialSources?.(c.node)||[]).map(source=>({...source,side:'output'}))];
        const anchorFor=entry=>entry.anchorElement||entry.element.closest('th')||entry.element;
        const inputAnchors=new Set(allEntries.filter(entry=>entry.side==='input'&&entry.project!==false).map(anchorFor));
        const suppressed=new Set();
        // One effective receiving Slot per column. Snapshot export remains in
        // the column menu; do not project a second output button over its input.
        const entries=allEntries.filter(entry=>{if(entry.side==='output'&&entry.project!==false&&inputAnchors.has(anchorFor(entry))){suppressed.add(entry.element);if(!entry.element.classList.contains('dae-projected-source'))entry.element.classList.add('dae-projected-source');return false;}return true;});
        for(const original of c.suppressedColumnSources||[])if(!suppressed.has(original))original.classList.remove('dae-projected-source');
        c.suppressedColumnSources=suppressed;
        if(!entries.length&&!c.materialPorts?.size)return;
        // Existing input projections have no setup writes. Measure this stable
        // pass before painting; creation and source hiding keep their old order.
        const anchors=new Map(),seen=new Set(),measurements=[];
        const batch=entries.every(entry=>{
            if(entry.project===false)return true;
            const original=entry.element,projected=c.materialPorts?.get(original);
            if(entry.side!=='input'||!projected||seen.has(original))return false;
            const anchor=entry.anchorElement||original.closest('th')||original;
            if(projected.port.parentElement!==c.element||c.body.contains(projected.port)||!c.body.contains(original)||!c.body.contains(anchor)||!entry.clipElement||!c.body.contains(entry.clipElement))return false;
            seen.add(original);anchors.set(entry,anchor);return true;
        });
        const paint=m=>{
            const {port}=m;
            if(port.hidden!==m.hidden)port.hidden=m.hidden;
            if(port.disabled!==m.disabled)port.disabled=m.disabled;
            if(port.style.left!==m.left||port.style.getPropertyPriority?.('left'))port.style.left=m.left;
            if(port.style.top!==m.top||port.style.getPropertyPriority?.('top'))port.style.top=m.top;
            if(port.getAttribute('aria-label')!==m.label)port.setAttribute('aria-label',m.label);
            if(port.title!==m.title)port.title=m.title;
        };
        c.materialPorts??=new Map();const current=new Set(),bounds=c.element.getBoundingClientRect(),zoom=visible?wires.getScreenCTM().a:state.viewport.zoom;
        try{
        for(const entry of entries){
            if(entry.project===false)continue;
            const original=entry.element,anchor=batch?anchors.get(entry):entry.anchorElement||original.closest('th')||original;
            if(!c.body.contains(original))continue;
            current.add(original);let projected=c.materialPorts.get(original);
            if(!projected){const port=button('+',()=>{});port.className='dae-material-slot dae-column-slot';port.dataset.side=entry.side;port.dataset.materialColumnSlot='true';c.element.append(port);projected={original,port};c.materialPorts.set(original,projected);
                if(entry.side==='input'){const focus=e=>{if(e.button!==0)return;e.preventDefault();e.stopImmediatePropagation();select(c.node);port.focus({preventScroll:true});const index=projected.entry.inputIndex,linkId=c.node.inputs?.[index]?.link;if(linkId==null)return;const link=graphLinks(graph).find(link=>link.id===linkId);if(!link)return;closePicker();selectWire(link.id);root.focus();drag={kind:'detach',id:link.id,x:e.clientX,y:e.clientY,point:{x:e.clientX,y:e.clientY}};setMagnet(port);root.setPointerCapture(e.pointerId);drawWires();};portStarts.set(port,focus);port.addEventListener('pointerdown',focus);}
            }
            projected.entry=entry;const {port}=projected;
            if(entry.side==='input')port.dataset.materialTarget=entry.key;
            port.dataset.linked=String(entry.inputIndex>=0&&c.node.inputs?.[entry.inputIndex]?.link!=null);
            if(entry.side==='input')port.textContent=port.dataset.linked==='true'?'●':'+';
            if(entry.side==='output')original.classList.add('dae-projected-source');
            let clipElement=entry.clipElement;
            if(!clipElement)for(let parent=anchor.parentElement;parent&&parent!==c.element;parent=parent.parentElement){if(/auto|scroll|hidden|clip/.test(getComputedStyle(parent).overflowX)){clipElement=parent;break;}}
            const r=anchor.getBoundingClientRect(),clip=clipElement?.getBoundingClientRect();
            const measured={port,
                hidden:c.body.hidden||c.body.inert||!r.width||!r.height||!!clip&&(r.left+r.width/2<clip.left||r.left+r.width/2>clip.right||r.bottom<=clip.top||r.top>=clip.bottom),
                disabled:!!original.disabled,left:`${(r.left+r.width/2-bounds.left)/zoom-16}px`,top:`${(r.top-bounds.top)/zoom-54}px`,
                label:String(entry.label||`${c.node.title} 列${entry.side==='input'?'输入':'输出'}`),title:String(entry.label||(entry.side==='input'?'拖入素材组，填充此列':'输出为素材组'))};
            if(batch)measurements.push(measured);else paint(measured);
        }
        }catch(error){for(const measured of measurements)paint(measured);throw error;}
        for(const measured of measurements)paint(measured);
        for(const [original,entry] of c.materialPorts)if(!current.has(original)){if(!suppressed.has(original))original.classList.remove('dae-projected-source');if(magneticPort===entry.port)setMagnet(null);entry.port.remove();c.materialPorts.delete(original);}
    }
    function materialSources(c){
        for(const projected of c.materialPorts?.values()||[]){
            const source=projected.entry,b=projected.port;if(source.side!=='output'||portStarts.has(b))continue;
            b.classList.add('dae-material-slot');b.textContent='+';b.dataset.side='output';b.dataset.materialSource=source.key;
            b.setAttribute('aria-label',source.label||'输出素材');b.title=source.label||'拖到空白处输出素材组';
            const start=e=>{if(e.button!==0||!visible||graph.getNodeById(c.node.id)!==c.node)return;e.preventDefault();e.stopImmediatePropagation();
                closePicker();select(c.node);root.focus();drag={kind:'wire',node:c.node,index:MATERIAL_SLOT,side:'output',materialKey:source.key,element:b,x:e.clientX,y:e.clientY};setWireSource(b);root.setPointerCapture(e.pointerId);};
            portStarts.set(b,start);b.addEventListener('pointerdown',start);
            b.onclick=e=>{if(!visible||graph.getNodeById(c.node.id)!==c.node)return;e.preventDefault();e.stopPropagation();const r=root.getBoundingClientRect(),a=b.getBoundingClientRect();choose({x:a.right-r.left+40,y:a.bottom-r.top+40},{node:c.node,side:'output',materialKey:source.key,element:b,index:MATERIAL_SLOT});};
        }
    }
    const materialDragType='application/x-daelab-canvas-material';
    let materialDrag=null;
    function snapshotFor(context){return context.itemKey!==undefined?adapterFor(context.node)?.materialItem?.(context.node,context.itemKey):context.materialKey!==undefined?adapterFor(context.node)?.outputMaterials?.(context.node,context.materialKey):adapterFor(context.node)?.assets?.(context.node);}
    async function outputMaterials(context,point,{move=false}={}){
        if(outputPending.has(context.node))return;outputPending.add(context.node);
        const ownerGraph=graph,ownerState=state,created=[];
        try{
            const snapshot=snapshotFor(context);
            if(!snapshot||snapshot.ready===false||(!snapshot.assets?.length&&!snapshot.texts?.length))throw new Error('当前没有有效素材');
            const frozen=JSON.parse(JSON.stringify(snapshot)),stamp=JSON.stringify(snapshot);
            if(move&&(context.itemKey===undefined||!frozen.movable||typeof adapterFor(context.node)?.takeMaterialItem!=='function'))throw new Error('此素材不可移出');
            frozen.assets??=[];frozen.texts??=[];
            const sections=frozen.outputGroups||['text','image','video'].flatMap(kind=>{
                const assetIndexes=frozen.assets.map((asset,index)=>[asset,index]).filter(([asset])=>asset.kind===kind).map(([,index])=>index);
                const textIndexes=kind==='text'?frozen.texts.map((_,index)=>index):[],count=assetIndexes.length+textIndexes.length;
                return count?[{kind,label:`${frozen.label||'素材'} · ${kind==='text'?'文本':kind==='image'?'图片':'视频'}`,count,assetIndexes,textIndexes}]:[];
            });
            if(!Array.isArray(sections)||sections.some(section=>!['text','image','video'].includes(section.kind)||!Number.isInteger(section.count)||section.count<1||!Array.isArray(section.assetIndexes)||!Array.isArray(section.textIndexes)||section.count!==section.assetIndexes.length+section.textIndexes.length))throw new Error('素材分组数量不一致');
            if(sections.reduce((sum,section)=>sum+section.count,0)!==frozen.assets.length+frozen.texts.length)throw new Error('素材分组数量不一致');
            if(sections.some(section=>section.assetIndexes.some(index=>!Number.isInteger(index)||index<0||index>=frozen.assets.length)||section.textIndexes.some(index=>!Number.isInteger(index)||index<0||index>=frozen.texts.length)))throw new Error('素材分组索引无效');
            let imported=[],importedSkipped=0;
            if(frozen.assets.length){
                message('正在引用本地素材…');
                const response=await fetch('/daelab/creative/material-output',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({assets:frozen.assets,source:{operation:'material-output',documentId:String(graph.id||'unsaved'),nodeId:String(context.node.id)}})});
                const data=await response.json();if(!response.ok)throw new Error(data.error||'素材导入失败');
                imported=data.assets;importedSkipped=Number.isInteger(data.skipped)?data.skipped:0;
            }
            if(!visible||graph!==ownerGraph||host.graph()!==ownerGraph||state!==ownerState||!validConnection(context)||JSON.stringify(snapshotFor(context))!==stamp)throw new Error('来源或结果已变化，请重新输出');
            if(!Array.isArray(imported)||importedSkipped<0||imported.length+importedSkipped!==frozen.assets.length)throw new Error('素材导入数量不一致');
            const importedByIndex=new Map(imported.map((asset,index)=>[Number.isInteger(asset?.sourceIndex)?asset.sourceIndex:importedSkipped?NaN:index,asset]));
            if(importedByIndex.size!==imported.length||[...importedByIndex.keys()].some(index=>!Number.isInteger(index)||index<0||index>=frozen.assets.length))throw new Error('素材导入索引无效');
            if(!host.nodeDefinition('DAELAB.TextInput')||!host.nodeDefinition(GROUP_TYPE))throw new Error('文本或素材组节点未加载');
            history.begin();let materialized=0;
            try{
                for(const [index,section] of sections.entries()){
                    const origin={x:point.x+index*800*state.viewport.zoom,y:point.y},members=[];
                    for(const textIndex of section.textIndexes){
                        const node=createNode('DAELAB.TextInput',{x:origin.x+(members.length%2)*356*state.viewport.zoom,y:origin.y+Math.floor(members.length/2)*260*state.viewport.zoom});if(!node)throw new Error('文本节点未加载');created.push(node);members.push(node.id);
                        const widget=node.widgets?.find(item=>item.name==='text');if(!widget)throw new Error('文本节点格式不兼容');widget.value=frozen.texts[textIndex];widget.callback?.(widget.value);node.title=`${section.label} · ${members.length}`;node.properties.materialOutputSource={nodeId:String(context.node.id),key:context.materialKey??null,kind:'text',scope:frozen.scope,fieldId:frozen.fieldId,...frozen.textSources?.[textIndex]};adapterFor(node)?.refresh?.(node);
                    }
                    for(const [assetIndex,asset] of section.assetIndexes.map(assetIndex=>[assetIndex,importedByIndex.get(assetIndex)]).filter(([,asset])=>asset)){
                        const i=members.length;
                        const node=createNode(UPLOAD_TYPE,{x:origin.x+(i%3)*300*state.viewport.zoom,y:origin.y+Math.floor(i/3)*240*state.viewport.zoom});if(!node)throw new Error('素材节点未加载');created.push(node);members.push(node.id);
                        const widget=node.widgets?.find(w=>w.name==='asset_data');if(!widget)throw new Error('素材节点格式不兼容');widget.value=JSON.stringify(asset);node.title=asset.name;node.properties.materialOutputSource={nodeId:String(context.node.id),key:context.materialKey??null,kind:section.kind,assetIndex,...frozen.assets[assetIndex]?.provenance};node.__mediaUpload?.reload?.();
                    }
                    if(!members.length)continue;materialized+=members.length;
                    if(frozen.scope==='cell'&&frozen.assets.length+frozen.texts.length===1)continue;
                    const group=createNode(GROUP_TYPE,origin);if(!group)throw new Error('素材组节点未加载');created.push(group);group.title=section.label||context.node.title+' · 输出';group.properties={...group.properties,members,materialType:section.kind,materialOutputSource:{nodeId:String(context.node.id),key:context.materialKey??null,kind:section.kind,scope:frozen.scope,fieldId:frozen.fieldId,...(frozen.recordId==null?{}:{recordId:frozen.recordId})}};group.properties.collapsed=false;
                    if(context.node.outputs?.some(slot=>slot.name==='table_json')&&!connectTableOutput(context.node,group))throw new Error('无法建立表格到素材组的持久连线');
                    const collection=group.widgets?.find(w=>w.name==='collection_data');if(collection)collection.value=JSON.stringify(collectionFor(group));
                }
                // Last operation in the shared native history step. The table
                // editor validates a draft before committing this exact reference.
                if(move){if(materialized!==1||importedSkipped)throw new Error('素材未完整输出，原单元格保留');adapterFor(context.node).takeMaterialItem(context.node,context.itemKey,stamp);}
            }catch(error){for(const node of created){host.removeNode(graph,node);delete state.cards[node.id];}throw error;}
            finally{dirty();sync();if(created.length&&graph.getNodeById(created.at(-1).id))select(created.at(-1));host.tickGroups();dirty();history.end();}
            root.focus({preventScroll:true});message(`已${move?'移出':'输出'} ${materialized} 项素材${frozen.skipped+importedSkipped?'，跳过 '+(frozen.skipped+importedSkipped)+' 项':''}${frozen.deduplicated?'，去重 '+frozen.deduplicated+' 项':''}`);
        }catch(error){message('输出失败：'+error.message);}finally{outputPending.delete(context.node);}
    }
    function tableOutput(e){
        const card=e.target.closest?.('.dae-creative-card'),node=card&&cardOwners.get(card)?.node,key=e.detail?.key;
        if(!node||!key||!visible||graph!==host.graph()||graph.getNodeById(node.id)!==node)return;
        e.stopPropagation();
        const r=root.getBoundingClientRect(),anchor=e.target.getBoundingClientRect();
        void outputMaterials({node,side:'output',materialKey:key,element:e.target,index:MATERIAL_SLOT,tableOutput:true},{x:anchor.right-r.left+40,y:anchor.top-r.top});
    }
    root.addEventListener('dae-table-output',tableOutput);
    function nativeFields(c){
        // Parameters left outside ComfyTV's rich widget still need editable controls.
        c.fields.replaceChildren();c.fieldBindings=[];
        for(const w of c.node.widgets||[]){
            if(w.hidden||w.options?.hidden||w.type==='button'||w.type==='custom'||w.serialize===false||typeof w.value==='object'||w.element)continue;
            const label=el('label','',w.label||w.name);label.style.cssText='display:flex;flex-direction:column;gap:5px;margin:8px';
            const choices=typeof w.options?.values==='function'?w.options.values():w.options?.values;
            const input=el(Array.isArray(choices)?'select':typeof w.value==='string'&&w.value.length>100?'textarea':'input');
            if(Array.isArray(choices))for(const opt of choices)input.add(new Option(opt,opt));
            else if(typeof w.value==='boolean')input.type='checkbox';else if(typeof w.value==='number'){input.type='number';input.step='any';if(w.options?.min!=null)input.min=w.options.min;if(w.options?.max!=null)input.max=w.options.max;}
            input.value=w.value??'';input.checked=!!w.value;input.setAttribute('aria-label',w.name);
            input.onchange=e=>{host.setWidgetValue(graph,c.node,w,typeof w.value==='boolean'?input.checked:typeof w.value==='number'?Number(input.value):input.value,e);dirty();};
            label.append(input);c.fields.append(label);c.fieldBindings.push({w,input});
        }
    }
    function attach(c){
        const owner=adapterFor(c.node)?.panel?.(c.node);
        if(!attachCardPanel(c,owner))return;
        let leased=true;
        function textOutputTarget(output,created,reserved=[]){
            const target=!reserved.length&&output.destination();
            if(target)return target;
            const occupied=[...cards.values()].map(card=>({...card.layout,height:card.element.offsetHeight}));
            const point=outputPosition(c.layout,occupied.concat(reserved),cardWidth(output.type));
            const v=state.viewport,newTarget=createNode(output.type,{x:point.x*v.zoom+v.x,y:point.y*v.zoom+v.y});
            if(!newTarget)throw new Error('无法创建优化结果');
            try{output.bind(newTarget,false);}
            catch(error){host.removeNode(graph,newTarget);delete state.cards[newTarget.id];throw error;}
            created?.push(newTarget);
            return newTarget;
        }
        const context=Object.freeze({
            get presentation(){return c.element.dataset.presentation;},
            get fullHeight(){return c.element.dataset.fullHeight==='true';},
            get width(){return leased?c.layout.width:null;},
            resizeWidth(width){
                if(!leased||!c.widthHandle||!Number.isFinite(width)||width<=0)return false;
                c.layout.width=width;update(c);drawWires();queueLayout();dirty();return true;
            },
            get selected(){return leased&&selected.has(c.node.id);},
            get active(){return leased&&visible&&!c.body.hidden&&!c.body.inert;},
            focus(){
                if(!leased||!visible||c.node.mode||c.body.hidden||c.body.inert)return false;
                select(c.node);root.focus({preventScroll:true});return true;
            },
            contains:element=>leased&&c.element.contains(element),
            getBounds:()=>leased?c.element.getBoundingClientRect():null,
            getViewport:()=>leased&&visible&&!c.body.hidden&&!c.body.inert?root.getBoundingClientRect():null,
            prepareTextOutput(){
                if(!leased||!visible||c.node.mode||graph!==host.graph()||graph.getNodeById(c.node.id)!==c.node)return;
                const output=adapterFor(c.node)?.dropOutput?.(c.node);
                if(!output||output.destination())return;
                history.begin();
                try{textOutputTarget(output);dirty();sync();host.tickGroups();}
                finally{history.end();}
            },
            confirmOutput(confirm,texts){
                if(!leased||!visible||c.node.mode||graph!==host.graph()||graph.getNodeById(c.node.id)!==c.node)return false;
                const output=adapterFor(c.node)?.dropOutput?.(c.node);
                if(!output||!texts?.length)return false;
                const created=[];
                let target,widget,previousMembers;
                history.begin();
                try{
                    target=textOutputTarget(output,created);
                    if(target.type===GROUP_TYPE){
                        previousMembers=[...target.properties.members];
                        // New groups do not have measured cards until the transaction is published.
                        const reserved=[],v=state.viewport;
                        for(const [index,text] of texts.entries()){
                            const group=index===0?target:textOutputTarget(output,created,reserved);
                            const origin=state.cards[group.id];
                            reserved.push({...origin,width:cardWidth(GROUP_TYPE),height:260+28/v.zoom});
                            const member=createNode('DAELAB.TextInput',{x:origin.x*v.zoom+v.x,y:origin.y*v.zoom+v.y});
                            if(!member)throw new Error('无法创建结果文本框');
                            created.push(member);
                            const field=member.widgets?.find(w=>w.name==='text');
                            if(!field)throw new Error('文本节点格式不兼容');
                            field.value=text;member.title=`优化结果 ${index+1}`;
                            group.properties.members.push(member.id);
                        }
                    }else{
                        widget=target.widgets?.find(w=>w.name==='text');
                        if(!widget)throw new Error('文本节点格式不兼容');
                    }
                    if(!confirm())throw new Error('输入或工作流已变化，结果未输出');
                    if(widget){widget.value=texts[0];delete target.properties.textOutputPending;adapterFor(target)?.refresh?.(target);}
                    dirty();sync();host.tickGroups();select(target);return true;
                }catch(error){
                    if(previousMembers)target.properties.members=previousMembers;
                    for(const item of created.reverse()){host.removeNode(graph,item);delete state.cards[item.id];}
                    throw error;
                }finally{history.end();sync();}
            },
            beginMaterialDrag(key,dataTransfer){
                if(!leased||!visible||c.node.mode||!dataTransfer||!adapterFor(c.node)?.materialItem)return false;
                const context={node:c.node,itemKey:key,side:'output'},snapshot=snapshotFor(context);
                if(!snapshot?.assets?.length||snapshot.ready===false)return false;
                materialDrag={context,graph,stamp:JSON.stringify(snapshot),token:crypto.randomUUID(),move:snapshot.movable===true&&typeof adapterFor(c.node)?.takeMaterialItem==='function'};
                dataTransfer.setData(materialDragType,materialDrag.token);dataTransfer.effectAllowed='copyMove';return true;
            },
            panBy(dx,dy){
                if(!leased||!visible||c.body.hidden||c.body.inert||!Number.isFinite(dx)||!Number.isFinite(dy))return false;
                caretReveal.suspend();
                state.viewport.x-=dx;state.viewport.y-=dy;navigate();return true;
            },
        });
        const unbind=bindPanelContext(c.panel,context),release=c.release;
        const cleanup=()=>{if(materialDrag?.context.node===c.node)materialDrag=null;leased=false;unbind();delete c.panel.dataset.canvasPanel;delete c.panel.dataset.canvasFullHeight;delete c.panel.dataset.canvasWorkspace;c.surface?.classList.remove('dae-creative-selection-active');};
        c.release=()=>{cleanup();release();};c.release.abandon=()=>{cleanup();release.abandon();};
        nativeFields(c);c.body.append(c.fields);if(c.run)c.body.append(c.run);
    }
    function closeWorkspace(){
        if(!workspace)return;const current=workspace;workspace=null;
        current.restore();current.dialog.remove();update(current.c);current.c.openEditor?.focus({preventScroll:true});
    }
    function openWorkspace(c){
        closeWorkspace();closePicker();c.layout.expanded=true;update(c);
        const dialog=el('dialog','dae-creative-workspace'),header=el('header');
        dialog.setAttribute('aria-label',`${c.node.title} 编辑器`);
        header.append(el('strong','',c.node.title),createCreativeButton('返回画布',closeWorkspace));dialog.append(header);root.append(dialog);
        workspace={c,dialog,restore:leasePanel(c.body,dialog)};update(c);
        dialog.addEventListener('cancel',e=>{e.preventDefault();closeWorkspace();});
        dialog.addEventListener('keydown',e=>e.stopPropagation());
        dialog.addEventListener('pointerdown',e=>e.stopPropagation());
        dialog.addEventListener('dblclick',e=>e.stopPropagation());
        dialog.addEventListener('wheel',e=>e.stopPropagation(),{passive:true});
        dialog.showModal();
    }
    function makeCard(node,index){
        const layout=cardState(state,node,index),element=el('article','dae-creative-card');element.dataset.nodeId=String(node.id);element.dataset.upload=String(node.type===UPLOAD_TYPE);element.dataset.unified=String(unifiedNode(node));
        element.style.zIndex=String(layers.get(node)??(node.type===GROUP_TYPE?0:1));
        const heading=el('header','dae-creative-heading'),title=el('strong','',node.title||node.type),media=el('div','dae-creative-media'),summary=el('div','dae-creative-summary'),body=el('div','dae-creative-body'),portBox=el('div','dae-creative-ports');
        const c={node,layout,element,heading,title,media,summary,body,fields:el('div','dae-creative-fields'),ports:portBox,panel:null,release:null,portSignature:null};
        // Capture the native lookup identity at creation, independently of a
        // possible Vue proxy in c.node; same-ID replacement cannot reuse a lease.
        cardOwners.set(element,{card:c,node:graph.getNodeById(node.id)});
        const adapter=adapterFor(node),floatingHeader=typeof adapter?.floatingHeader==='function'?adapter.floatingHeader(node):!!adapter?.floatingHeader;element.dataset.floatingHeader=String(floatingHeader);
        const category=menuItems().find(item=>item.type===node.type);
        if(category&&node.type!==UPLOAD_TYPE)heading.append(categoryIcon(category));
        heading.append(title);
        c.tasks=createTaskCapsules();heading.append(c.tasks.root);
        if(workspaceNode(node.type)){
            element.dataset.workspace="true";c.openEditor=createCreativeButton("展开编辑器",()=>openWorkspace(c));
            if(floatingHeader){
                c.openEditor.replaceChildren(categoryIcon({icon:'fullscreen-line'}));
                c.openEditor.classList.add('dae-creative-header-action');c.openEditor.dataset.daeTooltip='展开编辑器';c.openEditor.dataset.tooltipAlign='end';c.openEditor.setAttribute('aria-label','展开编辑器');
            }
            (floatingHeader?element:heading).append(c.openEditor);
        }
        title.tabIndex=0;title.title='双击重命名';
        const rename=()=>{if(heading.querySelector('input'))return;const input=el('input');input.value=node.title||node.type;input.setAttribute('aria-label','节点名称');title.hidden=true;heading.prepend(input);let done=false;
            const finish=save=>{if(done)return;done=true;if(save&&input.value.trim()){history.begin();node.title=input.value.trim();dirty();history.end();}input.remove();title.hidden=false;update(c);root.focus();};
            input.addEventListener('keydown',e=>{e.stopPropagation();if(e.key==='Enter'&&!e.isComposing)finish(true);if(e.key==='Escape')finish(false);});input.addEventListener('blur',()=>finish(true));input.focus();input.select();};
        title.addEventListener('dblclick',e=>{e.stopPropagation();rename();});
        heading.addEventListener('pointerdown',e=>{startCardDrag(c,e);});
        element.addEventListener('pointerdown',e=>{if(e.button!==0)return;select(node,{toggle:(e.shiftKey||e.ctrlKey)&&!body.contains(e.target),preserve:true});if(!e.target.closest('input,textarea,select,button,a,video,[contenteditable=true]'))root.focus({preventScroll:true});},true);
        body.addEventListener('wheel',e=>{if(!e.ctrlKey)e.stopPropagation();},{passive:true});
        const typeLabel=el('span','dae-creative-type',category?.label||node.type);typeLabel.title=node.type;
        element.append(heading,media,summary,body,typeLabel,portBox);world.append(element);cards.set(node.id,c);
        const resizeOption=adapterFor(node)?.resizable;
        if(typeof resizeOption==='function'?resizeOption(node):resizeOption){
            const handle=el('div','dae-creative-width-handle');handle.tabIndex=0;handle.setAttribute('role','separator');handle.setAttribute('aria-orientation','vertical');handle.setAttribute('aria-label','调整表格整体宽度');handle.title='拖动调整表格宽度；方向键微调，Esc 取消';c.widthHandle=handle;element.append(handle);
            const minimum=adapterFor(node)?.minWidth;c.minimumWidth=()=>typeof minimum==='function'?minimum(node):minimum||640;
            let sizing=null;
            const apply=width=>{layout.width=Math.max(c.minimumWidth(),width);update(c);drawWires();};
            const finish=cancel=>{if(!sizing)return;const old=sizing;sizing=null;if(cancel)apply(old.width);delete handle.dataset.dragging;if(handle.hasPointerCapture(old.pointer))handle.releasePointerCapture(old.pointer);history.end();dirty();};
            c.cancelWidthResize=()=>finish(true);
            handle.onpointerdown=e=>{if(e.button!==0)return;e.stopPropagation();e.preventDefault();history.begin();sizing={x:e.clientX,width:layout.width,pointer:e.pointerId};handle.dataset.dragging='true';handle.setPointerCapture(e.pointerId);handle.focus({preventScroll:true});};
            handle.onpointermove=e=>{if(!sizing)return;e.stopPropagation();apply(sizing.width+(e.clientX-sizing.x)/state.viewport.zoom);};
            handle.onpointerup=e=>{e.stopPropagation();finish(false);};handle.onpointercancel=()=>finish(true);handle.onlostpointercapture=()=>finish(true);
            handle.onkeydown=e=>{if(e.key==='Escape'&&sizing){e.preventDefault();e.stopPropagation();finish(true);return;}if(!['ArrowLeft','ArrowRight'].includes(e.key))return;e.preventDefault();e.stopPropagation();history.begin();apply(layout.width+(e.key==='ArrowLeft'?-1:1)*(e.shiftKey?100:20));history.end();dirty();};
            for(const event of ['mousedown','click','dblclick'])handle.addEventListener(event,e=>e.stopPropagation());
        }
        attach(c);if(!c.panel){nativeFields(c);body.append(c.fields);}
        const action=adapterFor(node)?.action?.(node);
        if(action){c.run=createCreativeButton(action.label,async()=>{try{await host.runAction(action,node);message('已提交任务');}catch(e){message(e.message);}});c.run.dataset.primary='true';body.append(c.run);}
        resizeObserver.observe(element,{box:'border-box'});return c;
    }
    function update(c){
        setViewProperty(c.element.dataset,'slotsSuppressed',String(suppressGroupSlots(host.nodes(graph),c.node,selected)));
        setViewProperty(c.ports,'inert',c.element.dataset.slotsSuppressed==='true');
        const {node,layout}=c;
        const adapter=adapterFor(node),presentation=adapter?.presentation;
        // Optional read-only interface. A broken provider must not break the canvas.
        try{c.tasks.update(adapter?.tasks?.(node)||[]);}catch{c.tasks.update([]);}
        setViewProperty(c.element.dataset,'presentation',(typeof presentation==='function'?presentation(node):presentation)==='content'?'content':'card');
        const aspect=adapter?.initialAspectRatio,ratio=typeof aspect==='function'?aspect(node):aspect;
        const fixedSize=Number.isFinite(layout.height)&&layout.height>0&&Number.isFinite(ratio)&&ratio>0;
        setViewProperty(c.element.dataset,'fixedSize',String(fixedSize));setViewProperty(c.element.style,'height',fixedSize?`${layout.height}px`:'');
        const fullHeight=adapter?.fullHeight;setViewProperty(c.element.dataset,'fullHeight',String(!fixedSize&&(typeof fullHeight==='function'?fullHeight(node):!!fullHeight)));
        if(c.panel){
            if(c.panel.dataset.canvasPanel!=='true')c.panel.dataset.canvasPanel='true';setViewProperty(c.panel.dataset,'canvasFullHeight',c.element.dataset.fullHeight);setViewProperty(c.panel.dataset,'canvasWorkspace',String(workspace?.c===c));
            const surface=adapter?.selectionSurface?.(node);
            if(surface!==c.surface){if(c.surface?.classList.contains('dae-creative-selection-active'))c.surface.classList.remove('dae-creative-selection-active');c.surface=surface&&c.panel.contains(surface)?surface:null;}
            const active=selected.has(node.id);if(c.surface&&c.surface.classList.contains('dae-creative-selection-active')!==active)c.surface.classList.toggle('dae-creative-selection-active',active);
        }
        if(node.type===UPLOAD_TYPE||node.type==='DAELAB.LLMStylePreviewB')layout.width=cardWidth(node.type);
        // Legacy saved collapsed cards must reopen now that manual collapse is removed.
        layout.expanded=true;
        if(c.widthHandle)layout.width=Math.max(c.minimumWidth(),layout.width);adapterFor(node)?.refresh?.(node);setViewProperty(c.element.style,'left',`${layout.x}px`);setViewProperty(c.element.style,'top',`${layout.y}px`);setViewProperty(c.element.style,'width',`${layout.width}px`);
        if(c.widthHandle){setViewAttribute(c.widthHandle,'aria-valuenow',String(layout.width));setViewAttribute(c.widthHandle,'aria-valuemin',String(c.minimumWidth()));setViewAttribute(c.widthHandle,'aria-valuemax',String(Math.max(3600,layout.width)));setViewAttribute(c.widthHandle,'aria-valuetext',`${layout.width} 像素`);}
        const inactive=!isPanelActive(node);setViewProperty(c.element.dataset,'inactive',String(inactive));setViewProperty(c.body,'inert',inactive);
        for(const {w,input} of c.fieldBindings||[]){setViewProperty(input,'disabled',!!node.inputs?.some(p=>p.name===w.name&&p.link!=null));if(document.activeElement!==input){setViewProperty(input,'value',`${w.value??''}`);setViewProperty(input,'checked',!!w.value);}}
        const compact=compactCard(c);setViewProperty(c.element.dataset,'compact',String(compact));
        if(c.title.textContent!==(node.title||node.type))c.title.textContent=node.title||node.type;setViewProperty(c.body,'hidden',inactive||compact);
        const text=adapterFor(node)?.summary?.(node)||value(node,'prompt')||value(node,'text')||'';
        if(c.summary.textContent!==text)c.summary.textContent=text;setViewProperty(c.summary,'hidden',!inactive&&layout.expanded&&!compact||node.type===UPLOAD_TYPE);
        const panelPreview=layout.expanded&&!compact&&!!c.panel?.querySelector('video[src],img[src]');
        const preview=panelPreview?{}:previewFor(node),url=preview.url;if(url!==c.mediaURL){c.mediaURL=url;const previous=c.media.querySelector('video');if(previous){previous.pause();previous.removeAttribute('src');previous.load();}c.media.replaceChildren();if(typeof url==='string'&&(/^(\/view\?|\/comfytv\/|https?:\/\/)/).test(url)){
            const file=new URL(url,location.href).searchParams.get('filename')||url;
            const isVideo=preview.kind==='video'||/\.(mp4|webm|mov)(?:[?&]|$)/i.test(file);const m=el(isVideo?'video':'img');m.src=url;if(isVideo){m.controls=true;m.preload='metadata';}else m.alt=node.title||'素材';c.media.append(m);
        }}
        setViewProperty(c.media,'hidden',inactive||panelPreview);
        if(c.widthHandle){
            // The resize boundary belongs to the panel, not its heading or summary.
            setViewProperty(c.widthHandle,'hidden',c.body.hidden);
            setViewProperty(c.widthHandle.style,'top',c.body.offsetTop+'px');
            setViewProperty(c.widthHandle.style,'height',c.body.offsetHeight+'px');
            setViewProperty(c.widthHandle.style,'bottom','auto');
        }
        ports(c);
        projectMaterialPorts(c);materialSources(c);
        queueLayout();
    }
    function removeWire(id){history.begin();try{host.removeLink(graph,id);selectedLink=null;}finally{history.end();}dirty();sync();}
    function selectWire(id){if(selectedLink===id)return;select(null);selectedLink=id;drawWires();}
    let incomingWire=null;
    function setIncomingWire(id){
        if(incomingWire===id)return;
        const previous=wirePaths.get(incomingWire),next=wirePaths.get(id);
        if(previous)previous.dataset.disconnectTarget='false';
        incomingWire=id;if(next)next.dataset.disconnectTarget=String(selectedLink==null);
    }
    function onReceivingSegment(path,event){
        const length=path.getTotalLength(),matrix=path.getScreenCTM(),zoom=state.viewport.zoom;
        const reach=Math.min(160,length*zoom*.45);
        for(let offset=0;offset<=reach;offset+=4){const point=path.getPointAtLength(length-offset/zoom).matrixTransform(matrix);if(Math.hypot(point.x-event.clientX,point.y-event.clientY)<10)return true;}
        return false;
    }
    function nearestIncoming(links,x,y){
        let best=null,distance=Infinity;
        const matrix=wires.getScreenCTM();
        const preferred=links.find(link=>link.id===incomingWire)||links.find(link=>link.id===selectedLink);
        const ordered=preferred?[preferred,...links.filter(link=>link!==preferred)]:links;
        for(const link of ordered){
            const path=wirePaths.get(link.id);if(!path)continue;
            const geometry=wireGeometry.get(path),zoom=state.viewport.zoom;
            const endX=geometry.x*matrix.a+geometry.y*matrix.c+matrix.e,endY=geometry.x*matrix.b+geometry.y*matrix.d+matrix.f;
            if(Math.hypot(endX-x,endY-y)>140)continue;
            if(!geometry.samples||geometry.zoom!==zoom){
                const length=path.getTotalLength();geometry.samples=[];geometry.zoom=zoom;
                for(let offset=12;offset<=120;offset+=6)geometry.samples.push(path.getPointAtLength(Math.max(0,length-offset/zoom)));
            }
            let nearest=Infinity;
            for(const point of geometry.samples)nearest=Math.min(nearest,Math.hypot(point.x*matrix.a+point.y*matrix.c+matrix.e-x,point.x*matrix.b+point.y*matrix.d+matrix.f-y));
            if(nearest<distance-2){best=link;distance=nearest;}
        }
        return distance<90?best:null;
    }
    function wireAnchor(rect,port,side,portShifts=null){
        // Floating unified Slots are interaction handles, not persistent wire anchors.
        if(!port.dataset?.materialColumnSlot&&port.closest('.dae-creative-card')?.dataset.unified==='true')return {x:side==='output'?rect.right:rect.left,y:rect.top+rect.height/2};
        const target=port.getBoundingClientRect(),shift=portShifts?.get(port);
        // Ordinary ports follow their actual center in this same paint, including
        // the previous magnetic port returning home. No post-write DOM read is needed.
        return {x:target.left+target.width/2+(shift?.x||0),y:target.top+target.height/2+(shift?.y||0)};
    }
    function drawWires(beforePaint=null,portShifts=null){
        if(!visible)return;
        // DOM bounds must use the rendered transform, not a queued zoom value.
        const segments=[],matrix=wires.getScreenCTM(),rw={left:matrix.e,top:matrix.f},z=matrix.a;
        const bounds=new Map(),anchors=new Map();
        for(const link of graphLinks(graph)){
            const a=cards.get(link.origin_id),b=cards.get(link.target_id);if(!a||!b)continue;
            const projected=[...(b.materialPorts?.values()||[])].find(port=>port.entry?.side==='input'&&port.entry.inputIndex===link.target_slot);
            const source=a.ports.querySelector(outputSelector(a.node,link.origin_slot)),target=projected?(projected.port.hidden?null:projected.port):b.ports.querySelector(inputSelector(b.node,link.target_slot));if(!source||!target)continue;
            if(!bounds.has(a))bounds.set(a,a.element.getBoundingClientRect());if(!bounds.has(b))bounds.set(b,b.element.getBoundingClientRect());
            const ra=bounds.get(a),rb=bounds.get(b);
            if(!ra.width||!ra.height||!rb.width||!rb.height)continue;
            if(!anchors.has(source))anchors.set(source,wireAnchor(ra,source,'output',portShifts));if(!anchors.has(target))anchors.set(target,wireAnchor(rb,target,'input',portShifts));
            const start=anchors.get(source),end=anchors.get(target);
            const x1=(start.x-rw.left)/z,y1=(start.y-rw.top)/z;
            let x2=(end.x-rw.left)/z,y2=(end.y-rw.top)/z;
            if(drag?.kind==='detach'&&drag.id===link.id){x2=(drag.point.x-rw.left)/z;y2=(drag.point.y-rw.top)/z;}
            const d=Math.max(60,Math.abs(x2-x1)*.45);
            segments.push([link.id,`M${x1},${y1} C${x1+d},${y1} ${x2-d},${y2} ${x2},${y2}`,x2,y2]);
        }
        beforePaint?.();
        const selection=String(selectedLink!=null);if(root.dataset.wireSelected!==selection)root.dataset.wireSelected=selection;
        let changed=false;
        const active=new Set(segments.map(([id])=>id));
        for(const [id,path] of wirePaths)if(!active.has(id)){path.remove();wirePaths.delete(id);changed=true;}
        for(const [id,d,x,y] of segments){
            let path=wirePaths.get(id);
            if(!path){path=document.createElementNS(wires.namespaceURI,'path');path.dataset.linkId=id;path.addEventListener('pointerdown',e=>{
                if(e.button!==0)return;e.stopPropagation();selectWire(id);root.focus();
                if(onReceivingSegment(path,e)){closePicker();setMagnet(null);const end=path.getPointAtLength(path.getTotalLength()).matrixTransform(path.getScreenCTM());drag={kind:'detach',id,x:e.clientX,y:e.clientY,point:{x:end.x,y:end.y},fromLine:true};}
            });path.addEventListener('dblclick',e=>{e.stopPropagation();removeWire(id);});wirePaths.set(id,path);wires.append(path);}
            if(path.getAttribute('d')!==d){path.setAttribute('d',d);wireGeometry.set(path,{x,y});changed=true;}
            const selected=String(id===selectedLink),incoming=String(selectedLink==null&&id===incomingWire);
            if(path.dataset.selected!==selected){path.dataset.selected=selected;changed=true;}
            if(path.dataset.disconnectTarget!==incoming)path.dataset.disconnectTarget=incoming;
        }
        if(pickerConnection&&addPoint)previewConnection(pickerConnection,addPoint);
        else if(drag?.kind==='wire'&&drag.point)previewConnection(drag,drag.point);
        if(changed)root.dispatchEvent(new Event('dae-canvas-wires-changed'));
    }
    function clear(){caretReveal.cancel();if(drag?.kind==='card')finishCardDrag(true);assetLibrary.close();cancelAnimationFrame(viewportFrame);viewportFrame=0;previewMaterialDrop(null);cancelAnimationFrame(layoutFrame);layoutFrame=0;cancelAnimationFrame(wireFrame);wireFrame=0;hoverPoint=null;incomingWire=null;wirePaths.clear();setMagnet(null);closeWorkspace();closePicker();for(const c of cards.values()){c.cancelWidthResize?.();resizeObserver.unobserve(c.element);clearMaterialPorts(c);adapterFor(c.node)?.panel?.(c.node)?.close?.();c.release?.();c.tasks?.destroy();c.element.remove();}cards.clear();wires.replaceChildren();selected.clear();marquee.hidden=true;delete root.dataset.panning;selectedLink=null;pending=null;drag=null;}
    function syncPositions(ids){
        for(const id of ids){const c=cards.get(id);if(c){c.element.style.left=`${c.layout.x}px`;c.element.style.top=`${c.layout.y}px`;}}
        queueLayout();
    }
    function sync(){
        if(!visible)return;
        for(const id of selected)if(!graph.getNodeById(id))selected.delete(id);
        if(graph!==host.graph()||state!==host.graph().extra?.daelabCreativeCanvasV1){clear();graph=host.graph();state=canvasState(graph);if(!state.active){hide(false);onExit();return;}viewport();}
        if(pickerConnection&&!validConnection(pickerConnection))closePicker();
        const nodes=host.nodes(graph).filter(supportedNode),current=new Set(nodes);
        for(const [id,c] of cards)if(!current.has(c.node)){if(workspace?.c===c)closeWorkspace();c.cancelWidthResize?.();resizeObserver.unobserve(c.element);clearMaterialPorts(c);c.release?.();c.tasks?.destroy();c.element.remove();cards.delete(id);}
        nodes.forEach((node,i)=>{const c=cards.get(node.id)||makeCard(node,i);attach(c);update(c);});
        const attached=new Map();
        for(const c of cards.values())if(c.layout.attachedTableId!=null){
            const source=cards.get(c.layout.attachedTableId),connected=(c.node.inputs||[]).some(input=>graph.links?.[input.link]?.origin_id===c.layout.attachedTableId);
            if(!source||!connected){delete c.layout.attachedTableId;continue;}
            const offset=attached.get(source.node.id)||0;c.layout.x=source.layout.x+offset;c.layout.y=source.layout.y+source.element.offsetHeight+28;attached.set(source.node.id,offset+c.layout.width+24);update(c);
        }
        empty.hidden=nodes.length>0;queueLayout();
    }
    function createNode(type,point){
        const node=host.createNode(type);if(!node){message('当前服务没有加载此节点，请检查扩展或重启服务');return;}
        host.addNode(graph,node);node.pos=[Math.max(0,...host.nodes(graph).map(n=>n===node?0:n.pos[0]+n.size[0]))+80,100];
        adapterFor(node)?.onCreate?.(node);
        const v=state.viewport;state.cards[node.id]={x:((point?.x??root.clientWidth/2)-v.x)/v.zoom,y:((point?.y??root.clientHeight/3)-v.y)/v.zoom,...initialCardSize(node),expanded:true};
        return node;
    }
    function add(type,point=addPoint){
        history.begin();
        try{const node=createNode(type,point);if(!node)return;
            dirty();sync();select(node);closePicker();message('已添加，可直接编辑、连接并运行');return node;
        }finally{history.end();}
    }
    function setWireSource(port){if(wireSource===port)return;if(wireSource)delete wireSource.dataset.wireSource;wireSource=port;if(port)port.dataset.wireSource='true';
        const source=port?.closest('.dae-creative-card'),owner=source&&[...cards.values()].find(card=>String(card.node.id)===source.dataset.nodeId),side=port?.dataset.side;
        for(const card of cards.values()){if(!owner||card===owner){delete card.element.dataset.connectionCompatible;continue;}const compatible=side==='output'?targetChoices(owner.node,MATERIAL_SLOT,card.node).length>0:targetChoices(card.node,MATERIAL_SLOT,owner.node).length>0;card.element.dataset.connectionCompatible=String(compatible);}
    }
    function closePicker(){setWireSource(null);picker?.remove();picker=null;pickerConnection=null;pickerAnchor=null;addPoint=null;wires.querySelector('[data-preview]')?.remove();}
    function validConnection(context){if(context.itemKey!==undefined)return visible&&graph===host.graph()&&graph.getNodeById(context.node.id)===context.node&&!context.node.mode&&!!adapterFor(context.node)?.materialItem;if(context.tableOutput)return graph===host.graph()&&graph.getNodeById(context.node.id)===context.node&&!context.node.mode&&!!adapterFor(context.node)?.outputMaterials;if(context.materialKey!==undefined)return graph===host.graph()&&graph.getNodeById(context.node.id)===context.node&&(adapterFor(context.node)?.materialSources?.(context.node)||[]).some(s=>s.key===context.materialKey&&s.element.isConnected);return graph===host.graph()&&graph.getNodeById(context.node.id)===context.node&&(context.index===MATERIAL_SLOT?(context.node.type!==UPLOAD_TYPE||uploadKind(context.node)===context.mediaKind):context.node[context.side==='output'?'outputs':'inputs']?.[context.index]===context.slot);}
    function previewConnection(context,point){
        const c=cards.get(context.node.id),port=context.element||c?.ports.querySelector(`[data-side=${context.side}][data-slot="${context.index}"]`);if(!port)return;setWireSource(port);
        let path=wires.querySelector('[data-preview]');if(!path){path=document.createElementNS(wires.namespaceURI,'path');path.dataset.preview='true';wires.append(path);}
        const a=port.getBoundingClientRect(),r=root.getBoundingClientRect(),matrix=wires.getScreenCTM(),target=magneticPort?.getBoundingClientRect();
        const origin={x:(a.left+a.width/2-matrix.e)/matrix.a,y:(a.top+a.height/2-matrix.f)/matrix.a};
        const end=target?{x:(target.left+target.width/2-matrix.e)/matrix.a,y:(target.top+target.height/2-matrix.f)/matrix.a}:{x:(r.left+point.x-matrix.e)/matrix.a,y:(r.top+point.y-matrix.f)/matrix.a};
        const [start,finish]=context.side==='output'?[origin,end]:[end,origin],d=Math.max(60,Math.abs(finish.x-start.x)*.45);
        path.setAttribute('d',`M${start.x},${start.y} C${start.x+d},${start.y} ${finish.x-d},${finish.y} ${finish.x},${finish.y}`);
    }
    function positionPicker(){
        if(!picker||!addPoint||!visible)return;
        let origin=addPoint,bottom=root.clientHeight-12;
        if(pickerAnchor){
            if(!root.contains(pickerAnchor)){closePicker();return;}
            const bounds=root.getBoundingClientRect(),anchor=pickerAnchor.getBoundingClientRect();
            origin={x:anchor.left-bounds.left,y:anchor.top-bounds.top};
            const boundary=(pickerAnchor.closest('.dae-library-dock')||pickerAnchor).getBoundingClientRect();
            bottom=Math.max(12,boundary.top-bounds.top-8);
            picker.style.maxHeight=`${Math.max(0,bottom-12)}px`;
        }
        const x=Math.max(12,Math.min(origin.x,root.clientWidth-picker.offsetWidth-12));
        const height=picker.getBoundingClientRect().height;
        const y=Math.max(12,Math.min(pickerAnchor?bottom-height:origin.y,bottom-height));
        picker.style.left=`${x}px`;picker.style.top=`${y}px`;
        addPoint={x:Math.min(addPoint.x,root.clientWidth-12),y:Math.min(addPoint.y,root.clientHeight-12)};
        if(pickerConnection){previewConnection(pickerConnection,addPoint);}
    }
    const resizeObserver=new ResizeObserver(()=>{positionPicker();if(visible){drawWires();queueLayout();}});resizeObserver.observe(root);
    root.addEventListener('scroll',queueLayout,{capture:true,passive:true});
    function connectToCard(context,target,point){
        if(!validConnection(context))return message('素材已改变，请重新连线');
        if(!canConnectOutput(context.node)){closePicker();return;}
        const choices=targetChoices(context.node,context.index,target).filter(c=>context.targetIndex==null||c.index===context.targetIndex);
        if(!choices.length)return message('该节点没有兼容的素材入口，未更改连线');
        const apply=index=>{
            if(!validConnection(context)||graph.getNodeById(target.id)!==target){closePicker();message('节点已改变，请重新连线');return;}
            closePicker();pending={node:context.node,index:context.index};connect(target,index,'input');
        };
        const inputSelection=adapterFor(target)?.inputSelection;
        if(context.targetIndex==null&&(typeof inputSelection==='function'?inputSelection(target):inputSelection)==='first-free'){
            const available=choices.find(choice=>target.inputs[choice.index].link==null);
            if(available)apply(available.index);else message('没有空闲的兼容输入，请先断开不再使用的连线');
            return;
        }
        if(choices.length===1){apply(choices[0].index);return;}
        closePicker();addPoint=point;pickerConnection=context;
        picker=el('section','dae-creative-picker');picker.setAttribute('aria-label','选择素材用途');
        picker.append(el('h2','',`连接到 ${target.title}`));const list=el('div');picker.append(list);root.append(picker);
        const names=adapterFor(target)?.inputLabels||{};
        for(const choice of choices){const b=button(names[choice.name]||choice.name,()=>apply(choice.index));b.title=choice.name;list.append(b);}
        list.append(button('取消',()=>{closePicker();root.focus();}));positionPicker();picker.querySelector('button').focus();
        message('此节点有多个兼容入口，请选择素材用途');
    }
    function choose(point,context=null,anchor=null){
        closePicker();if(context&&(!validConnection(context)||(context.side==='output'&&!canConnectOutput(context.node))))return;
        addPoint=point;pickerConnection=context;pickerAnchor=anchor;
        picker=el('section','dae-creative-picker');picker.setAttribute('aria-label','添加节点');
        picker.append(el('h2','',context?(context.side==='output'?'引用此节点新建':'新建来源节点'):'添加节点'));

        const list=el('div');picker.append(list);root.append(picker);
        if(context?.side==='output'&&(context.materialKey!==undefined||(typeof adapterFor(context.node)?.materialOutput==='function'?adapterFor(context.node).materialOutput(context.node):adapterFor(context.node)?.materialOutput===true))){
            const snap=snapshotFor(context);const label=context.materialKey!==undefined||snap?.groups?'输出为素材组':'输出为视频素材';
            const output=button(label+(snap?.skipped?'（跳过 '+snap.skipped+' 行）':''),()=>{closePicker();return outputMaterials(context,point);});output.disabled=(!snap?.assets?.length&&!snap?.texts?.length)||snap.ready===false;list.append(output);
            if(context.materialKey!==undefined){positionPicker();output.focus();return;}
        }
        let menuGroup='';
        for(const item of orderedCreationEntries(menuItems())){
            const definition=host.nodeDefinition(item.type);if(!definition)continue;
            const compatible=!context||(context.side==='output'?acceptsTargetType(context.node,item.type)&&sourceSlots(context.node,context.index).some(i=>canConnectDefinition(definition?.nodeData,context.side,context.node.outputs[i].type,item.inputTypes)):acceptsTargetType({type:item.type},context.node.type)&&(context.index===MATERIAL_SLOT?inputSlots(context.node):[context.index]).some(i=>canConnectDefinition(definition?.nodeData,context.side,context.node.inputs[i].type)));
            const group=creationSection(item.type);if(group!==menuGroup){const heading=el('h3','dae-creative-picker-section',group);list.append(heading);menuGroup=group;}
            const b=button('',()=>{
                if(context&&!validConnection(context)){closePicker();message('来源已改变，请重新拖出连线');return;}
                if(context?.side==='output'&&!canConnectOutput(context.node)){closePicker();return;}
                const node=add(item.type);if(!node)return;
                if(context){
                    if(context.side==='output'&&adapterFor(node)?.inputNames){connectToCard(context,node,point);return;}
                    if(context.index===MATERIAL_SLOT){if(context.side==='output')connectToCard(context,node,point);else connectToCard({node,index:unifiedNode(node)?MATERIAL_SLOT:0,side:'output',slot:node.outputs?.[0],mediaKind:node.type===UPLOAD_TYPE?uploadKind(node):null},context.node,point);return;}
                    const index=matchingSlot(node,context.side,context.slot.type);
                    let link;
                    if(index>=0){pending=context.side==='output'?{node:context.node,index:context.index}:{node,index};link=connect(context.side==='output'?node:context.node,context.side==='output'?index:context.index,'input');}
                    if(!link){host.removeNode(graph,node);delete state.cards[node.id];select(context.node);dirty();sync();message('未建立连接，已取消新增节点');}
                }
            });
            const icon=categoryIcon(item);
            b.append(icon,el('span','',item.label));b.disabled=!definition||!compatible;b.title=!definition?'当前服务未加载此节点':!compatible?'与当前接口不兼容':'';list.append(b);
        }
        positionPicker();
        picker.tabIndex=-1;(picker.querySelector('button:not(:disabled)')||picker).focus();
    }
    const portOffsets=new WeakMap();
    function portCenter(port){
        const r=port.getBoundingClientRect(),offset=portOffsets.get(port)||{x:0,y:0},zoom=wires.getScreenCTM().a;
        return {x:r.left+r.width/2-offset.x*zoom,y:r.top+r.height/2-offset.y*zoom};
    }
    function measureMagnet(port,point=null){
        const shifts=new Map(),zoom=visible?wires.getScreenCTM().a:state.viewport.zoom;
        if(magneticPort&&magneticPort!==port){const old=portOffsets.get(magneticPort);if(old)shifts.set(magneticPort,{x:-old.x*zoom,y:-old.y*zoom});}
        let offset=null;
        if(port?.matches('button[data-slot],button[data-material-column-slot]')){
            const center=portCenter(port),dx=point&&!reducedMotion.matches?point.x-center.x:0,dy=point&&!reducedMotion.matches?point.y-center.y:0;
            const factor=Math.min(.22,6/(Math.hypot(dx,dy)||1))/zoom,previous=portOffsets.get(port)||{x:0,y:0};
            offset={x:dx*factor,y:dy*factor};shifts.set(port,{x:(offset.x-previous.x)*zoom,y:(offset.y-previous.y)*zoom});
        }
        return {port,offset,shifts};
    }
    function paintMagnet({port,offset}){
        if(magneticPort&&magneticPort!==port){delete magneticPort.dataset.magnetic;magneticPort.style.removeProperty('translate');portOffsets.delete(magneticPort);}
        magneticPort=port;
        if(port){
            if(port.dataset.magnetic!=='true')port.dataset.magnetic='true';
            if(offset){
                portOffsets.set(port,offset);const translate=`${offset.x}px ${offset.y}px`;
                if(port.style.translate!==translate)port.style.translate=translate;
            }
        }
        if(root.classList.contains('dae-port-magnet')!==!!port)root.classList.toggle('dae-port-magnet',!!port);
    }
    function setMagnet(port,point=null){
        paintMagnet(measureMagnet(port,point));
    }
    function materialTargetAt(x,y,source=null){
        const snapshot=source?materialDropSnapshot(source):null;
        const ignored=new Set([source?.id,...(source?.type===GROUP_TYPE?source.properties.members||[]:[])].map(String));
        let nearest=null,distance=SLOT_MAGNET_RADIUS;
        for(const c of cards.values())if(!ignored.has(String(c.node.id)))for(const projected of c.materialPorts?.values()||[]){
            const {port,entry}=projected;if(entry.side!=='input'||port.hidden||port.disabled||!acceptsMaterialDrop(entry,snapshot))continue;
            const center=portCenter(port),d=Math.hypot(x-center.x,y-center.y);if(d<distance){nearest={...entry,element:port,node:c.node};distance=d;}
        }
        const topCard=document.elementsFromPoint(x,y).map(e=>e.closest('.dae-creative-card')).find(e=>e&&!ignored.has(e.dataset.nodeId));
        for(const c of cards.values())for(const target of c.element===topCard&&!c.body.hidden&&!c.body.inert?adapterFor(c.node)?.materialTargets?.(c.node)||[]:[]){
            if(!acceptsMaterialDrop(target,snapshot))continue;
            const visible=target.element.getBoundingClientRect();if(!visible.width||!visible.height)continue;
            const scroll=target.clipElement?.getBoundingClientRect();
            if(scroll&&(x<scroll.left||x>scroll.right||y<scroll.top||y>scroll.bottom))continue;
            const port=c.materialPorts?.get(target.element)?.port;if(port?.hidden||port?.disabled)continue;
            for(const element of [target.element,...(target.dropElements||[])]){const r=element.getBoundingClientRect();if(r.width&&r.height&&x>=r.left&&x<=r.right&&y>=r.top&&y<=r.bottom)return {...target,element:port||target.element,node:c.node};}
        }
        return nearest;
    }
    function previewMaterialDrop(source,x,y){
        for(const element of materialDropElements)delete element.dataset.materialDrop;
        materialDropElements=[];materialDropHint.hidden=true;hoverPoint=null;setMagnet(null);
        const snapshot=materialDropSnapshot(source);if(!snapshot)return false;
        const target=materialTargetAt(x,y,source);if(!target)return false;
        materialDropElements=typeof target.previewElements==='function'?target.previewElements(materialDropCount(snapshot)):target.previewElements||[target.anchorElement||target.element,...(target.dropElements||[])];
        for(const element of materialDropElements)element.dataset.materialDrop='true';
        setMagnet(target.project===false?null:target.element);materialDropHint.textContent=target.label||'松开填入此列';
        const bounds=root.getBoundingClientRect();
        materialDropHint.hidden=false;
        materialDropHint.style.left=Math.max(8,Math.min(x-bounds.left+16,root.clientWidth-materialDropHint.offsetWidth-8))+'px';
        materialDropHint.style.top=Math.max(8,Math.min(y-bounds.top+16,root.clientHeight-materialDropHint.offsetHeight-8))+'px';
        return true;
    }
    function receiveMaterialGroup(source,x,y){
        const collection=materialDropSnapshot(source);if(!collection)return false;
        const target=materialTargetAt(x,y,source);if(!target)return false;
        if(target.connect){
            const r=root.getBoundingClientRect();
            connectToCard({node:source,index:MATERIAL_SLOT,side:'output',mediaKind:source.type===UPLOAD_TYPE?uploadKind(source):null},target.node,{x:x-r.left,y:y-r.top});
            return true;
        }
        history.begin();
        try{const adapter=adapterFor(target.node),bound=target.project!==false&&adapter.bindMaterialColumn?.(target.node,target.key,source);if(!bound)adapter.acceptMaterials(target.node,target.key,collection);message(bound?'已绑定素材组与列头，可撤销。':'已填入素材，可在表格中撤销。');}
        catch(error){message(error.message);}
        finally{history.end();dirty();sync();}
        return true;
    }
    function nearestPort(x,y,context=null){
        if(picker||workspace||context?.materialKey!==undefined||context?.dropOutput)return null;
        if(context?.side==='output'&&materialDropSnapshot(context.node)){const target=materialTargetAt(x,y,context.node);if(target)return target.element;if(materialTargetAt(x,y))return null;}
        const hit=document.elementFromPoint(x,y),direct=hit?.closest('button[data-slot]'),hitCard=hit?.closest('.dae-creative-card');
        // At low zoom, the screen-sized magnet radius overlaps card drag handles.
        if(!context&&hit?.closest('.dae-creative-heading,.dae-creative-width-handle'))return null;
        if(hit?.closest('button:not([data-slot]):not([data-material-column-slot]),input,textarea,select,a,video,.dae-creative-picker,.dae-library-overlay'))return null;
        let best=null,distance=SLOT_MAGNET_RADIUS;
        if(!context)for(const c of cards.values())for(const {port} of c.materialPorts?.values()||[]){
            if(port.hidden||port.disabled)continue;const center=portCenter(port),d=Math.hypot(x-center.x,y-center.y);if(d<distance){best=port;distance=d;}
        }
        for(const c of cards.values()){
            if(!unifiedNode(c.node)||context?.node===c.node||suppressGroupSlots(host.nodes(graph),c.node,selected))continue;
            if(!context&&hitCard&&hitCard!==c.element)continue;
            const bounds=c.element.getBoundingClientRect();
            if(x>bounds.left&&x<bounds.right&&y>bounds.top&&y<bounds.bottom&&!hit?.closest('[data-slot]'))continue;
            for(const port of c.ports.querySelectorAll('button[data-slot]')){
                if(port.disabled||context?.side===port.dataset.side)continue;
                if(context){
                    const compatible=context.side==='output'?targetChoices(context.node,context.index,c.node).length:
                        targetChoices(c.node,MATERIAL_SLOT,context.node).some(choice=>context.index===MATERIAL_SLOT||choice.index===context.index);
                    if(!compatible)continue;
                }
                const r=port.getBoundingClientRect();if(!r.width||!r.height||getComputedStyle(port).visibility==='hidden')continue;
                if(port===direct)return port;
                const center=portCenter(port),edgeY=context?Math.max(bounds.top,Math.min(y,bounds.bottom)):center.y,d=Math.hypot(x-center.x,y-edgeY);
                if(d<distance){best=port;distance=d;}
            }
        }
        return best;
    }
    root.addEventListener('pointermove',e=>{const rect=root.getBoundingClientRect();pointerPoint={x:e.clientX-rect.left,y:e.clientY-rect.top};if(!drag){hoverPoint={x:e.clientX,y:e.clientY};animateWires();}},true);
    root.addEventListener('pointerleave',()=>{hoverPoint=null;if(!drag){setMagnet(null);setIncomingWire(null);}animateWires();});
    for(const event of ['focusin','focusout','transitionrun','transitionend'])root.addEventListener(event,animateWires);
    root.addEventListener('pointerdown',e=>{if(e.button===0)clearCanvasTextSelection(root,e.target);},true);
    root.addEventListener('pointerdown',e=>{
        if(e.button!==0||drag||e.target.closest('path[data-link-id],.dae-library-overlay'))return;
        if(e.target.closest('.dae-column-divider,[role=separator]'))return;
        const port=nearestPort(e.clientX,e.clientY);
        if(port){setMagnet(port);portStarts.get(port)?.(e);}
    },true);
    root.addEventListener('pointerdown',e=>{if(picker&&!picker.contains(e.target))closePicker();},true);
    // Run before panel/material-group capture handlers so a mixed selection has
    // one owner. Single-material drags keep their existing sorting/drop behavior.
    root.addEventListener('pointerdown',e=>{
        const element=e.target.closest('.dae-creative-card'),c=element&&cardOwners.get(element)?.card;
        if(!c)return;
        if((c.node.type===GROUP_TYPE||c.node.type===UPLOAD_TYPE||c.node.type==='DAELAB.TextInput')&&(selected.size===1||!selected.has(c.node.id)))return;
        if(startCardDrag(c,e))e.stopImmediatePropagation();
    },true);
    root.addEventListener('dblclick',e=>{if(e.target.closest('.dae-creative-card,.dae-creative-picker,.dae-creative-zoom,path'))return;const r=root.getBoundingClientRect();choose({x:e.clientX-r.left,y:e.clientY-r.top});});
    root.addEventListener('contextmenu',e=>{if(e.target.closest('.dae-creative-card,.dae-creative-picker,.dae-creative-zoom,path,input,textarea'))return;e.preventDefault();const r=root.getBoundingClientRect();choose({x:e.clientX-r.left,y:e.clientY-r.top});});
    root.addEventListener('dragover',e=>{if(!materialDrag||!e.dataTransfer?.types.includes(materialDragType)||e.target.closest('.dae-creative-card,.dae-creative-picker,.dae-library-overlay'))return;e.preventDefault();e.stopPropagation();e.dataTransfer.dropEffect=materialDrag.move?'move':'copy';},true);
    root.addEventListener('drop',e=>{
        if(!e.dataTransfer?.types.includes(materialDragType)||e.target.closest('.dae-creative-card,.dae-creative-picker,.dae-library-overlay'))return;
        e.preventDefault();e.stopPropagation();const source=materialDrag;materialDrag=null;
        if(!source||source.token!==e.dataTransfer.getData(materialDragType)||source.graph!==graph||!validConnection(source.context)||JSON.stringify(snapshotFor(source.context))!==source.stamp){message('素材来源已变化，请重新拖出');return;}
        const r=root.getBoundingClientRect();void outputMaterials(source.context,{x:e.clientX-r.left,y:e.clientY-r.top},{move:source.move});
    },true);
    root.addEventListener('dragover',e=>{if(e.target.closest('.dae-library-overlay')||!e.dataTransfer?.types.includes('Files'))return;e.preventDefault();e.stopPropagation();e.dataTransfer.dropEffect='copy';},true);
    root.addEventListener('drop',async e=>{
        const files=[...(e.dataTransfer?.files||[])];if(!files.length||e.target.closest('.dae-library-overlay'))return;
        if(files.length===1&&mediaKind(files[0].name)&&e.target.closest('.dae-upload'))return;
        e.preventDefault();e.stopPropagation();closePicker();
        const supported=files.flatMap(file=>{const type=/\.docx$/i.test(file.name)?'DAELAB.ScriptParser':mediaKind(file.name)?UPLOAD_TYPE:null;return type?[{file,type}]:[];}),skipped=files.length-supported.length;
        if(!supported.length){message('请选择 DOCX 剧本，或 PNG、JPG、WebP、MP4、WebM、MOV 素材');return;}
        const ownerGraph=graph,r=root.getBoundingClientRect(),point={x:e.clientX-r.left,y:e.clientY-r.top},created=[];let x=point.x;
        history.begin();
        try{for(const {file,type} of supported){const node=add(type,{x,y:point.y});if(!node)break;created.push({node,file});x+=(cardWidth(type)+32)*state.viewport.zoom;}}
        finally{history.end();}
        selected=new Set(created.map(item=>item.node.id));paintSelection();
        message(`已创建 ${created.length} 个${supported.some(item=>item.type!==UPLOAD_TYPE)?'文件节点':'上传节点'}${skipped?`，已跳过 ${skipped} 个不支持的文件`:''}`);
        for(const {node,file} of created){if(host.graph()!==ownerGraph)break;if(node.graph===ownerGraph)try{await adapterFor(node).upload(node,file);}catch(error){message(error.message);}}
    },true);
    root.addEventListener('wheel',e=>{
        if(e.target.closest('.dae-creative-picker,dialog,.dae-creative-toolbar'))return;
        if(drag){e.preventDefault();return;}
        // Give scrollable content its own wheel, while Ctrl always zooms the canvas.
        if(!e.ctrlKey){
            const horizontal=e.shiftKey||Math.abs(e.deltaX)>Math.abs(e.deltaY);
            for(let owner=e.target;owner&&owner!==root;owner=owner.parentElement){
                const style=getComputedStyle(owner),overflow=horizontal?style.overflowX:style.overflowY;
                if(/auto|scroll/.test(overflow)&&(horizontal?owner.scrollWidth>owner.clientWidth:owner.scrollHeight>owner.clientHeight))return;
            }
        }
        caretReveal.suspend();closePicker();setMagnet(null);e.preventDefault();e.stopPropagation();const r=root.getBoundingClientRect();
        state.viewport=wheelViewport(state.viewport,{x:e.clientX-r.left,y:e.clientY-r.top},e,root.clientHeight);navigate();
    },{passive:false,capture:true});
    root.addEventListener('pointerdown',e=>{
        if(e.button!==1||e.target.closest('dialog,.dae-creative-picker,.dae-library-overlay'))return;
        caretReveal.suspend();e.preventDefault();e.stopPropagation();setMagnet(null);closePicker();root.focus();
        drag={kind:'pan',x:e.clientX,y:e.clientY,original:{...state.viewport}};root.dataset.panning='true';root.setPointerCapture(e.pointerId);
    },true);
    root.addEventListener('auxclick',e=>{if(e.button===1)e.preventDefault();});
    root.addEventListener('pointerdown',e=>{
        if(e.target.closest('button,input,select,textarea,.dae-creative-card,.dae-creative-picker,path')||e.button!==0||hasCanvasTextSelection(root))return;
        e.preventDefault();root.focus();closePicker();setMagnet(null);
        const base=e.shiftKey?new Set(selected):new Set();selected=new Set(base);selectedLink=null;paintSelection();
        drag={kind:'marquee',x:e.clientX,y:e.clientY,base};root.setPointerCapture(e.pointerId);
    });
    root.addEventListener('pointermove',e=>{if(drag?.kind==='card'){moveCards(e);e.stopImmediatePropagation();}},true);
    function moveCards(e){
        const dx=e.clientX-drag.x,dy=e.clientY-drag.y;
        if(!drag.moved){
            if(Math.hypot(dx,dy)<4)return;
            history.begin();drag.moved=true;
            for(const owner of drag.owners)owner.node.properties.members=owner.members.filter(id=>!drag.ids.has(id));
            if(drag.owners.length)paintSelection();
            root.setPointerCapture(e.pointerId);
        }
        for(const {card,x,y} of drag.originals){
            card.layout.x=x+dx/state.viewport.zoom;
            card.layout.y=y+dy/state.viewport.zoom;
        }
        // Translation leaves card content and local slot offsets unchanged.
        syncPositions(drag.ids);
    }
    root.addEventListener('pointermove',e=>{if(!drag)return;if(drag.kind==='detach'){if(drag.fromLine){if(Math.hypot(e.clientX-drag.x,e.clientY-drag.y)<3)return;drag.fromLine=false;root.setPointerCapture(e.pointerId);}drag.point={x:e.clientX,y:e.clientY};animateWires();return;}if(drag.kind==='wire'){const preview=previewMaterialDrop(!drag.dropOutput&&drag.side==='output'&&drag.materialKey===undefined?drag.node:null,e.clientX,e.clientY),r=root.getBoundingClientRect(),port=nearestPort(e.clientX,e.clientY,drag);if(!preview)setMagnet(port);const target=port?.getBoundingClientRect();drag.point={x:(target?target.left+target.width/2:e.clientX)-r.left,y:(target?target.top+target.height/2:e.clientY)-r.top};previewConnection(drag,drag.point);return;}const dx=e.clientX-drag.x,dy=e.clientY-drag.y;if(drag.kind==='pan'){state.viewport.x=drag.original.x+dx;state.viewport.y=drag.original.y+dy;navigate();}else if(drag.kind==='marquee'){
            const r=root.getBoundingClientRect(),left=Math.min(drag.x,e.clientX),top=Math.min(drag.y,e.clientY),right=Math.max(drag.x,e.clientX),bottom=Math.max(drag.y,e.clientY);
            marquee.hidden=false;Object.assign(marquee.style,{left:`${left-r.left}px`,top:`${top-r.top}px`,width:`${right-left}px`,height:`${bottom-top}px`});
            selected=new Set(drag.base);
            if(Math.abs(dx)>3||Math.abs(dy)>3)for(const c of cards.values()){const b=c.element.getBoundingClientRect();if(b.right>left&&b.left<right&&b.bottom>top&&b.top<bottom)selected.add(c.node.id);}
            paintSelection();
        }});
    const endDrag=e=>{if(!drag)return;if(drag.kind==='card'){finishCardDrag(e.type!=='pointerup');return;}const current=drag,dropHit=current?.kind==='wire'?(nearestPort(e.clientX,e.clientY,current)||document.elementFromPoint(e.clientX,e.clientY)):document.elementFromPoint(e.clientX,e.clientY);previewMaterialDrop(null);setMagnet(null);setWireSource(null);drag=null;marquee.hidden=true;delete root.dataset.panning;wires.querySelector('[data-preview]')?.remove();if(!current||current.kind==='pan')return;
        if(current.kind==='detach'){if(e.type==='pointerup'&&Math.hypot(e.clientX-current.x,e.clientY-current.y)>=40){removeWire(current.id);message('已断开连线，可撤销');}else drawWires();return;}
        if(current.kind==='wire'&&e.type==='pointerup'){
            if(!validConnection(current)){message('素材或接口已改变，请重新连线');return;}
            if(current.dropOutput){
                if(!root.contains(dropHit)||Math.hypot(e.clientX-current.x,e.clientY-current.y)<4)return;
                const existing=current.dropOutput.existing?.();
                if(existing){select(existing);return;}
                const r=root.getBoundingClientRect();let target;
                history.begin();
                try{
                    target=createNode(current.dropOutput.type,{x:e.clientX-r.left,y:e.clientY-r.top});
                    if(target){current.dropOutput.bind(target);dirty();sync();select(target);}
                }catch(error){
                    if(target){host.removeNode(graph,target);delete state.cards[target.id];sync();}
                    message(error.message);
                }finally{history.end();}
                return;
            }
            if(current.materialKey!==undefined){const r=root.getBoundingClientRect();suppressSourceClick=true;setTimeout(()=>{suppressSourceClick=false;},250);if(Math.hypot(e.clientX-current.x,e.clientY-current.y)<4){const b=current.element.getBoundingClientRect();choose({x:b.right-r.left+40,y:b.bottom-r.top+40},current);}else if(root.contains(dropHit)&&!dropHit?.closest('.dae-creative-card'))choose({x:e.clientX-r.left,y:e.clientY-r.top},current);else message('请拖到画布空白处输出素材组');return;}
            if(current.side==='output'&&receiveMaterialGroup(current.node,e.clientX,e.clientY))return;
            if(current.side==='output'&&materialDropSnapshot(current.node)&&materialTargetAt(e.clientX,e.clientY)){message('此位置不支持当前素材类型');return;}
            const hit=dropHit,port=hit?.closest('button[data-slot]'),card=hit?.closest('.dae-creative-card');
            const target=card&&[...cards.values()].find(c=>String(c.node.id)===card.dataset.nodeId)?.node;
            if(port&&target&&suppressGroupSlots(host.nodes(graph),target,selected)){message('连接已取消，目标接口当前不可用');return;}
            if(target&&current.side==='output'&&(!port||port.dataset.side==='input')){
                const r=root.getBoundingClientRect(),index=port?Number(port.dataset.slot):MATERIAL_SLOT;
                connectToCard({...current,targetIndex:index===MATERIAL_SLOT?null:index},target,{x:e.clientX-r.left,y:e.clientY-r.top});
            }else if(target&&current.side==='input'&&(!port||port.dataset.side==='output')){
                const index=port?Number(port.dataset.slot):unifiedNode(target)?MATERIAL_SLOT:0;
                const r=root.getBoundingClientRect();
                connectToCard({node:target,index,side:'output',slot:target.outputs?.[index],mediaKind:target.type===UPLOAD_TYPE?uploadKind(target):null,targetIndex:current.index===MATERIAL_SLOT?null:current.index},current.node,{x:e.clientX-r.left,y:e.clientY-r.top});
            }
            else if(root.contains(hit)&&!hit.closest('.dae-creative-card,.dae-creative-zoom,.dae-creative-picker,path')){const r=root.getBoundingClientRect();choose({x:e.clientX-r.left,y:e.clientY-r.top},current);}
            else message('连接已取消，请拖到兼容接口或空白处');
        }dirty();};root.addEventListener('pointerup',endDrag);root.addEventListener('pointercancel',endDrag);
    root.addEventListener('pointerup',e=>{if(drag?.kind==='card')finishCardDrag(false);},true);
    root.addEventListener('pointercancel',e=>{if(drag?.kind==='card')finishCardDrag(true);},true);
    root.addEventListener('pointerleave',()=>{if(drag?.kind==='card'&&!drag.moved)finishCardDrag(true);});
    root.addEventListener('lostpointercapture',e=>{if(drag?.kind==='card')finishCardDrag(true);});
    const editable=target=>target?.closest?.('input,textarea,select,[contenteditable]:not([contenteditable=false])');
    function copyNode(e){
        if(!visible||editable(e.target)||hasCanvasTextSelection(root)||e.target.closest('[role=grid],.dae-library-overlay')||workspace||picker)return;
        const copyIds=expandGroupSelection(graph,selected,host.nodes(graph));const list=[...copyIds].map(id=>cards.get(id)).filter(Boolean);if(!list.length)return;
        const left=Math.min(...list.map(c=>c.layout.x)),top=Math.min(...list.map(c=>c.layout.y));
        const nodes=list.map(c=>({...copySnapshot(c.node,c.layout),sourceId:c.node.id,offset:{x:c.layout.x-left,y:c.layout.y-top}}));
        const snapshot={...nodes[0],nodes,links:graphLinks(graph).filter(l=>copyIds.has(l.origin_id)&&copyIds.has(l.target_id)).map(l=>({source:l.origin_id,output:l.origin_slot,target:l.target_id,input:l.target_slot}))};
        e.clipboardData.setData('text/plain',JSON.stringify(snapshot));
        e.preventDefault();e.stopPropagation();pasteCount=0;message('已复制节点；Ctrl+V 粘贴为新节点');
    }
    function pasteNode(e){
        if(!visible||editable(e.target)||hasCanvasTextSelection(root)||e.target.closest('[role=grid],.dae-library-overlay')||workspace||picker)return;
        const snapshot=readSnapshot(e.clipboardData.getData('text/plain'));if(!snapshot)return;
        e.preventDefault();e.stopPropagation();
        const entries=snapshot.nodes||[snapshot],created=[],mapping=new Map();
        if(!entries.length||entries.some(item=>!supportedNode({type:item.node?.type}))){message('包含不支持的节点，无法粘贴');return;}
        const point=pointerPoint||{x:root.clientWidth/2,y:root.clientHeight/2},v=state.viewport,offset=32*(++pasteCount);
        history.begin();try{
            for(const item of entries){
                const node=host.createNode(item.node.type);if(!node)throw new Error('节点未加载');created.push(node);
                const data=JSON.parse(JSON.stringify(item.node));delete data.id;
                for(const input of data.inputs||[])input.link=null;for(const output of data.outputs||[])output.links=null;
                adapterFor(node)?.prepareCopy?.(node,data);
                host.configureNode(node,data);host.addNode(graph,node);mapping.set(item.sourceId,node);
                node.pos=[Math.max(0,...host.nodes(graph).filter(n=>n!==node).map(n=>n.pos[0]+n.size[0]))+80,100];
                state.cards[node.id]={x:(point.x-v.x)/v.zoom+offset+(item.offset?.x||0),y:(point.y-v.y)/v.zoom+offset+(item.offset?.y||0),width:Number(item.layout?.width)||cardWidth(node.type),...(Number.isFinite(item.layout?.height)?{height:item.layout.height}:{}),expanded:item.layout?.expanded!==false};
            }
            remapGroupMembers(created,mapping);
            for(const node of created)adapterFor(node)?.remapCopy?.(node,mapping);
            for(const link of snapshot.links||[]){const source=mapping.get(link.source),target=mapping.get(link.target);if(source&&target&&!host.connect(graph,source,link.output,target,link.input))throw new Error('内部连线恢复失败');}
            dirty();sync();selected=new Set(created.map(n=>n.id));selectedLink=null;paintSelection();root.focus({preventScroll:true});message(`已粘贴 ${created.length} 个新节点`);
        }catch(error){for(const node of created){if(node.graph===graph){host.removeNode(graph,node);delete state.cards[node.id];}else node.onRemoved?.();}message(`粘贴失败：${error.message}`);}finally{history.end();}

    }
    root.addEventListener('copy',copyNode,true);root.addEventListener('paste',pasteNode,true);
    root.addEventListener('keydown',e=>{
        // Saving belongs to the native workflow even while a select/text field has focus.
        // Composition keys retain editor ownership and must never dispatch a host save.
        if((e.ctrlKey||e.metaKey)&&String(e.key).toLowerCase()==='s'&&!e.isComposing&&e.keyCode!==229)return;
        if(hasCanvasTextSelection(root)){e.stopPropagation();return;}
        if(picker?.contains(e.target)){
            if(['ArrowDown','ArrowUp','Home','End'].includes(e.key)&&!e.isComposing){
                e.preventDefault();const items=[...picker.querySelectorAll('button:not(:disabled)')],index=items.indexOf(document.activeElement);
                const next=e.key==='Home'?0:e.key==='End'?items.length-1:e.key==='ArrowDown'?(index+1)%items.length:(index-1+items.length)%items.length;
                const item=items[next];if(item){item.focus({preventScroll:true});const list=item.parentElement,r=item.getBoundingClientRect(),bounds=list.getBoundingClientRect();if(r.top<bounds.top)list.scrollTop-=bounds.top-r.top;else if(r.bottom>bounds.bottom)list.scrollTop+=r.bottom-bounds.bottom;}
            }
            if(e.key==='Escape'&&!e.isComposing){e.preventDefault();closePicker();root.focus();}e.stopPropagation();return;}
        if(e.target.closest('input,textarea,select,[contenteditable=true]')){e.stopPropagation();return;}
        if(e.key==='Escape'){if(drag?.kind==='card')finishCardDrag(true);if(drag?.kind==='marquee'){selected=new Set(drag.base);paintSelection();}marquee.hidden=true;delete root.dataset.panning;previewMaterialDrop(null);setMagnet(null);pending=null;drag=null;closePicker();drawWires();message('已取消');}
        if(e.key==='Delete'||e.key==='Backspace'){
            e.preventDefault();e.stopPropagation();
            if(selectedLink!=null){removeWire(selectedLink);return;}
            const ids=expandGroupSelection(graph,selected,host.nodes(graph));
            const warning=deletionWarning([...ids].map(id=>graph.getNodeById(id)));
            if(warning){message(warning);return;}
            history.begin();
            try{for(const id of ids){const c=cards.get(id);if(c){host.removeNode(graph,c.node);delete state.cards[id];}}}
            finally{history.end();}
            selected.clear();dirty();sync();return;
        }
        if(history.prepareNativeShortcut(e)){e.stopPropagation();return;}
        e.stopPropagation();});
    function show(){graph=host.graph();state=canvasState(graph);state.active=true;visible=true;root.hidden=false;document.body.dataset.daelabCreative='true';viewport();sync();dirty();}
    function hide(save=true){root.dispatchEvent(new Event('dae-canvas-hide'));if(save&&state){state.active=false;dirty();}visible=false;root.hidden=true;delete document.body.dataset.daelabCreative;clear();closePicker();host.redrawNative();}
    const timer=setInterval(sync,250);root.hidden=true;
    return {root,show,hide,sync,syncPositions,add,fit,select,receiveMaterialGroup,previewMaterialDrop,get selectedIds(){return [...selected];},get active(){return visible;},destroy(){caretReveal.destroy();hide(false);assetLibrary.destroy();resizeObserver.disconnect();clearInterval(timer);root.removeEventListener('dae-table-output',tableOutput);root.remove();}};
}
