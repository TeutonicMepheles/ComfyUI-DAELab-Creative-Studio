"""Read an existing Partner video after native polling stopped. No create route."""
import asyncio
from dataclasses import dataclass, field
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile
import time

from ...contracts.errors import InvalidInput
from ...generation.admission import complete_blocking
from ...media.validation import decode_media
from ...providers.contracts import Observation, ProviderUnavailable, RecoveryLoginRequired
from .legacy_video_receipt import legacy_task

_STATUS = {
    'comfy-seedance': '/proxy/byteplus-seedance2/api/v3/contents/generations/tasks/',
    'comfy-minimax': '/proxy/minimax/v2/query/video_generation/',
}
_LOGIN = '请重新登录原 Comfy 账户后核对原任务，未重新提交生成。'


@dataclass
class RecoverySession:
    # Created only in the explicit recovery HTTP context. A follow-up tracker
    # inherits it, but the next request must supply its own current login.
    auth: dict = field(repr=False)
    next_poll: dict = field(default_factory=dict)


async def read_status(provider, remote_id, native_id, auth):
    import aiohttp
    from comfy_api_nodes.util._helpers import default_base_url, get_comfy_api_headers, refresh_partner_token
    from .comfy_text_transport import native_context

    # The native request logger decodes even binary JSON responses, which would
    # persist the signed media URL. Keep it in this GET's memory only.
    base = default_base_url().rstrip('/')
    if base != 'https://api.comfy.org':
        raise ProviderUnavailable('当前 Comfy 服务地址不支持原视频核对。')
    try:
        context = native_context(dict(token=auth.get('auth_token_comfy_org'), key=auth.get('api_key_comfy_org')))
        await refresh_partner_token(context)
        headers = {**get_comfy_api_headers(context), 'Comfy-Job-Id': native_id, 'Accept': 'application/json'}
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=30)) as session:
            async with session.get(base + _STATUS[provider] + remote_id, headers=headers,
                                   allow_redirects=False) as response:
                if response.status in (401, 403):
                    raise RecoveryLoginRequired(_LOGIN)
                if response.status != 200:
                    raise ValueError()
                body = bytearray()
                async for block in response.content.iter_chunked(65536):
                    if len(body) + len(block) > 1024 * 1024:
                        raise ValueError()
                    body.extend(block)
                return json.loads(body)
    except RecoveryLoginRequired:
        raise
    except Exception:
        raise ProviderUnavailable('云端任务查询暂不可用，已保留原任务。') from None


def media_url(value):
    from yarl import URL
    if not isinstance(value, str) or not value.isascii() or any(ord(ch) <= 32 or ch == '\\' for ch in value):
        raise ValueError('Invalid Partner video location')
    url = URL(value, encoded=True)
    host = url.raw_host or ''
    if (not re.fullmatch(r'[A-Za-z0-9.-]+', host) or '..' in host
            or url.scheme != 'https' or url.user is not None or url.password is not None or url.port != 443
            or not (host == 'storage.googleapis.com' or host.endswith(('.storage.googleapis.com', '.minimax.io',
                                                                        '.minimaxi.com', '.bytepluscdn.com')))):
        raise ValueError('Unsupported Partner video location')
    return url


async def download(url, handle, limit):
    # Signed object storage is independent of account auth. Do not forward
    # credentials, follow redirects, or retain the signed URL in the ledger.
    import aiohttp
    timeout = aiohttp.ClientTimeout(total=300, sock_read=45)
    digest = hashlib.sha256()
    size = 0
    async with aiohttp.ClientSession(timeout=timeout, auto_decompress=False) as session:
        async with session.get(media_url(url), allow_redirects=False) as response:
            if response.status != 200 or (response.content_length or 0) > limit:
                raise ValueError('Video response unavailable')
            async for block in response.content.iter_chunked(1024 * 1024):
                size += len(block)
                if size > limit:
                    raise ValueError('Video exceeds configured limit')
                digest.update(block)
                await complete_blocking(handle.write, block)
    return digest.hexdigest()


def publish(assets, path, relative, digest):
    decode_media(path, 'video')
    target, normalized = assets.resolve_reference('output', relative, must_exist=False)
    try:
        os.link(path, target)
    except FileExistsError:
        if target.is_file() and target.stat().st_size == path.stat().st_size:
            with target.open('rb') as existing:
                if hashlib.file_digest(existing, 'sha256').hexdigest() == digest:
                    return normalized
        # Preserve a changed user file. The temporary file already has a
        # unique local name. Publish a distinct hard link without overwriting.
        alternate = relative[:-4] + '-' + path.stem.removeprefix('.recover-') + '.mp4'
        target, normalized = assets.resolve_reference('output', alternate, must_exist=False)
        os.link(path, target)
    return normalized


