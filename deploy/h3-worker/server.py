"""复刻工坊 · 自部署 MiniMax H3（参考视频版 Ref2VA），对外按 MiniMax 开放平台 V2 视频接口收发。

复刻工坊里用“MiniMax”接入，接口地址填这台服务的地址，就和官方 API 一样用：
  POST /v2/video_generation                {model, content: [...], duration, ratio, resolution, generate_audio} -> {task_id}
  GET  /v2/query/video_generation/{id}     -> {task: {id, status, content: {url}, error, progress}}
  GET  /files/{id}.mp4                     成片（文件名是随机 id）
  GET  /health                             服务和 ComfyUI 状态
content 支持 text、image_url（role=reference_image）、video_url（role=reference_video）、audio_url（role=reference_audio），
地址可以是 data URL 或 http(s) 地址。只装了参考模式，不支持首帧（first_frame / last_frame）。
提示词里的“参考视频1 / 图片1 / 音频1”会换成 H3 认的 <Video 1> / <Picture 1> / <Audio 1>。

模型名带 Turbo（如 MiniMax-H3-Turbo）走 4 步加速 LoRA（几分钟出片）；其余按 H3_STEPS 步（默认 20，人物更像，慢 3-4 倍）。

后面实际跑的是 ComfyUI（单独起在 COMFY_PORT，用自己的输入输出目录，不影响同机别的 ComfyUI）。

环境变量：
  H3_ROOT       工作目录（默认 /content/h3），模型也可以放在这里的 diffusion_models / loras / text_encoders / vae
  H3_PORT       本服务端口（默认 8190）
  H3_KEY        要求请求头 Authorization: Bearer <H3_KEY>；不设就不检查（只监听 127.0.0.1 时可以不设）
  H3_MAX_SHORT  画面短边上限（默认 576；768 更清楚但慢一倍多）
  H3_STEPS      完整版步数（默认 20）
  H3_NEED_GB    开跑前显卡至少要空出多少 G（默认 44），不够就排队等
  H3_REF_SIZE   参考图分辨率 max（默认，人物更像；实测 576p 下和 match 一样快）或 match
  COMFY_DIR     ComfyUI 目录（默认 /content/ComfyUI）
  COMFY_PORT    本服务自己起的 ComfyUI 端口（默认 8189）

许可：MiniMax H3 是社区许可（minimax-h3-community-license-agreement），用在商用产品里要在界面上写明“MiniMax H3”。
"""
import base64
import glob
import json
import os
import queue
import random
import re
import shutil
import subprocess
import threading
import time
import traceback
import urllib.error
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.environ.get("H3_ROOT", "/content/h3")
PORT = int(os.environ.get("H3_PORT", "8190"))
KEY = os.environ.get("H3_KEY", "")
MAX_SHORT = int(os.environ.get("H3_MAX_SHORT", "576"))
STEPS = int(os.environ.get("H3_STEPS", "20"))
NEED_GB = float(os.environ.get("H3_NEED_GB", "44"))
# 参考图分辨率：max 不缩参考图（官方说人物最像），match 缩到和画面一样大；请求里也可以单独传 ref_image_size
REF_SIZE = os.environ.get("H3_REF_SIZE", "max")
COMFY_DIR = os.environ.get("COMFY_DIR", "/content/ComfyUI")
COMFY_PORT = int(os.environ.get("COMFY_PORT", "8189"))
COMFY = f"http://127.0.0.1:{COMFY_PORT}"
COMFY_LOG = os.path.join(ROOT, "comfy.log")
MAX_BODY = 90 * 1024 * 1024

FILES = {
    "unet": "minimax_h3_ref2va_pruned_int8_convrot.safetensors",
    "clip": "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
    "vae": "minimax_h3_video_vae_int8_convrot.safetensors",
    "audio_vae": "minimax_h3_audio_vae_fp32.safetensors",
    "turbo_lora": "minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors",
}

