"""Opt-in admission for the native cooperative ComfyUI prompt worker."""
from contextvars import ContextVar
import heapq

from ....providers.comfy_image import ComfyImageProvider
from ....providers.comfy_video import MinimaxProvider, SeedanceProvider


_PARTNERS = {node for provider in (ComfyImageProvider, MinimaxProvider, SeedanceProvider)
             for node in provider.nodes.values()}
_MEDIA_SUPPORT = {'LoadImage', 'LoadVideo', 'SaveImage', 'SaveVideo'}
_cloud_only = ContextVar('studio_cloud_only_submission', default=False)


class StudioMedia(dict):
    """In-process marker for the authenticated queue adapter. JSON cannot assert it."""


def _workflow_extra(metadata):
    info = metadata.get('extra_pnginfo') if isinstance(metadata, dict) else None
    workflow = info.get('workflow') if isinstance(info, dict) else None
    return workflow.get('extra', {}) if isinstance(workflow, dict) else {}


class CloudQueue:
    def __init__(self, server, resources, *, bind_executor):
        self.server = server
        self.queue = server.prompt_queue
        self.resources = resources
        self.limit = resources.limits['cloud']
        self.original_get = self.queue.get
        self.original_done = self.queue.task_done
        self.reservations = {}
        self.bind_executor = bind_executor

    def requirements(self, graph, metadata):
        if isinstance(metadata, StudioMedia):
            kinds = [n['class_type'] for n in graph.values()]
            slots = sum(kind in _PARTNERS for kind in kinds)
            return slots, bool(slots and all(k in _PARTNERS or k in _MEDIA_SUPPORT for k in kinds))
        # Look up the optional owner at submission time, never at import time.
        classify = getattr(self.server, '_daelab_cnl_cloud_requirements', None)
        return classify(graph, _workflow_extra(metadata)) if classify else (0, False)

    def local_busy(self, items):
        return any(not self.requirements(item[2], item[3])[1] for item in items)

    async def submit_if_cloud(self, request, handler):
        # Only bypass the physical GPU lease for a closed set of CNL graphs.
        # The CNL enqueue boundary checks again after all host replacements.
        try:
            data = await request.json()
        except (TypeError, ValueError):
            return None
        if not isinstance(data, dict) or not self.requirements(data.get('prompt'), data.get('extra_data'))[1]:
            return None
        token = _cloud_only.set(True)
        try:
            return await handler(request)
        finally:
            _cloud_only.reset(token)

    def submission_error(self, entry):
        slots, pure = self.requirements(entry[2], entry[3])
        if _cloud_only.get() and not pure:
            return '工作流在提交期间发生变化，需重新检查本地资源。'
        if slots > self.limit:
            return f'单次提交最多允许 {self.limit} 个并行云端请求，请分批提交。'
        return None

    def get(self, timeout=None):
        """Select the earliest runnable heap item without blocking the worker loop."""
        q = self.queue
        with q.mutex:
            if not q.queue:
                return None
            # Comfy assigns the executor's bound interrupt hook on worker startup,
            # after extension assembly. Bind only that worker, never its class.
            executor = getattr(q.interrupt_prompt, '__self__', None)
            if executor is not None and self.bind_executor is not None:
                q.interrupt_prompt = self.bind_executor(executor)
                self.bind_executor = None
            running = tuple(q.currently_running.values())
            running_ids = {entry[1] for entry in running}
            local_busy = self.local_busy(running)
            for index in sorted(range(len(q.queue)), key=lambda i: q.queue[i][:2]):
                entry = q.queue[index]
                if entry[1] in running_ids:
                    continue
                slots, pure = self.requirements(entry[2], entry[3])
                if not pure and local_busy:
                    continue
                keys = None
                if slots:
                    owner = entry[3]['creative_studio_request_id'] if isinstance(entry[3], StudioMedia) else None
                    keys = self.resources.try_native_cloud(slots, worker=owner)
                    if keys is None:
                        continue
                # Native get still owns the running snapshot, counter and notifications.
                # Restore the heap before releasing the same re-entrant queue mutex.
                if index:
                    q.queue[0], q.queue[index] = entry, q.queue[0]
                try:
                    item, item_id = self.original_get(timeout=0)
                    if keys:
                        self.reservations[item_id] = keys
                    return item, item_id
                except BaseException:
                    if keys:
                        self.resources.finish_native_cloud(keys)
                    raise
                finally:
                    if index:
                        heapq.heapify(q.queue)
            return None

    def task_done(self, item_id, *args, **kwargs):
        with self.queue.mutex:
            try:
                return self.original_done(item_id, *args, **kwargs)
            finally:
                if item_id not in self.queue.currently_running:
                    keys = self.reservations.pop(item_id, None)
                    if keys:
                        self.resources.finish_native_cloud(keys)

    def snapshot(self):
        with self.queue.mutex:
            return {'limit': self.limit, 'nativeRunning': len(self.reservations),
                    'nativePending': sum(bool(self.requirements(i[2], i[3])[0]) for i in self.queue.queue),
                    **self.resources.snapshot()['resources']['cloud']}
