"""One generation application service for table rows, standalone nodes and text.

All durable facts live in JobLedger. Worker references are lifecycle handles only.
"""
from ..providers.prompt_rewrite import REWRITE_ERRORS, RewriteResultError, checked_result
from ..providers.optimization_contract import checked_table_result

import asyncio
import threading
import time
from collections import OrderedDict
from contextlib import asynccontextmanager
import json
import logging
import re
import uuid
import weakref
from datetime import datetime, timezone

from ..contracts.errors import Conflict, InvalidInput, InvalidTransition, MissingRecord
from ..contracts.validation import clean_json, digest, identity
from ..jobs.host_lock import recovery_lock
from ..jobs.ledger import TERMINAL_STATES
from ..providers.contracts import Observation, ProviderUnavailable, RecoveryLoginRequired, SubmissionRejected, SubmissionUncertain
from ..providers.parameters import BASE_IMAGE_MODEL, BASE_REFERENCE_VIDEO_MODEL, BASE_VIDEO_MODEL, IMAGE_MODEL, VIDEO_MODEL, REFERENCE_VIDEO_MODEL, QWEN_MODEL
from ..providers.native_text import PE_MODEL, PE_PROVIDER
from ..providers.native_27b import QWEN_27B_MODEL, QWEN_27B_PROVIDER
from ..providers.high_video import HIGH_VIDEO_MODEL, HIGH_REFERENCE_VIDEO_MODEL
from ..providers.comfy_video import SeedanceProvider, MinimaxProvider
from ..providers.comfy_image import ComfyImageProvider
from .media import freeze_reference
from .admission import ResourceAdmission, complete_blocking

MODELS = {BASE_IMAGE_MODEL: 'local-qwen-image-base', IMAGE_MODEL: 'local-qwen-image', VIDEO_MODEL: 'local-h3', QWEN_MODEL: 'local-qwen-text', 'qwen': 'local-qwen-text'}
MODELS.update({'gpt-6-luna': 'comfy-gpt-text'})
MODELS[REFERENCE_VIDEO_MODEL] = 'local-h3-reference'
MODELS[PE_MODEL] = PE_PROVIDER
MODELS[BASE_VIDEO_MODEL] = 'local-h3-base'
MODELS[BASE_REFERENCE_VIDEO_MODEL] = 'local-h3-reference-base'
MODELS[QWEN_27B_MODEL] = QWEN_27B_PROVIDER
MODELS[HIGH_VIDEO_MODEL] = 'local-h3-high'
MODELS[HIGH_REFERENCE_VIDEO_MODEL] = 'local-h3-reference-high'
MODELS.update({model: provider.id for provider in (SeedanceProvider, MinimaxProvider, ComfyImageProvider) for model in provider.models})
_BARRIERS = {'rejected', 'fenced'}
_SCOPE_IDS = {'documentId', 'tableId', 'nodeId', 'recordId', 'fieldId', 'workflowSession', 'groupId', 'previous_request_id'}
_SCOPE_KEYS = _SCOPE_IDS | {'epoch', 'inputVersion', 'inputDigest', 'model', 'createdAt', 'operation', 'groupIndex', 'groupCount'}