for d in ("in", "out", "tmp", "user", "tasks", "done"):
    os.makedirs(os.path.join(ROOT, d), exist_ok=True)

TASKS = {}
LOCK = threading.Lock()
SAVE_LOCK = threading.Lock()
# 内存里有还没成功写到 tasks.json 的改动；后台 persister 线程会定时重试落盘
DIRTY = threading.Event()
PERSIST_RETRY = float(os.environ.get("H3_PERSIST_RETRY", "5"))
Q = queue.Queue()
TASKS_FILE = os.path.join(ROOT, "tasks.json")


def log(*a):
    try:
        with open(os.path.join(ROOT, "server.log"), "a", encoding="utf-8") as f:
            f.write(time.strftime("%m-%d %H:%M:%S ") + " ".join(str(x) for x in a) + "\n")
    except Exception:
        pass


def save_tasks(strict=False):
    tmp = None
    try:
        with SAVE_LOCK:
            with LOCK:
                data = {k: {x: v[x] for x in ("status", "error", "created", "finished", "model", "message")} for k, v in TASKS.items()}
            tmp = f"{TASKS_FILE}.{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:8]}.tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, TASKS_FILE)
            tmp = None
            DIRTY.clear()
    except Exception as e:  # noqa: BLE001
        if tmp and os.path.exists(tmp):
            try:
                os.remove(tmp)
            except Exception:
                pass
        DIRTY.set()
        log("ERROR", "save_tasks", "strict" if strict else "", str(e)[:500])
        if strict:
            raise


def load_tasks():
    try:
        with open(TASKS_FILE, encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        return
    changed = False
    with LOCK:
        for k, v in data.items():
            if v.get("status") in ("queued", "running"):
                if os.path.exists(os.path.join(ROOT, "done", f"{k}.mp4")):
                    # 成片已经生成，只是“完成”状态当时没写进 tasks.json：按完成恢复
                    v["status"], v["error"] = "succeeded", None
                    v["message"] = "服务重启前已生成完成（当时任务记录没写进磁盘，已恢复）"
                    v["finished"] = v.get("finished") or os.path.getmtime(os.path.join(ROOT, "done", f"{k}.mp4"))
                else:
                    # 服务重启时没跑完的任务不再续跑，明确标记失败并写回磁盘
                    v["status"], v["error"] = "failed", "服务重启了，这个任务没跑完，请重新生成"
                changed = True
            TASKS[k] = {**v, "progress": None}
    if changed:
        save_tasks()


def set_task(tid, strict=False, **k):
    """改内存里的任务状态并落盘。strict=True 时落盘失败会抛出（内存里的改动保留，DIRTY 已置位等待重试）。"""
    with LOCK:
        if tid in TASKS:
            TASKS[tid].update(k)
    save_tasks(strict=strict)


def flush_dirty():
    """有没写进磁盘的改动就再写一次；返回现在是否已经干净。"""
    if not DIRTY.is_set():
        return True
    try:
        save_tasks(strict=True)
        log("persist_retry_ok")
        return True
    except Exception:  # noqa: BLE001
        return False


def persister():
    while True:
        time.sleep(PERSIST_RETRY)
        try:
            flush_dirty()
        except Exception:  # noqa: BLE001
            pass


def finish_task(tid, t0):
    """成片已放进 done/ 后标记完成。必须写进磁盘：写失败不吞掉，记错误日志并交给 persister 重试；
    成片文件在，所以就算一直写不进去，重启后 load_tasks 也会按 done/ 里的文件恢复成完成。"""
    try:
        set_task(tid, strict=True, status="succeeded", finished=time.time(), message=f"用了 {round(time.time() - t0)} 秒")
    except Exception as e:  # noqa: BLE001
        log("ERROR", tid, "persist_succeeded_failed", str(e)[:500])
        with LOCK:
            if tid in TASKS:
                TASKS[tid]["message"] = f"用了 {round(time.time() - t0)} 秒（任务记录暂未写进磁盘，后台在重试）"
        return False
    return True


# ---------------- ComfyUI ----------------

def comfy_get(path, timeout=20):
    return json.load(urllib.request.urlopen(COMFY + path, timeout=timeout))


def comfy_post(path, body):
    req = urllib.request.Request(COMFY + path, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    try:
        return json.load(urllib.request.urlopen(req, timeout=60))
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"ComfyUI 拒绝了任务：{e.read().decode(errors='replace')[:1500]}")


def comfy_up():
    try:
        comfy_get("/system_stats", 5)
        return True
    except Exception:
        return False


def ensure_comfy():
    if comfy_up():
        return
    with open(os.path.join(ROOT, "extra.yaml"), "w") as f:
        f.write(f"rs_h3:\n  base_path: {ROOT}\n  diffusion_models: diffusion_models\n  loras: loras\n  text_encoders: text_encoders\n  vae: vae\n")
    cmd = (f"cd {COMFY_DIR} && nohup python3 main.py --listen 127.0.0.1 --port {COMFY_PORT} --disable-auto-launch "
           f"--input-directory {ROOT}/in --output-directory {ROOT}/out --temp-directory {ROOT}/tmp "
           f"--user-directory {ROOT}/user --database-url sqlite:///{ROOT}/user/comfy.db "
           f"--extra-model-paths-config {ROOT}/extra.yaml --reserve-vram 2 > {COMFY_LOG} 2>&1 &")
    subprocess.Popen(cmd, shell=True)
    for _ in range(120):
        time.sleep(3)
        if comfy_up():
            return
    raise RuntimeError("ComfyUI 6 分钟没起来：" + open(COMFY_LOG, encoding="utf-8", errors="replace").read()[-1200:])


def comfy_step():
    try:
        with open(COMFY_LOG, "rb") as f:
            f.seek(max(0, os.path.getsize(COMFY_LOG) - 4000))
            tail = f.read().decode("utf-8", "replace")
        m = re.findall(r"(\d+)/(\d+) \[", tail)
        return f"{m[-1][0]}/{m[-1][1]}" if m else None
    except Exception:
        return None


def free_gb():
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=20).stdout
        return float(out.split()[0]) / 1024
    except Exception:
        return 999.0


