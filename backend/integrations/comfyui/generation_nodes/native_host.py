"""The only owner of Comfy prompt queue and interruption APIs in generation."""
from datetime import datetime
import time
import uuid

from ....providers.contracts import Observation, ProviderUnavailable, SubmissionRejected


class ComfyNativeQueue:
    def __init__(self, server, validate_prompt, *, interrupt_owned=None):
        self.server, self.validate_prompt = server, validate_prompt
        self.interrupt_owned = interrupt_owned

    @staticmethod
    def _queue_items(queue):
        # A shallow snapshot is sufficient. These readers never mutate graph items.
        snapshot = getattr(queue, 'get_current_queue_volatile', None)
        return snapshot() if callable(snapshot) else queue.get_current_queue()

    def busy(self):
        running, pending = self._queue_items(self.server.prompt_queue)
        policy = getattr(self.server, '_daelab_cloud_queue', None)
        if policy is not None:
            return policy.local_busy((*running, *pending))
        return bool(running or pending)

    async def validate(self, task_id, graph):
        valid = await self.validate_prompt(task_id, graph, None)
        if not valid[0]:
            raise SubmissionRejected('The fixed local workflow failed native validation; no task was queued.')
        return valid

    async def enqueue(self, task_id, graph, *, owner):
        queue = self.server.prompt_queue
        history = queue.get_history(task_id).get(task_id)
        running, pending = self._queue_items(queue)
        occupied = history is not None or any(item[1] == task_id for item in (*running, *pending))
        actual_task_id = f"{task_id}-reattempt-{uuid.uuid4().hex}" if occupied else task_id
        valid = await self.validate(actual_task_id, graph)
        number = self.server.number
        self.server.number += 1
        queue.put((number, actual_task_id, graph, {'create_time': int(time.time() * 1000), 'creative_studio_request_id': owner}, valid[2], {}))
        return actual_task_id

    @staticmethod
    def _owned(item, task_id, owner):
        return len(item) > 3 and item[1] == task_id and item[3].get('creative_studio_request_id') == owner

    @classmethod
    def _failed_video(cls, entry, job):
        """Return the original failure time only for the frozen, owned SaveVideo graph."""
        status = (entry or {}).get('status') or {}
        if status.get('status_str') != 'error' or status.get('completed') or entry.get('outputs'):
            return None
        task_id = job['provider_task_id']
        prompt = entry.get('prompt', ())
        prepared = job['snapshot']['prepared']
        if (len(prompt) != 5 or not cls._owned(prompt, task_id, job['request_id'])
                or prepared['native_task_id'] != task_id or prompt[2] != prepared['graph']
                or prompt[2].get('save', {}).get('class_type') != 'SaveVideo'):
            return None
        messages = status.get('messages', ())
        failures = [data for event, data in messages if event == 'execution_error']
        if (len(failures) != 1 or failures[0].get('prompt_id') != task_id
                or any(event in {'execution_success', 'execution_interrupted'} for event, _ in messages)):
            return None
        return failures[0].get('timestamp')

    def _reconcile_history(self, job, resolve_output):
        """Complete the existing entry without executing the prompt or reviving cleared history."""
        queue = self.server.prompt_queue
        mutex = getattr(queue, 'mutex', None)
        task_id = job['provider_task_id']
        if mutex is None or not task_id:
            return
        with mutex:
            entry = getattr(queue, 'history', {}).get(task_id)
            failed_at = self._failed_video(entry, job)
            if not isinstance(failed_at, int):
                return

        # Recovery can finish on a different host. Use its commit time, and
        # check the local file outside the queue lock before publishing it.
        completed_at = int(datetime.fromisoformat(job['updated_at']).timestamp() * 1000)
        if failed_at > completed_at:
            return
        output = resolve_output(job)
        if not output:
            return
        with mutex:
            if queue.history.get(task_id) is not entry or self._failed_video(entry, job) != failed_at:
                return
            running, pending = getattr(queue, 'currently_running', None), getattr(queue, 'queue', None)
            if not isinstance(running, dict) or not isinstance(pending, list):
                return
            if any(item[1] == task_id for item in (*running.values(), *pending)):
                return

            # /api/jobs extracts execution_error independently of status_str.
            # Preserve failure timing without exception text or signed URLs.
            status = entry['status']
            events = [event for event in status['messages'] if event[0] != 'execution_error']
            events.append(('execution_success', {'prompt_id': task_id, 'timestamp': completed_at}))
            meta = {'node_id': 'save', 'display_node': 'save', 'parent_node': None, 'real_node_id': 'save'}
            queue.history[task_id] = {
                **entry,
                'status': {**status, 'status_str': 'success', 'completed': True, 'messages': events,
                           'creative_studio_recovery': {'failed_at': failed_at}},
                'outputs': {'save': {'images': [output], 'animated': (True,)}},
                'meta': {**entry.get('meta', {}), 'save': meta},
            }
        self.server.queue_updated()

    @staticmethod
    def _progress(task_id):
        """Return a monotonic execution-unit snapshot for this prompt, never a timer estimate."""
        try:
            from comfy_execution.progress import get_progress_state
            registry = get_progress_state()
        except Exception:
            return None
        if getattr(registry, 'prompt_id', None) != task_id:
            return None
        nodes = dict(getattr(registry, 'nodes', {}) or {})
        if not nodes:
            return None
        finished = 0.0
        for state in nodes.values():
            phase = getattr(state.get('state'), 'value', state.get('state'))
            if phase in {'finished', 'error'}:
                finished += 1
            elif phase == 'running':
                maximum = float(state.get('max') or 0)
                value = float(state.get('value') or 0)
                if maximum > 0:
                    finished += max(0.0, min(1.0, value / maximum))
        # Execution completion is not successful output validation. Keep the
        # running observation below 100 until native history proves completion.
        return {'progress': min(99.9, finished / len(nodes) * 100), 'stage': 'generating'}

    async def query(self, task_id, *, owner, kind):
        queue = self.server.prompt_queue
        # A task can finish between reads. Snapshot the queue before history so
        # that the transition to terminal history cannot look like a missing task.
        running, pending = self._queue_items(queue)
        history = queue.get_history(task_id).get(task_id)
        if history:
            if not self._owned(history.get('prompt', ()), task_id, owner):
                raise SubmissionRejected('Native history belongs to another task; ownership was not inferred.')
            status = history.get('status', {})
            events = {event for event, _detail in status.get('messages', [])}
            interrupted_error = any(event == 'execution_error' and isinstance(detail, dict) and str(detail.get('exception_type', '')).split('.')[-1] in {'ProcessingInterrupted', 'InterruptProcessingException'} for event, detail in status.get('messages', []))
            if 'execution_interrupted' in events or interrupted_error:
                return Observation('cancelled', task_id, metadata={'native_interrupted': True})
            if status.get('status_str') == 'error':
                return Observation('failed', task_id, error_code='native_execution_failed')
            if status.get('completed') is not True or status.get('status_str') != 'success':
                return Observation('failed', task_id, error_code='native_execution_incomplete')
            outputs = history.get('outputs', {}).get('save', {})
            if kind == 'text':
                records = outputs.get('creative_studio_text', [])
                if not isinstance(records, list) or len(records) != 1 or not isinstance(records[0], dict):
                    return Observation('failed', task_id, error_code='native_text_output_missing')
                result = records[0]
                metadata = {'usage': result}
                count, maximum = result.get('outputTokens'), result.get('maxOutputTokens')
                if (result.get('complete') is not True or type(count) is not int or type(maximum) is not int
                        or count >= maximum or not isinstance(result.get('text'), str) or not result['text'].strip()):
                    return Observation('failed', task_id, error_code='incomplete_text_response', metadata=metadata)
                return Observation('succeeded', task_id, text=result['text'], metadata=metadata)
            files = outputs.get('images', []) or outputs.get('videos', [])
            if not files:
                return Observation('failed', task_id, error_code='native_output_missing')
            values = []
            for file in files:
                if file.get('type') != 'output':
                    return Observation('failed', task_id, error_code='native_output_root_invalid')
                values.append({'root': 'output', 'path': '/'.join(p for p in (file.get('subfolder', ''), file['filename']) if p), 'kind': kind})
            return Observation('succeeded', task_id, files=tuple(values))
        for phase, items in [('running', running), ('submitted', pending)]:
            for item in items:
                if item[1] == task_id:
                    if not self._owned(item, task_id, owner):
                        raise SubmissionRejected('Native queue identity belongs to another request.')
                    return Observation(phase, task_id, **(self._progress(task_id) or {'stage': 'local_queued' if phase == 'submitted' else 'generating'}))
        return Observation('unknown', task_id)

    async def cancel(self, task_id, *, owner):
        queue = self.server.prompt_queue
        if queue.delete_queue_item(lambda item: self._owned(item, task_id, owner)):
            return True  # removal is a confirmed queued cancellation
        running, _pending = self._queue_items(queue)
        if not any(self._owned(item, task_id, owner) for item in running):
            return False
        if self.interrupt_owned is not None:
            self.interrupt_owned(task_id, owner)
            return False
        interrupt = getattr(queue, 'interrupt_if_running', None)
        if not callable(interrupt):
            raise ProviderUnavailable('Host has no task-scoped interruption; global interrupt was refused.')
        interrupt(task_id)
        return False  # an interrupt request is not proof that execution stopped


