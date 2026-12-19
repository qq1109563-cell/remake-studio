"""复刻工坊 · 自部署视频接口（Wan2.2 图生视频 A14B，Apache-2.0）

在有 GPU 的机器上运行，复刻工坊用“自定义视频接口”连接：
  POST /v1/videos        {prompt, image(首帧, data URL 或 base64), duration, ratio, resolution, seed?, steps?} -> {id}
  GET  /v1/videos/{id}   -> {id, status: queued|running|succeeded|failed, progress, video_url, error}
  GET  /files/{id}.mp4   成片（文件名是随机 id）
  GET  /health           模型状态
除 /health 和 /files 外都要请求头 Authorization: Bearer <RS_TOKEN>。

环境变量：RS_TOKEN（必填）、RS_MODEL、RS_ROOT、RS_STEPS。
"""
import base64
import io
import json
import os
import queue
import random
import re
import shutil
import threading
import time
import traceback
import uuid

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import FileResponse
from PIL import Image

TOKEN = os.environ["RS_TOKEN"]
MODEL = os.environ.get("RS_MODEL", "Wan-AI/Wan2.2-I2V-A14B-Diffusers")
ROOT = os.environ.get("RS_ROOT", "/content/rs")
DEFAULT_STEPS = int(os.environ.get("RS_STEPS", "30"))
OUT = os.path.join(ROOT, "out")
os.makedirs(OUT, exist_ok=True)

NEG = (
    "色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，最差质量，低质量，"
    "JPEG压缩残留，丑陋的，残缺的，多余的手指，画得不好的手部，画得不好的脸部，畸形的，毁容的，形态畸形的肢体，"
    "手指融合，静止不动的画面，杂乱的背景，三条腿，倒着走，水印，文字"
)
AREA = {"480p": 480 * 848, "720p": 720 * 1280}
RATIOS = {"9:16": (9, 16), "16:9": (16, 9), "1:1": (1, 1), "3:4": (3, 4), "4:3": (4, 3), "21:9": (21, 9)}

state = {"status": "starting", "detail": "", "gpu": None, "mode": None, "model": MODEL}
jobs = {}
q = queue.Queue()
pipe = None


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def load():
    global pipe
    try:
        import torch

        props = torch.cuda.get_device_properties(0)
        state["gpu"] = f"{props.name} {props.total_memory / 2**30:.0f}GiB"
        from huggingface_hub import snapshot_download
        from diffusers import WanImageToVideoPipeline, WanTransformer3DModel

        path = os.path.join(ROOT, "models", MODEL.split("/")[-1])
        free = lambda: shutil.disk_usage(ROOT).free / 1e9  # noqa: E731
        ram = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")
        # 按空闲显存算：机器上可能还开着别的程序（比如 ComfyUI 占了一部分显存）
        free_vram = torch.cuda.mem_get_info()[0]
        state["gpu"] += f"（空闲 {free_vram / 2**30:.0f}GiB）"
        big_gpu = free_vram > 88 * 2**30
        # 内存不够放两个 bf16 的 14B 模型：加载完马上改成 fp8 存放（计算仍用 bf16）
        fp8 = not (big_gpu or ram > 120e9)
        # 两个 14B 模型的原始文件各 57GB（fp32），磁盘可能放不下：分开下载，加载进内存后磁盘紧张就删掉
        state.update(status="downloading", detail=f"文字编码器和 VAE，磁盘剩余 {free():.0f}GB")
        snapshot_download(MODEL, local_dir=path, max_workers=16, ignore_patterns=["transformer/*", "transformer_2/*"])
        ts = []
        for sub in ("transformer", "transformer_2"):
            state.update(status="downloading", detail=f"{sub}（约 57GB），磁盘剩余 {free():.0f}GB")
            log("downloading", sub, state["detail"])
            snapshot_download(MODEL, local_dir=path, max_workers=16, allow_patterns=[f"{sub}/*"])
            state.update(status="loading", detail=sub)
            t = WanTransformer3DModel.from_pretrained(path, subfolder=sub, torch_dtype=torch.bfloat16)
            if fp8:
                t.enable_layerwise_casting(storage_dtype=torch.float8_e4m3fn, compute_dtype=torch.bfloat16)
            if big_gpu:
                # 显存够：加载完立刻放进显卡，主机内存只需容下一个模型
                t.to("cuda")
            ts.append(t)
            log("loaded", sub, "fp8" if fp8 else "bf16", f"disk free {free():.0f}GB")
            if free() < 75:
                shutil.rmtree(os.path.join(path, sub), ignore_errors=True)
                log("removed", sub, "files to free disk")
        state.update(status="loading", detail="组装")
        p = WanImageToVideoPipeline.from_pretrained(path, transformer=ts[0], transformer_2=ts[1], torch_dtype=torch.bfloat16)
        # 显存够（G4 96G 等）整套放进显卡；不够（A100 40G 等）按需搬进显卡
        if big_gpu:
            p.to("cuda")
            state["mode"] = "all-gpu"
        else:
            p.enable_model_cpu_offload()
            state["mode"] = "cpu-offload" + ("+fp8" if fp8 else "")
        pipe = p
        state.update(status="ready", detail="")
        log("ready", state["mode"])
    except Exception as e:  # noqa: BLE001
        state.update(status="error", detail=f"{type(e).__name__}: {e}"[:2000])
        traceback.print_exc()