# ---------------- 素材 ----------------

def fetch(url, dest):
    """data URL 或 http(s) 地址存成文件"""
    if url.startswith("data:"):
        head, _, b64 = url.partition(",")
        if ";base64" not in head:
            raise ValueError("data URL 要用 base64")
        with open(dest, "wb") as f:
            f.write(base64.b64decode(b64))
        return dest
    if url.startswith(("http://", "https://")):
        with urllib.request.urlopen(url, timeout=120) as r, open(dest, "wb") as f:
            shutil.copyfileobj(r, f)
        return dest
    raise ValueError("素材地址只支持 data URL 或 http(s) 地址（自部署版没有 mm_file://）")


def probe(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", path],
                         capture_output=True, text=True).stdout
    j = json.loads(out or "{}")
    streams = j.get("streams", [])
    v = next((s for s in streams if s.get("codec_type") == "video"), {})
    return {"duration": float(j.get("format", {}).get("duration") or 0), "audio": any(s.get("codec_type") == "audio" for s in streams),
            "w": v.get("width"), "h": v.get("height")}


def norm_video(src, dest):
    """参考视频统一成 24 帧、2–15 秒、带声音轨（没有就补静音），H3 的参考视频要这样"""
    info = probe(src)
    d = info["duration"] or 2
    vf = "fps=24,setsar=1,scale=trunc(iw/2)*2:trunc(ih/2)*2"
    if d < 2:
        vf += f",tpad=stop_mode=clone:stop_duration={2 - d + 0.1:.2f}"
    cmd = ["ffmpeg", "-v", "error", "-y", "-i", src]
    if not info["audio"]:
        cmd += ["-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo"]
    cmd += ["-map", "0:v:0", "-map", "0:a:0" if info["audio"] else "1:a:0", "-vf", vf, "-af", "apad", "-t", f"{min(15, max(2, d)):.3f}",
            "-c:v", "libx264", "-crf", "16", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", dest]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError("参考视频转换失败：" + r.stderr[-600:])
    return info


TAGS = [(r"参考视频\s*(\d+)", "Video"), (r"参考图片\s*(\d+)|参考图\s*(\d+)|图片\s*(\d+)", "Picture"), (r"参考音频\s*(\d+)|音频\s*(\d+)", "Audio")]


def tag_prompt(text, n_img, n_vid, n_aud):
    for pat, kind in TAGS:
        text = re.sub(pat, lambda m: f"<{kind} {next(g for g in m.groups() if g)}>", text)
    missing = [f"<Video {i + 1}>" for i in range(n_vid) if f"<Video {i + 1}>" not in text]
    missing += [f"<Picture {i + 1}>" for i in range(n_img) if f"<Picture {i + 1}>" not in text]
    missing += [f"<Audio {i + 1}>" for i in range(n_aud) if f"<Audio {i + 1}>" not in text]
    if missing:
        text = "参考素材：" + "、".join(missing) + "。\n" + text
    return text


RATIO = {"21:9": (21, 9), "16:9": (16, 9), "4:3": (4, 3), "1:1": (1, 1), "3:4": (3, 4), "9:16": (9, 16)}
RES_SHORT = {"480P": 480, "720P": 720, "768P": 768, "1080P": 1080, "2K": 1440}


def size_for(ratio, resolution, video_wh):
    if ratio in RATIO:
        a, b = RATIO[ratio]
    elif video_wh and video_wh[0] and video_wh[1]:
        a, b = video_wh
    else:
        a, b = 9, 16
    short = min(MAX_SHORT, RES_SHORT.get(str(resolution or "768P").upper(), 768))
    snap = lambda x: max(32, int(round(x / 32)) * 32)
    if a >= b:
        return snap(short * a / b), snap(short)
    return snap(short), snap(short * b / a)


def frames_for(seconds):
    n = max(5, round(float(seconds) * 24))
    return n + (5 - n % 17) % 17


# ---------------- 生成 ----------------

def graph(t):
    imgs, vids, auds = t["images"], t["videos"], t["audios"]
    g = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": FILES["unet"], "weight_dtype": "default"}},
        "3": {"class_type": "CLIPLoader", "inputs": {"clip_name": FILES["clip"], "type": "minimax", "device": "default"}},
        "4": {"class_type": "VAELoader", "inputs": {"vae_name": FILES["vae"]}},
        "5": {"class_type": "VAELoader", "inputs": {"vae_name": FILES["audio_vae"]}},
        "10": {"class_type": "RandomNoise", "inputs": {"noise_seed": t["seed"]}},
        "12": {"class_type": "KSamplerSelect", "inputs": {"sampler_name": "res_multistep"}},
        "15": {"class_type": "VAEDecode", "inputs": {"samples": ["14", 0], "vae": ["4", 0]}},
        "16": {"class_type": "VAEDecodeAudio", "inputs": {"samples": ["14", 0], "vae": ["5", 0]}},
        "17": {"class_type": "CreateVideo", "inputs": {"images": ["15", 0], "audio": ["16", 0], "fps": 24}},
        "18": {"class_type": "SaveVideo", "inputs": {"video": ["17", 0], "filename_prefix": f"h3/{t['id']}", "format": "mp4", "format.codec": "h264"}},
    }
    ref = {"clip": ["3", 0], "vae": ["4", 0], "audio_vae": ["5", 0], "prompt": t["prompt"], "width": t["width"], "height": t["height"],
           "length": t["length"], "ref_image_size": t["ref_size"]}
    for i, name in enumerate(imgs):
        g[f"i{i}"] = {"class_type": "LoadImage", "inputs": {"image": name}}
        ref[f"ref_images.ref_image_{i}"] = [f"i{i}", 0]
    for i, name in enumerate(vids):
        g[f"v{i}"] = {"class_type": "LoadVideo", "inputs": {"file": name}}
        g[f"vc{i}"] = {"class_type": "GetVideoComponents", "inputs": {"video": [f"v{i}", 0]}}
        ref[f"ref_videos.ref_video_{i}"] = [f"vc{i}", 0]
        ref[f"ref_video_audios.ref_video_audio_{i}"] = [f"vc{i}", 1]
    for i, name in enumerate(auds):
        g[f"a{i}"] = {"class_type": "LoadAudio", "inputs": {"audio": name}}
        ref[f"ref_audios.ref_audio_{i}"] = [f"a{i}", 0]
    g["9"] = {"class_type": "MiniMaxH3ReferenceToVideo", "inputs": ref}
    model = ["1", 0]
    if t["turbo"]:
        g["2"] = {"class_type": "LoraLoaderModelOnly", "inputs": {"model": ["1", 0], "lora_name": FILES["turbo_lora"], "strength_model": 1.0}}
        model = ["2", 0]
    g["11"] = {"class_type": "BasicGuider", "inputs": {"model": model, "conditioning": ["9", 0]}}
    g["13"] = {"class_type": "BasicScheduler", "inputs": {"model": model, "scheduler": "simple", "steps": 4 if t["turbo"] else STEPS, "denoise": 1.0}}
    g["14"] = {"class_type": "SamplerCustomAdvanced", "inputs": {"noise": ["10", 0], "guider": ["11", 0], "sampler": ["12", 0], "sigmas": ["13", 0], "latent_image": ["9", 1]}}
    return g


