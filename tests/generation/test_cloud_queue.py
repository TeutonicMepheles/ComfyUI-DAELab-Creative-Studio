"""Synthetic cooperative queue, with no host startup or paid transport."""
import asyncio
import copy
import heapq
from pathlib import Path
from types import SimpleNamespace
import sys
import tempfile
import threading
import unittest
from unittest.mock import AsyncMock, Mock, patch

from backend.generation.admission import ResourceAdmission
from backend.integrations.comfyui.cloud_concurrency import CloudQueue, PartnerRuns, install_cloud_queue
from backend.integrations.comfyui.generation_nodes.cloud_queue import StudioMedia, studio_requirements


class NativeQueue:
    def __init__(self):
        self.mutex = threading.RLock()
        self.queue, self.currently_running = [], {}
        self.interrupt_prompt = lambda prompt_id: None
        self.interrupt_if_running = Mock()
        self.on_change = Mock()
        self.counter = 0

    def put(self, entry):
        heapq.heappush(self.queue, entry)

    def get(self, timeout):
        assert timeout == 0
        item = heapq.heappop(self.queue)
        self.counter += 1
        self.currently_running[self.counter] = copy.deepcopy(item)
        return item, self.counter

    def task_done(self, item_id, **kwargs):
        return self.currently_running.pop(item_id)[1]


def entry(priority, name, count=0, *, local=False, metadata=None):
    graph = {str(i): {'class_type': 'OpenAIGPTImageNodeV2'} for i in range(count)}
    if local or not count:
        graph['local'] = {'class_type': 'KSampler'}
    return priority, name, graph, metadata or {}, [], {}


def requirements(graph, extra):
    width = sum(n['class_type'] == 'OpenAIGPTImageNodeV2' for n in graph.values())
    return width, width > 0 and 'local' not in graph


class QueueTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.gate = ResourceAdmission()
        self.native = NativeQueue()
        self.server = SimpleNamespace(prompt_queue=self.native)
        self.policy = CloudQueue(self.server, bind_executor=None, limit=3)
        self.policy.attach_studio(self.gate, studio_requirements, lambda: False)

    async def test_direct_and_native_capacity_cancel_waiters_and_wake_each_other(self):
        for with_studio in (False, True):
            native = NativeQueue()
            policy = CloudQueue(SimpleNamespace(prompt_queue=native), bind_executor=None, limit=2)
            policy.cnl = requirements
            if with_studio:
                policy.attach_studio(ResourceAdmission(), studio_requirements, lambda: False)
            native.put(entry(0, 'first', 2))
            _, key = policy.get()
            waiting = asyncio.Event()
            hold = asyncio.Event()

            async def text():
                async with policy.direct_cloud():
                    waiting.set()
                    await hold.wait()

            first = asyncio.create_task(text())
            later = asyncio.create_task(text())
            for _ in range(100):
                if policy.snapshot()['queued'] == 2:
                    break
                await asyncio.sleep(.005)
            self.assertEqual(policy.snapshot()['queued'], 2)
            first.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await first
            self.assertEqual(policy.snapshot()['queued'], 1)
            await asyncio.to_thread(policy.task_done, key)
            await asyncio.wait_for(waiting.wait(), 2)
            self.assertEqual(policy.snapshot()['nativeRunning'], 0)
            self.assertEqual(policy.snapshot()['active'], 1)
            native.put(entry(1, 'large', 2))
            self.assertIsNone(policy.get())
            hold.set()
            await later
            self.assertTrue(native.on_change.called)
            _, key = policy.get()
            self.assertEqual(policy.snapshot()['active'], 2)
            policy.task_done(key)
            self.assertEqual(policy.snapshot()['active'], 0)

    def test_late_optional_owner_and_trusted_media_only(self):
        fake = {'creative_studio_request_id': 'spoofed'}
        prompt = entry(0, 'studio', 1, metadata=fake)
        self.assertTrue(self.policy.local_busy([prompt]))
        self.assertFalse(self.policy.local_busy([entry(1, 'trusted', 1, metadata=StudioMedia(fake))]))
        self.assertTrue(self.policy.local_busy([entry(1, 'mixed', 1, local=True, metadata=StudioMedia(fake))]))
        self.server._daelab_cnl_cloud_requirements = requirements
        self.assertFalse(self.policy.local_busy([prompt]))
        self.assertIsNotNone(self.policy.submission_error(entry(0, 'wide', 4)))

    def test_skip_blocked_items_preserves_priority_and_single_local_owner(self):
        self.server._daelab_cnl_cloud_requirements = requirements
        for item in (entry(5, 'last', 1), entry(1, 'local'), entry(3, 'wide', 3),
                     entry(2, 'mixed', 1, local=True), entry(4, 'next', 1)):
            self.native.put(item)
        self.assertEqual(self.policy.get(0)[0][1], 'local')
        self.assertEqual(self.policy.get(0)[0][1], 'wide')
        self.assertIsNone(self.policy.get(0))
        self.assertEqual(self.policy.task_done(2), 'wide')
        self.assertEqual(self.policy.get(0)[0][1], 'next')
        self.assertEqual(self.policy.get(0)[0][1], 'last')
        self.assertIsNone(self.policy.get(0))
        self.policy.task_done(1)
        self.assertEqual(self.policy.get(0)[0][1], 'mixed')
        self.assertEqual(self.policy.snapshot()['active'], 3)
        for key in (3, 4, 5):
            self.policy.task_done(key)
        self.assertEqual(self.policy.snapshot()['active'], 0)
        self.assertFalse(self.native.queue)

    async def test_paid_owner_can_start_at_capacity_but_json_cannot_borrow_its_lease(self):
        self.server._daelab_cnl_cloud_requirements = requirements
        async with self.gate.lease('cloud', request_id='worker'):
            metadata = {'creative_studio_request_id': 'worker'}
            self.native.put(entry(1, 'two', 2))
            self.native.put(entry(2, 'untrusted', 1, metadata=metadata))
            self.native.put(entry(3, 'media', 1, metadata=StudioMedia(metadata)))
            self.assertEqual(self.policy.get(0)[0][1], 'two')
            self.assertEqual(self.policy.get(0)[0][1], 'media')
            self.assertIsNone(self.policy.get(0))
        self.assertIsNone(self.policy.get(0))
        self.policy.task_done(2)
        self.assertEqual(self.policy.get(0)[0][1], 'untrusted')
        self.policy.task_done(1)
        self.policy.task_done(3)
        self.assertEqual(self.policy.snapshot()['active'], 0)

    async def test_local_replacement_after_bypass_is_rejected_only_in_its_request(self):
        self.server._daelab_cnl_cloud_requirements = requirements
        local = entry(1, 'local')
        cloud = entry(2, 'cloud', 1)
        request = SimpleNamespace(json=AsyncMock(return_value={'prompt': cloud[2]}))
        async def handler(_):
            self.assertIsNone(self.policy.submission_error(cloud))
            self.assertIsNotNone(self.policy.submission_error(local))
            return 'checked'
        self.assertEqual(await self.policy.submit_if_cloud(request, handler), 'checked')
        self.assertIsNone(self.policy.submission_error(local))
        request.json.return_value = {'prompt': local[2]}
        self.assertIsNone(await self.policy.submit_if_cloud(request, handler))

    def test_dequeue_error_rolls_back_capacity(self):
        self.server._daelab_cnl_cloud_requirements = requirements
        self.native.put(entry(1, 'two', 2))
        self.policy.original_get = Mock(side_effect=RuntimeError('synthetic'))
        with self.assertRaises(RuntimeError):
            self.policy.get(0)
        self.assertEqual(self.policy.snapshot()['active'], 0)

    def test_standalone_library_reserves_whole_prompts_and_never_loses_deferred_work(self):
        policy = CloudQueue(self.server, bind_executor=None, limit=3)
        policy.cnl = requirements
        for item in (entry(1, 'a', 2), entry(2, 'b', 2), entry(3, 'c', 1)):
            self.native.put(item)
        self.assertEqual(policy.get(0)[0][1], 'a')
        self.assertEqual(policy.get(0)[0][1], 'c')
        self.assertIsNone(policy.get(0))
        self.assertEqual(policy.snapshot()['active'], 3)
        self.assertEqual(policy.snapshot()['nativePending'], 1)
        with self.assertRaises(RuntimeError):
            policy.attach_studio(ResourceAdmission(), studio_requirements, lambda: False)
        policy.task_done(1)
        self.assertEqual(policy.get(0)[0][1], 'b')
        for key in (2, 3):
            policy.task_done(key)
        self.assertEqual(policy.snapshot()['active'], 0)


def host_modules(limit=1):
    args = SimpleNamespace(max_concurrent_workflows=limit)
    helpers = SimpleNamespace(processing_interrupted=lambda: False)
    return {
        'comfy.cli_args': SimpleNamespace(args=args),
        'comfy.model_management': SimpleNamespace(InterruptProcessingException=InterruptedError),
        'comfy_api_nodes.util.common_exceptions': SimpleNamespace(ProcessingInterrupted=ValueError),
        'comfy_execution.utils': SimpleNamespace(current_prompt_id=SimpleNamespace(get=lambda: None)),
        'comfy_api_nodes.util': SimpleNamespace(_helpers=helpers),
        'execution': SimpleNamespace(PromptExecutor=Mock()),
    }


