"""Local native provider. It builds a prompt; the injected host owns execution."""
import hashlib
import threading
import asyncio
from pathlib import Path
import uuid

from ..contracts.errors import InvalidInput
from .contracts import Observation, ProviderUnavailable, SubmissionRejected, SubmissionUncertain
from .parameters import H3_REFERENCE_IMAGES, H3_REFERENCE_VIDEOS, QWEN_IMAGE_REFERENCES
from .parameters import BASE_IMAGE_MODEL, BASE_REFERENCE_VIDEO_MODEL, BASE_VIDEO_MODEL, IMAGE_MODEL, VIDEO_MODEL, REFERENCE_VIDEO_MODEL, IMAGE_FILES, VIDEO_FILES, compile_segments, settings_for, image_graph, video_graph


_VERIFIED_LOCK = threading.Lock()
_VERIFIED_OK = set()
_VERIFY_INFLIGHT = {}


def _verify_shared(path, stamp, expected_sha256, name):
    """Hash each pinned file once per identity, across providers and threads.

    Only completed successes are shared. A failure is never cached as success, and
    any size/mtime/sha256 change yields a new stamp that must be re-verified.
    """
    while True:
        owner = False
        with _VERIFIED_LOCK:
            if stamp in _VERIFIED_OK:
                return
            event = _VERIFY_INFLIGHT.get(stamp)
            if event is None:
                event = threading.Event()
                _VERIFY_INFLIGHT[stamp] = event
                owner = True
        if not owner:
            event.wait()
            with _VERIFIED_LOCK:
                if stamp in _VERIFIED_OK:
                    return
            raise ProviderUnavailable('Local model verification failed earlier in this process: ' + name)
        try:
            digest = hashlib.sha256()
            with path.open('rb') as stream:
                for block in iter(lambda: stream.read(1024 * 1024), b''):
                    digest.update(block)
            after = path.stat()
            if digest.hexdigest() != expected_sha256 or (stamp[1], stamp[2]) != (after.st_size, after.st_mtime_ns):
                raise ProviderUnavailable('Local model hash differs from the fixed stack: ' + name)
            with _VERIFIED_LOCK:
                _VERIFIED_OK.add(stamp)
            return
        finally:
            with _VERIFIED_LOCK:
                _VERIFY_INFLIGHT.pop(stamp, None)
            event.set()


class ModelInventory:
    """An explicit fixed model stack; never discover an alternative or download it."""
    def __init__(self, bindings, node_types, resolve_model=None):
        self.bindings = dict(bindings)
        self.node_types = node_types
        self.resolve_model = resolve_model
        self._verified = {}

    def descriptions(self, keys):
        missing = sorted(set(keys) - self.bindings.keys())
        if missing:
            raise ProviderUnavailable('Missing fixed model bindings: ' + ', '.join(missing))
        if any(not isinstance(self.bindings[key], dict) or not all(self.bindings[key].get(k) for k in ('name', 'sha256', 'path')) for key in keys):
            raise ProviderUnavailable('Fixed model bindings require a name, path and content hash.')
        return {key: {k: self.bindings[key][k] for k in ('name', 'sha256')} for key in keys}

    def verify(self, models, graph):
        self._check(models, graph, preview=False)

    def check_available(self, models, graph):
        if any("bytes" in binding for binding in self.bindings.values()):
            self._check(models, graph, preview=True)
        else:
            self.verify(models, graph)

    def _check(self, models, graph, *, preview):
        missing = sorted({n['class_type'] for n in graph.values()} - set(self.node_types()))
        if missing:
            raise ProviderUnavailable('Missing native nodes: ' + ', '.join(missing))
        for key, expected in models.items():
            binding = self.bindings.get(key)
            if not binding or expected != {k: binding.get(k) for k in ('name', 'sha256')}:
                raise ProviderUnavailable('Pinned model binding changed: ' + key)
            path = Path(binding['path'])
            if not path.is_file():
                raise ProviderUnavailable('Missing local model: ' + expected['name'])
            if self.resolve_model is not None:
                category = {'mmproj': 'text_encoders', 'video_vae': 'vae', 'audio_vae': 'vae'}.get(key, key)
                resolved = self.resolve_model(category, expected['name'])
                if not resolved or Path(resolved).resolve() != path.resolve():
                    raise ProviderUnavailable('Native model resolution differs from the pinned file: ' + key)
            stat = path.stat()
            if "bytes" in binding and binding["bytes"] != stat.st_size:
                raise ProviderUnavailable('Local model size differs from the fixed stack: ' + expected['name'])
            if preview:
                continue
            stamp = (str(path.resolve()), stat.st_size, stat.st_mtime_ns, expected['sha256'])
            if self._verified.get(key) == stamp:
                continue
            _verify_shared(path, stamp, expected['sha256'], expected['name'])
            self._verified[key] = stamp


