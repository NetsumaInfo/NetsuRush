"""Hardware decode for shot detection (python/nrhwdec.py): which files go to the NVIDIA decoder."""
import pathlib
import sys
import types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "python"))

import nrhwdec  # noqa: E402


def probe(codec, pix_fmt):
    return types.SimpleNamespace(stdout=("%s,%s\n" % (codec, pix_fmt)).encode())


class InputArgsTests(unittest.TestCase):
    def args(self, codec, pix_fmt, cuda=True, env="1"):
        with mock.patch.object(nrhwdec, "_nvidia_cuda", return_value=cuda), \
                mock.patch.object(nrhwdec.subprocess, "run", return_value=probe(codec, pix_fmt)), \
                mock.patch.dict(nrhwdec.os.environ, {"NETSURUSH_DETECT_HWDEC": env}):
            return nrhwdec.input_args("x.mkv", 96, 54)

    def test_hevc_10_bit_resizes_on_the_decoder(self):
        self.assertEqual(self.args("hevc", "yuv420p10le"),
                         ["-hwaccel", "cuda", "-c:v", "hevc_cuvid", "-resize", "96x54"])

    def test_known_refusals_go_straight_to_the_cpu(self):
        self.assertEqual(self.args("h264", "yuv420p10le"), [])   # Hi10P anime encodes
        self.assertEqual(self.args("hevc", "yuv422p10le"), [])   # 4:2:2
        self.assertEqual(self.args("mpeg2video", "yuv420p"), [])
        self.assertEqual(self.args("h264", "yuv420p"), ["-hwaccel", "cuda", "-c:v", "h264_cuvid", "-resize", "96x54"])

    def test_no_nvidia_gpu_or_switched_off(self):
        self.assertEqual(self.args("hevc", "yuv420p", cuda=False), [])
        self.assertEqual(self.args("hevc", "yuv420p", env="0"), [])


if __name__ == "__main__":
    unittest.main()