class RegistrationTests(unittest.TestCase):
    def test_absent_config_enables_either_package_and_registers_only_once_in_either_order(self):
        for plugins in [('cnl',), ('studio',), ('cnl', 'studio'), ('studio', 'cnl')]:
            with self.subTest(plugins=plugins), tempfile.TemporaryDirectory() as directory:
                modules = host_modules()
                native, gate = NativeQueue(), ResourceAdmission()
                server = SimpleNamespace(prompt_queue=native, routes=Mock())
                kwargs = {'cnl': requirements, 'studio': (gate, studio_requirements, lambda: False)}
                with patch.dict(sys.modules, modules):
                    policies = [install_cloud_queue(server, directory, **{p: kwargs[p]}) for p in plugins * 2]
                policy = policies[0]
                self.assertIsNotNone(policy)
                self.assertTrue(all(p is policy for p in policies))
                self.assertIs(native.get.__self__, policy)
                self.assertIs(native.task_done.__self__, policy)
                self.assertEqual(policy.limit, 10)
                self.assertEqual(modules['comfy.cli_args'].args.max_concurrent_workflows, 11)
                self.assertEqual(gate.shared_cloud, 'studio' in plugins)
                self.assertEqual(server._daelab_cloud_registration_v1['plugins'], set(plugins))
                server.routes.get.assert_called_once_with('/daelab/cloud-concurrency')
                native.put(entry(1, 'a', 2))
                native.get(0)
                self.assertEqual(policy.snapshot()['active'], 2 if 'cnl' in plugins else 0)
                native.task_done(1)
                self.assertEqual(policy.snapshot()['active'], 0)

    def test_disabled_invalid_and_unsupported_hosts_leave_native_hooks_intact(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'daelab' / 'cloud-concurrency.json'
            path.parent.mkdir()
            for raw, reason in (('{', 'invalid-configuration'), ('{}', 'invalid-configuration'),
                                ('{"version":1,"enabled":false}', 'disabled-by-configuration'),
                                ('{"version":1,"enabled":1}', 'invalid-configuration'),
                                ('{"version":1,"enabled":true}', 'host-limit-conflict'),
                                ('{"version":1,"enabled":true}', 'unsupported-host')):
                modules = host_modules(2 if reason == 'host-limit-conflict' else 1)
                native, gate = NativeQueue(), ResourceAdmission()
                if reason == 'unsupported-host':
                    native.mutex = threading.Lock()
                server = SimpleNamespace(prompt_queue=native)
                path.write_text(raw, encoding='utf8')
                with self.subTest(reason=reason), patch.dict(sys.modules, modules):
                    hooks = native.get, native.task_done, modules['comfy_api_nodes.util']._helpers.processing_interrupted
                    install_cloud_queue(server, directory, studio=(gate, studio_requirements, lambda: False))
                    install_cloud_queue(server, directory, cnl=requirements)
                    self.assertEqual(server._daelab_cloud_registration_v1['reason'], reason)
                    self.assertFalse(gate.shared_cloud)
                    self.assertFalse(hasattr(server, '_daelab_cloud_queue'))
                    self.assertEqual(hooks, (native.get, native.task_done, modules['comfy_api_nodes.util']._helpers.processing_interrupted))


class PartnerRunTests(unittest.IsolatedAsyncioTestCase):
    async def test_sibling_settles_before_release_and_interrupt_is_prompt_scoped(self):
        finish = asyncio.Event()
        sibling = asyncio.create_task(finish.wait())
        interrupted = SimpleNamespace(prompt_id='a', interrupted=True)
        other = SimpleNamespace(prompt_id='b', interrupted=False, pending_async_nodes={'node': [sibling]})
        failure = Mock()
        executor = SimpleNamespace(runs=[interrupted, other], turn_holder=interrupted, interrupt=Mock(),
                                   execute_async=AsyncMock(return_value=other), handle_execution_error=failure)
        runs = PartnerRuns(InterruptedError, ValueError)
        interrupt = runs.bind_executor(executor)
        self.assertTrue(runs.interrupted('a', lambda: False))
        self.assertFalse(runs.interrupted('b', lambda: True))
        executor.handle_execution_error(interrupted, None, None, None, {}, ValueError())
        self.assertIsInstance(failure.call_args.args[-1], InterruptedError)
        executor.handle_execution_error(other, None, None, None, {}, ValueError())
        self.assertIsInstance(failure.call_args.args[-1], ValueError)
        pending = asyncio.create_task(executor.execute_async())
        await asyncio.sleep(0)
        self.assertFalse(pending.done())
        self.assertIn('b', runs.draining)
        interrupt('a')
        self.assertFalse(runs.interrupted('b', lambda: True))
        interrupt('b')
        self.assertTrue(runs.interrupted('b', lambda: False))
        executor.interrupt.assert_called_with('b')
        finish.set()
        self.assertIs(await pending, other)
        self.assertFalse(runs.draining)