class NativeProvider:
    execution_kind = 'local'
    supports_query = supports_lookup = supports_cancel = True
    supports_progress = True
    resource = 'native'

    def __init__(self, kind, *, inventory, queue, media_input, reference=False, prepare_video=None, inspect_video=None, image_dimensions=None, image_profile="turbo", video_profile="turbo"):
        if kind not in ('image', 'video'):
            raise InvalidInput('Unknown native output kind.')
        self.kind, self.inventory, self.queue, self.media_input = kind, inventory, queue, media_input
        if image_profile not in ("turbo", "base"):
            raise InvalidInput("Unknown image profile.")
        self.image_profile = image_profile
        if video_profile not in ("turbo", "base"):
            raise InvalidInput("Unknown video profile.")
        self.video_profile = video_profile
        self.image_dimensions = image_dimensions
        self.id = 'local-qwen-image' if kind == 'image' else 'local-h3'
        self.model = IMAGE_MODEL if kind == 'image' else VIDEO_MODEL
        if kind == 'image' and image_profile == 'base':
            self.id, self.model = 'local-qwen-image-base', BASE_IMAGE_MODEL
        self.prepare_video, self.inspect_video = prepare_video, inspect_video
        self.reference = reference
        if reference:
            if kind != 'video':
                raise InvalidInput('Reference conditioning requires video output.')
            self.id, self.model = 'local-h3-reference', REFERENCE_VIDEO_MODEL

        if kind == 'video' and video_profile == 'base':
            self.id, self.model = ('local-h3-reference-base', BASE_REFERENCE_VIDEO_MODEL) if reference else ('local-h3-base', BASE_VIDEO_MODEL)

    def reference_modes(self):
        if self.reference:
            return {'image2video': [1, H3_REFERENCE_IMAGES], 'mixed2video': [1, H3_REFERENCE_IMAGES + H3_REFERENCE_VIDEOS]}
        if self.kind == 'video':
            return {'text2video': [0, 0], 'singleImage2video': [1, 1],
                    'lastImage2video': [1, 1], 'frames2video': [2, 2]}
        modes = {'text2image': [0, 0]}
        if {'LoadImage', 'ImageScale'}.issubset(self.inventory.node_types()):
            modes['image2image'] = [1, QWEN_IMAGE_REFERENCES]
        return modes

    def reference_limits(self, model, mode):
        counts = self.reference_modes().get(mode)
        if counts is None or model != self.model:
            raise InvalidInput('本地模型不支持当前参考模式。')
        if self.reference and mode == 'mixed2video':
            return {'images': {'min': 0, 'max': H3_REFERENCE_IMAGES},
                    'videos': {'min': 0, 'max': H3_REFERENCE_VIDEOS},
                    'total': H3_REFERENCE_IMAGES + H3_REFERENCE_VIDEOS}
        return {'images': {'min': counts[0], 'max': counts[1]}, 'videos': {'min': 0, 'max': 0}}

    async def capabilities(self, model):
        if model != self.model:
            raise ProviderUnavailable('Provider does not own the selected model.')
        kind = self.kind
        settings = {'width': 1024, 'height': 1024} if kind == 'image' else {'width': 512, 'height': 288, 'duration': 2, 'turbo': False}
        data = {'config': {'model': model, 'kind': kind, 'mode': 'text2image' if kind == 'image' else 'text2video', 'settings': settings}, 'segments': [{'type': 'text', 'text': 'Capability validation only; no execution.'}]}
        # Validate loaders and the reference node without staging synthetic media.
        prepared = await asyncio.to_thread(self._prepare, data, [], 'capability-probe')
        await asyncio.to_thread(self.inventory.check_available, prepared['models'], prepared['graph'])
        await self.queue.validate(prepared['native_task_id'], prepared['graph'])
        props = {'width': {'type': 'integer', 'displayName': '宽度', 'default': settings['width'], 'min': 256 if kind == 'image' else 32, 'max': 2048 if kind == 'image' else 16384, 'step': 32},
                 'height': {'type': 'integer', 'displayName': '高度', 'default': settings['height'], 'min': 256 if kind == 'image' else 32, 'max': 2048 if kind == 'image' else 16384, 'step': 32},
                 'seed': {'type': 'integer', 'displayName': '种子（-1 为随机）', 'default': -1, 'min': -1, 'max': 9007199254740991},
                 'modeType': {'items': self.reference_modes()}}
        if kind == 'video':
            turbo = not self.reference and 'loras' in self.inventory.bindings
            if turbo:
                await asyncio.to_thread(self.inventory.check_available, self.inventory.descriptions(['loras']), {'turbo': {'class_type': 'LoraLoaderModelOnly'}})
            props.update(duration={'type': 'number', 'displayName': '时长（秒）', 'default': 2, 'min': .2, 'max': 15}, turbo={'type': 'boolean', 'displayName': '启用 8 步加速', 'default': turbo})
            if self.reference:
                del props['turbo']
        schema_config = {'strictModes': True, 'settings': ['width', 'height'] + (['duration'] + ([] if self.reference else ['turbo']) if kind == 'video' else []), 'advancedSettings': ['seed']}
        if kind == 'image':
            from .image_dimensions import IMAGE_RATIOS, image_size_schema
            props['ratio'] = {'type': 'string', 'displayName': '比例', 'enum': ['auto', *IMAGE_RATIOS]}
            schema_config['settings'].insert(0, 'ratio')
            schema_config['imageSize'] = image_size_schema()
        graph = prepared['graph']
        sample = graph.get('sample', {}).get('inputs', {})
        schedule = graph.get('schedule', {}).get('inputs', {})
        sampler = graph.get('sampler', {}).get('inputs', {})
        media_limits = {mode: self.reference_limits(model, mode) for mode in props['modeType']['items']}
        return {'model': model, 'kind': kind, 'local': True, 'available': True,
                'weightBinding': prepared['models'],
                'sampling': {'sampler': sample.get('sampler_name', sampler.get('sampler_name')),
                             'steps': sample.get('steps', schedule.get('steps')),
                             **({'turboSteps': 8} if kind == 'video' and turbo and self.video_profile != 'base' else {})},
                'schema': {'properties': props, 'config': schema_config},
                'mediaLimits': {'modes': media_limits}}

    def build(self, data, media, request_id):
        config = data['config']
        if config.get('model') != self.model or config.get('kind') != self.kind:
            raise InvalidInput('Local model identity or output kind does not match.')
        if self.reference:
            limits = self.reference_limits(self.model, config.get('mode'))
            images = sum(item.get('kind') == 'image' for item in media)
            videos = sum(item.get('kind') == 'video' for item in media)
            if (not media or images + videos != len(media) or images > limits['images']['max']
                    or videos > limits['videos']['max']):
                raise InvalidInput('H3 Ref 需要参考素材；最多 9 张图片和 3 段视频。')
            if config.get('settings', {}).get('turbo', False):
                raise InvalidInput('Local H3 Ref acceleration is not configured.')
        return self._prepare(data, media, request_id)

    def _prepare(self, data, media, request_id):
        config = data['config']
        prompt = compile_segments(data.get('segments', []), media)
        reference_size = None
        if self.kind == 'image' and config.get('settings', {}).get('ratio') == 'auto' and media and media[0].get('kind') == 'image':
            if self.image_dimensions is None:
                raise InvalidInput('自动尺寸无法读取参考图，请选择固定比例。')
            reference_size = self.image_dimensions(media[0])
        values = settings_for(self.kind, 'text2video' if self.reference else config.get('mode'),
                              {'turbo': False, **config.get('settings', {})} if self.reference else config.get('settings', {}),
                              [] if self.reference else media, reference_size=reference_size)
        if self.kind == 'video' and self.video_profile == 'base':
            values['turbo'] = False
        keys = set(IMAGE_FILES if self.kind == 'image' else VIDEO_FILES)
        if self.kind == 'image' and self.image_profile == 'base':
            keys.discard('mmproj')
        if self.kind == 'video' and not values['turbo']:
            keys.discard('loras')
        models = self.inventory.descriptions(keys)
        names = {key: info['name'] for key, info in models.items()}
        prepared_media = self.stage_references(media)
        prefix = 'daelab/creative-studio/' + hashlib.sha256(request_id.encode()).hexdigest()[:24]
        graph = image_graph(prompt, values, names, prefix, media=prepared_media, profile=self.image_profile) if self.kind == 'image' else video_graph(prompt, values, prepared_media, names, prefix, reference=self.reference, last_only=config.get('mode') == 'lastImage2video')
        return {'kind': self.kind, 'model': self.model, 'models': models, 'settings': values, 'graph': graph,
                'native_task_id': str(uuid.uuid5(uuid.NAMESPACE_URL, 'creative-studio:' + request_id))}

    def stage_references(self, media):
        prepared = []
        duration = 0
        inspected = {}
        if self.reference and self.inspect_video is not None:
            # Reject the total duration before converting any clip.
            for index, item in enumerate(media):
                if item.get('kind') == 'video':
                    inspected[index] = self.inspect_video(item)
            if sum(details[0] for details in inspected.values()) > 15:
                raise InvalidInput('H3 参考视频合计时长最多 15 秒。')
        for index, item in enumerate(media):
            if self.reference and item.get('kind') == 'video':
                if self.prepare_video is None:
                    raise ProviderUnavailable('H3 参考视频读取器未配置。')
                video = self.prepare_video(item, inspected[index]) if index in inspected else self.prepare_video(item)
                duration += video['duration']
                if duration > 15:
                    raise InvalidInput('H3 参考视频合计时长最多 15 秒。')
                prepared.append({**item, **video})
            else:
                prepared.append({**item, 'native_input': self.media_input(item)})
        return prepared

    async def preflight(self, snapshot):
        await asyncio.to_thread(self.inventory.verify, snapshot['prepared']['models'], snapshot['prepared']['graph'])
        for media in snapshot['media']:
            await asyncio.to_thread(self.media_input, media)
        await self.queue.validate(snapshot['prepared']['native_task_id'], snapshot['prepared']['graph'])

    async def create(self, request_id, snapshot):
        task_id = snapshot['prepared']['native_task_id']
        try:
            task_id = await self.queue.enqueue(task_id, snapshot['prepared']['graph'], owner=request_id)
        except (SubmissionRejected, ProviderUnavailable):
            raise
        except BaseException:
            raise SubmissionUncertain(task_id=task_id) from None
        return Observation('submitted', task_id)

    async def query(self, task_id, snapshot):
        return await self.queue.query(task_id, owner=snapshot['request_id'], kind=self.kind)

    async def lookup(self, request_id, snapshot):
        return await self.query(snapshot['prepared']['native_task_id'], snapshot)

    async def cancel(self, task_id, snapshot):
        return await self.queue.cancel(task_id, owner=snapshot['request_id'])