class GenerationService:
    def __init__(self, jobs, assets, *, providers=None, admission=None, poll_interval=1.0, poll_limit=3600, barrier_namespace=None, resources=None, owner_session=None):
        self.jobs, self.assets = jobs, assets
        self.providers = dict(providers or {})
        self.enabled_remote_providers = set()
        self.on_video_recovered = None
        self.admission = admission
        self.resources = resources if resources is not None else ResourceAdmission(jobs=jobs)
        self.poll_interval, self.poll_limit = poll_interval, poll_limit
        self._workers, self._locks = {}, weakref.WeakValueDictionary()
        self._cancel_locks = weakref.WeakValueDictionary()
        self._progress = {}
        self._display_receipts = OrderedDict()
        self._display_lock = threading.Lock()
        self.barrier_namespace = identity(barrier_namespace, 'barrier namespace') if barrier_namespace is not None else None
        self.owner_session = identity(owner_session, 'host session ID') if owner_session is not None else None

    def provider(self, provider_id):
        provider = self.providers.get(provider_id)
        if provider is None:
            raise ProviderUnavailable('Provider is not assembled: ' + str(provider_id))
        return provider

    async def capabilities(self, model):
        provider = self.provider(MODELS.get(model))
        (await complete_blocking(self.check_available, provider))
        capability = getattr(provider, 'capabilities', None)
        if not callable(capability):
            raise ProviderUnavailable('Provider capability inspection is not assembled.')
        result = await capability(model)
        return {**result, 'control': {
                    'query': getattr(provider, 'supports_query', False),
                    'lookup': getattr(provider, 'supports_lookup', False),
                    'cancel': getattr(provider, 'supports_cancel', False),
                    'interrupt': bool(getattr(provider, 'supports_cancel', False)),
                    'restart': provider.execution_kind in {'local', 'media'},
                }, 'progress': {'numeric': getattr(provider, 'supports_progress', False)}}

    def _controls(self, job):
        provider = self.providers.get(job['provider'])
        terminal = job['state'] in TERMINAL_STATES
        active = job['state'] in {'submitting', 'submitted', 'running', 'fetching'}
        precise = bool(provider and getattr(provider, 'supports_cancel', False))
        stopped = job.get('control_intent') == 'stop' and job['state'] == 'pending'
        return {
            'pause': (job['state'] == 'pending' and not stopped) or (active and precise),
            'resume': job.get('control_intent') in {'pause', 'stop'} and job['state'] in {'pending', 'cancelled'} and job.get('result') is None,
            'interrupt': (job['state'] == 'pending' and not stopped) or (active and precise),
            'restart': terminal and not self._barrier(job) and bool(provider and provider.execution_kind in {'local', 'media'}),
        }

    def model_catalog(self):
        """Stable logical identities; installation state is returned by capabilities."""
        labels = {PE_MODEL: 'Qwen-Image-2.1 PE（本地）', QWEN_27B_MODEL: 'Qwen3.8-27B（本地）',
            QWEN_MODEL: 'Qwen3.5-9B（本地）',
            'gpt-6-luna': 'GPT-6 Luna（Comfy）',
        }
        models = []
        for model, provider_id in sorted(MODELS.items()):
            if model in {'qwen', 'deepseek', VIDEO_MODEL, REFERENCE_VIDEO_MODEL}:
                continue
            provider = self.providers.get(provider_id)
            text = provider_id.endswith('-text')
            family = 'optimization' if text else 'generation'
            kind = 'text' if text else 'image' if 'image' in provider_id else 'video'
            if provider_id in (PE_PROVIDER, QWEN_27B_PROVIDER):
                provider_name = 'local'
            elif provider_id == 'local-qwen-text':
                provider_name = 'qwen'
            elif provider_id == 'deepseek-text':
                provider_name = 'deepseek'
            elif text:
                provider_name = 'comfy'
            else:
                provider_name = 'local' if provider_id.startswith('local-') else 'comfy'
            models.append({'id': model, 'label': labels.get(model, model), 'family': family, 'kind': kind,
                           'provider': provider_name})
        return {'contractVersion': 1, 'models': models}

    def _owner(self, job):
        return self.provider(job['provider'])

    def _lock(self, request_id):
        return self._locks.setdefault(request_id, asyncio.Lock())

    def check_available(self, provider):
        self.resources.check_available(provider.resource)
        if provider.execution_kind == 'local':
            if self.admission is None:
                raise ProviderUnavailable('Shared local GPU admission is not assembled.')
            inspect = getattr(self.admission, 'check_available', None)
            if inspect is not None:
                inspect(provider.resource)
        elif provider.id not in self.enabled_remote_providers and getattr(provider, 'protocol_only', False) is not True:
            raise ProviderUnavailable('Live cloud execution is disabled for this migration.')

    @staticmethod
    def _barrier(job):
        return job['snapshot'].get('preparation') in _BARRIERS

    @staticmethod
    def _correlation_scope(source, *, required=False):
        """Only bounded identity/correlation values may enter a rejection record."""
        required_keys = {'documentId', 'tableId', 'nodeId', 'recordId', 'fieldId', 'inputDigest', 'model'}
        if not isinstance(source, dict) or not required_keys <= set(source):
            if required:
                raise InvalidInput('Sealing requires the complete original generation scope and input digest.')
            return False
        if set(source) - _SCOPE_KEYS:
            if required:
                raise InvalidInput('Sealing source contains unsupported fields.')
            return False
        clean_json(source)
        for key in _SCOPE_IDS & set(source):
            identity(source[key], 'generation source identity')
        for key in {'epoch', 'inputVersion', 'createdAt', 'groupIndex', 'groupCount'} & set(source):
            if not isinstance(source[key], int) or isinstance(source[key], bool) or not 0 <= source[key] <= 2**53 - 1:
                raise InvalidInput('Generation scope counter is invalid.')
        if not isinstance(source['inputDigest'], str) or not re.fullmatch(r'[a-f0-9]{64}', source['inputDigest']):
            raise InvalidInput('Generation input digest must be lowercase SHA-256.')
        if source['model'] not in MODELS or source.get('operation') not in {None, 'standalone-optimization'}:
            raise InvalidInput('Generation scope model or operation is invalid.')
        return True

    def _matching(self, request_id, provider_id, source, request_fingerprint=None):
        job = self.jobs.get(request_id)
        if job['provider'] != provider_id or job['source'] != source:
            raise Conflict('Original request belongs to different provider inputs or source scope.')
        stored = job['snapshot'].get('requestFingerprint')
        if stored is None and not self._barrier(job) and 'input' in job['snapshot']:
            stored = digest({'provider': provider_id, 'input': job['snapshot']['input'], 'source': job['source']})
        if request_fingerprint and stored and stored != request_fingerprint:
            raise Conflict('Original request has different immutable inputs.')
        return job

    def _reserve_barrier(self, request_id, provider_id, source, *, preparation, request_fingerprint=None, optimization_meta=None):
        if optimization_meta is None:
            self._correlation_scope(source, required=True)
        else:
            # Only the optimization facade may supply this already-validated,
            # prompt-free target/digest projection; no transport DTO is persisted.
            if source.get('operation') != 'prompt_optimization':
                raise InvalidInput('Invalid optimization barrier owner.')
            clean_json({'source': source, 'optimizationMeta': optimization_meta})
        snapshot = {'version': 1, 'request_id': request_id, 'preparation': preparation,
                    'clientInputDigest': source['inputDigest'], 'rejectionCode': 'generation_' + preparation}
        if self.barrier_namespace is not None:
            snapshot['barrierNamespace'] = self.barrier_namespace
        if request_fingerprint:
            snapshot['requestFingerprint'] = request_fingerprint
        if optimization_meta is not None:
            snapshot['optimizationMeta'] = optimization_meta
        try:
            job, created = self.jobs.create_or_get(request_id, provider=provider_id, execution_kind='local', snapshot=snapshot, source=source)
        except Conflict:
            job, created = self._matching(request_id, provider_id, source, request_fingerprint), False
        # An automatic preparation rejection cannot cancel a prepared winner.
        # Explicit sealing may cancel an unclaimed pending record by version CAS.
        if job['state'] == 'pending' and (created or self._barrier(job) or preparation == 'fenced'):
            try:
                job = self.jobs.request_cancel(request_id, expected_version=job['version'])['job']
            except (Conflict, InvalidTransition):
                job = self._matching(request_id, provider_id, source, request_fingerprint)
        if job['state'] in TERMINAL_STATES:
            self.resources.release(request_id)
        return job

    async def fence_unsubmitted(self, payload):
        if not isinstance(payload, dict) or set(payload) - {'contractVersion', 'requestId', 'source', 'inputDigest', 'model'}:
            raise InvalidInput('Unsupported generation sealing request.')
        request_id = identity(payload.get('requestId'), 'request ID')
        source = payload.get('source')
        self._correlation_scope(source, required=True)
        model = payload.get('model')
        if model != source['model'] or payload.get('inputDigest') != source['inputDigest']:
            raise Conflict('Sealing must match the immutable original input digest and model.')
        await complete_blocking(self._reserve_barrier, request_id, MODELS[model], source, preparation='fenced')
        return await complete_blocking(self.public, request_id)

    async def prepare_batch(self, items):
        if not isinstance(items, list) or not items or len(items) > 500:
            raise InvalidInput('Submit between 1 and 500 explicitly selected tasks.')
        planned, seen = [], set()
        for item in items:
            request_id = identity(item.get('requestId'), 'request ID')
            if request_id in seen:
                raise InvalidInput('Duplicate request identity in the selected batch.')
            seen.add(request_id)
            data = json.loads(clean_json(item.get('input')))
            source = json.loads(clean_json(item.get('source') or {k: data[k] for k in ('documentId', 'tableId', 'recordId', 'fieldId') if k in data}))
            if not isinstance(data, dict):
                raise InvalidInput('Task input must be a JSON object.')
            provider_id = MODELS.get(data.get('config', {}).get('model', data.get('model')))
            if provider_id is None:
                raise ProviderUnavailable('Model is not an allowed local provider; no cloud or legacy fallback.')
            if self._correlation_scope(source) and MODELS[source['model']] != provider_id:
                raise InvalidInput('Generation source model does not match the selected input provider.')
            request_fingerprint = digest({'provider': provider_id, 'input': data, 'source': source})
            try:
                existing = (await complete_blocking(self.jobs.get, request_id))
            except MissingRecord:
                existing = None
            if existing:
                if (existing['provider'] != provider_id or existing['source'] != source or
                        (self._barrier(existing) and existing['snapshot'].get('requestFingerprint', request_fingerprint) != request_fingerprint) or
                        (not self._barrier(existing) and existing['snapshot']['input'] != data)):
                    raise Conflict('Request identity already belongs to different frozen inputs or source.')
                planned.append((existing, None, None))
                continue
            try:
                provider = self.provider(provider_id)
                (await complete_blocking(self.check_available, provider))
                media_items = data.get('assets', [])
                if not isinstance(media_items, list):
                    raise InvalidInput('Task references must be a list.')
                if media_items and hasattr(provider, 'reference_limits'):
                    config = data['config']
                    limits = await complete_blocking(provider.reference_limits, config['model'], config.get('mode'))
                    # A stored reference may lack a kind until it is frozen. Build rechecks the resolved media.
                    maximum = limits['images']['max'] + limits['videos']['max']
                    maximum = min(maximum, limits.get('total', maximum))
                    if len(media_items) > maximum:
                        raise InvalidInput(f'{config["model"]} 的当前模式最多接收 {maximum} 项参考素材。')
                    for kind, label in [('image', '图片'), ('video', '视频')]:
                        count = sum(isinstance(item, dict) and item.get('kind') == kind for item in media_items)
                        if count > limits[kind + 's']['max']:
                            raise InvalidInput(f'{config["model"]} 的当前模式最多接收 {limits[kind + "s"]["max"]} 个{label}参考。')
                elif 'config' not in data and len(media_items) > 1:
                    raise InvalidInput('Text tasks accept at most one reference image.')
                media = [await complete_blocking(freeze_reference, self.assets, value) for value in media_items]
                if getattr(provider, 'reference', False) and any(asset['kind'] == 'video' for asset in media):
                    async with self.resources.lease('transcode'):
                        prepared = await complete_blocking(provider.build, data, media, request_id)
                else:
                    prepared = await complete_blocking(provider.build, data, media, request_id)
                snapshot = {'version': 1, 'preparation': 'ready', 'requestFingerprint': request_fingerprint, 'resource': provider.resource,
                            'request_id': request_id, 'input': data, 'media': media, 'prepared': prepared}
                clean_json(snapshot)
                await provider.preflight(snapshot)
            except (InvalidInput, ProviderUnavailable, SubmissionRejected):
                if self._correlation_scope(source):
                    prior = (await complete_blocking(self._reserve_barrier, request_id, provider_id, source, preparation='rejected', request_fingerprint=request_fingerprint))
                    if not self._barrier(prior):
                        planned.append((prior, None, None))
                        continue
                raise
            planned.append((None, snapshot, source))
        # A malformed selected row cannot submit any of its valid neighbours.
        results = []
        for old, snapshot, source in planned:
            if old:
                results.append(old)
            else:
                provider_id = MODELS.get(snapshot['input'].get('config', {}).get('model', snapshot['input'].get('model')))
                provider = self.provider(provider_id)
                try:
                    job, _ = (await complete_blocking(self.jobs.create_or_get, snapshot['request_id'], provider=provider_id, execution_kind=provider.execution_kind, snapshot=snapshot, source=source))
                except Conflict:
                    job = await complete_blocking(self._matching, snapshot['request_id'], provider_id, source, snapshot['requestFingerprint'])
                    if not self._barrier(job):
                        raise
                results.append(job)
        return results

    async def submit(self, items):
        jobs = await self.prepare_batch(items)
        previous = None
        for job, item in zip(jobs, items):
            cloud = (self.resources.shared_cloud and job['execution_kind'] == 'remote'
                     and job['snapshot'].get('resource') == 'cloud')
            if item.get('recovery'):
                self._schedule(job['request_id'], self.recover(job['request_id']))
            elif job['state'] == 'pending' and not self._barrier(job):
                if cloud:
                    self._schedule(job['request_id'], self.dispatch(job['request_id']))
                else:
                    self._schedule(job['request_id'], self._dispatch_after(job['request_id'], previous))
            if not cloud:
                previous = self._workers.get(job['request_id'], previous)
        return [await complete_blocking(self.public, job['request_id']) for job in jobs]

    async def _dispatch_after(self, request_id, previous):
        # Keep local work ordered even when cloud rows finish out of order.
        # Cancelling a queued row must not cancel its running predecessor.
        if previous is not None:
            await asyncio.gather(asyncio.shield(previous), return_exceptions=True)
        return await self.dispatch(request_id)

    def _schedule(self, request_id, coroutine):
        if request_id in self._workers and not self._workers[request_id].done():
            coroutine.close()
            return
        task = asyncio.create_task(coroutine)
        self._workers[request_id] = task
        def completed(worker):
            if self._workers.get(request_id) is worker:
                self._workers.pop(request_id, None)
            if not worker.cancelled():
                worker.exception()  # facts and error codes are already retained in the ledger
        task.add_done_callback(completed)
        return task

    async def wait_idle(self):
        while self._workers:
            current = list(self._workers.items())
            await asyncio.gather(*(task for _key, task in current), return_exceptions=True)
            # Already-done task callbacks may not run before an already-resolved
            # gather. Retire those handles here rather than starving callbacks.
            for key, task in current:
                if task.done() and self._workers.get(key) is task:
                    self._workers.pop(key, None)

    def _transition(self, job, state, *, result=None, error_code=None, task_id=None):
        return self.jobs.transition(job['request_id'], state, expected_version=job['version'], event_id='event:' + uuid.uuid4().hex,
                                    provider_task_id=task_id, result=result, error_code=error_code)

    @asynccontextmanager
    async def _lease(self, provider, request_id):
        async with self.resources.lease(provider.resource, request_id=request_id) as permit:
            try:
                if provider.execution_kind == 'local':
                    if self.admission is None:
                        raise ProviderUnavailable('Shared local GPU admission is not assembled.')
                    async with self.admission.lease(provider.resource):
                        yield
                else:
                    if provider.id not in self.enabled_remote_providers and getattr(provider, 'protocol_only', False) is not True:
                        raise ProviderUnavailable('Live cloud execution is disabled for this migration.')
                    yield
            finally:
                if provider.execution_kind != 'local' and provider.resource != 'cloud':
                    # Preserve non-cloud execution ownership until recovery settles it.
                    permit.retain()
                    await complete_blocking(self._settle_permit, permit, request_id)

    def _settle_permit(self, permit, request_id):
        job = self.jobs.get(request_id)
        if job['state'] in TERMINAL_STATES or job['attempt'] == 0:
            permit.release()

    async def _release_terminal_capacity(self, request_id):
        # Read and release in the same non-cancellable worker callback: another
        # caller cancellation cannot split this cleanup after the durable commit.
        def settle():
            job = self.jobs.get(request_id)
            if job['state'] == 'cancelled' and job['attempt'] == 0:
                self.resources.cancel_waiters(request_id)
            elif job['state'] in TERMINAL_STATES:
                self.resources.release(request_id)
        await complete_blocking(settle)

    def _dispatchable(self, job):
        return job['state'] == 'pending' and not (self._barrier(job) or job['cancel_requested'] or job.get('control_intent'))

    async def dispatch(self, request_id, *, before_submit=None):
        async with self._lock(request_id):
            job = (await complete_blocking(self.jobs.get, request_id))
            if not self._dispatchable(job):
                return job
            provider = self._owner(job)
            try:
                async with self._lease(provider, request_id):
                    job = (await complete_blocking(self.jobs.get, request_id))
                    if not self._dispatchable(job):
                        return job
                    if before_submit is not None and not before_submit():
                        return job
                    await provider.preflight(job['snapshot'])
                    for media in job['snapshot']['media']:
                        checked = (await complete_blocking(self.assets.validate_reference, media['reference_id']))
                        if not checked['usable'] or checked['content_sha256'] != media['sha256']:
                            raise SubmissionRejected('Frozen input is unavailable.')
                    job = await complete_blocking(self.jobs.get, request_id)
                    if not self._dispatchable(job) or before_submit is not None and not before_submit():
                        return job
                    job = (await complete_blocking(self.jobs.begin_submission, request_id, expected_version=job['version'],
                                                  owner_session=self.owner_session))
                    # The durable claim may have waited on SQLite in a worker.
                    # Recheck loop-owned permission after that await, before any
                    # external call. A claim alone is not provider execution.
                    attempt_id = job['attempt_id']
                    job = await complete_blocking(self.jobs.get, request_id)
                    if job['cancel_requested'] or job.get('control_intent') in {'pause', 'interrupt'}:
                        return await complete_blocking(self.jobs.cancel_before_create, request_id, attempt_id)
                    if before_submit is not None and not before_submit():
                        return await complete_blocking(self._transition, job, 'failed', error_code='stopped_before_provider_create')
                    try:
                        observation = await provider.create(request_id, job['snapshot'])
                    except (SubmissionRejected, ProviderUnavailable):
                        return (await complete_blocking(self._transition, (await complete_blocking(self.jobs.get, request_id)), 'failed', error_code='definitely_rejected'))
                    except BaseException as error:
                        return (await complete_blocking(self._transition, (await complete_blocking(self.jobs.get, request_id)), 'unknown', error_code='submission_unknown', task_id=getattr(error, 'task_id', None)))
                    job = await self._apply_observation(job, observation)
                    for _ in range(self.poll_limit):
                        if job['state'] in TERMINAL_STATES or job['state'] in {'unknown', 'needs_recovery'}:
                            return job
                        if not provider.supports_query:
                            return (await complete_blocking(self._transition, job, 'needs_recovery', error_code='query_unavailable'))
                        await asyncio.sleep(self.poll_interval)
                        job = await self._query((await complete_blocking(self.jobs.get, request_id)), provider)
                    return (await complete_blocking(self._transition, (await complete_blocking(self.jobs.get, request_id)), 'needs_recovery', error_code='tracking_limit'))
            except Exception:
                current = (await complete_blocking(self.jobs.get, request_id))
                if current['state'] == 'pending':
                    if not self._dispatchable(current):
                        return current
                    claimed = (await complete_blocking(self.jobs.begin_submission, request_id, expected_version=current['version'],
                                                      owner_session=self.owner_session))
                    return (await complete_blocking(self._transition, claimed, 'failed', error_code='preflight_unavailable'))
                if current['state'] == 'submitting':
                    return (await complete_blocking(self._transition, current, 'unknown', error_code='submission_observation_invalid'))
                # Release failure quarantines admission; do not regress a validated terminal fact.
                if current['state'] not in TERMINAL_STATES and current['state'] not in {'unknown', 'needs_recovery'}:
                    return (await complete_blocking(self._transition, current, 'needs_recovery', error_code='tracking_unavailable'))
                return current

    def _sync_recovered_video(self, job):
        if (self.on_video_recovered is None or job['state'] != 'succeeded'
                or job['provider'] not in {SeedanceProvider.id, MinimaxProvider.id}):
            return
        try:
            self.on_video_recovered(job)
        except Exception as exc:
            # Native history is optional. A closed host must never undo a paid result.
            logging.getLogger(__name__).warning('Recovered video history unavailable (%s)', type(exc).__name__)

    async def _observe(self, job, observation):
        if not isinstance(observation, Observation) or observation.state not in {'submitted', 'running', 'succeeded', 'failed', 'cancelled', 'unknown'}:
            raise InvalidInput('Provider returned an invalid observation.')
        if job['provider_task_id'] and observation.task_id != job['provider_task_id']:
            raise Conflict('Observation belongs to another native/provider execution.')
        if job['state'] in TERMINAL_STATES:
            return job
        provider = self._owner(job)
        if observation.state == 'unknown':
            error = observation.error_code or job['error_code'] or ('original_execution_unknown' if job['state'] in {'submitting', 'unknown', 'needs_recovery'} else 'original_execution_missing')
            if job['state'] == 'unknown':
                if error == job['error_code']:
                    return job
                return await complete_blocking(self._transition, job, 'unknown', error_code=error)
            if job['state'] in {'submitting', 'needs_recovery'}:
                return (await complete_blocking(self._transition, job, 'unknown', task_id=observation.task_id, error_code=error))
            return (await complete_blocking(self._transition, job, 'needs_recovery', error_code=error))
        deferred_cancel = not job['provider_task_id'] and job['state'] in {'submitting', 'unknown'}
        if job['state'] in {'submitting', 'unknown'}:
            job = await complete_blocking(self._remember_submission, job, observation.task_id)
        if job['state'] in TERMINAL_STATES:
            return job
        # A cancel intent can commit while create/ACK persistence is in flight,
        # before any provider task ID is available to the cancelling caller.
        # Once that same receipt is durable, deliver the deferred intent once.
        # A completed observation wins without attempting to cancel its result.
        if deferred_cancel and job['cancel_requested'] and observation.state in {'submitted', 'running'}:
            job = await self._cancel(job['request_id'])
            if job['state'] in TERMINAL_STATES:
                return job
        if observation.state == 'cancelled':
            native_stop = (job['execution_kind'] == 'local'
                           and (observation.metadata or {}).get('native_interrupted') is True)
            partner_stop = (job['execution_kind'] == 'remote'
                            and job['provider'] in {ComfyImageProvider.id, SeedanceProvider.id, MinimaxProvider.id}
                            and (observation.metadata or {}).get('partner_cancelled') is True)
            if not job['cancel_requested'] and not (native_stop or partner_stop):
                return (await complete_blocking(self._transition, job, 'failed', error_code='native_execution_stopped'))
            return await complete_blocking(self._confirm_cancelled, job['request_id'],
                provider_id=job['provider'], task_id=observation.task_id, native_stop=native_stop, partner_stop=partner_stop,
                confirmation='owned_native_execution_stopped' if job['execution_kind'] == 'local' else 'provider_cancelled')
        if observation.state == 'failed':
            return (await complete_blocking(self._transition, job, 'failed', error_code=observation.error_code or 'provider_failed'))
        if observation.state in {'submitted', 'running'}:
            progress = observation.progress if observation.progress is not None else (observation.metadata or {}).get('progress') if isinstance(observation.metadata, dict) else None
            if getattr(provider, 'supports_progress', False) and isinstance(progress, (int, float)) and not isinstance(progress, bool):
                previous = self._progress.get(job['request_id'])
                if 0 <= progress <= 100 and not (previous and previous['attempt'] == job['attempt'] and progress < previous['value']):
                    self._progress[job['request_id']] = {'value': float(progress), 'stage': str(observation.stage or (observation.metadata or {}).get('stage') or 'generating'),
                                                         'attempt': job['attempt'], 'updatedAt': datetime.now(timezone.utc).isoformat()}
            if job['state'] == 'needs_recovery' and observation.state == 'submitted':
                return await complete_blocking(self._transition, job, 'submitted', task_id=observation.task_id)
            if job['state'] in {'submitted', 'needs_recovery'} and observation.state == 'running':
                return (await complete_blocking(self._transition, job, 'running'))
            return job
        if job['state'] != 'fetching':
            job = (await complete_blocking(self._transition, job, 'fetching'))
        data = job['snapshot']['input']
        table_rewrite = data.get('entry') == 'table' and 'rewrite' in data['optimization']
        def finish():
            if observation.text is not None:
                if table_rewrite:
                    text, review = checked_table_result(observation.text, data['optimization'])
                else:
                    text, review = checked_result(observation.text, data)
                receipt = {'kind': 'text', 'text': text, 'metadata': {**(observation.metadata or {}), **review}}
            else:
                refs = []
                for file in observation.files:
                    if file.get('root') != 'output':
                        raise InvalidInput('Generated media must be inside the configured output root.')
                    # Native Windows receipts can use backslashes or a different
                    # directory case. Match the catalog's rooted canonical path,
                    # which also performs the existing traversal/containment checks.
                    _file, relative = self.assets.resolve_reference('output', file['path'])
                    verified = {'expected_sha256': file['sha256']} if 'sha256' in file else {}
                    asset = self.assets.register_file('output', relative, kind=file['kind'], **verified,
                                                      provenance={'request_id': job['request_id'], 'provider_task_id': observation.task_id})
                    refs.append(next(r['reference_id'] for r in asset['references'] if r['root_key'] == 'output' and r['relative_path'] == relative))
                receipt = self.assets.result_receipt(refs)
            current = self.jobs.get(job['request_id'])
            if current['state'] in TERMINAL_STATES:
                return current
            committed = self._transition(current, 'succeeded', result=receipt)
            self._sync_recovered_video(committed)
            return committed
        try:
            return await complete_blocking(finish)
        except RewriteResultError as error:
            code = error.code if table_rewrite or job['provider'] == 'comfy-gpt-text' else 'result_unverified'
            return await complete_blocking(self._transition, await complete_blocking(self.jobs.get, job['request_id']), 'failed', error_code=code)
        except InvalidInput:
            state = 'failed' if table_rewrite or data.get('rewrite') is not None else 'needs_recovery'
            return (await complete_blocking(self._transition, (await complete_blocking(self.jobs.get, job['request_id'])), state, error_code='result_unverified'))
        except Exception:
            return (await complete_blocking(self._transition, (await complete_blocking(self.jobs.get, job['request_id'])), 'needs_recovery', error_code='result_unverified'))

    def _remember_submission(self, original, task_id):
        """Persist the received ACK across cancel-intent CAS updates, no create."""
        event_id = 'submitted:' + uuid.uuid4().hex
        for _ in range(8):
            current = self.jobs.get(original['request_id'])
            if (current['provider'] != original['provider'] or current['fingerprint'] != original['fingerprint'] or
                    current['attempt'] != original['attempt'] or current['provider_task_id'] not in {None, task_id}):
                raise Conflict('Submission receipt belongs to a different original execution.')
            if current['state'] in TERMINAL_STATES or current['state'] not in {'submitting', 'unknown'}:
                return current
            try:
                return self.jobs.mark_submitted(current['request_id'], task_id,
                    expected_version=current['version'], event_id=event_id)
            except Conflict:
                continue
        raise Conflict('Original submission receipt is contended; reconcile the same request identity.')

    async def _apply_observation(self, original, observation):
        # A cancel or pause changes the row version while a provider result is
        # in flight. Retry the existing observation, never the external request.
        for _ in range(4):
            job = await complete_blocking(self.jobs.get, original['request_id'])
            if job['attempt'] != original['attempt'] or job['state'] in TERMINAL_STATES:
                return job
            try:
                return await self._observe(job, observation)
            except Conflict:
                current = await complete_blocking(self.jobs.get, job['request_id'])
                if current['version'] == job['version']:
                    raise
        return await complete_blocking(self.jobs.get, original['request_id'])

    async def _query(self, job, provider, *, report_failure=False):
        try:
            observation = await provider.query(job['provider_task_id'], job['snapshot'])
            return await self._apply_observation(job, observation)
        except Exception:
            current = (await complete_blocking(self.jobs.get, job['request_id']))
            if report_failure and current['state'] not in TERMINAL_STATES:
                raise ProviderUnavailable('暂时无法查询原任务，请稍后核对；原任务状态和已有结果已保留，未重新提交生成。') from None
            if current['state'] in {'submitted', 'running', 'fetching'}:
                return (await complete_blocking(self._transition, current, 'needs_recovery', error_code='query_unavailable'))
            return current

    def _resume_tracking(self, request_id, lease):
        tracker = self._schedule(request_id, self._track_original(request_id))
        if lease is not None:
            if tracker is None:
                lease.release()
            else:
                # A task cancelled before its coroutine enters still releases the lease.
                tracker.add_done_callback(lambda _: lease.release())

    def _tracked_elsewhere(self, request_id):
        worker = self._workers.get(request_id)
        return worker is not None and worker is not asyncio.current_task() and not worker.done()

    async def recover(self, request_id):
        lease = None
        try:
            if self._tracked_elsewhere(request_id):
                return await complete_blocking(self.jobs.get, request_id)
            async with self._lock(request_id):
                job = await complete_blocking(self.jobs.get, request_id)
                if self._tracked_elsewhere(request_id) or job['state'] in TERMINAL_STATES or job['state'] == 'pending':
                    return job
                if self.owner_session and job['state'] in {'submitting', 'submitted', 'running', 'fetching'}:
                    owner = await complete_blocking(self.jobs.current_attempt_owner_session, request_id)
                    if owner and owner != self.owner_session:
                        return job  # Another host's queue is not evidence about this task.
                if job['provider'] in {SeedanceProvider.id, MinimaxProvider.id}:
                    lease = recovery_lock(self.jobs, request_id)
                    acquired = await complete_blocking(lease.acquire)
                    job = await complete_blocking(self.jobs.get, request_id)
                    if not acquired or job['state'] in TERMINAL_STATES:
                        return job  # A competing host must not launch another tracker.
                job = await self._recover(job)
                if job['state'] in {'submitted', 'running'} and job['provider_task_id']:
                    task = self._workers.get(request_id)
                    if task is asyncio.current_task():
                        task.add_done_callback(lambda _, held=lease: self._resume_tracking(request_id, held))
                    else:
                        self._resume_tracking(request_id, lease)
                    lease = None  # The tracker now owns release, including on cancellation.
                return job
        finally:
            if lease is not None:
                lease.release()
            await self._release_terminal_capacity(request_id)

    async def _track_original(self, request_id):
        # Only inspect the previously confirmed execution. Never acquire a
        # submission claim or create a replacement when tracking is interrupted.
        async with self._lock(request_id):
            for _ in range(self.poll_limit):
                await asyncio.sleep(self.poll_interval)
                job = await complete_blocking(self.jobs.get, request_id)
                if job['state'] not in {'submitted', 'running'} or not job['provider_task_id']:
                    return
                result = await self._query(job, self._owner(job))
                if result['state'] in TERMINAL_STATES:
                    await self._release_terminal_capacity(request_id)
                    return
                if result['state'] not in {'submitted', 'running'}:
                    return
            job = await complete_blocking(self.jobs.get, request_id)
            if job['state'] in {'submitted', 'running'}:
                await complete_blocking(self._transition, job, 'needs_recovery', error_code='tracking_limit')

    def _recovery_availability(self, job):
        provider = self.providers.get(job['provider'])
        queryable = bool(provider and (job['provider_task_id'] and getattr(provider, 'supports_query', False) or job['state'] == 'unknown' and getattr(provider, 'supports_lookup', False)))
        limited = job['state'] in {'unknown', 'needs_recovery', 'fetching'} and job['recovery_count'] >= 3
        if job['state'] in TERMINAL_STATES or job['state'] == 'pending' or (not queryable and job['state'] in {'submitting', 'running', 'submitted'}):
            return {'available': False, 'reason': '', 'message': '', 'attempts': job['recovery_count'], 'limit': 3}
        reason = 'recovery_limit_reached' if limited else 'original_query_unavailable' if not queryable else ''
        messages = {'recovery_limit_reached': '原任务核对次数已用尽，远端结果仍待确认；仍可查看旧任务与已有结果。未重新提交生成。',
                    'original_query_unavailable': '当前无法查询原任务，请查看原任务记录及已有结果。未重新提交生成。'}
        return {'available': not reason, 'reason': reason, 'message': messages.get(reason, ''), 'attempts': job['recovery_count'], 'limit': 3}

    def _claim_original_video(self, original):
        # A cancel intent may have advanced the revision while the status GET
        # was in flight. Only the same unclaimed attempt may publish this video.
        keys = ('fingerprint', 'provider', 'provider_task_id', 'state', 'attempt', 'recovery_count')
        for _ in range(4):
            current = self.jobs.get(original['request_id'])
            if any(current[key] != original[key] for key in keys):
                raise Conflict('Original video no longer belongs to this recovery attempt.')
            try:
                return self.jobs.claim_recovery(current['request_id'], expected_version=current['version'])
            except Conflict:
                continue
        raise Conflict('Original video recovery is contended.')

    async def _recover_video(self, job, provider, action):
        claimed = None

        async def claim():
            nonlocal claimed
            if claimed is None:
                claimed = await complete_blocking(self._claim_original_video, job)

        try:
            if hasattr(provider, 'check_original'):
                original = await provider.check_original(job['snapshot'], before_download=claim)
            elif action == 'lookup_original_request':
                original = await provider.lookup(job['request_id'], job['snapshot'])
            else:
                original = await provider.query(job['provider_task_id'], job['snapshot'])
        except (RecoveryLoginRequired, Conflict):
            raise
        except Exception:
            original = None
        # A login rejection never consumes an attempt. For completed cloud
        # results the provider calls claim before fetching any media bytes.
        await claim()
        if original is None:
            raise ProviderUnavailable('暂时无法查询原视频，已保留原任务，未重新提交生成。')
        return await self._apply_observation(claimed, original)

    async def _recover(self, job):
        request_id = job['request_id']
        availability = self._recovery_availability(job)
        if not availability['available']:
            if availability['reason'] == 'recovery_limit_reached':
                raise InvalidTransition(availability['message'])
            return job  # Read-only response carries the explicit unqueryable reason.
        provider = self._owner(job)
        action = (await complete_blocking(self.jobs.recovery_action, request_id, supports_query=provider.supports_query, supports_idempotency_lookup=provider.supports_lookup))['action']
        if action == 'manual_reconciliation':
            return job
        if job['state'] in {'unknown', 'needs_recovery', 'fetching'}:
            if job['provider'] in {SeedanceProvider.id, MinimaxProvider.id}:
                return await self._recover_video(job, provider, action)
            job = (await complete_blocking(self.jobs.claim_recovery, request_id, expected_version=job['version']))
        if action == 'lookup_original_request':
            try:
                observation = await provider.lookup(request_id, job['snapshot'])
            except Exception:
                raise ProviderUnavailable('暂时无法查询原任务，请稍后核对；原任务状态和已有结果已保留，未重新提交生成。') from None
            return await self._observe(job, observation) if observation is not None else job
        return await self._query(job, provider, report_failure=True)

    async def retry_local(self, request_id, new_request_id):
        """Explicit new execution after a confirmed stop; never recovery replay."""
        original = (await complete_blocking(self.jobs.get, request_id))
        if self._barrier(original):
            raise InvalidTransition('A sealed preparation has no executable input; explicitly submit fresh validated inputs under a new identity.')
        if original['execution_kind'] != 'local' or original['state'] not in {'failed', 'cancelled'}:
            raise InvalidTransition('Only a confirmed failed/stopped local task can explicitly run again.')
        identity(new_request_id, 'new request ID')
        if new_request_id == request_id:
            raise Conflict('An explicit local rerun requires a new request identity.')
        data = json.loads(clean_json(original['snapshot']['input']))
        data['assets'] = [{'reference_id': item['reference_id']} for item in original['snapshot']['media']]
        resolved = original['snapshot']['prepared'].get('settings')
        if resolved is not None:
            data['config']['settings'] = dict(resolved)
        item = {'requestId': new_request_id, 'input': data,
                'source': {**original['source'], 'previous_request_id': request_id}}
        return (await self.submit([item]))[0]

    async def pause(self, request_id):
        job = (await complete_blocking(self.jobs.get, request_id))
        if job['state'] in TERMINAL_STATES:
            raise InvalidTransition('A terminal task cannot be paused.')
        if job['state'] == 'pending':
            return (await complete_blocking(self.jobs.record_control, request_id, 'pause', expected_version=job['version']))
        if not self._controls(job)['pause']:
            raise InvalidTransition('This provider cannot stop the submitted execution; continue tracking the original task.')
        await complete_blocking(self.jobs.record_control, request_id, 'pause', expected_version=job['version'])
        return await self.cancel(request_id)

    async def interrupt(self, request_id):
        job = (await complete_blocking(self.jobs.get, request_id))
        if job['state'] in TERMINAL_STATES:
            return job  # A completed item must not abort stopping the remaining sequence.
        if not self._controls(job)['interrupt']:
            raise InvalidTransition('This provider cannot interrupt the submitted execution; continue tracking the original task.')
        controlled = (await complete_blocking(self.jobs.record_control, request_id, 'interrupt', expected_version=job['version']))
        if controlled['state'] == 'cancelled':
            await self._release_terminal_capacity(request_id)
            return controlled
        return await self.cancel(request_id)

    async def continue_task(self, request_id):
        job = (await complete_blocking(self.jobs.get, request_id))
        resumed = (await complete_blocking(self.jobs.resume_paused, request_id, expected_version=job['version']))
        previous = self._workers.get(request_id)
        if previous is not None and not previous.done():
            # An earlier paused worker can still be returning. Recheck the
            # ledger after it exits so resuming in that window is not lost.
            previous.add_done_callback(lambda _: self._schedule(request_id, self.dispatch(request_id)))
        else:
            self._schedule(request_id, self.dispatch(request_id))
        return resumed

    async def restart(self, request_id, new_request_id):
        original = (await complete_blocking(self.jobs.get, request_id))
        if original['state'] not in TERMINAL_STATES:
            raise InvalidTransition('Only a terminal task can restart with a new identity.')
        if self._barrier(original):
            raise InvalidTransition('A sealed preparation has no executable input.')
        if not self._controls(original)['restart']:
            raise InvalidTransition('This provider has no safe restart path; use the ordinary generation entry with fresh preflight.')
        identity(new_request_id, 'new request ID')
        if new_request_id == request_id:
            raise Conflict('Restart requires a new request identity.')
        data = json.loads(clean_json(original['snapshot']['input']))
        data['assets'] = [{'reference_id': item['reference_id']} for item in original['snapshot']['media']]
        resolved = original['snapshot']['prepared'].get('settings')
        if resolved is not None:
            data['config']['settings'] = dict(resolved)
        return (await self.submit([{'requestId': new_request_id, 'input': data,
                                    'source': {**original['source'], 'previous_request_id': request_id}}]))[0]

    async def cancel(self, request_id):
        try:
            return await self._cancel(request_id)
        finally:
            await self._release_terminal_capacity(request_id)

    async def _cancel(self, request_id):
        # Separate from the long-lived dispatch lock. An ACK's deferred intent
        # and an explicit cancel may meet; a confirmed first cancellation wins.
        lock = self._cancel_locks.setdefault(request_id, asyncio.Lock())
        async with lock:
            return await self._cancel_owned(request_id)

    async def _cancel_owned(self, request_id):
        # Does not wait for the long-running worker's lock: cancellation is intent.
        for attempt in range(3):
            job = (await complete_blocking(self.jobs.get, request_id))
            if job['state'] in TERMINAL_STATES:
                return job
            if self._barrier(job):
                return (await complete_blocking(self.jobs.request_cancel, request_id, expected_version=job['version']))['job']
            provider = self._owner(job)
            if job['cancel_requested']:
                outcome = {'job': job}
                break  # Repeated intent does not churn the ACK's optimistic version.
            try:
                outcome = (await complete_blocking(self.jobs.request_cancel, request_id, expected_version=job['version'], supports_remote_cancel=provider.supports_cancel))
                break
            except Conflict:
                if attempt == 2:
                    raise
        job = outcome['job']
        if job['state'] in TERMINAL_STATES or not job['provider_task_id'] or not provider.supports_cancel:
            return job
        confirmed = await provider.cancel(job['provider_task_id'], job['snapshot'])
        if confirmed is True:
            return await complete_blocking(self._confirm_cancelled, request_id, provider_id=job['provider'],
                task_id=job['provider_task_id'], confirmation='owned_native_execution_stopped' if job['execution_kind'] == 'local' else 'provider_cancelled')
        return (await complete_blocking(self.jobs.get, request_id))

    def _confirm_cancelled(self, request_id, *, provider_id, task_id, confirmation, native_stop=False, partner_stop=False):
        """CAS against fresh facts without repeating the external cancellation.

        The normal observer can advance the same job while cancellation is in
        flight. Only its original provider/task may use this confirmation; an
        already-committed terminal result wins and must never be regressed.
        """
        def current_identity():
            current = self.jobs.get(request_id)
            if current['provider'] != provider_id or current['provider_task_id'] != task_id:
                raise Conflict('Cancellation confirmation belongs to a different provider task.')
            return current
        for _ in range(8):
            current = current_identity()
            if current['state'] in TERMINAL_STATES:
                return current
            try:
                if not current['cancel_requested']:
                    # Native queue controls bypass Studio's HTTP endpoint. Mirror
                    # the owned history event without interrupting a second time.
                    if not ((native_stop and current['execution_kind'] == 'local') or
                            (partner_stop and current['execution_kind'] == 'remote')):
                        raise InvalidTransition('The original task has no cancellation intent.')
                    if current.get('control_intent') is None:
                        current = self.jobs.record_control(request_id, 'interrupt',
                            expected_version=current['version'], scope='native-queue')
                    current = self.jobs.request_cancel(request_id, expected_version=current['version'])['job']
                return self.jobs.confirm_cancelled(request_id, expected_version=current['version'],
                    provider_task_id=task_id, confirmation=confirmation)
            except Conflict:
                continue
        # Do not turn unbounded contention into a false cancellation or release.
        # Return the durable original fact; its observer/recovery can reconcile it.
        return current_identity()

    def completed_result(self, request_id):
        job = self.jobs.get(request_id)
        if job['state'] != 'succeeded':
            raise InvalidTransition('The original task has no verified completed result.')
        if job['result']['kind'] == 'assets':
            # Decode was required before committing success. Identical file bytes
            # prove that decode remains applicable, without decoding every poll.
            self.assets.validate_result_receipt(job['result'])
        return job['result']

    def _verify_display_receipt(self, request_id, receipt):
        """Cache display-only verification. Explicit result reads always rehash."""
        def stamp():
            values = []
            for item in receipt['items']:
                asset = self.assets.get(item['asset_id'])
                ref = next(r for r in asset['references'] if r['reference_id'] == item['reference_id'])
                path, _ = self.assets.resolve_reference(ref['root_key'], ref['relative_path'])
                stat = path.stat()
                values.append((item['sha256'], str(path), stat.st_dev, stat.st_ino, stat.st_size,
                               stat.st_mtime_ns, stat.st_ctime_ns))
            return tuple(values)
        before = stamp()
        with self._display_lock:
            cached = self._display_receipts.get(request_id)
            if cached and cached[0] == before and time.monotonic() < cached[1]:
                self._display_receipts.move_to_end(request_id)
                return
        self.assets.validate_result_receipt(receipt)
        if before != stamp():
            raise Conflict('Result changed during display verification.')
        with self._display_lock:
            self._display_receipts[request_id] = (before, time.monotonic() + 60)
            self._display_receipts.move_to_end(request_id)
            if len(self._display_receipts) > 512:
                self._display_receipts.popitem(last=False)

    def public(self, request_id):
        job = self.jobs.get(request_id)
        phases = {'pending': 'waiting', 'submitting': 'running', 'submitted': 'running', 'running': 'running', 'fetching': 'running', 'succeeded': 'complete', 'cancelled': 'paused', 'unknown': 'needs_recovery'}
        control_intent = job.get('control_intent')
        result = {'requestId': request_id, 'phase': phases.get(job['state'], job['state']), 'state': job['state'], 'version': job['version'], 'taskId': job['provider_task_id'], 'error': REWRITE_ERRORS.get(job['error_code'], job['error_code'] or ''), 'controlIntent': control_intent,
                  'updatedAt': int(datetime.fromisoformat(job['updated_at']).timestamp() * 1000), 'inputFingerprint': job['fingerprint'], 'source': job['source'],
                  'controls': self._controls(job)}
        result['recovery'] = self._recovery_availability(job)
        if job['state'] not in TERMINAL_STATES and job['provider'] in {SeedanceProvider.id, MinimaxProvider.id}:
            result['recovery']['comfyVideo'] = True
        if control_intent == 'pause' and job['state'] == 'pending':
            result['phase'] = 'paused'
        if control_intent == 'stop' and job['state'] == 'pending':
            result['phase'] = 'stopped'
        if control_intent == 'interrupt' and job['state'] == 'cancelled':
            result['phase'] = 'interrupted'
        legacy_unattributed = (
            self.owner_session is not None
            and job['state'] in {'submitting', 'submitted', 'running', 'fetching'}
            and self.jobs.current_attempt_owner_session(request_id) is None
        )
        if legacy_unattributed:
            result.update(phase='needs_recovery', legacyUnattributed=True,
                          controls={'pause': False, 'resume': False, 'interrupt': False, 'restart': False})
        progress = self._progress.get(request_id)
        if progress and progress['attempt'] == job['attempt'] and job['state'] not in TERMINAL_STATES:
            result['progress'] = progress['value']
            result['stage'] = progress['stage']
            result['progressUpdatedAt'] = progress['updatedAt']
        elif job['state'] in TERMINAL_STATES:
            self._progress.pop(request_id, None)
        result['replacementAllowed'] = job['state'] == 'cancelled' and job['cancel_requested'] and job['attempt'] == 0
        if self._barrier(job):
            result.update(preparation=job['snapshot']['preparation'], error=job['snapshot']['rejectionCode'],
                          phase='needs_input' if result['replacementAllowed'] else 'needs_recovery')
        # Partner cancellation can be refused. Continue showing the actual running
        # state until the server confirms a stop or returns the original output.
        if (job['cancel_requested'] and job['state'] in {'submitting', 'submitted', 'running', 'fetching'}
                and job['provider'] not in {ComfyImageProvider.id, SeedanceProvider.id, MinimaxProvider.id}
                and not legacy_unattributed and not self._barrier(job)):
            result['phase'] = 'interrupting' if control_intent == 'interrupt' else 'pausing'
        if job['state'] == 'succeeded':
            try:
                receipt = job['result']
                if receipt['kind'] == 'assets':
                    self._verify_display_receipt(request_id, receipt)
                    # Another host may have completed recovery against the shared ledger.
                    self._sync_recovered_video(job)
                result['receipt'] = receipt
                if receipt['kind'] == 'text':
                    result['result'] = receipt['text']
                else:
                    from urllib.parse import urlencode
                    item = receipt['items'][0]
                    asset = self.assets.get(item['asset_id'])
                    ref = next(r for r in asset['references'] if r['reference_id'] == item['reference_id'])
                    from pathlib import PurePosixPath
                    path = PurePosixPath(ref['relative_path'])
                    result['result'] = {'url': '/view?' + urlencode({'filename': path.name, 'subfolder': str(path.parent) if str(path.parent) != '.' else '', 'type': ref['root_key']}), 'kind': asset['kind'], 'name': path.name, **item}
            except Exception:
                result.update(phase='needs_recovery', error='result_missing_or_changed')
        return result
