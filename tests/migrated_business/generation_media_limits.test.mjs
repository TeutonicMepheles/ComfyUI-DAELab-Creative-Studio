import test from 'node:test';
import assert from 'node:assert/strict';
import {createVideoTasks} from '../../frontend/src/features/generation/video_tasks_model.mjs';
import {bindLinkedTaskReference} from '../../frontend/src/features/generation/video_task_linked_prompt.mjs';
import {generationInput,rowGenerationConfig,mediaLimitError,mediaLimitsForMode,referenceMediaCounts,taskMediaMode} from '../../frontend/src/features/generation/table_generation_model.mjs';

const limits={
  total:32,
  modes:{
    text2video:{images:{min:0,max:0},videos:{min:0,max:0}},
    singleImage2video:{images:{min:1,max:1},videos:{min:0,max:0}},
    frames2video:{images:{min:2,max:2},videos:{min:0,max:0}},
    mixed2video:{images:{min:0,max:30},videos:{min:0,max:10}},
  },
};

test('upload and execution resolve the same mode, with optional combined limits',()=>{
  assert.deepEqual(mediaLimitsForMode(limits,'frames2video'),limits.modes.frames2video);
  assert.equal(taskMediaMode({kind:'video',mode:'singleImage2video'},limits),'singleImage2video');
  assert.equal(taskMediaMode({kind:'image',mode:'text2image'},{modes:{image2image:{}}}),'image2image');
  const mixed=[...Array.from({length:30},()=>({kind:'image'})),...Array.from({length:10},()=>({kind:'video'}))];
  assert.equal(mediaLimitError(mixed,{modes:limits.modes},{mode:'omni2video'}),null);
  assert.match(mediaLimitError(Array.from({length:11},()=>({kind:'video'})),limits,{model:'Seedance 2.5',mode:'mixed2video'}),/最多支持 10 个参考视频/);
  assert.match(mediaLimitError([...Array.from({length:30},()=>({kind:'image'})),...Array.from({length:3},()=>({kind:'video'}))],limits,{model:'Seedance 2.5',mode:'mixed2video'}),/最多支持 32 项/);
  assert.deepEqual(referenceMediaCounts([{kind:'image'},{},{kind:'video'}]),{images:2,videos:1});
});

test('submission rejects references beyond the selected model slots before freezing input',()=>{
  const state=createVideoTasks({model:'Seedance 2.5',prompt:'保持主体一致'});
  const output=state.table.fields.find(field=>field.id===state.fieldId);
  const row=state.table.records[0];
  const column={id:'videos',name:'参考视频',type:'content',videoInput:'reference_video'};
  state.table.fields.push(column);
  row.values[column.id]=Array.from({length:11},(_,index)=>({id:`video-${index}`,kind:'video',url:`/view?filename=${index}.mp4&type=input`}));
  const config=rowGenerationConfig(row,state.fieldId,output.generation);
  bindLinkedTaskReference(state.table,row,state.fieldId,config,column);
  assert.throws(
    ()=>generationInput(state.table,state.fieldId,row.id,{mediaLimits:limits}),
    /最多支持 10 个参考视频.*请移除 1 个/,
  );
  row.values[column.id].pop();
  bindLinkedTaskReference(state.table,row,state.fieldId,config,column);
  const input=generationInput(state.table,state.fieldId,row.id,{mediaLimits:limits});
  assert.equal(input.assets.filter(asset=>asset.kind==='video').length,10);
});

test('Qwen Creative Studio submission remains a hard one-image contract',()=>{
  const qwenLimits={total:32,modes:{
    text2image:{images:{min:0,max:0},videos:{min:0,max:0}},
    image2image:{images:{min:1,max:1},videos:{min:0,max:0}},
  }};
  assert.match(
    mediaLimitError([{kind:'image'},{kind:'image'}],qwenLimits,{model:'Qwen-Image-2.1 Turbo（本地）',mode:'image2image'}),
    /最多支持 1 张参考图片/,
  );
});
