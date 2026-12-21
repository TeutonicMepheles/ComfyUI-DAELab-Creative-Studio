"""Transient Comfy account credentials belong to the native queue, never the ledger."""
from contextvars import ContextVar
from io import BytesIO
from math import ceil
import time

from PIL import Image, ImageOps

from ...generation.admission import complete_blocking
from ...generation.media import read_frozen, stage_native_input, stage_prepared_image
from ...providers.contracts import Observation, ProviderUnavailable
from .generation_nodes.native_host import ComfyNativeQueue
from .generation_nodes.cloud_queue import StudioMedia
from .original_video import RecoverySession

_submission_auth = ContextVar('creative_studio_comfy_auth', default=None)
_recovery = ContextVar('creative_studio_original_video', default=None)


def stage_seedance_input(assets, item):
    if item['kind'] != 'image':
        return stage_native_input(assets, item)
    content = read_frozen(assets, item)
    with Image.open(BytesIO(content)) as source:
        image = ImageOps.exif_transpose(source)
        width, height = image.size
        # Limits of the installed official Seedance image preparation path.
        if 300 <= min(width, height) and max(width, height) <= 6000 and 0.4 <= width / height <= 2.5:
            return stage_native_input(assets, item)
        padded_width, padded_height = max(width, ceil(height * 0.4)), max(height, ceil(width * 0.4))
        scale = min(6000 / max(padded_width, padded_height), max(1, 300 / min(padded_width, padded_height)))
        target_width, target_height = max(300, round(padded_width * scale)), max(300, round(padded_height * scale))
        target_width, target_height = max(target_width, ceil(target_height * 0.4)), max(target_height, ceil(target_width * 0.4))
        resized = image.convert('RGBA').resize((max(1, round(width * scale)), max(1, round(height * scale))), Image.Resampling.LANCZOS)
        prepared = Image.new('RGB', (target_width, target_height), 'black')
        prepared.paste(resized, ((target_width - resized.width) // 2, (target_height - resized.height) // 2), resized)
        output = BytesIO()
        prepared.save(output, format='PNG')
    return stage_prepared_image(assets, item, output.getvalue())


def authenticated_submission(handler, *, recovery=False):
    async def submit(request):
        credentials = {key: request.headers[header] for key, header in (
            ('auth_token_comfy_org', 'X-DAELAB-Comfy-Token'), ('api_key_comfy_org', 'X-DAELAB-Comfy-Key'))
            if request.headers.get(header)}
        path = getattr(request, 'path', '').removeprefix('/api/')
        if path.lstrip('/').startswith('daelab/prompt-optimization/'):
            authorization = request.headers.get('Authorization', '')
            if authorization.startswith('Bearer '):
                credentials.setdefault('auth_token_comfy_org', authorization[7:])
            if request.headers.get('X-API-Key'):
                credentials.setdefault('api_key_comfy_org', request.headers['X-API-Key'])
        token = _submission_auth.set(credentials)
        probe = _recovery.set(RecoverySession(credentials) if recovery else None)
        try:
            return await handler(request)
        finally:
            _recovery.reset(probe)
            _submission_auth.reset(token)
    return submit


class ComfyVideoQueue(ComfyNativeQueue):
    def __init__(self, *args, originals=None, **kwargs):
        super().__init__(*args, **kwargs)
        self.originals = originals

    def publish_recovered_video(self, job):
        if self.originals is not None:
            self._reconcile_history(job, self.originals.verified_output)

    @staticmethod
    def require_auth():
        if not _submission_auth.get():
            raise ProviderUnavailable('请先登录 ComfyUI 账户或在 ComfyUI 中配置 API Key，再提交云端视频任务。')

    async def enqueue(self, task_id, graph, *, owner):
        self.require_auth()
        valid = await self.validate(task_id, graph)
        number = self.server.number
        self.server.number += 1
        self.server.prompt_queue.put((number, task_id, graph,
            StudioMedia(create_time=int(time.time() * 1000), creative_studio_request_id=owner),
            valid[2], dict(_submission_auth.get())))
        return task_id

    async def query(self, task_id, *, owner, kind, before_download=None):
        observation = await super().query(task_id, owner=owner, kind=kind)
        session = _recovery.get()
        if session is not None and self.originals is not None and kind == 'video':
            missing = (observation.state == 'succeeded'
                       and not await complete_blocking(self.originals.usable_native_video, observation))
            if missing or observation.state in {'failed', 'cancelled', 'unknown'}:
                recovered = await self.originals.query(session, owner, task_id, before_download=before_download)
                if recovered is not None:
                    return recovered
        if (kind == 'image' and self.originals is not None
                and observation.state in {'cancelled', 'failed', 'unknown'}):
            receipt = await complete_blocking(self.originals.jobs.partner_task, owner, task_id)
            if receipt and receipt['provider'] == 'comfy-gpt-image' and receipt.get('cancelled') is True:
                return Observation('cancelled', task_id, metadata={'partner_cancelled': True})
        if observation.state in {'failed', 'cancelled'}:
            # A host interruption/transport error does not prove a billed remote job stopped.
            return Observation('unknown', task_id, error_code='remote_execution_interrupted_unknown' if observation.state == 'cancelled' else 'remote_video_outcome_unknown')
        return observation

    async def cancel(self, task_id, *, owner):
        # Queued deletion is proof of non-submission. A running request still
        # needs the Partner outcome, even when the native interrupt succeeds.
        if self.interrupt_owned is None and not callable(getattr(self.server.prompt_queue, 'interrupt_if_running', None)):
            return self.server.prompt_queue.delete_queue_item(lambda item: self._owned(item, task_id, owner))
        return await super().cancel(task_id, owner=owner)
