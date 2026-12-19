# 原片换人（Wan2.2-Animate 替换模式），一次加载模型、逐段生成。
# 用法：python run_batch.py jobs.json
# jobs.json：{"repo": "/content/ra/Wan2.2", "ckpt": "/content/ra/Wan2.2-Animate-14B", "area": [960, 540], "w_len": 10, "h_len": 20,
#             "items": [{"id": "s1", "video": "/x/s1.mp4", "ref": "/x/ref.png", "out": "/x/s1_out.mp4"}]}
# 每段可以单独给遮罩参数：w_len、h_len（越大越贴人形）、iterations、k（越大遮罩往外扩得越多）
# 进度写到 jobs.json 同目录的 progress.json：{"phase", "item", "done": [...], "error", "secs": {...}}
import json, math, os, subprocess, sys, time, traceback

jobs_file = sys.argv[1]
J = json.load(open(jobs_file, encoding="utf-8"))
DIR = os.path.dirname(os.path.abspath(jobs_file))
REPO, CKPT = J["repo"], J["ckpt"]
AREA = J.get("area", [960, 540])
# 遮罩形状：w_len/h_len 越大越贴人形（官方示例是 1/1，等于整个人物框，近景里几乎是整幅画面，会把背景里的人和东西也重画）
W_LEN, H_LEN = J.get("w_len", 10), J.get("h_len", 20)
prog = {"phase": "start", "item": None, "done": [], "error": None, "secs": {}, "started": time.time()}


def save(**k):
    prog.update(k, time=time.time())
    tmp = os.path.join(DIR, "progress.json.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(prog, f, ensure_ascii=False)
    os.replace(tmp, os.path.join(DIR, "progress.json"))


def log(*a):
    with open(os.path.join(DIR, "batch.log"), "a", encoding="utf-8") as f:
        f.write(time.strftime("%H:%M:%S ") + " ".join(str(x) for x in a) + "\n")


def frames_of(path):
    import cv2
    cap = cv2.VideoCapture(path)
    n = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    cap.release()
    return n


def clip_len_for(n):
    """每段最多 81 帧、段间重叠 1 帧；段数最少，每段一样长（长度要是 4k+1）。"""
    k = max(1, math.ceil((n - 1) / 80))
    need = math.ceil((n - 1) / k) + 1
    return 4 * math.ceil((need - 1) / 4) + 1


try:
    # 1) 预处理：抽姿态、脸、人物遮罩和背景（替换模式）
    pre_dir = os.path.join(REPO, "wan/modules/animate/preprocess")
    for it in J["items"]:
        proc = os.path.join(DIR, it["id"], "proc")
        if os.path.exists(os.path.join(proc, "src_mask.mp4")):
            continue
        save(phase="preprocess", item=it["id"])
        t0 = time.time()
        r = subprocess.run([sys.executable, "preprocess_data.py", "--ckpt_path", os.path.join(CKPT, "process_checkpoint"),
                            "--video_path", it["video"], "--refer_path", it["ref"], "--save_path", proc,
                            "--resolution_area", str(AREA[0]), str(AREA[1]),
                            "--iterations", str(it.get("iterations", 3)), "--k", str(it.get("k", 7)),
                            "--w_len", str(it.get("w_len", W_LEN)), "--h_len", str(it.get("h_len", H_LEN)), "--replace_flag"],
                           cwd=pre_dir, capture_output=True, text=True)
        log("preprocess", it["id"], r.returncode, (r.stdout + r.stderr)[-1500:])
        if r.returncode != 0 or not os.path.exists(os.path.join(proc, "src_mask.mp4")):
            raise RuntimeError(f"预处理 {it['id']} 失败：{(r.stdout + r.stderr)[-1200:]}")
        prog["secs"][f"pre_{it['id']}"] = round(time.time() - t0)

    # 2) 加载模型（只加载一次）
    save(phase="loading", item=None)
    t0 = time.time()
    sys.path.insert(0, REPO)
    os.chdir(REPO)
    import torch
    import wan
    from wan.configs import WAN_CONFIGS
    from wan.utils.utils import save_video

    cfg = WAN_CONFIGS["animate-14B"]
    model = wan.WanAnimate(config=cfg, checkpoint_dir=CKPT, device_id=0, rank=0, t5_fsdp=False, dit_fsdp=False,
                           use_sp=False, t5_cpu=True, convert_model_dtype=True, use_relighting_lora=True)
    prog["secs"]["load"] = round(time.time() - t0)
    log("model loaded", prog["secs"]["load"], "s")

    # 3) 逐段生成
    for it in J["items"]:
        if os.path.exists(it["out"]):
            prog["done"].append(it["id"])
            continue
        proc = os.path.join(DIR, it["id"], "proc")
        n = frames_of(os.path.join(proc, "src_pose.mp4"))
        cl = clip_len_for(n)
        save(phase="generating", item=it["id"], frames=n, clip_len=cl)
        log("generate", it["id"], "frames", n, "clip_len", cl)
        t0 = time.time()
        video = model.generate(src_root_path=proc, replace_flag=True, refert_num=1, clip_len=cl, shift=cfg.sample_shift,
                               sample_solver="unipc", sampling_steps=cfg.sample_steps, guide_scale=cfg.sample_guide_scale,
                               seed=J.get("seed", 42), offload_model=True)
        save_video(tensor=video[None], save_file=it["out"], fps=cfg.sample_fps, nrow=1, normalize=True, value_range=(-1, 1))
        del video
        torch.cuda.empty_cache()
        prog["secs"][it["id"]] = round(time.time() - t0)
        prog["done"].append(it["id"])
        log("done", it["id"], prog["secs"][it["id"]], "s")
        save()
    save(phase="done", item=None)
except Exception as e:  # noqa: BLE001
    log("ERROR", traceback.format_exc())
    save(phase="error", error=f"{type(e).__name__}: {e}"[:2000], tb=traceback.format_exc()[-2500:])
