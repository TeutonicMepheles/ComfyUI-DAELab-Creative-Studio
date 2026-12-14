"""Shared GPT optimization with simulated Comfy credit transport, no cloud calls."""
import json
import tempfile
import unittest
from pathlib import Path

from backend.generation.http import routes
from backend.generation.optimization import OptimizationFacade
from backend.generation.service import GenerationService
from backend.integrations.comfyui.services import CoreServices
from backend.integrations.comfyui.comfy_video import authenticated_submission, _submission_auth
from backend.providers.comfy_text import ComfyTextProvider, MODEL
from backend.providers.optimization_contract import checked_table_result, validate_snapshot
from backend.providers.prompt_rewrite import FIELDS, REF_FIELDS, RewriteResultError, instructions
from backend.providers.qwen import qwen_request
from backend.contracts.errors import InvalidInput
from backend.providers.contracts import ProviderUnavailable, SubmissionUncertain
from test_integration import Request
from test_optimization import snapshot
from test_service import png


class Transport:
    output = 'A red cube slowly rotates.'
    def __init__(self): self.calls = []; self.error = None
    def models(self): return [MODEL]
    def require_auth(self):
        if not _submission_auth.get(): raise ProviderUnavailable('Login required')
    async def price(self, model):
        return {'provider': 'comfy', 'currency': 'credits', 'model': model, 'input': 10, 'output': 20, 'version': 'synthetic'}
    async def create(self, body):
        self.require_auth();self.calls.append((body, dict(_submission_auth.get())))
        if self.error: raise self.error
        return {'id': 'resp_synthetic', 'status': 'completed', 'output': [{'type': 'message', 'content': [{'type': 'output_text', 'text': self.output}]}],
                'usage': {'input_tokens': 20, 'output_tokens': 8}}, {'actualCredits': .03}
    async def query(self, task_id): raise AssertionError('Completed requests must not be queried')


class ComfyTextTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory();root = Path(self.temp.name)
        for name in ('input', 'output'): (root/name).mkdir()
        self.core = CoreServices(root/'user',root/'input',root/'output')
        self.transport = Transport()
        self.provider = ComfyTextProvider(transport=self.transport, read_frozen=lambda _: png())
        self.service = GenerationService(self.core.jobs,self.core.assets,providers={self.provider.id:self.provider})
        self.service.enabled_remote_providers.add(self.provider.id)
        self.handlers = {path:authenticated_submission(fn) for method,path,fn in routes(self.service)}
    async def asyncTearDown(self):
        await self.service.wait_idle();self.temp.cleanup()
    async def call(self, action, payload, auth=True):
        path='/daelab/prompt-optimization/'+action
        request=Request({'contractVersion':1,**payload},headers={'Authorization':'Bearer synthetic-comfy-token'} if auth else {})
        request.path=path
        return await self.handlers[path](request)

    async def test_standalone_uses_comfy_auth_and_same_ledger_without_secret_persistence(self):
        payload={'model':MODEL,'requestId':'standalone','mode':'polish','source':'A red cube.','instruction':'Clarify.'}
        rejected=await self.call('polish',payload,False)
        self.assertEqual(rejected.status,503);self.assertEqual(self.core.jobs.list_jobs(),[])
        response=await self.call('polish',payload)
        result=json.loads(response.text)
        self.assertEqual(response.status,200,result)
        self.assertEqual(result['provider'],'comfy');self.assertEqual(result['state'],'succeeded')
        body,auth=self.transport.calls[0]
        self.assertEqual(body['model'],MODEL);self.assertEqual(body['reasoning'],{'effort':'none'})
        self.assertEqual(auth,{'auth_token_comfy_org':'synthetic-comfy-token'})
        self.assertNotIn('synthetic-comfy-token',json.dumps(self.core.jobs.get('standalone')))
        self.assertIsNone(_submission_auth.get())
        await self.call('polish',payload)
        self.assertEqual(len(self.transport.calls),1)

    async def test_table_uses_same_provider_and_credit_estimate(self):
        await self.check_table_result('valid')

    async def test_unchanged_table_response_succeeds_with_usage(self):
        self.transport.output = snapshot()['input']['prompt_text']
        await self.check_table_result('unchanged')

    def test_missing_reference_still_fails(self):
        frozen = snapshot()
        token = '⟦DAE_REF_example_0001⟧'
        frozen['input'].update(prompt_text=token, protected_tokens=[token],
                               reference_context=[{'token': token, 'kind': 'text', 'label': 'subject'}])
        result = {'id': 'resp_bad', 'status': 'completed', 'output': [
            {'type': 'message', 'content': [{'type': 'output_text', 'text': 'Missing token'}]}]}
        observed = self.provider.observe(result, {}, {'input': {'entry': 'table', 'optimization': frozen}})
        self.assertEqual(observed.error_code, 'protected_reference_violation')

    @staticmethod
    def template(task='reference', strength='expand', source='A red cube rotates.', **options):
        s = snapshot()
        s.update(purpose='video', requirements='', rewrite={'version': 1, 'strength': strength, 'task': task, **options})
        s['input'].update(purpose='video', optimization_requirements='', prompt_text=source)
        s['inputText'] = json.dumps(s['input'], ensure_ascii=False, separators=(',', ':'))
        return s

    @staticmethod
    def structured(fields, body='A red cube rotates.', details=None):
        sections = {field:'N/A' for field in fields}
        sections['detailed_description' if fields == REF_FIELDS else fields[0]] = '[Shot 1] ' + body
        return json.dumps({'prompt': sections, 'added_details': details or [], 'warnings': []}, ensure_ascii=False)

    async def test_table_minimax_receipt_is_assembled_once_and_report_keeps_review(self):
        s = self.template()
        self.transport.output = self.structured(REF_FIELDS, 'A red cube rotates in soft light.', ['Soft light'])
        row, quote = await self.check_table_result('valid', s)
        system = self.transport.calls[0][0]['input'][0]['content'][0]['text']
        self.assertTrue(system.startswith(instructions({'purpose':'video-minimax', 'rewrite':s['rewrite']})))
        self.assertEqual(quote['inputTokens'], len(system.encode()) + len(s['inputText'].encode()) + 64)
        self.assertIn('protected_tokens', system)
        text = row['suggestion']['text']
        self.assertEqual([line.split(':')[0] for line in text.splitlines()], list(REF_FIELDS))
        self.assertIn('detailed_description: [Shot 1]', text)
        self.assertEqual(row['suggestion']['rewrite']['added_details'], ['Soft light'])
        recovered = await self.service._optimization_facade.query({'batchId':'batch'})
        self.assertEqual(recovered['rows'][0]['suggestion'], row['suggestion'])
        self.assertEqual(len(self.transport.calls), 1)

    async def test_plain_text_cannot_bypass_table_template(self):
        row, _ = await self.check_table_result('failed', self.template())
        self.assertEqual(row['error'], 'rewrite_invalid_json')
        self.assertNotIn('suggestion', row)

    def test_local_request_uses_same_template_and_duration_and_rejects_wrong_task(self):
        s = self.template('frames2video', duration=5)
        request = qwen_request({'entry':'table','optimization':s})
        self.assertIn('frames2video', request['system'])
        self.assertIn('5 秒', request['system'])
        text, review = checked_table_result(self.structured(FIELDS), s)
        self.assertIn('5.00-second mark', text)
        self.assertIn('未报告新增细节', review['rewrite']['warnings'][0])
        for invalid in ({'task':'text2image'}, {'duration':None}, {'strength':'invent'}):
            with self.assertRaises(InvalidInput):
                validate_snapshot({**s, 'rewrite': {**s['rewrite'], **invalid}})
        with self.assertRaises(ValueError):
            validate_snapshot({**s, 'requirements':'different'})

    async def test_unchanged_structured_expansion_does_not_claim_new_detail(self):
        self.transport.output = self.structured(FIELDS)
        s = self.template('text2video')
        text, _ = checked_table_result(self.transport.output, s)
        row, _ = await self.check_table_result('unchanged', self.template('text2video', source=text))
        self.assertIn('正文未改动，本次未扩写。', row['suggestion']['rewrite']['warnings'])

    def test_structured_references_remain_ordered_and_context_is_not_copied(self):
        ref = '⟦DAE_REF_example_0001⟧'
        s = self.template('reference', 'faithful', ref)
        s['input'].update(protected_tokens=[ref], reference_context=[
            {'token':ref, 'kind':'text', 'label':'对象', 'text':'河岸有两棵柳树'}])
        s['inputText'] = json.dumps(s['input'], ensure_ascii=False, separators=(',', ':'))
        validate_snapshot(s)
        text, _ = checked_table_result(self.structured(REF_FIELDS, ref), s)
        self.assertEqual(text.count(ref), 1)
        for body in ('missing', ref + ref, ref + ' 河岸有两棵柳树', ref + ' @image_1'):
            with self.assertRaises(RewriteResultError):
                checked_table_result(self.structured(REF_FIELDS, body), s)

    async def check_table_result(self, expected, frozen=None):
        facade=self.service._optimization_facade
        s=frozen or snapshot();s['model']=MODEL
        quote=await facade.estimate({'model':MODEL,'rows':[s]})
        self.assertEqual(quote['currency'],'credits');self.assertGreater(quote['budgetUpperCredits'],0)
        lease=await facade.lease({'target':{'documentId':'doc-1','tableId':'table-1'},'instanceId':'view'})
        await facade.submit({'batchId':'batch','quoteId':quote['quoteId'],'leaseId':lease['leaseId'],'budgetCredits':quote['budgetUpperCredits'],
                            'rows':[{'requestId':'table-row','snapshot':s}],'range':{'scope':'column','fieldId':'prompt-1'}})
        p={'provider':'comfy','batchId':'batch','requestId':'table-row','leaseId':lease['leaseId'],**{k:s[k] for k in ('snapshotDigest','revision','requestSeq')}}
        permit=await facade.permit(p);p['permitId']=permit['permitId']
        self.assertEqual((await self.call('advance',p,False)).status,503)
        self.assertEqual((await self.call('advance',p)).status,200)
        await self.service.wait_idle()
        report=await facade.query({'batchId':'batch'})
        if expected == 'failed':
            self.assertEqual(report['rows'][0]['status'],'failed')
            return report['rows'][0],quote
        self.assertEqual(report['rows'][0]['status'],'succeeded')
        self.assertEqual(report['rows'][0]['suggestion']['status'], expected)
        self.assertEqual(report['rows'][0]['actualCredits'],.03)
        self.assertEqual(self.core.jobs.get('table-row')['provider'],'comfy-gpt-text')
        return report['rows'][0],quote

    async def test_reference_image_becomes_typed_native_input_without_paths(self):
        prepared=self.provider.build({'entry':'canvas','mode':'reverse','source':'','instruction':'Describe.'},[{}],'reverse')
        content=prepared['request']['input'][1]['content']
        self.assertEqual(content[1]['type'],'input_image')
        self.assertTrue(content[1]['image_url'].startswith('data:image/jpeg;base64,'))

    async def test_lost_response_never_creates_again_on_recovery(self):
        self.transport.error=SubmissionUncertain()
        await self.call('polish',{'model':MODEL,'requestId':'lost','mode':'polish','source':'A cube.','instruction':'Clarify.'})
        await self.service.recover('lost')
        self.assertEqual(self.core.jobs.get('lost')['state'],'unknown')
        self.assertEqual(len(self.transport.calls),1)