def run(tid):
    t = TASKS[tid]
    # 显卡被别的程序占着就等（同一张卡上可能还有别的 ComfyUI）
    waited = 0
    while free_gb() < NEED_GB:
        set_task(tid, message=f"显卡被别的程序占着（空闲 {free_gb():.0f}G），排队等它空出来")
        time.sleep(20)
        waited += 20
        if waited > 3600:
            raise RuntimeError(f"等了 1 小时显卡还没空出 {NEED_GB:.0f}G，先不跑了")
    set_task(tid, status="running", message="准备素材")
    ensure_comfy()
    vids = []
    video_wh = None
    for i, src in enumerate(t["video_src"]):
        name = f"{tid}_v{i}.mp4"
        info = norm_video(src, os.path.join(ROOT, "in", name))
        video_wh = video_wh or (info["w"], info["h"])
        vids.append(name)
    imgs = []
    for i, src in enumerate(t["image_src"]):
        name = f"{tid}_i{i}{os.path.splitext(src)[1] or '.png'}"
        shutil.copy(src, os.path.join(ROOT, "in", name))
        imgs.append(name)
    auds = []
    for i, src in enumerate(t["audio_src"]):
        name = f"{tid}_a{i}{os.path.splitext(src)[1] or '.mp3'}"
        shutil.copy(src, os.path.join(ROOT, "in", name))
        auds.append(name)
    w, h = size_for(t["ratio"], t["resolution"], video_wh)
    job = {**t, "images": imgs, "videos": vids, "audios": auds, "width": w, "height": h, "length": frames_for(t["duration"]),
           "prompt": tag_prompt(t["text"], len(imgs), len(vids), len(auds))}
    log("run", tid, t["model"], f"{w}x{h}", job["length"], "seed", t["seed"], "ref", t["ref_size"], "turbo" if t["turbo"] else f"{STEPS}steps", len(imgs), len(vids), len(auds))
    r = comfy_post("/prompt", {"prompt": graph(job), "client_id": str(uuid.uuid4())})
    if r.get("node_errors"):
        raise RuntimeError("ComfyUI 节点报错：" + json.dumps(r["node_errors"], ensure_ascii=False)[:1500])
    pid = r["prompt_id"]
    set_task(tid, message="生成中")
    t0 = time.time()
    while True:
        time.sleep(8)
        hist = comfy_get(f"/history/{pid}").get(pid)
        if hist:
            st = hist.get("status", {})
            if st.get("status_str") == "error":
                msgs = [m for m in st.get("messages", []) if m[0] == "execution_error"]
                raise RuntimeError("生成失败：" + json.dumps(msgs, ensure_ascii=False)[:1500])
            break
        with LOCK:
            TASKS[tid]["progress"] = comfy_step()
        if time.time() - t0 > 3 * 3600:
            raise RuntimeError("3 小时还没出来，停在 " + str(comfy_step()))
    files = sorted(glob.glob(os.path.join(ROOT, "out", "h3", f"{tid}*.mp4")), key=os.path.getmtime)
    if not files:
        raise RuntimeError("跑完了但没找到输出文件")
    out = os.path.join(ROOT, "done", f"{tid}.mp4")
    if t["audio"]:
        shutil.move(files[-1], out)
    else:
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", files[-1], "-an", "-c:v", "copy", out], check=True)
        os.remove(files[-1])
    finish_task(tid, t0)
    log("done", tid, round(time.time() - t0), "s")


