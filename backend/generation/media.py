"""Rooted references and content-addressed staging through the asset catalog."""
import base64
import hashlib
import io
import os
from pathlib import Path
import re
import tempfile
from urllib.parse import urlsplit, parse_qs

from ..contracts.errors import InvalidInput, Conflict


def freeze_reference(assets, item):
    if not isinstance(item, dict):
        raise InvalidInput('A media reference must be an object.')
    reference_id = item.get('reference_id')
    if reference_id is None:
        url = urlsplit(item.get('url', ''))
        query = parse_qs(url.query, keep_blank_values=True)
        if url.scheme or url.netloc or url.path not in ('/view', '/api/view') or url.fragment:
            raise InvalidInput('Only local Comfy media references can enter a task.')
        if any(len(values) != 1 for values in query.values()) or not query.get('filename'):
            raise InvalidInput('Ambiguous media reference parameters.')
        root, name = query.get('type', ['input'])[0], query['filename'][0]
        relative = '/'.join(part for part in (query.get('subfolder', [''])[0], name) if part)
        kind = item.get('kind') or ('image' if Path(name).suffix.lower() in ('.png', '.jpg', '.jpeg', '.webp') else 'video')
        _file, relative = assets.resolve_reference(root, relative)
        asset = assets.register_file(root, relative, kind=kind, provenance={'origin': 'generation-input'})
        reference_id = next(r['reference_id'] for r in asset['references'] if r['root_key'] == root and r['relative_path'] == relative)
    frozen = assets.freeze(reference_id)
    return {**frozen, 'kind': assets.get(frozen['asset_id'])['kind']}


def _copy_digest(stream, maximum, output=None):
    checksum, size = hashlib.sha256(), 0
    for block in iter(lambda: stream.read(1024 * 1024), b''):
        size += len(block)
        if size > maximum:
            raise InvalidInput('Staged input exceeds the configured file limit.')
        checksum.update(block)
        if output is not None:
            output.write(block)
    return checksum.hexdigest()


def _publish_stream(assets, relative, stream, expected, *, kind, provenance):
    target, relative = assets.resolve_reference('input', relative, must_exist=False)
    target.parent.mkdir(parents=True, exist_ok=True)

    def verify_existing():
        with target.open('rb') as existing:
            if _copy_digest(existing, assets.max_file_bytes) != expected:
                raise Conflict('A staged immutable input changed; preserve it and repair storage.')

    if target.exists():
        verify_existing()
    else:
        fd, temporary = tempfile.mkstemp(prefix='.stage-', dir=target.parent)
        try:
            with os.fdopen(fd, 'wb') as output:
                if _copy_digest(stream, assets.max_file_bytes, output) != expected:
                    raise Conflict('Frozen input changed during staging.')
                output.flush()
                os.fsync(output.fileno())
            try:
                os.link(temporary, target)
            except FileExistsError:
                verify_existing()
        finally:
            Path(temporary).unlink(missing_ok=True)
    asset = assets.register_file('input', relative, kind=kind, provenance=provenance)
    if asset['content_sha256'] != expected:
        raise Conflict('Staged input changed before registration.')
    return next(r for r in asset['references'] if r['root_key'] == 'input' and r['relative_path'] == relative)


def _publish(assets, relative, content, *, kind, provenance):
    return _publish_stream(assets, relative, io.BytesIO(content), hashlib.sha256(content).hexdigest(),
                           kind=kind, provenance=provenance)


def image_data_reference(assets, value):
    if not isinstance(value, str) or len(value) > 12 * 1024 * 1024:
        raise InvalidInput('Reference image data exceeds its limit.')
    match = re.fullmatch(r'data:image/(png|jpeg|webp);base64,([A-Za-z0-9+/=\r\n]+)', value)
    if not match:
        raise InvalidInput('Only PNG, JPEG and WebP reference data is accepted.')
    try:
        content = base64.b64decode(match[2], validate=True)
    except ValueError:
        raise InvalidInput('Invalid reference image encoding.') from None
    # Check decoded dimensions before making a durable input reference.
    from ..providers.qwen import image_payload
    image_payload(content)
    suffix = '.jpg' if match[1] == 'jpeg' else '.' + match[1]
    relative = 'daelab/creative-studio/source/' + hashlib.sha256(content).hexdigest() + suffix
    return {'reference_id': _publish(assets, relative, content, kind='image', provenance={'origin': 'canvas-reference'})['reference_id']}


def _frozen_path(assets, item):
    checked = assets.validate_reference(item['reference_id'])
    if not checked['usable'] or checked['root_key'] != 'frozen' or checked['content_sha256'] != item['sha256']:
        raise Conflict('Frozen task input changed or disappeared.')
    file, _ = assets.resolve_reference('frozen', checked['relative_path'])
    return file


def read_frozen(assets, item):
    return _frozen_path(assets, item).read_bytes()


def frozen_image_dimensions(assets, item):
    """Read orientation-aware dimensions from verified frozen bytes, not a URL."""
    import io
    from PIL import Image
    if item.get('kind') != 'image':
        raise InvalidInput('自动尺寸需要有效的参考图片。')
    try:
        with Image.open(io.BytesIO(read_frozen(assets, item))) as image:
            if image.format not in {'PNG', 'JPEG', 'WEBP'}:
                raise InvalidInput('参考图格式不支持自动尺寸。')
            width, height = image.size
            if image.getexif().get(274) in {5, 6, 7, 8}:
                width, height = height, width
            return width, height
    except (InvalidInput, Conflict):
        raise
    except Exception:
        raise InvalidInput('无法读取参考图尺寸，请重新选择参考图或固定比例。') from None


def stage_native_input(assets, item):
    name = 'daelab/creative-studio/frozen/' + item['filename']
    with _frozen_path(assets, item).open('rb') as stream:
        return _publish_stream(assets, name, stream, item['sha256'], kind=item['kind'],
                               provenance={'source_reference_id': item['reference_id']})['relative_path']


def stage_prepared_image(assets, item, content):
    name = 'daelab/creative-studio/prepared/' + hashlib.sha256(content).hexdigest() + '.png'
    return _publish(assets, name, content, kind='image', provenance={'source_reference_id': item['reference_id']})['relative_path']

def inspect_h3_reference(assets, item):
    from ..media.h3_reference_video import inspect_h3_clip
    return inspect_h3_clip(_frozen_path(assets, item))


def prepare_h3_video(assets, item, inspected=None):
    """Supply the 24 fps frames expected by H3 while retaining a clip's soundtrack."""
    from ..media.h3_reference_video import inspect_h3_clip, convert_h3_clip_to

    source_path = _frozen_path(assets, item)
    duration, has_audio, is_24fps = inspected if inspected is not None else inspect_h3_clip(source_path)
    if is_24fps:
        path = stage_native_input(assets, item)
    else:
        with tempfile.TemporaryDirectory(prefix='cs-h3-ref-') as directory:
            converted = Path(directory) / 'prepared.mp4'
            convert_h3_clip_to(source_path, converted)
            with converted.open('rb') as stream:
                checksum = _copy_digest(stream, assets.max_file_bytes)
                stream.seek(0)
                relative = 'daelab/creative-studio/prepared/' + checksum + '.mp4'
                path = _publish_stream(assets, relative, stream, checksum, kind='video',
                                       provenance={'source_reference_id': item['reference_id']})['relative_path']
    return {'native_input': path, 'duration': duration, 'has_audio': has_audio}