def target_size(ratio, resolution):
    a, b = RATIOS.get(ratio, (9, 16))
    area = AREA.get(resolution, AREA["480p"])
    w = (area * a / b) ** 0.5
    h = area / w
    return int(round(w / 16)) * 16, int(round(h / 16)) * 16


def fit(img, w, h):
    """按目标比例居中裁剪，再缩放"""
    iw, ih = img.size
    t = w / h
    if iw / ih > t:
        nw = int(ih * t)
        img = img.crop(((iw - nw) // 2, 0, (iw - nw) // 2 + nw, ih))
    else:
        nh = int(iw / t)
        img = img.crop((0, (ih - nh) // 2, iw, (ih - nh) // 2 + nh))
    return img.resize((w, h), Image.LANCZOS)


def worker():
    import torch
    from diffusers.utils import export_to_video

    while True:
        jid = q.get()
        j = jobs[jid]
        while pipe is None and state["status"] != "error":
            time.sleep(2)
        if pipe is None:
            j.update(status="failed", error="模型没加载成功：" + state["detail"])
            j.pop("image", None)
            continue
        j.update(status="running", started=time.time())
        log("job start", jid, j["w"], j["h"], j["frames"], j["steps"])
        try:
            img = fit(j["image"], j["w"], j["h"])
            img.save(os.path.join(OUT, f"{jid}-first.png"))

            def cb(_pipe, i, _t, kw):
                j["progress"] = round((i + 1) / j["steps"], 3)
                return kw

            frames = pipe(
                image=img,
                prompt=j["prompt"],
                negative_prompt=NEG,
                height=j["h"],
                width=j["w"],
                num_frames=j["frames"],
                guidance_scale=3.5,
                num_inference_steps=j["steps"],
                generator=torch.Generator("cuda").manual_seed(j["seed"]),
                callback_on_step_end=cb,
            ).frames[0]
            f = os.path.join(OUT, f"{jid}.mp4")
            export_to_video(frames, f, fps=16)
            j.update(status="succeeded", file=f, finished=time.time(), progress=1.0)
            log("job done", jid, f"{j['finished'] - j['started']:.0f}s")
        except Exception as e:  # noqa: BLE001
            j.update(status="failed", error=f"{type(e).__name__}: {e}"[:1000], finished=time.time())
            traceback.print_exc()
        finally:
            j.pop("image", None)
            torch.cuda.empty_cache()


app = FastAPI()


def auth(authorization):
    if authorization != f"Bearer {TOKEN}":
        raise HTTPException(401, "密钥不对")


@app.get("/health")
def health():
    running = sum(1 for j in jobs.values() if j["status"] == "running")
    return {**state, "queued": q.qsize(), "running": running, "jobs": len(jobs)}


@app.post("/v1/videos")
async def create(request: Request, authorization: str = Header(None)):
    auth(authorization)
    b = await request.json()
    s = str(b.get("image") or "")
    if not s:
        raise HTTPException(400, "缺少首帧图片 image")
    try:
        img = Image.open(io.BytesIO(base64.b64decode(s.split(",", 1)[1] if s.startswith("data:") else s))).convert("RGB")
    except Exception:  # noqa: BLE001
        raise HTTPException(400, "首帧图片解不开")
    w, h = target_size(str(b.get("ratio") or "9:16"), str(b.get("resolution") or "480p"))
    duration = min(5.0, max(1.0, float(b.get("duration") or 4)))
    frames = int(round(duration * 16)) // 4 * 4 + 1  # Wan 要求 4k+1 帧，16fps，最多 81 帧
    steps = min(50, max(4, int(b.get("steps") or DEFAULT_STEPS)))
    seed = int(b.get("seed") or 0) or random.randint(1, 2**31 - 1)
    jid = uuid.uuid4().hex
    jobs[jid] = dict(id=jid, status="queued", prompt=str(b.get("prompt") or "")[:4000], image=img, w=w, h=h,
                     frames=frames, duration=duration, steps=steps, seed=seed, created=time.time(), progress=0.0)
    q.put(jid)
    return {"id": jid, "status": "queued"}


@app.get("/v1/videos/{jid}")
def get(jid: str, request: Request, authorization: str = Header(None)):
    auth(authorization)
    j = jobs.get(jid)
    if not j:
        raise HTTPException(404, "没有这个任务")
    r = {k: j.get(k) for k in ("id", "status", "progress", "error", "w", "h", "frames", "steps", "seed")}
    if j.get("started") and j.get("finished"):
        r["seconds"] = round(j["finished"] - j["started"])
    if j["status"] == "succeeded":
        # 公网地址由 setup 写进 public_url（隧道转发时 Host 头不一定是公网域名）
        pf = os.path.join(ROOT, "public_url")
        if os.path.exists(pf):
            base = open(pf).read().strip().rstrip("/")
        else:
            host = request.headers.get("x-forwarded-host") or request.headers.get("host") or ""
            base = f"{request.headers.get('x-forwarded-proto') or 'http'}://{host}"
        r["video_url"] = f"{base}/files/{jid}.mp4"
    return r


@app.get("/files/{name}")
def file(name: str):
    if not re.fullmatch(r"[0-9a-f]{32}(-first\.png|\.mp4)", name):
        raise HTTPException(404, "没有")
    f = os.path.join(OUT, name)
    if not os.path.exists(f):
        raise HTTPException(404, "没有")
    return FileResponse(f, media_type="video/mp4" if name.endswith(".mp4") else "image/png")


threading.Thread(target=load, daemon=True).start()
threading.Thread(target=worker, daemon=True).start()