def owned_native_interrupt(queue, interrupt):
    """Explicit adapter for the pinned host's mutex/currently_running contract.

    The mutex prevents task_done/get from switching ownership between the check
    and interrupt. Hosts without a per-prompt hook require a single runner. A later
    history execution_interrupted event is still required to confirm cancellation.
    """
    def request(task_id, owner):
        mutex = getattr(queue, 'mutex', None)
        if mutex is None:
            raise ProviderUnavailable('Host has no atomic native queue ownership boundary.')
        with mutex:
            running = getattr(queue, 'currently_running', None)
            if not isinstance(running, dict):
                raise ProviderUnavailable('Host native running-task contract changed.')
            if not any(ComfyNativeQueue._owned(item, task_id, owner) for item in running.values()):
                return False
            scoped = getattr(queue, 'interrupt_prompt', None)
            if callable(scoped):
                scoped(task_id)
                return True
            if len(running) != 1:
                return False
            interrupt(True)
            return True
    return request


async def release_native_models():
    # Called only inside an explicitly dispatched Qwen GPU lease.
    import comfy.model_management as model_management
    model_management.unload_all_models()
    model_management.soft_empty_cache()


def install_native_admission(server, admission):
    """Call during host assembly, before aiohttp freezes middleware registration."""
    if getattr(server, '_creative_studio_native_admission', None) is admission:
        return
    from aiohttp import web
    @web.middleware
    async def guard(request, handler):
        if request.method != 'POST' or request.path not in ('/prompt', '/api/prompt'):
            return await handler(request)
        try:
            policy = getattr(server, '_daelab_cloud_queue', None)
            if policy is not None:
                response = await policy.submit_if_cloud(request, handler)
                if response is not None:
                    return response
            async with admission.lease('native'):
                return await handler(request)
        except ProviderUnavailable:
            return web.json_response({'error': {'type': 'local_resource_unavailable', 'message': 'Shared local GPU admission is unavailable; no native prompt was queued.'}, 'node_errors': {}}, status=409)
    server.app.middlewares.append(guard)
    server._creative_studio_native_admission = admission
