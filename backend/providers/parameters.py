"""Pure native request construction extracted from the fixed business baseline.

No model discovery, queue, network or seed regeneration occurs on recovery.
"""
import math
import re
import secrets

from ..contracts.errors import InvalidInput
from .image_dimensions import image_dimensions

BASE_IMAGE_MODEL = 'Qwen-Image-2.1（本地）'
IMAGE_MODEL = 'Qwen-Image-2.1 Turbo（本地）'
VIDEO_MODEL = 'MiniMax H3 FL（本地）'
REFERENCE_VIDEO_MODEL = 'MiniMax H3 Ref（本地）'
BASE_VIDEO_MODEL = 'MiniMax H3 FL 低配（本地）'
BASE_REFERENCE_VIDEO_MODEL = 'MiniMax H3 Ref 低配（本地）'
QWEN_IMAGE_REFERENCES = 10
H3_REFERENCE_IMAGES = 9
H3_REFERENCE_VIDEOS = 3

QWEN_MODEL = 'qwen3.5:9b-q4_K_M'
IMAGE_FILES = {
    'diffusion_models': 'qwen_image_2.1_turbo_int8_convrot.safetensors',
    'text_encoders': 'Qwen-Image-2.1-Turbo-Abliterated-Uncensored-Q8_0.gguf',
    'mmproj': 'mmproj-Qwen-Image-2.1-Turbo-Abliterated-Uncensored-F16.gguf',
    'vae': 'qwen_image_2.1_vae_bf16.safetensors',
}
VIDEO_FILES = {
    'diffusion_models': 'minimax_h3_fl2va_pruned_int8_convrot.safetensors',
    'text_encoders': 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
    'video_vae': 'minimax_h3_video_vae_int8_convrot.safetensors',
    'audio_vae': 'minimax_h3_audio_vae_fp32.safetensors',
    'loras': 'minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors',
}
MODES = {'text2video': 0, 'singleImage2video': 1, 'lastImage2video': 1, 'frames2video': 2}


class StructuredPrompt(str):
    def __new__(cls, text, spans):
        value = super().__new__(cls, text)
        value.reference_spans = spans
        return value


def compile_segments(segments, media):
    if not isinstance(segments, list) or not isinstance(media, list):
        raise InvalidInput('Invalid structured prompt or media list.')
    counts, numbered = {}, []
    for item in media:
        kind = item['kind']
        counts[kind] = counts.get(kind, 0) + 1
        numbered.append((kind, counts[kind]))
    text, spans = '', []
    for segment in segments:
        if segment.get('type') == 'text' and isinstance(segment.get('text'), str):
            text += segment['text']
        elif segment.get('type') == 'asset':
            index = segment.get('index')
            if type(index) is not int or not 0 <= index < len(media):
                raise InvalidInput('Invalid structured media reference.')
            kind, number = numbered[index]
            token = f'@{kind}_{number}'
            spans.append(dict(start=len(text), end=len(text)+len(token), kind=kind, index=number))
            text += token
        else:
            raise InvalidInput('Unsupported prompt segment.')
    if not text.strip() or len(text) > 100000:
        raise InvalidInput('Prompt is empty or exceeds the request limit.')
    return StructuredPrompt(text, spans)


def _number(value, minimum, maximum, *, integer=True, multiple=1):
    if (type(value) not in (int, float) or not math.isfinite(value)
            or integer and value != int(value) or not minimum <= value <= maximum
            or integer and value % multiple):
        raise InvalidInput('A local model setting is outside its supported range.')
    return int(value) if integer else value


