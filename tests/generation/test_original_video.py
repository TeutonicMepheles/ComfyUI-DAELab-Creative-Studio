"""No credentials, models or network. Exercise the production ledger, provider and decoder."""
import asyncio
import hashlib
from io import BytesIO
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import uuid

import av
import numpy as np

from backend.contracts.errors import Conflict, InvalidInput
from backend.generation.service import GenerationService
from backend.integrations.comfyui import original_video as original
from backend.integrations.comfyui.comfy_video import ComfyVideoQueue, authenticated_submission
from backend.integrations.comfyui.legacy_video_receipt import legacy_task
from backend.integrations.comfyui.services import CoreServices
from backend.providers.comfy_video import SeedanceProvider
from backend.providers.contracts import ProviderUnavailable, RecoveryLoginRequired
from test_seedance import NativeQueue, schema


def mp4():
    data = BytesIO()
    with av.open(data, 'w', format='mp4') as output:
        stream = output.add_stream('mpeg4', rate=2)
        stream.width, stream.height, stream.pix_fmt = 64, 64, 'yuv420p'
        for n in (0, 90, 180):
            frame = av.VideoFrame.from_ndarray(np.full((64, 64, 3), n, dtype=np.uint8), format='rgb24')
            for packet in stream.encode(frame):
                output.mux(packet)
        for packet in stream.encode():
            output.mux(packet)
    return data.getvalue()


