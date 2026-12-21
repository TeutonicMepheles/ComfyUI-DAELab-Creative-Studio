import test from 'node:test';
import assert from 'node:assert/strict';
import {comfySubmissionOptions,comfyAccountAuth} from '../../frontend/src/integrations/comfyui/business/comfy_submission_auth.js';

const options=()=>({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jobs:[{input:{config:{provider:'comfy'}}}]})});
function fixture(){
 const auth={currentUser:{uid:'test-user'},getWorkspaceAuthToken:async()=> 'fresh-workspace-token'};
 const keys={getApiKey:()=>null},workspace={activeWorkspaceId:'personal',workspaceTransitionGeneration:0};
 return {auth,keys,workspace,host:{_p:{_s:new Map([['auth',auth],['apiKeyAuth',keys],['teamWorkspace',workspace]])}}};
}

test('shared LLM auth binds current workspace and rechecks account before send',async()=>{
 const {host,auth}=fixture();
 const result=await comfyAccountAuth(host,true);
 assert.equal(result.headers.Authorization,'Bearer fresh-workspace-token');
 result.assertCurrent();auth.currentUser={uid:'other'};
 assert.throws(result.assertCurrent,/账户或工作区/);
});

test('shared LLM auth accepts API key login and rejects signed-out required calls',async()=>{
 const {host,auth,keys}=fixture();auth.getWorkspaceAuthToken=async()=>undefined;keys.getApiKey=()=> 'synthetic-key';
 assert.equal((await comfyAccountAuth(host,true)).headers['X-API-Key'],'synthetic-key');
 keys.getApiKey=()=>null;
 await assert.rejects(comfyAccountAuth(host,true),/请先登录/);
});

test('logged-in host fetches fresh workspace token for every cloud submission without temporary api fields',async()=>{
 const {host,auth}=fixture(),request=options(),controller=new AbortController();request.signal=controller.signal;
 let calls=0;auth.getWorkspaceAuthToken=async()=>`refreshed-${++calls}`;
 for(let i=1;i<=2;i++){
  const result=await comfySubmissionOptions(host,request);
  assert.equal(result.headers.get('X-DAELAB-Comfy-Token'),`refreshed-${i}`);
  assert.equal(result.headers.get('Content-Type'),'application/json');
  assert.equal(result.signal,request.signal);assert.equal(result.body,request.body);
 }
 assert.equal(request.headers['X-DAELAB-Comfy-Token'],undefined);
});

test('API key login and signed-out state use current credentials, never stale request headers',async()=>{
 const {host,auth,keys}=fixture();auth.currentUser=null;auth.getWorkspaceAuthToken=async()=>undefined;
 keys.getApiKey=()=> 'configured-test-key';
 const request=options();request.headers['X-DAELAB-Comfy-Token']='stale';
 let result=await comfySubmissionOptions(host,request);
 assert.equal(result.headers.get('X-DAELAB-Comfy-Key'),'configured-test-key');
 assert.equal(result.headers.has('X-DAELAB-Comfy-Token'),false);
 keys.getApiKey=()=>null;result=await comfySubmissionOptions(host,request);
 assert.equal(result.headers.has('X-DAELAB-Comfy-Key'),false);
 assert.equal(result.headers.has('X-DAELAB-Comfy-Token'),false);
});

test('rejects account, API key, or workspace changes while token refresh is pending',async()=>{
 for(const change of [f=>f.auth.currentUser=null,f=>f.keys.getApiKey=()=> 'other-key',f=>f.workspace.activeWorkspaceId='team',f=>f.workspace.workspaceTransitionGeneration++]){
  const f=fixture();f.auth.getWorkspaceAuthToken=async()=>{change(f);return 'old-workspace-token';};
  await assert.rejects(comfySubmissionOptions(f.host,options()),/账户或工作区已切换/);
 }
});

test('permits first workspace initialization and propagates token refresh failure',async()=>{
 const {host,auth,workspace}=fixture();workspace.activeWorkspaceId=null;
 auth.getWorkspaceAuthToken=async()=>{workspace.activeWorkspaceId='personal';workspace.workspaceTransitionGeneration++;return 'initialized-token';};
 assert.equal((await comfySubmissionOptions(host,options())).headers.get('X-DAELAB-Comfy-Token'),'initialized-token');
 auth.getWorkspaceAuthToken=async()=>{throw new Error('refresh failed');};
 await assert.rejects(comfySubmissionOptions(host,options()),/refresh failed/);
});

