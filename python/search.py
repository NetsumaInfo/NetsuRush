#!/usr/bin/env python3
"""NetsuRush — point d'entrée du sidecar de recherche de plans (SigLIP 2 + cache SQLite).

Recherche sémantique par embeddings visuels : SigLIP 2 avec L2-normalisation des embeddings,
similarité cosinus via produit scalaire, top_k retrieval. On utilise la détection de plans
de NetsuRush (detect.py) et on embed 1 frame représentative par plan détecté.
La logique est découpée dans le package `nrsearch` (voir son docstring) ; ce fichier ne garde que
le dispatch des commandes, le daemon `serve` et le CLI.

Commandes :
  python search.py index <video>              -> embed 1 frame/plan, met en cache, JSON
  python search.py query <texte> [top_k]      -> recherche texte, JSON {hits:[...]}
  python search.py query-image <image> [top_k]-> recherche par image, JSON {hits:[...]}
  python search.py status                      -> {clips, frames, model}
  python search.py serve                       -> daemon JSON ligne-à-ligne (stdin → stdout)

Sortie stdout = 1 ligne JSON. Progression sur stderr (STAGE:load / STAGE:infer / STAGE:prog:i/n),
routée vers le core pour progression en UI.
"""
import json
import os
import time
import sys
from nri18n import t

from nrsearch.catalog import cmd_indexed, cmd_shots, cmd_status
from nrsearch.characters import (
    cmd_char_add_sample, cmd_char_create, cmd_char_delete, cmd_char_duplicates, cmd_char_identify,
    cmd_char_label_index, cmd_char_list, cmd_char_merge, cmd_char_remove_sample, cmd_char_samples,
    cmd_char_search, cmd_char_shots, cmd_char_update,
)
from nrsearch.faces import (
    cmd_face_detect, cmd_face_engines, cmd_face_gallery, cmd_face_index, cmd_face_indexed,
    cmd_face_search, cmd_face_status,
)
from nrsearch.edits import cmd_clear_scenes, cmd_face_label, cmd_forget, cmd_set_scenes
from nrsearch.index import cmd_index
from nrsearch.query import cmd_cluster, cmd_dedup, cmd_query, cmd_query_image, cmd_search, cmd_warm


def _dispatch(cmd, req):
    if cmd == "warm":
        return cmd_warm()
    if cmd == "index":
        return cmd_index(req.get("path", ""), bool(req.get("force")), req.get("frames"),
                         cut_model=req.get("model"), detect_options=req.get("options") or {})
    if cmd == "shots":
        return cmd_shots(req.get("path", ""))
    if cmd == "face-index":
        return cmd_face_index(req.get("path", ""), bool(req.get("force")), cut_model=req.get("model"), detect_options=req.get("options") or {})
    if cmd == "face-detect":
        return cmd_face_detect(req)
    if cmd == "face-search":
        return cmd_face_search(req)
    if cmd == "face-status":
        return cmd_face_status(req.get("file_paths") if "file_paths" in req else None)
    if cmd == "face-engines":
        return cmd_face_engines()
    if cmd == "face-indexed":
        return cmd_face_indexed()
    if cmd == "face-gallery":
        return cmd_face_gallery(req)
    if cmd == "char-list":
        return cmd_char_list(req.get("file_paths") if "file_paths" in req else None)
    if cmd == "char-create":
        return cmd_char_create(req)
    if cmd == "char-update":
        return cmd_char_update(req)
    if cmd == "char-delete":
        return cmd_char_delete(req)
    if cmd == "char-merge":
        return cmd_char_merge(req)
    if cmd == "char-duplicates":
        return cmd_char_duplicates(req)
    if cmd == "char-add-sample":
        return cmd_char_add_sample(req)
    if cmd == "char-remove-sample":
        return cmd_char_remove_sample(req)
    if cmd == "char-samples":
        return cmd_char_samples(req)
    if cmd == "char-identify":
        return cmd_char_identify(req)
    if cmd == "char-search":
        return cmd_char_search(req)
    if cmd == "char-label-index":
        return cmd_char_label_index(req)
    if cmd == "char-shots":
        return cmd_char_shots(req)
    if cmd == "search":
        return cmd_search(req)
    if cmd == "query":
        return cmd_query(req.get("text", ""), int(req.get("top_k", 60)))
    if cmd == "query-image":
        return cmd_query_image(req.get("path", ""), int(req.get("top_k", 60)))
    if cmd == "dedup":
        return cmd_dedup(req)
    if cmd == "cluster":
        return cmd_cluster(req)
    if cmd == "indexed":
        return cmd_indexed()
    if cmd == "forget":
        return cmd_forget(req)
    if cmd == "set-scenes":
        return cmd_set_scenes(req)
    if cmd == "clear-scenes":
        return cmd_clear_scenes(req)
    if cmd == "face-label":
        return cmd_face_label(req)
    return cmd_status(req.get("file_paths") if "file_paths" in req else None)