def settings_for(kind, mode, settings, media, *, reference_size=None):
    if not isinstance(settings, dict):
        raise InvalidInput('Settings must be a JSON object.')
    if kind == 'image':
        if (mode not in ('text2image', 'image2image')
                or mode == 'text2image' and media
                or mode == 'image2image' and (not 1 <= len(media) <= QWEN_IMAGE_REFERENCES
                                             or any(item.get('kind') != 'image' for item in media))):
            raise InvalidInput('Local Qwen requires no references for text2image or 1–10 images for image2image.')
        allowed = {'width', 'height', 'seed', 'ratio'}
        values = {'width': 1024, 'height': 1024, 'seed': -1, **settings}
        if 'ratio' in settings:
            if settings['ratio'] == 'auto' and media and reference_size is None:
                raise InvalidInput('自动尺寸无法读取参考图，请选择固定比例或重新添加图片。')
            values['width'], values['height'] = image_dimensions(settings['ratio'], reference_size)
        for key in ['width', 'height']:
            values[key] = _number(values[key], 256, 2048, multiple=32)
        if values['width'] * values['height'] > 2097152:
            raise InvalidInput('Local Qwen image preset exceeds 2097152 pixels.')
    elif kind == 'video':
        if mode not in MODES or len(media) != MODES[mode] or any(m['kind'] != 'image' for m in media):
            raise InvalidInput('Local H3 requires exactly the selected first/last image frames.')
        allowed = {'width', 'height', 'duration', 'turbo', 'seed'}
        values = {'width': 512, 'height': 288, 'duration': 2, 'turbo': True, 'seed': -1, **settings}
        for key in ['width', 'height']:
            values[key] = _number(values[key], 32, 16384)
        values['duration'] = _number(values['duration'], .2, 15, integer=False)
        if type(values['turbo']) is not bool:
            raise InvalidInput('Turbo must be an explicit boolean.')
    else:
        raise InvalidInput('Unsupported local output kind.')
    if set(settings) - allowed:
        raise InvalidInput('Unknown local model setting; no fallback was selected.')
    values['seed'] = _number(values['seed'], -1, 9007199254740991)
    if values['seed'] == -1:
        values['seed'] = secrets.randbits(53)
    return values


def image_graph(text, values, files, prefix, *, media=(), profile="turbo"):
    def node(kind, **inputs):
        return dict(class_type=kind, inputs=inputs)
    graph = {
        'model': node('UNETLoader', unet_name=files['diffusion_models'], weight_dtype='default'),
        'clip': node('CLIPLoader' if profile == 'base' else 'CLIPLoaderGGUF', clip_name=files['text_encoders'], type='qwen_image'),
        'condition': node('TextEncodeQwenImage21', clip=['clip', 0], prompt=str(text), negative_prompt='', resolution=1024, images={}),
        'vae': node('VAELoader', vae_name=files['vae']),
        'latent': node('EmptyLatentImage', width=values['width'], height=values['height'], batch_size=1),
        'cache': node('QwenImage21Cache', model=['model', 0], device='auto', dtype='default'),
        'sample': node('KSampler', seed=values['seed'], steps=25 if profile == 'base' else 8, cfg=1, sampler_name='euler', scheduler='simple', denoise=1,
                       model=['cache', 0], positive=['condition', 0], negative=['condition', 1], latent_image=['latent', 0]),
        'decode': node('VAEDecode', samples=['sample', 0], vae=['vae', 0]),
        'save': node('SaveImage', images=['decode', 0], filename_prefix=prefix),
    }
    if media:
        # Match the explicitly frozen output size before encoding. No crop; the
        # encoder returns the reference latent at this same 32-aligned geometry.
        graph['reference'] = node('LoadImage', image=media[0]['native_input'])
        graph['reference_size'] = node('ImageScale', image=['reference', 0],
                                       upscale_method='lanczos', width=values['width'],
                                       height=values['height'], crop='disabled')
        condition = graph['condition']['inputs']
        del condition['images']
        condition.update({'images.image_1': ['reference_size', 0], 'vae': ['vae', 0], 'resolution': 0})
        # Only the first reference fixes the output geometry. Keep the others' aspect ratios.
        for index, item in enumerate(media[1:], start=2):
            key = f'reference_{index}'
            graph[key] = node('LoadImage', image=item['native_input'])
            condition[f'images.image_{index}'] = [key, 0]
        graph['sample']['inputs']['latent_image'] = ['condition', 2]
        del graph['latent']
    return graph


def minimax_frame_prompt(text, *, first, last, duration):
    # Replace a prior alignment line only when it is a model header, never scene prose.
    line, separator, body = text.partition('\n')
    if separator and (
        re.fullmatch(r'帧对齐：<Picture 1>（\[Shot \d+\]）对应(?:首帧 0\.00|尾帧 \d+\.\d{2}) 秒(?:；<Picture 2>（\[Shot \d+\]）对应尾帧 \d+\.\d{2} 秒)?。', line.rstrip('\r'))
        or (line.startswith(('For the target video, at 0.00 seconds into the target video, <Picture 1>',
                             'How the reference pictures align with the target video — '))
            and line.rstrip().endswith(('is fully referenced.', 'mark of the target video.')))
    ):
        text = body.lstrip('\r\n')
    if not first and not last:
        return text
    if last:
        shots = re.findall(r'(?m)^\s*(?:integrated_multimodal_description\s*:\s*)?\[Shot (\d+)\]', text)
        shot = shots[-1] if shots else '1'
        opening = 'Picture 1 (from Shot 1) aligns with the 0.00-second mark of the target video; ' if first else ''
        ending = f'Picture 2 (from Shot {shot})' if first else f'<Picture 1> (from [Shot {shot}])'
        header = (f'How the reference pictures align with the target video — {opening}{ending} '
                  f'aligns with the {duration:.2f}-second mark of the target video.')
    else:
        header = 'For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.'
    return header + '\n\n' + text