class VideoRecoveryTests(unittest.IsolatedAsyncioTestCase):
    request = 'recover-owned'
    url = 'https://storage.googleapis.com/synthetic.mp4?signature=redacted'

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.server = SimpleNamespace(number=0, prompt_queue=NativeQueue())
        self.build()

    def build(self):
        root = self.root
        self.core = CoreServices(root / 'user', root / 'input', root / 'output', temp_directory=root / 'temp')
        self.jobs = self.core.jobs
        self.original = original.OriginalVideo(self.core)

        async def validate(*args):
            return True, None, ['save'], {}

        self.queue = ComfyVideoQueue(self.server, validate, originals=self.original)
        self.provider = SeedanceProvider(schema=schema, queue=self.queue, media_input=lambda _: '')
        self.service = GenerationService(self.jobs, self.core.assets, providers={self.provider.id: self.provider},
                                         poll_limit=2, poll_interval=0)
        self.service.enabled_remote_providers.add(self.provider.id)

    async def authorized(self, callback, *, recovery=True, token='synthetic-key'):
        async def call(_request):
            return await callback()
        headers = {'X-DAELAB-Comfy-Key': token} if token else {}
        return await authenticated_submission(call, recovery=recovery)(SimpleNamespace(headers=headers))

    async def submitted(self, *, receipt=True):
        data = {'config': {'model': 'Seedance 2.5', 'kind': 'video', 'mode': 'text2video',
                           'settings': {'enableSound': 'off'}}, 'segments': [{'type': 'text', 'text': 'synthetic'}]}
        self.items = [{'requestId': self.request, 'input': data, 'source': {}}]
        await self.authorized(lambda: self.service.submit(self.items), recovery=False)
        await self.service.wait_idle()
        item = self.server.prompt_queue.pending.pop()
        self.native = item[1]
        self.server.prompt_queue.history = {self.native: {'prompt': item, 'status': {'status_str': 'error'}}}
        self.assertEqual(self.jobs.get(self.request)['state'], 'needs_recovery')
        if receipt:
            self.record()

    def record(self, remote='original'):
        self.jobs.record_partner_task(self.request, self.native, self.provider.id, remote)

    async def recover(self, **auth):
        return await self.authorized(lambda: self.service.recover(self.request), **auth)

    def complete(self):
        return {'id': 'original', 'status': 'succeeded', 'content': {'video_url': self.url}}

    async def download(self, url, handle, limit):
        self.assertEqual(url, self.url)
        data = mp4()
        handle.write(data)
        return hashlib.sha256(data).hexdigest()

    async def test_reopen_ledger_expired_auth_and_repeat_recovery_never_create(self):
        await self.submitted()
        self.server.prompt_queue = NativeQueue()
        self.build()
        with patch.object(original, 'read_status', side_effect=RecoveryLoginRequired('login')) as status:
            for token in (None, 'expired'):
                with self.assertRaises(RecoveryLoginRequired):
                    await self.recover(token=token)
            status.assert_awaited_once()
            self.assertEqual(self.jobs.get(self.request)['recovery_count'], 0)
            self.assertFalse(self.service.public(self.request)['replacementAllowed'])
            self.assertTrue(self.service.public(self.request)['recovery']['comfyVideo'])
        with patch.object(original, 'read_status', return_value=self.complete()) as status, \
                patch.object(original, 'download', self.download):
            await asyncio.gather(self.recover(), self.recover())
            status.assert_awaited_once_with('comfy-seedance', 'original', self.native, {'api_key_comfy_org': 'synthetic-key'})
            await self.authorized(lambda: self.service.submit(self.items), recovery=False)
            await self.service.wait_idle()
            await self.recover()
            status.assert_awaited_once()
        result = self.service.public(self.request)
        self.assertEqual((result['state'], result['taskId'], result['result']['kind']), ('succeeded', self.native, 'video'))
        self.assertEqual(result['recovery']['attempts'], 1)
        self.assertEqual(self.jobs.get(self.request)['attempt'], 1)
        self.assertEqual(self.server.number, 1)
        self.assertEqual(len(list((self.root / 'output').rglob('*.mp4'))), 1)
        with self.jobs.database.read() as db:
            stored = '\n'.join(db.iterdump())
        for secret in ('synthetic-key', 'signature=', 'googleapis.com'):
            self.assertNotIn(secret, stored)

    async def test_running_original_inherits_scoped_session_until_completion(self):
        await self.submitted()
        running = {'id': 'original', 'status': 'running'}
        with patch.object(original, 'read_status', side_effect=[running, self.complete()]) as status, \
                patch.object(original, 'download', self.download), \
                patch.object(original, 'time', SimpleNamespace(monotonic=iter([0, 0, 10]).__next__)):
            self.assertEqual((await self.recover())['state'], 'running')
            await self.service.wait_idle()
            self.assertEqual(status.await_count, 2)
        self.assertEqual(self.service.public(self.request)['state'], 'succeeded')
        self.assertEqual(self.server.number, 1)

    async def test_read_only_status_and_missing_receipt_do_not_probe_remote(self):
        await self.submitted(receipt=False)
        with patch.object(original, 'read_status') as status:
            await self.recover()
            self.assertFalse(self.service.public(self.request)['replacementAllowed'])
            self.record()
            self.service.public(self.request)
            await self.authorized(lambda: self.provider.query(self.native, self.jobs.get(self.request)['snapshot']),
                                  recovery=False)
            status.assert_not_awaited()
        self.assertEqual(self.server.number, 1)

    async def test_receipt_must_belong_to_this_native_submission(self):
        await self.submitted()
        self.record()
        for native, provider in ((str(uuid.uuid4()), self.provider.id), (None, self.provider.id),
                                 (self.native, 'comfy-minimax')):
            with self.assertRaises(Conflict):
                self.jobs.record_partner_task(self.request, native, provider, 'another')
        with self.assertRaises(Conflict):
            self.record('changed')
        with self.assertRaises(InvalidInput):
            self.record('../another')
        with self.assertRaises(Conflict):
            self.jobs.partner_task(self.request, 'another')
        self.assertEqual(self.jobs.partner_task(self.request, self.native)['remote_id'], 'original')
        with patch.object(original, 'read_status', return_value={**self.complete(), 'id': 'unrelated'}), \
                patch.object(original, 'download') as fetch:
            with self.assertRaises(ProviderUnavailable):
                await self.recover()
            fetch.assert_not_awaited()
        self.assertFalse(self.service.public(self.request)['replacementAllowed'])

    async def test_cloud_cancel_and_native_interruption_are_not_equivalent(self):
        await self.submitted()
        history = self.server.prompt_queue.history[self.native]
        history['status']['messages'] = [('execution_interrupted', {})]
        obs = await self.provider.query(self.native, self.jobs.get(self.request)['snapshot'])
        self.assertEqual(obs.state, 'unknown')
        with patch.object(original, 'read_status', return_value={'id': 'original', 'status': 'cancelled'}):
            result = await self.recover()
        self.assertEqual(result['state'], 'cancelled')
        self.assertTrue(result['cancel_requested'])
        self.assertFalse(self.service.public(self.request)['replacementAllowed'])

    async def test_failed_download_keeps_original_and_invalid_files_are_not_published(self):
        await self.submitted()

        async def corrupt(url, stream, limit):
            stream.write(b'invalid')
            return '0' * 64

        with patch.object(original, 'read_status', return_value=self.complete()), \
                patch.object(original, 'download', corrupt):
            with self.assertRaises(ProviderUnavailable):
                await self.recover()
        self.assertFalse(list((self.root / 'output').rglob('*.mp4')))
        with patch.object(original, 'read_status', return_value=self.complete()), \
                patch.object(original, 'download', self.download):
            result = await self.recover()
        self.assertEqual(result['state'], 'succeeded')
        self.assertEqual(result['attempt'], 1)
        self.assertEqual(self.server.number, 1)

    async def test_only_confirmed_cloud_stop_closes_studio_image_from_native_queue(self):
        from backend.providers.comfy_image import ComfyImageProvider
        from test_comfy_image import schema as image_schema

        image = ComfyImageProvider(schema=image_schema, queue=self.queue, media_input=lambda _: '')
        self.service.providers[image.id] = image
        self.service.enabled_remote_providers.add(image.id)
        data = {'config': {'model': 'GPT Image 2', 'mode': 'text2image', 'kind': 'image',
                           'settings': {'quality': 'low'}}, 'segments': [{'type': 'text', 'text': 'synthetic'}]}
        items = [{'requestId': self.request, 'input': data, 'source': {}}]
        await self.authorized(lambda: self.service.submit(items), recovery=False)
        await self.service.wait_idle()
        item = self.server.prompt_queue.pending.pop()
        task_id = item[1]
        self.server.prompt_queue.history[task_id] = {
            'prompt': item, 'status': {'messages': [('execution_interrupted', {})]}}
        job = self.jobs.get(self.request)
        self.assertEqual((await image.query(task_id, job['snapshot'])).state, 'unknown')
        self.jobs.record_partner_task(self.request, task_id, image.id, 'remote', cancelled=True)
        result = await self.service.recover(self.request)
        self.assertEqual((result['state'], result['provider_task_id']), ('cancelled', task_id))
        self.assertEqual(self.service.public(self.request)['phase'], 'interrupted')
        self.assertEqual(self.server.number, 1)

    async def test_minimax_poll_requires_original_task_identity(self):
        with patch.object(self.original, '_receipt', return_value={'provider': 'comfy-minimax', 'remote_id': 'x'}), \
                patch.object(original, 'read_status', return_value={'task': {'id': 'x', 'status': 'Success',
                                                                           'content': {'url': self.url}}}) as status, \
                patch.object(original, 'download', self.download):
            observation = await self.original.query(original.RecoverySession({'key': 'test'}), 'owner', 'native')
            self.assertEqual((observation.state, observation.files[0]['kind']), ('succeeded', 'video'))
            status.assert_awaited_once_with('comfy-minimax', 'x', 'native', {'key': 'test'})

    def test_signed_object_urls_are_scoped(self):
        self.assertEqual(str(original.media_url(self.url)), self.url)
        for value in (None, 'http://storage.googleapis.com/film', 'https://127.0.0.1/film',
                      'https://wrong.storage.googleapis.com:81/x', 'https://x@storage.googleapis.com/x',
                      'https://storage.googleapis.com.other.invalid/x', 'https://other.invalid\\@a.minimax.io',
                      'https://a%2f.other.minimax.io/x'):
            with self.assertRaises(ValueError, msg=str(value)):
                original.media_url(value)

    async def test_only_unambiguous_legacy_pair_can_recover_before_upgrade(self):
        await self.submitted(receipt=False)
        logs = self.root / 'temp' / 'api_logs'
        logs.mkdir(parents=True, exist_ok=True)
        op = 'POST_proxy_byteplus_api_v3_contents_generations_tasks_try1_1234abcd'
        envelope = ('Timestamp: test\nOperation ID: ' + op + '\n--- REQUEST ---\nMethod: POST\n'
                    'URL: https://api.comfy.org/proxy/byteplus/api/v3/contents/generations/tasks\n')
        request = logs / ('1_' + op + '.log')
        response = logs / ('2_' + op + '.log')
        request.write_text(envelope + 'Headers:\n' + json.dumps({'Comfy-Job-Id': self.native}) +
                           '\nData/Body:\n{"id":"untrusted"}', encoding='utf8')
        self.assertIsNone(legacy_task(logs.parent, self.provider.id, self.native))
        answer = envelope + '\n--- RESPONSE ---\nStatus Code: 200\nContent:\n{"id":"original"}'
        response.write_text(answer, encoding='utf8')
        self.assertIsNone(legacy_task(logs.parent, self.provider.id, 'unrelated'))
        conflict = logs / ('3_' + op + '.log')
        conflict.write_text(answer.replace('original', 'other'), encoding='utf8')
        self.assertIsNone(legacy_task(logs.parent, self.provider.id, self.native))
        conflict.unlink()
        with patch.object(original, 'read_status', return_value=self.complete()), \
                patch.object(original, 'download', self.download):
            self.assertEqual((await self.recover())['state'], 'succeeded')
        self.assertEqual(self.jobs.partner_task(self.request, self.native)['remote_id'], 'original')
        self.assertEqual(self.server.number, 1)
