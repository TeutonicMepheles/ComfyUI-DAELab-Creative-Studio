import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {connectedOutputNode,outputPosition} from '../../frontend/src/canvas/creative_output.mjs';
import {GROUP_TYPE} from '../../frontend/src/features/groups/material_group_model.mjs';
import {slotRows,hasTableInput} from '../../frontend/src/features/prompt/llm_slot_model.mjs';

// Exercise the real adapter and canvas output transaction without registering ComfyUI globals.
const read=file=>readFileSync(new URL('../../frontend/src/'+file,import.meta.url),'utf8');
const source=read('integrations/comfyui/business/llm_style_preview.js');
const view=read('canvas/creative_canvas_view.mjs');
const register=source.slice(source.indexOf('function connectResult('),source.indexOf('globalThis.addEventListener'));
const transaction=view.slice(view.indexOf('function textOutputTarget('),view.indexOf('const context=Object.freeze({',view.indexOf('function textOutputTarget(')));
const actions=view.slice(view.indexOf('prepareTextOutput(){'),view.indexOf('beginMaterialDrag(key,dataTransfer)'));
function fixture(snapshot){
 let adapter;
 const api={version:1,registerAdapter:(_,a)=>{adapter=a;}};
 new Function('globalThis','connectedOutputNode','GROUP_TYPE','slotRows','hasTableInput',register+';register();')({[Symbol.for('DAELAB.CreativeCanvas.API.v1')]:api},connectedOutputNode,GROUP_TYPE,slotRows,hasTableInput);
 const {nodes,links}=snapshot??{nodes:[{id:1,type:'DAELAB.LLMStylePreviewB',properties:{llmStylePreview:{source:''}},inputs:[],outputs:[{links:[]}]}],links:{}};
 const graph={links,getNodeById:id=>id===99?{id:99,type:'DAELAB.Table'}:nodes.find(n=>n.id===id)};
 const node=nodes[0];
 Object.defineProperty(node,'graph',{value:graph});
 node.connect=(origin_slot,target,target_slot)=>{
  const id=Object.keys(links).length+1;
  links[id]={id,origin_id:node.id,origin_slot,target_id:target.id,target_slot};
  target.inputs[target_slot].link=id;
  node.outputs[origin_slot].links.push(id);return links[id];
 };
 const state={cards:{},viewport:{zoom:1,x:0,y:0}};
 for(const n of nodes)state.cards[n.id]={x:0,y:0};
 const createNode=(type,point)=>{
  const target={id:nodes.length+1,type,properties:type===GROUP_TYPE?{members:[]}:{},inputs:[{name:'source_report'}],widgets:[{name:'text',value:''}]};
  nodes.push(target);state.cards[target.id]=point;return target;
 };
 const noop=()=>{};
 const removeNode=(_,item)=>{
  nodes.splice(nodes.indexOf(item),1);
  for(const id of node.outputs[0].links.slice())if(links[id].target_id===item.id){delete links[id];node.outputs[0].links.splice(node.outputs[0].links.indexOf(id),1);}
 };
 const env={graph,state,GROUP_TYPE,createNode,outputPosition,c:{node,layout:{x:0,y:0,width:400}},cards:new Map(),cardWidth:()=>300,leased:true,visible:true,history:{begin:noop,end:noop},dirty:noop,sync:noop,select:noop,host:{graph:()=>graph,tickGroups:noop,removeNode},adapterFor:()=>adapter};
 const context=new Function(...Object.keys(env),transaction+';return {'+actions+'};')(...Object.values(env));
 return {node,nodes,links,context,state,output:()=>adapter.dropOutput(node),createNode,save:()=>JSON.parse(JSON.stringify({nodes,links}))};
}

test('each batch row owns a separate connected group and only the first reuses the empty destination',()=>{
 const f=fixture();
 const manual=f.createNode(GROUP_TYPE,{x:30,y:40});
 f.output().bind(manual);
 assert.equal(f.output().existing(),manual);
 f.links[90]={origin_id:99,origin_slot:0,target_id:1,target_slot:3};
 f.node.inputs=[{link:90}];
 const first=fixture(f.save());
 first.context.prepareTextOutput();
 assert.equal(first.nodes.length,2);
 assert.ok(first.context.confirmOutput(()=>true,['三','一','二']));
 const positions=first.nodes.filter(n=>n.type===GROUP_TYPE).map(n=>first.state.cards[n.id]);
 assert.equal(positions.length,3);
 assert.ok(positions[2].y-positions[1].y>=260);
 const next=fixture(first.save());
 assert.equal(next.output().destination(),null);
 assert.equal(next.output().existing(),null);
 next.context.prepareTextOutput();
 next.context.prepareTextOutput();
 assert.equal(next.nodes.length,8);
 assert.ok(next.context.confirmOutput(()=>true,['新二','新一']));
 const final=fixture(next.save());
 const groups=final.nodes.filter(n=>n.type===GROUP_TYPE);
 assert.deepEqual(groups.map(n=>n.properties.members.map(id=>final.nodes[id-1].widgets[0].value)),[['三'],['一'],['二'],['新二'],['新一']]);
 assert.deepEqual(final.node.outputs[0].links.map(id=>final.links[id].target_id),groups.map(n=>n.id));
 assert.equal(final.output().destination(),null);
});

test('single prompts retain separate editable text outputs',()=>{
 const f=fixture();
 f.node.properties.llmStylePreview.source='单条';
 for(const value of ['原结果','新结果']){
  f.context.prepareTextOutput();
  assert.equal(f.output().existing().type,'DAELAB.TextInput');
  assert.ok(f.context.confirmOutput(()=>true,[value]));
  assert.equal(f.output().existing(),null);
 }
 assert.deepEqual(f.nodes.slice(1).map(n=>n.widgets[0].value),['原结果','新结果']);
});

test('stale confirmation rolls back all new groups, members and links without removing the original empty group',()=>{
 const f=fixture();
 f.context.prepareTextOutput();
 const before=f.save();
 assert.throws(()=>f.context.confirmOutput(()=>false,['一','二','三']),/结果未输出/);
 assert.deepEqual(f.save(),before);
 assert.equal(f.output().destination(),f.nodes[1]);
 assert.deepEqual(Object.keys(f.state.cards),['1','2']);
});