def video_graph(text, values, media, files, prefix, *, reference=False, last_only=False):
    length = max(5, round(values['duration'] * 24))
    length += (5 - length % 17) % 17
    for span in reversed(text.reference_spans):
        label = 'Video' if span['kind'] == 'video' else 'Picture'
        text = text[:span['start']] + f"<{label} {span['index']}>" + text[span['end']:]
    def node(kind, **inputs):
        return dict(class_type=kind, inputs=inputs)
    graph = {
        'model': node('UNETLoader', unet_name=files['diffusion_models'], weight_dtype='default'),
        'clip': node('CLIPLoader', clip_name=files['text_encoders'], type='minimax', device='default'),
        'video_vae': node('VAELoader', vae_name=files['video_vae']),
        'audio_vae': node('VAELoader', vae_name=files['audio_vae']),
        'condition': node('MiniMaxH3ImageToVideo', clip=['clip', 0], vae=['video_vae', 0], prompt=str(text), width=values['width'], height=values['height'], length=length),
        'noise': node('RandomNoise', noise_seed=values['seed']),
        'guider': node('BasicGuider', model=['turbo' if values['turbo'] else 'model', 0], conditioning=['condition', 0]),
        'sampler': node('KSamplerSelect', sampler_name='res_multistep'),
        'schedule': node('BasicScheduler', model=['model', 0], scheduler='simple', steps=8 if values['turbo'] else 20, denoise=1.0),
        'sample': node('SamplerCustomAdvanced', noise=['noise', 0], guider=['guider', 0], sampler=['sampler', 0], sigmas=['schedule', 0], latent_image=['condition', 1]),
        'decode_video': node('VAEDecodeTiled', samples=['sample', 0], vae=['video_vae', 0], tile_size=512, overlap=64, temporal_size=16, temporal_overlap=4),
        'decode_audio': node('VAEDecodeAudio', samples=['sample', 0], vae=['audio_vae', 0]),
        'video': node('CreateVideo', images=['decode_video', 0], audio=['decode_audio', 0], fps=24.0),
        'save': node('SaveVideo', video=['video', 0], filename_prefix=prefix, format='mp4', **{'format.codec': 'auto'}),
    }
    if values['turbo']:
        graph['turbo'] = node('LoraLoaderModelOnly', model=['model', 0], lora_name=files['loras'], strength_model=1.0)
    if reference:
        graph['condition']['class_type'] = 'MiniMaxH3ReferenceToVideo'
        graph['condition']['inputs']['ref_image_size'] = 'match'
    image_index = video_index = 0
    for index, item in enumerate(media):
        if reference and item['kind'] == 'video':
            name = f'video_reference_{video_index}'
            components = name + '_components'
            graph[name] = node('LoadVideo', file=item['native_input'])
            graph[components] = node('GetVideoComponents', video=[name, 0])
            inputs = graph['condition']['inputs']
            inputs[f'ref_videos.ref_video_{video_index}'] = [components, 0]
            if item['has_audio']:
                inputs[f'ref_video_audios.ref_video_audio_{video_index}'] = [components, 1]
                inputs['audio_vae'] = ['audio_vae', 0]
            video_index += 1
            continue
        if reference:
            name = f'reference_{index}'
            graph[name] = node('LoadImage', image=item['native_input'])
            graph['condition']['inputs'][f'ref_images.ref_image_{image_index}'] = [name, 0]
            image_index += 1
            continue
        name = 'last_frame' if last_only or index else 'first_frame'
        graph[name] = node('LoadImage', image=item['native_input'])
        graph['condition']['inputs'][name] = [name, 0]
    inputs = graph['condition']['inputs']
    inputs['prompt'] = minimax_frame_prompt(inputs['prompt'], first='first_frame' in inputs,
                                          last='last_frame' in inputs, duration=length / graph['video']['inputs']['fps'])
    return graph