def worker():
    while True:
        tid = Q.get()
        try:
            run(tid)
        except Exception as e:  # noqa: BLE001
            log("ERROR", tid, traceback.format_exc()[-1500:])
            try:
                set_task(tid, status="failed", error=str(e)[:1500], finished=time.time())
            except Exception as se:  # noqa: BLE001
                log("ERROR", tid, "set_task_failed", str(se)[:500])
        finally:
            try:
                shutil.rmtree(os.path.join(ROOT, "tasks", tid), ignore_errors=True)
                for f in glob.glob(os.path.join(ROOT, "in", f"{tid}_*")):
                    try:
                        os.remove(f)
                    except OSError:
                        pass
            except Exception:
                pass
            if Q.empty():
                # 没活了：模型移出显存，卡还给同机别的程序；ComfyUI 进程留着，下次不用重启
                try:
                    comfy_post("/free", {"unload_models": True, "free_memory": True})
                except Exception:
                    pass


# ---------------- HTTP ----------------

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def send_json(self, code, obj):
        b = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def err(self, code, msg):
        self.send_json(code, {"base_resp": {"status_code": code, "status_msg": msg}, "error": {"message": msg}})

    def authed(self):
        if not KEY:
            return True
        if self.headers.get("Authorization", "") == f"Bearer {KEY}":
            return True
        self.err(401, "API Key 不对")
        return False

    def do_GET(self):
        p = self.path.split("?")[0]
        if p == "/health":
            return self.send_json(200, {"ok": True, "comfy": comfy_up(), "queue": Q.qsize(), "free_gb": round(free_gb(), 1), "max_short": MAX_SHORT, "steps": STEPS})
        m = re.fullmatch(r"/files/([\w-]+)\.mp4", p)
        if m:
            f = os.path.join(ROOT, "done", f"{m.group(1)}.mp4")
            if not os.path.exists(f):
                return self.err(404, "文件不存在")
            size = os.path.getsize(f)
            self.send_response(200)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Content-Length", str(size))
            self.end_headers()
            with open(f, "rb") as fh:
                shutil.copyfileobj(fh, self.wfile)
            return
        m = re.fullmatch(r"/v2/query/video_generation/([\w-]+)", p)
        if m:
            if not self.authed():
                return
            with LOCK:
                raw_t = TASKS.get(m.group(1))
                t = dict(raw_t) if raw_t else None
            if not t:
                return self.err(404, "任务不存在")
            task = {"id": m.group(1), "status": t["status"], "progress": t.get("progress"), "message": t.get("message"), "model": t.get("model")}
            if t["status"] == "succeeded":
                task["content"] = {"url": f"http://{self.headers.get('Host', f'127.0.0.1:{PORT}')}/files/{m.group(1)}.mp4"}
            if t["status"] == "failed":
                task["error"] = {"message": t.get("error") or "生成失败"}
            return self.send_json(200, {"task": task, "base_resp": {"status_code": 0, "status_msg": "success"}})
        self.err(404, "没有这个接口")

    def do_POST(self):
        p = self.path.split("?")[0]
        if p != "/v2/video_generation":
            return self.err(404, "没有这个接口")
        if not self.authed():
            return
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0 or n > MAX_BODY:
            return self.err(413, "请求体为空或超过 90MB")
        try:
            body = json.loads(self.rfile.read(n))
        except Exception:
            return self.err(400, "请求体不是 JSON")
        tid = uuid.uuid4().hex[:16]
        d = os.path.join(ROOT, "tasks", tid)
        os.makedirs(d, exist_ok=True)
        text, images, videos, audios = [], [], [], []
        try:
            for i, c in enumerate(body.get("content") or []):
                typ, role = c.get("type"), c.get("role")
                if role in ("first_frame", "last_frame"):
                    raise ValueError("自部署版只装了参考模式（Ref2VA），不支持首帧/尾帧；请用参考图和参考视频")
                if typ == "text":
                    text.append(str(c.get("text") or ""))
                elif typ == "image_url":
                    url = (c.get("image_url") or {}).get("url", "")
                    ext = ".jpg" if "jpeg" in url[:40] or "jpg" in url[:40] else ".png"
                    images.append(fetch(url, os.path.join(d, f"img{i}{ext}")))
                elif typ == "video_url":
                    videos.append(fetch((c.get("video_url") or {}).get("url", ""), os.path.join(d, f"vid{i}.mp4")))
                elif typ == "audio_url":
                    audios.append(fetch((c.get("audio_url") or {}).get("url", ""), os.path.join(d, f"aud{i}.mp3")))
            if not "".join(text).strip():
                raise ValueError("缺少文字描述（content 里的 text）")
            if len(images) > 9 or len(videos) > 3 or len(audios) > 3:
                raise ValueError("参考图最多 9 张，参考视频、参考音频最多各 3 个")
            dur = float(body.get("duration") or 5)
            if not 2 <= dur <= 15:
                raise ValueError("时长要在 2–15 秒之间")
        except Exception as e:  # noqa: BLE001
            shutil.rmtree(d, ignore_errors=True)
            return self.err(400, str(e))
        model = str(body.get("model") or "MiniMax-H3")
        seed = body.get("seed")
        with LOCK:
            TASKS[tid] = {"status": "queued", "error": None, "created": time.time(), "finished": None, "model": model, "progress": None,
                          "message": "排队中", "id": tid, "text": "\n".join(text), "image_src": images, "video_src": videos, "audio_src": audios,
                          "duration": dur, "ratio": body.get("ratio") or "adaptive", "resolution": body.get("resolution") or "768P",
                          "audio": body.get("generate_audio", True) is not False, "turbo": "turbo" in model.lower(),
                          "seed": int(seed) if seed is not None else random.randint(0, 2**31 - 1),
                          "ref_size": body.get("ref_image_size") if body.get("ref_image_size") in ("match", "max") else REF_SIZE}
        try:
            save_tasks(strict=True)
        except Exception as e:  # noqa: BLE001
            # 任务记录写不进磁盘就不收这个任务：撤掉内存里的记录、清掉素材，返回 500，不能回 200 让客户端以为已受理
            with LOCK:
                TASKS.pop(tid, None)
            shutil.rmtree(d, ignore_errors=True)
            log("ERROR", "submit_persist_failed", tid, str(e)[:500])
            return self.err(500, "任务记录写不进磁盘，这个任务没有受理，请检查磁盘后重试")
        Q.put(tid)
        log("submit", tid, model, f"{dur}s", len(images), len(videos), len(audios))
        self.send_json(200, {"task_id": tid, "base_resp": {"status_code": 0, "status_msg": "success"}})


if __name__ == "__main__":
    load_tasks()
    threading.Thread(target=worker, daemon=True).start()
    threading.Thread(target=persister, daemon=True).start()
    log("start", PORT, f"max_short={MAX_SHORT}", f"steps={STEPS}")
    ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