async def recover_file(assets, native_id, url):
    prefix = 'daelab/creative-studio/' + hashlib.sha256(native_id.encode()).hexdigest()[:24]
    target, _ = assets.resolve_reference('output', prefix + '.mp4', must_exist=False)
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix='.recover-', suffix='.mp4', dir=target.parent)
    path = Path(name)
    try:
        with os.fdopen(fd, 'wb') as stream:
            digest = await download(url, stream, assets.max_file_bytes)
        relative = await complete_blocking(publish, assets, path, f'{prefix}-{digest[:24]}.mp4', digest)
        return {'root': 'output', 'path': relative, 'kind': 'video', 'sha256': digest}
    finally:
        path.unlink(missing_ok=True)


class OriginalVideo:
    def __init__(self, core):
        self.jobs, self.assets, self.resources = core.jobs, core.assets, core.resources

    def _receipt(self, owner, native_id):
        receipt = self.jobs.partner_task(owner, native_id)
        if receipt is None:
            job = self.jobs.get(owner)
            if job['attempt'] != 1 or job['provider_task_id'] != native_id:
                return None
            remote = legacy_task(self.assets.roots.get('temp'), job['provider'], native_id)
            if remote:
                self.jobs.record_partner_task(owner, native_id, job['provider'], remote)
                receipt = self.jobs.partner_task(owner, native_id)
        return receipt

    def verified_output(self, job):
        """Resolve the registered asset of the original order, without a cloud read."""
        receipt = self.jobs.partner_task(job['request_id'], job['provider_task_id'])
        if not receipt or receipt['provider'] != job['provider'] or receipt.get('cancelled'):
            return None
        result = job['result']
        if result['kind'] != 'assets' or len(result['items']) != 1:
            return None
        item = result['items'][0]
        asset = self.assets.get(item['asset_id'])
        if asset['kind'] != 'video':
            return None
        ref = next(r for r in asset['references'] if r['reference_id'] == item['reference_id'])
        if ref['root_key'] != 'output':
            return None
        self.assets.validate_result_receipt(result)
        _, relative = self.assets.resolve_reference('output', ref['relative_path'])
        folder, _, name = relative.rpartition('/')
        return {'filename': name, 'subfolder': folder, 'type': 'output'}

    def usable_native_video(self, observation):
        try:
            for item in observation.files:
                if item['root'] != 'output' or item['kind'] != 'video':
                    return False
                path, _ = self.assets.resolve_reference('output', item['path'])
                if path.stat().st_size > self.assets.max_file_bytes:
                    return False
                decode_media(path, 'video')
            return bool(observation.files)
        except (OSError, InvalidInput):
            return False

    async def query(self, session, owner, native_id, *, before_download=None):
        if not session.auth:
            raise RecoveryLoginRequired(_LOGIN)
        receipt = await complete_blocking(self._receipt, owner, native_id)
        if receipt is None:
            return None
        provider, remote_id = receipt['provider'], receipt['remote_id']
        if provider not in _STATUS or not re.fullmatch(r'[A-Za-z0-9_-]{1,200}', remote_id):
            raise ProviderUnavailable('原任务回执无效，未重新提交生成。')
        if time.monotonic() < session.next_poll.get(native_id, 0):
            return Observation('running', native_id)
        async with self.resources.lease('cloud'):
            payload = await read_status(provider, remote_id, native_id, session.auth)
            if not isinstance(payload, dict):
                raise ProviderUnavailable('原任务回执无效，未重新提交生成。')
            task = payload.get('task') if provider == 'comfy-minimax' else payload
            if not isinstance(task, dict) or task.get('id') != remote_id:
                raise ProviderUnavailable('云端返回的任务编号不一致，已保留原任务。')
            state = str(task.get('status', '')).lower()
            if state in ('created', 'running', 'queued', 'queueing', 'pending', 'processing', 'in_progress', 'preparing'):
                session.next_poll[native_id] = time.monotonic() + (15 if provider == 'comfy-minimax' else 9)
                return Observation('running', native_id)
            if state in ('cancelled', 'canceled'):
                return Observation('cancelled', native_id, metadata={'partner_cancelled': True})
            if state in ('failed', 'fail', 'expired'):
                return Observation('failed', native_id, error_code='provider_failed')
            if state not in ('succeeded', 'success', 'completed'):
                return Observation('unknown', native_id, error_code='remote_video_outcome_unknown')
            key = 'url' if provider == 'comfy-minimax' else 'video_url'
            url = (task.get('content') or {}).get(key)
            if before_download is not None:
                await before_download()
            file = await recover_file(self.assets, native_id, url)
            return Observation('succeeded', native_id, files=(file,))
