"""Local seekable media readers shared by preview, export and validation."""
from contextlib import contextmanager
from pathlib import Path

from ..contracts.errors import InvalidInput

FORMATS = {".mp4": "mov", ".mov": "mov", ".m4v": "mov", ".m4a": "mov",
           ".mkv": "matroska", ".webm": "matroska", ".wav": "wav", ".mp3": "mp3", ".ogg": "ogg"}


def container_format(path, *, legacy_video=False):
    name = FORMATS.get(Path(path).suffix.lower())
    if not name:
        raise InvalidInput("Unsupported local media container.")
    if legacy_video and name in {"matroska", "mov"}:
        # Legacy frozen clips can retain the source extension after MP4 remux.
        with Path(path).open("rb") as stream:
            header = stream.read(12)
        if header[4:8] == b"ftyp":
            return "mov"
        if header.startswith(bytes.fromhex("1a45dfa3")):
            return "matroska"
    return name


@contextmanager
def open_local_container(path, *, legacy_video=False):
    import av

    name = container_format(path, legacy_video=legacy_video)
    with Path(path).open("rb") as stream, av.open(stream, mode="r", format=name,
                                                  options={"protocol_whitelist": "pipe"}) as container:
        yield container