class _Busy:
    """Held while a command runs; `last` = when the latest one ended."""
    def __init__(self):
        import threading
        self.lock = threading.Lock()
        self.last = time.monotonic()

    def __enter__(self):
        self.lock.acquire()

    def __exit__(self, *_exc):
        self.last = time.monotonic()
        self.lock.release()


def _start_standby_watch():
    """After NETSURUSH_SEARCH_STANDBY_SEC idle seconds (default 300, 0 = never), the SigLIP weights
    leave the VRAM for system RAM: Resolve gets its memory back, and the next search moves them back
    in about a second instead of a cold start. Never during a command (indexing holds the lock)."""
    import threading
    busy = _Busy()
    try:
        delay = float(os.environ.get("NETSURUSH_SEARCH_STANDBY_SEC", "300"))
    except ValueError:
        delay = 300.0
    if delay <= 0:
        return busy

    def watch():
        from nrsearch import model
        while True:
            time.sleep(min(30.0, delay))
            if time.monotonic() - busy.last < delay or not busy.lock.acquire(blocking=False):
                continue
            try:
                model.standby()
            finally:
                busy.lock.release()

    threading.Thread(target=watch, name="siglip-standby", daemon=True).start()
    return busy


HEARTBEAT_SEC = 4.0      # beat while a command works, so the UI never mistakes slow for stuck
WORK_WINDOW_SEC = 90.0   # no CPU spent by the daemon or its ffmpeg for this long = really stuck
GPU_CHECK_SEC = 15.0


def _work_clock():
    """CPU seconds spent by this process and its children (ffmpeg), or None without psutil."""
    try:
        import psutil
        me = psutil.Process()
        total = sum(me.cpu_times()[:2])
        for child in me.children(recursive=True):
            try:
                total += sum(child.cpu_times()[:2])
            except Exception:  # noqa: BLE001  (child gone between the listing and the read)
                pass
        return total
    except Exception:  # noqa: BLE001
        return None


