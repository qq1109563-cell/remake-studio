# 后台下载 Wan2.2-Animate-14B（含预处理用的检测、姿态、SAM2 模型和打光 LoRA），进度写到 download.json
import json, os, shutil, time, traceback
from huggingface_hub import snapshot_download
ROOT = "/content/ra"
DST = f"{ROOT}/Wan2.2-Animate-14B"
st = lambda **k: open(f"{ROOT}/download.json", "w").write(json.dumps({"time": time.time(), **k}))
try:
    st(status="downloading", part="process_checkpoint")
    snapshot_download("Wan-AI/Wan2.2-Animate-14B", local_dir=DST, max_workers=16, allow_patterns=["process_checkpoint/*", "relighting_lora/*", "*.json", "*.md"])
    st(status="downloading", part="all")
    snapshot_download("Wan-AI/Wan2.2-Animate-14B", local_dir=DST, max_workers=16)
    size = sum(os.path.getsize(os.path.join(d, f)) for d, _, fs in os.walk(DST) for f in fs) / 1e9
    st(status="done", sizeGB=round(size, 1), freeGB=round(shutil.disk_usage(ROOT).free / 1e9))
except Exception as e:
    st(status="error", error=f"{type(e).__name__}: {e}"[:1500], tb=traceback.format_exc()[-1500:])
