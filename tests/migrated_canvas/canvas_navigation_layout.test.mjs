import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';

function closures(path,names){
 const source=readFileSync(new URL('../../frontend/src/'+path,import.meta.url),'utf8');
 const ast=ts.createSourceFile(path,source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS),declarations=[];
 function visit(n){
  if(ts.isFunctionDeclaration(n)&&names.includes(n.name?.text))declarations.push(n.getText(ast));
  ts.forEachChild(n,visit);
 }
 visit(ast);
 assert.equal(declarations.length,names.length);
 return declarations.join('\n');
}

test('pan keeps scale-dependent controls stable and combines pending layout with navigation',()=>{
 const source=closures('canvas/creative_canvas_view.mjs',['queueLayout','flushLayout','viewport','navigate','setViewProperty']);
 const frames=new Map(),events=[],state={viewport:{x:1,y:2,zoom:1}},card={element:{dataset:{compact:'false'}}};
 const world={style:{}},zoomLabel={textContent:'100%'};
 let next=0;
 const globals={
  state,world,zoomLabel,grid:{style:{}},visible:true,magneticPort:null,graph:{},
  root:{style:{setProperty(){events.push('scale');}},dispatchEvent(){events.push('layout');}},
  host:{redraw(){events.push('redraw');}},history:{updateViewport(){events.push('history');}},
  cards:new Map([[1,card]]),compactCard(){events.push('compact');return state.viewport.zoom<.6;},
  update(){events.push('update');},drawWires(){events.push('wires');},
  requestAnimationFrame(callback){frames.set(++next,callback);return next;},cancelAnimationFrame(id){frames.delete(id);},
 };
 const api=new Function(...Object.keys(globals),'let viewportFrame=0,layoutFrame=0,renderedZoom;'+source+';return {viewport,navigate,queueLayout}')( ...Object.values(globals));
 api.viewport();events.length=0;
 api.queueLayout();api.navigate();state.viewport.x=12;api.navigate();api.queueLayout();
 assert.equal(frames.size,1);
 [...frames.values()][0]();
 assert.equal(world.style.transform,'translate(12px,2px) scale(1)');
 assert.deepEqual(events,['history','history','layout','wires']);
 assert.equal(frames.size,0);
 events.length=0;
 state.viewport.zoom=.5;api.navigate();[...frames.values()][0]();
 assert.equal(zoomLabel.textContent,'50%');
 assert.deepEqual(events,['history','scale','scale','compact','update','layout','wires']);
});

test('group geometry ignores unrelated cards and preserves heading, count and member invalidations',()=>{
 const source=closures('features/groups/material_groups.mjs',['groupLayoutSignature']);
 const group={id:1,properties:{members:[2,'3']}};
 const state={viewport:{zoom:1},cards:{1:{x:0,width:730},2:{x:12,width:350},3:{x:368,width:350},4:{x:900,width:460}}};
 const elements=Object.keys(state.cards).map(nodeId=>({dataset:{nodeId,selected:'false'},offsetHeight:180,querySelector:()=>({})}));
 const insertion={hidden:false};
 const read=new Function('canvasState','groups','host','elements','insertion','let selected=null,selectionActive=false,drag=null;'+source+';return d=>{drag=d;return groupLayoutSignature(elements)}')(()=>state,()=>[group],{graph:()=>({})},elements,insertion);
 const base=read();
 state.cards[4].x+=20;elements[3].offsetHeight+=10;state.viewport.zoom=.5;
 assert.equal(read(),base);
 state.viewport.zoom=.4;
 assert.notEqual(read(),base,'group count threshold crossed');
 state.viewport.zoom=1;
 elements[1].dataset.selected='true';
 const media=read();
 assert.notEqual(media,base);
 state.viewport.zoom=.75;assert.equal(read(),media);
 elements[1].querySelector=()=>null;
 const empty=read();assert.notEqual(empty,media);
 state.viewport.zoom=.8;assert.notEqual(read(),empty,'selected empty card reserves screen-space heading');
 const beforeDrag=read();
 const drag={kind:'member',moved:true,ids:[2],target:{id:1,index:0}};
 const moving=read(drag);state.cards[2].x+=7;
 assert.equal(read(drag),moving);
 insertion.hidden=true;
 assert.notEqual(read(drag),moving,'restore the same insertion slot after a temporary material drop preview');
 insertion.hidden=false;
 drag.target.index=1;assert.notEqual(read(drag),moving);
 drag.target=null;assert.notEqual(read(drag),moving);
 const outside=read(drag);group.properties.members=['3'];
 assert.notEqual(read(),outside,'drop outside invalidates member placement and decoration');
 group.properties.members=[2,'3'];state.cards[2].x-=7;
 assert.equal(read(),beforeDrag,'cancel restores the original geometry');
 state.cards[2].x+=7;
 const end=read();state.cards[2].x-=7;assert.notEqual(read(),end);
 const before=read();elements[2].offsetHeight++;assert.notEqual(read(),before);
 elements[2].offsetHeight--;group.properties.members.reverse();assert.notEqual(read(),before);
 group.properties.members.reverse();group.properties.collapsed=true;assert.notEqual(read(),before);
});
