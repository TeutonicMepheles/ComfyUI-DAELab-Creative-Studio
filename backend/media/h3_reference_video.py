"""Inspect H3 reference clips and prepare their frame rate for native conditioning."""
from pathlib import Path
import shutil
import subprocess
import tempfile

from ..contracts.errors import InvalidInput


def inspect_h3_clip(source_path):
    from fractions import Fraction
    import av

    try:
        with av.open(str(source_path)) as source:
            stream = source.streams.video[0]
            has_audio = bool(source.streams.audio)
            # Packet timestamps distinguish variable-rate clips from true 24 fps.
            times = sorted((packet.pts * packet.time_base, (packet.duration or 0) * packet.time_base)
                           for packet in source.demux(stream) if packet.pts is not None)
            if not times:
                raise ValueError('Empty video stream')
            end_duration = times[-1][1] or (1 / stream.average_rate if stream.average_rate else 0)
            duration = times[-1][0] - times[0][0] + end_duration
            is_24fps = all(abs(timestamp - times[0][0] - Fraction(i, 24)) <= stream.time_base / 2
                           for i, (timestamp, _) in enumerate(times))
    except (av.FFmpegError, IndexError, ValueError, ZeroDivisionError) as error:
        raise InvalidInput('无法读取 H3 参考视频。') from error
    if not 2 <= duration <= 15:
        raise InvalidInput('H3 每段参考视频须为 2–15 秒。')
    return duration, has_audio, is_24fps


def convert_h3_clip(source_path):
    executable = shutil.which('ffmpeg')
    if not executable:
        try:
            import imageio_ffmpeg
            executable = imageio_ffmpeg.get_ffmpeg_exe()
        except (ImportError, RuntimeError) as error:
            raise InvalidInput('转换 H3 参考视频帧率需要 FFmpeg。') from error
    # Seekable input also handles MP4 files whose metadata follows the frames.
    with tempfile.TemporaryDirectory(prefix='cs-h3-fps-') as directory:
        output = Path(directory) / 'ref.mp4'
        result = subprocess.run([executable, '-nostdin', '-v', 'error', '-i', str(source_path),
                                 '-map', '0:v:0', '-map', '0:a:0?', '-vf', 'fps=24', '-c:v',
                                 'libx264', '-qp', '0', '-c:a', 'alac', str(output)],
                                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        if result.returncode:
            raise InvalidInput('无法将 H3 参考视频转换为 24 fps。')
        return output.read_bytes()
