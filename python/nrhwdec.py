"""NVIDIA hardware decode that RESIZES ON THE DECODER, for passes that only need small frames.

`ffmpeg -hwaccel cuda` alone was slower than the CPU here: every frame came back over PCIe at full
resolution before being shrunk. The cuvid decoders resize on the chip (`-c:v <codec>_cuvid -resize
WxH`), so only the small frame crosses. Measured on 1080p HEVC 10-bit for shot detection (48x27):
decode 6.6 s against 13.9 s on the CPU, same frame count, every cut identical to the frame.

Only for shot detection, whose cuts were measured identical. (Tried for the motion pass: no gain, 8 % of
subject tags changed.) Never for frames that are shown or exported. `NETSURUSH_DETECT_HWDEC=0` turns it off.
"""
import os
import subprocess

from ffbin import ffprobe_bin

# Codecs the decoder handles reliably. MPEG-2 / MPEG-4 Part 2 come back as unusable frames.
CODECS = ("h264", "hevc", "av1", "vp9")


def _nvidia_cuda():
    try:
        import torch
        return bool(torch.cuda.is_available() and not getattr(torch.version, "hip", None))
    except Exception:  # noqa: BLE001
        return False


def input_args(path, width, height):
    """ffmpeg arguments to put BEFORE `-i path`, or [] for the CPU decoder. The output frames are
    `width`x`height` (even numbers). 10-bit H.264 and anything but 4:2:0 go straight to the CPU:
    the decoder refuses them, and a refused start costs seconds before the fallback."""
    if os.environ.get("NETSURUSH_DETECT_HWDEC", "1").strip() == "0" or not _nvidia_cuda():
        return []
    try:
        probe = subprocess.run(
            [ffprobe_bin(), "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,pix_fmt",
             "-of", "csv=p=0", path], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30,
        ).stdout.decode().strip().split(",")
    except Exception:  # noqa: BLE001
        return []
    codec, pix_fmt = (probe + ["", ""])[:2]
    if codec not in CODECS or not pix_fmt.startswith(("yuv420p", "yuvj420p", "nv12", "p010")):
        return []
    if codec == "h264" and "10" in pix_fmt:
        return []
    return ["-hwaccel", "cuda", "-c:v", "%s_cuvid" % codec, "-resize", "%dx%d" % (int(width), int(height))]
