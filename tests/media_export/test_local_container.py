"""Local codec policy and finite conversion failures using synthetic inputs."""
from pathlib import Path
from tempfile import TemporaryDirectory
import subprocess
import unittest
from unittest.mock import patch

from backend.contracts.errors import InvalidInput
from backend.media.h3_reference_video import convert_h3_clip_to
from backend.media.local_container import container_format


class LocalContainerTests(unittest.TestCase):
    def test_legacy_video_name_only_selects_supported_local_container(self):
        with TemporaryDirectory() as directory:
            clip = Path(directory, "clip.mkv")
            clip.write_bytes(bytes.fromhex("0000001866747970") + b"isom")
            self.assertEqual(container_format(clip), "matroska")
            self.assertEqual(container_format(clip, legacy_video=True), "mov")
            with self.assertRaises(InvalidInput):
                container_format(clip.with_suffix(".txt"), legacy_video=True)

    def test_conversion_is_local_and_timeout_is_an_actionable_failure(self):
        with TemporaryDirectory() as directory:
            clip = Path(directory, "clip.mp4")
            clip.write_bytes(b"")
            with patch("shutil.which", return_value="ffmpeg"), patch("subprocess.run",
                    side_effect=subprocess.TimeoutExpired("ffmpeg", 180)) as run:
                with self.assertRaises(InvalidInput):
                    convert_h3_clip_to(clip, clip.with_name("result.mp4"))
            args = run.call_args.args[0]
            self.assertEqual(args[args.index("-protocol_whitelist") + 1], "file")
            self.assertEqual(args[args.index("-enable_drefs") + 1], "0")
            self.assertEqual(args[args.index("-f") + 1], "mov")
            self.assertGreater(run.call_args.kwargs["timeout"], 0)
