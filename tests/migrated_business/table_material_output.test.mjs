import test from 'node:test';
import assert from 'node:assert/strict';
import {generationMaterials,parseTableOutputKey,tableMaterialSnapshot,tableOutputKey} from '../../frontend/src/application/table_material_output.mjs';

const asset=(id,kind,extra={})=>({id,assetId:id,kind,url:`/view?filename=${id}.${kind==='video'?'mp4':'png'}&type=output`,...extra});
function fixture(){
    return {
        fields:[
            {id:'text',name:'描述',type:'text'},
            {id:'mixed',name:'混合素材',type:'content'},
            {id:'result',name:'生成结果',type:'content',presentation:'generation',generation:{kind:'image'}},
        ],
        records:[
            {id:'a',name:'镜头甲',values:{text:'第一行',mixed:[asset('a1','image'),asset('a2','video'),{id:'bad',kind:'image'}]}},
            {id:'b',name:'镜头乙',values:{text:'第二行',mixed:[asset('a1','image'),asset('b1','image'),asset('a2','video')]}},
            {id:'c',name:'镜头丙',values:{text:'',mixed:[]}},
        ],
        meta:{},
    };
}

test('column output keeps row and cell order, skips invalid/empty content, and dedupes by stable material identity',()=>{
    const out=tableMaterialSnapshot(fixture(),'mixed');
    assert.equal(out.ready,true);
    assert.equal(out.scope,'column');
    assert.equal(out.skipped,1);
    assert.equal(out.deduplicated,2);
    assert.deepEqual(out.assets.map(a=>a.assetId),['a1','a2','b1']);
    assert.deepEqual(out.groups.map(g=>[g.kind,g.count]),[['image',2],['video',1]]);
    assert.deepEqual(out.groups[0].assetIndexes,[0,2]);
    assert.deepEqual(out.groups[1].assetIndexes,[1]);
    assert.deepEqual(out.assets.map(a=>a.provenance.recordId),['a','a','b']);
});

test('single-cell output is limited to that cell and splits text without inventing an empty group',()=>{
    const table=fixture();
    const text=tableMaterialSnapshot(table,'text','b');
    assert.equal(text.scope,'cell');
    assert.deepEqual(text.texts,['第二行']);
    assert.deepEqual(text.groups,[{kind:'text',label:'描述 · 文本',assetIndexes:[],textIndexes:[0],count:1}]);
    table.records[2].values.text='';
    const empty=tableMaterialSnapshot(table,'text','c');
    assert.equal(empty.ready,false);
    assert.deepEqual(empty.groups,[]);
});

test('generation results expose a same-type plan while preserving request provenance',()=>{
    const table=fixture();
    table.records[0].values.result=[asset('r1','image')];
    table.records[0].meta={generationColumns:{result:{requestId:'request-a'}}};
    table.records[1].values.result=[asset('r2','video')];
    const out=tableMaterialSnapshot(table,'result');
    assert.deepEqual(out.groups.map(group=>group.kind),['image','video']);
    assert.equal(out.assets[0].provenance.requestId,'request-a');
    assert.equal(out.assets[1].provenance.recordId,'b');
});
test('column and cell output keys round-trip IDs that contain URI separators',()=>{
 for(const [fieldId,recordId] of [['a/b','row:1'],['列:二',null]]){
  const key=tableOutputKey(fieldId,recordId);
  assert.deepEqual(parseTableOutputKey(key),{fieldId,recordId});
 }
});
test('generation-history grouping stays per task row while table output can consume indexed row sections',()=>{
 const table=fixture();
 table.records[0].values.result=[asset('r1','image'),asset('r2','video')];
 table.records[1].values.result=[asset('r3','image')];
 const grouped=generationMaterials(table,'result');
 assert.deepEqual(grouped.groups,[{label:'镜头甲',count:2},{label:'镜头乙',count:1}]);
 assert.deepEqual(grouped.outputGroups,[
  {kind:'image',label:'镜头甲 · 图片',count:1,assetIndexes:[0],textIndexes:[]},
  {kind:'video',label:'镜头甲 · 视频',count:1,assetIndexes:[1],textIndexes:[]},
  {kind:'image',label:'镜头乙 · 图片',count:1,assetIndexes:[2],textIndexes:[]},
 ]);
});
test('non-view and malformed media references are skipped instead of reaching the import endpoint',()=>{
 const table=fixture();
 table.records[0].values.mixed=[
  {id:'bad-url',kind:'image',url:'not-a-view-url'},
  {id:'absolute-url',kind:'image',url:'http://localhost/view?filename=absolute.png&type=output'},
  {id:'bad-type',kind:'image',url:'/view?filename=bad.png&type=temp'},
  {id:'bad-kind',kind:'video',url:'/view?filename=bad.png&type=output'},
  asset('good','image'),
 ];
 const out=tableMaterialSnapshot(table,'mixed','a');
 assert.equal(out.ready,true);
 assert.deepEqual(out.assets.map(item=>item.id),['good']);
});
test('distinct table occurrences sharing an underlying asset identity remain distinct',()=>{
 const table=fixture();
 table.records[0].values.mixed=[
  {...asset('occurrence-a','image'),assetId:'same-content'},
  {...asset('occurrence-b','image'),assetId:'same-content'},
 ];
 const out=tableMaterialSnapshot(table,'mixed','a');
 assert.deepEqual(out.assets.map(item=>item.id),['occurrence-a','occurrence-b']);
 assert.equal(out.deduplicated,0);
});
test('missing instance identity is treated as independent, never merged by assetId or URL',()=>{
 const table=fixture();
 table.records[0].values.mixed=[
  {...asset('','image'),id:undefined,assetId:'same-file'},
  {...asset('','image'),id:undefined,assetId:'same-file'},
 ];
 const out=tableMaterialSnapshot(table,'mixed','a');
 assert.equal(out.assets.length,2);
 assert.equal(out.deduplicated,0);
});

test('generation history materializes each draw separately, including repeated kinds',()=>{
 const table=fixture();
 table.records[0].values.result=[asset('r1','image'),asset('r2','image'),asset('r3','video'),asset('r4','video')];
 const out=generationMaterials(table,'result');
 assert.deepEqual(out.outputGroups.map(g=>g.assetIndexes),[[0],[1],[2],[3]]);
 assert.equal(new Set(out.outputGroups.map(g=>g.label)).size,4);
 assert.ok(out.outputGroups.every(g=>g.count===1));
});
