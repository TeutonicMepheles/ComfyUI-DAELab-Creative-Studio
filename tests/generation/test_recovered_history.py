"""Verified video recovery reconciles one existing Comfy history entry, without network I/O."""
import asyncio
from copy import deepcopy
from datetime import datetime
import hashlib
import json
from unittest.mock import patch

from backend.integrations.comfyui import original_video as original
from backend.providers.comfy_video import MinimaxProvider
from backend.providers.contracts import RecoveryLoginRequired
from test_minimax_cloud import schema
from test_original_video import VideoRecoveryFixture, mp4


class RecoveredHistoryTests(VideoRecoveryFixture):
    provider_type = MinimaxProvider
    schema = staticmethod(schema)
    model = 'Minimax H3'
    settings = {'duration': 4, 'ratio': '16:9', 'resolution': '768P'}

    def complete(self):
        return {'task': {'id': 'original', 'status': 'Success', 'content': {'url': self.url}}}

    async def restore_file(self):
        with patch.object(original, 'read_status', return_value=self.complete()) as status, \
                patch.object(original, 'download', self.download):
            job = await self.recover()
            status.assert_awaited_once()
        self.assertEqual(job['state'], 'succeeded')
        return job

    async def test_verified_recovery_updates_one_existing_native_history_item(self):
        previous = await self.failed_history()
        queue = self.server.prompt_queue
        other = queue.history['other'] = {'status': {'status_str': 'error'}}
        with patch.object(original, 'read_status', side_effect=RecoveryLoginRequired('login')):
            with self.assertRaises(RecoveryLoginRequired):
                await self.recover()
        self.assertIs(queue.history[self.native], previous)
        self.server.queue_updated.assert_not_called()
        job = await self.restore_file()
        current = queue.history[self.native]
        self.assertEqual(current['status']['status_str'], 'success')
        self.assertTrue(current['status']['completed'])
        self.assertIs(current['prompt'], previous['prompt'])
        self.assertEqual(previous['status']['status_str'], 'error')
        messages = current['status']['messages']
        self.assertEqual([k for k, _ in messages], ['execution_start', 'execution_success'])
        self.assertEqual(messages[-1][1]['prompt_id'], self.native)
        self.assertEqual(current['status']['creative_studio_recovery']['failed_at'], 420)
        self.assertNotIn('private diagnostic', json.dumps(current))
        self.assertNotIn('synthetic-key', json.dumps(current))
        video, = current['outputs']['save']['images']
        self.assertEqual(video['type'], 'output')
        path = self.root / 'output' / video['subfolder'] / video['filename']
        self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(), job['result']['items'][0]['sha256'])
        self.assertEqual(current['meta']['save']['node_id'], 'save')
        self.assertTrue(current['outputs']['save']['animated'][0])
        observed = await self.queue.query(self.native, owner=self.request, kind='video')
        self.assertEqual(observed.state, 'succeeded')
        self.assertTrue(observed.files[0]['path'].endswith(video['filename']))
        with patch.object(original, 'read_status') as status:
            await asyncio.gather(*(self.recover() for _ in range(5)))
            self.assertEqual(self.service.public(self.request)['state'], 'succeeded')
            status.assert_not_called()
        self.assertIs(queue.history[self.native], current)
        self.assertIs(queue.history['other'], other)
        self.assertEqual(self.jobs.get(self.request)['version'], job['version'])
        self.assertEqual(job['recovery_count'], 1)
        self.assertEqual(self.server.number, 1)
        self.server.queue_updated.assert_called_once_with()
        del queue.history[self.native]
        self.service.public(self.request)
        self.assertNotIn(self.native, queue.history)

    async def test_active_original_can_complete_without_a_recovery_claim(self):
        await self.failed_history()
        # A resumed worker can still have a running row when the host reports the error.
        self.service._transition(self.jobs.get(self.request), 'running')
        job = await self.restore_file()
        self.assertEqual(job['recovery_count'], 0)
        self.assertEqual(self.server.prompt_queue.history[self.native]['status']['status_str'], 'success')

    async def test_shared_ledger_catches_up_once_with_the_committed_completion_time(self):
        previous = await self.failed_history()
        queue = self.server.prompt_queue
        with patch.object(self.service, 'on_video_recovered', None):
            job = await self.restore_file()
        self.assertIs(queue.history[self.native], previous)
        with patch.object(original, 'read_status') as status:
            await asyncio.gather(*(asyncio.to_thread(self.service.public, self.request) for _ in range(5)))
            status.assert_not_called()
        self.server.queue_updated.assert_called_once_with()
        event, detail = queue.history[self.native]['status']['messages'][-1]
        self.assertEqual(event, 'execution_success')
        self.assertEqual(detail['timestamp'], int(datetime.fromisoformat(job['updated_at']).timestamp() * 1000))
        self.assertEqual(self.jobs.get(self.request)['version'], job['version'])

    async def test_history_with_different_identity_or_terminal_state_is_preserved(self):
        previous = await self.failed_history()
        queue = self.server.prompt_queue
        with patch.object(self.service, 'on_video_recovered', None):
            await self.restore_file()
        for name, mutate in (
            ('owner', lambda h: h['prompt'][3].update(creative_studio_request_id='other')),
            ('task', lambda h: h.update(prompt=(0, 'other', *h['prompt'][2:]))),
            ('graph', lambda h: h['prompt'][2]['generate'].update(class_type='other')),
            ('error', lambda h: h['status']['messages'][-1][1].update(prompt_id='other')),
            ('future failure', lambda h: h['status']['messages'][-1][1].update(timestamp=10**14)),
            ('interrupted', lambda h: h['status']['messages'].append(('execution_interrupted', {}))),
            ('already successful', lambda h: h['status'].update(status_str='success', completed=True)),
            ('existing output', lambda h: h.update(outputs={'other': {'images': []}})),
        ):
            with self.subTest(name=name):
                entry = deepcopy(previous)
                mutate(entry)
                queue.history[self.native] = entry
                self.assertEqual(self.service.public(self.request)['state'], 'succeeded')
                self.assertIs(queue.history[self.native], entry)
        queue.history[self.native] = previous
        for items in (queue.queue, queue.currently_running):
            if isinstance(items, dict):
                items[0] = previous['prompt']
            else:
                items.append(previous['prompt'])
            self.service.public(self.request)
            self.assertIs(queue.history[self.native], previous)
            items.clear()
        self.server.queue_updated.assert_not_called()

    async def test_history_replaced_during_verification_is_not_overwritten(self):
        previous = await self.failed_history()
        queue = self.server.prompt_queue
        competing = deepcopy(previous)
        competing['prompt'][3]['creative_studio_request_id'] = 'other'
        resolve = self.original.verified_output

        def replace(job):
            self.assertFalse(queue.mutex.locked())
            with queue.mutex:
                queue.history[self.native] = competing
            return resolve(job)

        with patch.object(self.original, 'verified_output', replace):
            await self.restore_file()
        self.assertIs(queue.history[self.native], competing)
        self.server.queue_updated.assert_not_called()

    async def test_unverified_result_never_changes_native_history(self):
        previous = await self.failed_history()
        with patch.object(self.service, 'on_video_recovered', None):
            job = await self.restore_file()
        video, = (self.root / 'output').rglob('*.mp4')
        video.write_bytes(mp4(40))
        self.assertEqual(self.service.public(self.request)['phase'], 'needs_recovery')
        self.assertIs(self.server.prompt_queue.history[self.native], previous)
        self.assertEqual(self.jobs.get(self.request)['version'], job['version'])
        self.server.queue_updated.assert_not_called()

    async def test_history_deleted_while_recovering_is_not_recreated(self):
        await self.failed_history()

        async def remove(url, handle, limit):
            self.server.prompt_queue.history.clear()
            return await self.download(url, handle, limit)

        with patch.object(original, 'read_status', return_value=self.complete()), \
                patch.object(original, 'download', remove):
            self.assertEqual((await self.recover())['state'], 'succeeded')
        self.assertEqual(self.server.prompt_queue.history, {})
        self.server.queue_updated.assert_not_called()

    async def test_recovery_publication_failure_cannot_revert_committed_success(self):
        await self.failed_history()
        self.server.queue_updated.side_effect = RuntimeError('closed host')
        with self.assertLogs('backend.generation.service', level='WARNING'):
            job = await self.restore_file()
        self.assertEqual(self.service.completed_result(self.request), job['result'])
        self.assertEqual(self.server.number, 1)