test('local generation needs no auth store; missing cloud auth capability is explicit',async()=>{
 const request=options();request.body=JSON.stringify({jobs:[{input:{config:{provider:'local'}}}]});
 assert.equal(await comfySubmissionOptions({},request),request);
 await assert.rejects(comfySubmissionOptions({},options()),/无法读取 ComfyUI 登录状态/);
});

test('Desktop video submission prefers the current workspace partner token and preserves fallback',async t=>{
 const {host,workspace}=fixture(), request=options();
 request.body=JSON.stringify({jobs:[{input:{config:{provider:'comfy',kind:'video'}}}]});
 const original=globalThis.__comfyDesktop2;
 t.after(()=>{if(original===undefined)delete globalThis.__comfyDesktop2;else globalThis.__comfyDesktop2=original;});
 const calls=[];
 const bridge={getPartnerNodeToken:async workspaceId=>{calls.push(workspaceId);return 'renewable-partner-token';}};
 globalThis.__comfyDesktop2={Auth:bridge};
 const headers=async ()=> (await comfySubmissionOptions(host,request)).headers;
 assert.equal((await headers()).get('X-DAELAB-Comfy-Token'),'renewable-partner-token');
 assert.deepEqual(calls,['personal']);
 assert.equal((await comfySubmissionOptions(host,options())).headers.get('X-DAELAB-Comfy-Token'),'fresh-workspace-token');
 assert.equal(calls.length,1);
 bridge.getPartnerNodeToken=async()=>null;
 assert.equal((await headers()).get('X-DAELAB-Comfy-Token'),'fresh-workspace-token');
 bridge.getPartnerNodeToken=async()=>{
  workspace.activeWorkspaceId='other';
  workspace.workspaceTransitionGeneration++;
  return 'token-for-old-workspace';
 };
 await assert.rejects(headers(),/账户或工作区已切换/);
});

test('cloud video without current credentials is rejected before submission', async () => {
 const {host, auth, keys} = fixture();
 const request = options();
 request.body = JSON.stringify({jobs: [{input: {config: {provider: 'comfy', kind: 'video'}}}]});
 auth.getWorkspaceAuthToken = async () => undefined;
 await assert.rejects(comfySubmissionOptions(host, request), /请登录 ComfyUI 后重试视频生成/);
 keys.getApiKey = () => 'synthetic-key';
 const result = await comfySubmissionOptions(host, request);
 assert.equal(result.headers.get('X-DAELAB-Comfy-Key'), 'synthetic-key');
});

test('only an explicit original-video check obtains fresh Partner auth with the same IDs',async t=>{
 const {host,auth,workspace,keys}=fixture();
 const request={method:'POST',headers:{'X-DAELAB-Comfy-Key':'stale'},body:JSON.stringify({requestIds:['original'],comfyVideo:true})};
 const calls=[];
 const previous=globalThis.__comfyDesktop2;
 t.after(()=>{globalThis.__comfyDesktop2=previous;});
 const bridge={getPartnerNodeToken:async id=>{calls.push(id);return 'fresh-'+calls.length;}};
 globalThis.__comfyDesktop2={Auth:bridge};
 assert.equal(await comfySubmissionOptions(host,request),request);
 const ordinary={body:JSON.stringify({requestIds:['original']})};
 assert.equal(await comfySubmissionOptions(host,ordinary,true),ordinary);
 assert.equal(calls.length,0);
 for(let i=1;i<=2;i++){
  const result=await comfySubmissionOptions(host,request,true);
  assert.equal(result.body,request.body);
  assert.equal(result.headers.get('X-DAELAB-Comfy-Token'),'fresh-'+i);
  assert.equal(result.headers.has('X-DAELAB-Comfy-Key'),false);
 }
 bridge.getPartnerNodeToken=async()=>{workspace.workspaceTransitionGeneration++;return 'previous-team';};
 await assert.rejects(comfySubmissionOptions(host,request,true),/账户或工作区已切换/);
 auth.getWorkspaceAuthToken=async()=>undefined;
 keys.getApiKey=()=>null;
 const loggedOut=await comfySubmissionOptions(host,request,true);
 assert.equal(loggedOut.headers.has('X-DAELAB-Comfy-Key'),false);
 assert.equal(loggedOut.headers.has('X-DAELAB-Comfy-Token'),false);
});