def _gpu_hot():
    """Temperature of an NVIDIA GPU the driver is throttling for heat, else None."""
    import shutil
    import subprocess
    exe = shutil.which("nvidia-smi")
    if not exe:
        return None
    try:
        out = subprocess.run(
            [exe, "--query-gpu=temperature.gpu,clocks_event_reasons.sw_thermal_slowdown,"
             "clocks_event_reasons.hw_thermal_slowdown", "--format=csv,noheader,nounits"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5,
            creationflags=0x08000000 if os.name == "nt" else 0).stdout.decode()
    except Exception:  # noqa: BLE001
        return None
    for line in out.splitlines():
        parts = [x.strip() for x in line.split(",")]
        if len(parts) >= 3 and "Active" in (parts[1], parts[2]):
            try:
                return int(float(parts[0]))
            except ValueError:
                return 0
    return None


def _start_heartbeat(busy):
    """While a command runs, write `STAGE:beat` every few seconds so the UI tells a slow job (a GPU
    throttled by heat runs 8x slower and goes 30 s between progress lines) from a stuck one. A beat
    is only sent while the daemon or its ffmpeg actually burns CPU: a real deadlock stops the beats,
    and the UI and the core watchdog then see it as before. Also reports `STAGE:gpu:hot:<°C>` /
    `STAGE:gpu:ok` when the driver throttles the GPU for heat, so the UI can say why it is slow."""
    import threading

    def write(line):
        try:
            os.write(2, (line + "\n").encode("ascii"))  # one syscall: never split by another writer
        except OSError:
            pass

    def run():
        last_clock, last_work, last_gpu, hot = _work_clock(), time.monotonic(), 0.0, None
        while True:
            time.sleep(HEARTBEAT_SEC)
            if not busy.lock.locked():
                last_clock, last_work = _work_clock(), time.monotonic()
                continue
            now = time.monotonic()
            clock = _work_clock()
            if clock is None or last_clock is None or clock > last_clock + 0.05:
                last_work = now
            last_clock = clock
            if now - last_work > WORK_WINDOW_SEC:
                continue
            write("STAGE:beat")
            if now - last_gpu >= GPU_CHECK_SEC:
                last_gpu = now
                # Repeated while hot: each clip's progress router starts from a clean state.
                temp = _gpu_hot()
                if temp is not None:
                    write("STAGE:gpu:hot:%d" % temp)
                elif hot is not None:
                    write("STAGE:gpu:ok")
                hot = temp

    threading.Thread(target=run, name="index-heartbeat", daemon=True).start()


def serve():
    """Daemon : modèle chargé 1 fois, traite des commandes JSON {id,cmd,...} sur stdin,
    répond {id,result} sur stdout. stdout est protégé (tout print parasite → stderr) pour
    ne jamais casser le protocole ligne-JSON."""
    import contextlib
    # Windows : la locale console est cp1252 → JSON entrant (chemins accentués) mojibaké.
    # Force UTF-8 des deux côtés du protocole ligne-JSON.
    try:
        sys.stdin.reconfigure(encoding="utf-8")
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:  # noqa: BLE001
        pass
    real_out = sys.stdout
    busy = _start_standby_watch()
    _start_heartbeat(busy)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:  # noqa: BLE001
            continue
        rid = req.get("id")
        try:
            with busy, contextlib.redirect_stdout(sys.stderr):
                res = _dispatch(req.get("cmd"), req)
        except ImportError as exc:
            res = {"hits": [], "ok": False, "error": t("siglip_missing", error=exc)}
        except Exception as exc:  # noqa: BLE001
            res = {"hits": [], "ok": False, "error": str(exc)}
        real_out.write(json.dumps({"id": rid, "result": res}) + "\n")
        real_out.flush()


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "status"
    if cmd == "serve":
        import nrprio
        nrprio.lower_if_asked()
        serve()
        return
    try:
        if cmd == "index":
            print(json.dumps(cmd_index(sys.argv[2])))
        elif cmd == "query":
            top_k = int(sys.argv[3]) if len(sys.argv) > 3 else 60
            print(json.dumps(cmd_query(sys.argv[2], top_k)))
        elif cmd == "query-image":
            top_k = int(sys.argv[3]) if len(sys.argv) > 3 else 60
            print(json.dumps(cmd_query_image(sys.argv[2], top_k)))
        elif cmd == "indexed":
            print(json.dumps(cmd_indexed()))
        else:
            print(json.dumps(cmd_status()))
    except ImportError as exc:
        print(json.dumps({"hits": [], "ok": False,
                          "error": t("siglip_missing", error=exc)}))
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"hits": [], "ok": False, "error": str(exc)}))


if __name__ == "__main__":
    main()
