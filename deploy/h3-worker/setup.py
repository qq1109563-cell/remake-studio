"""自部署 MiniMax H3：装 ComfyUI（没有的话）、下模型（缺哪个下哪个）。下完用 server.py 起服务。

用法（在有大显存显卡的 Linux 机器上，比如 Colab）：
  H3_ROOT=/content/h3 python3 setup.py
模型从 HuggingFace 的 Comfy-Org/MiniMax-H3 下，约 40G：
  参考视频版主模型（int8 裁剪版）21G、文字编码器 15.7G、视频 VAE 2.8G、声音 VAE 0.6G、4 步加速 LoRA 2G。
同机已经有 ComfyUI 而且模型放在它的 models 目录里的，直接复用，不重复下。
"""
import os
import subprocess
import sys
import time

ROOT = os.environ.get("H3_ROOT", "/content/h3")
COMFY_DIR = os.environ.get("COMFY_DIR", "/content/ComfyUI")
REPO = "Comfy-Org/MiniMax-H3"
NEED = [
    ("diffusion_models", "minimax_h3_ref2va_pruned_int8_convrot.safetensors"),
    ("text_encoders", "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"),
    ("vae", "minimax_h3_video_vae_int8_convrot.safetensors"),
    ("vae", "minimax_h3_audio_vae_fp32.safetensors"),
    ("loras", "minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors"),
]


def sh(cmd):
    print("+", cmd, flush=True)
    subprocess.run(cmd, shell=True, check=True)


def main():
    os.makedirs(ROOT, exist_ok=True)
    if not os.path.exists(os.path.join(COMFY_DIR, "main.py")):
        sh(f"git clone --depth 1 https://github.com/Comfy-Org/ComfyUI {COMFY_DIR}")
        sh(f"{sys.executable} -m pip install -q -r {COMFY_DIR}/requirements.txt")
    # H3 的参考视频节点要较新的 ComfyUI
    nodes = subprocess.run(f"grep -rl MiniMaxH3ReferenceToVideo {COMFY_DIR}/comfy_extras {COMFY_DIR}/comfy_api_nodes 2>/dev/null | head -1",
                           shell=True, capture_output=True, text=True).stdout.strip()
    if not nodes:
        print("警告：这个 ComfyUI 里没找到 MiniMaxH3ReferenceToVideo 节点，先在", COMFY_DIR, "里 git pull 更新", flush=True)
    from huggingface_hub import hf_hub_download

    t0 = time.time()
    for sub, name in NEED:
        have = [p for p in (os.path.join(COMFY_DIR, "models", sub, name), os.path.join(ROOT, sub, name)) if os.path.exists(p)]
        if have:
            print("已有", have[0], flush=True)
            continue
        p = hf_hub_download(REPO, f"{sub}/{name}", local_dir=ROOT)
        print("下好", p, round(time.time() - t0), "秒", flush=True)
    print("SETUP_OK", flush=True)


if __name__ == "__main__":
    main()
