# 在 Colab GPU 会话里执行（colab exec --env RS_TOKEN=... -f setup_colab.py）。
# 先 colab upload server.py 到 /content/rs/server.py。
# 装依赖（不动 Colab 自带的 torch）→ 检查接口 → 启动视频接口（后台下载、加载模型），打印 SERVER_OK。
# 本机通过 colab ssh 端口转发访问；RS_TUNNEL=cloudflare 时另开公网临时隧道。
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.request

ROOT = "/content/rs"
os.makedirs(ROOT, exist_ok=True)
try:
    print("GPU_INFO", subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader"], capture_output=True, text=True).stdout.strip())
except FileNotFoundError:
    print("GPU_INFO none")
print("DISK_FREE_GB", round(shutil.disk_usage("/content").free / 1e9))
print("RAM_GB", round(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 1e9))

r = subprocess.run([sys.executable, "-m", "pip", "install", "-q", "-U", "diffusers", "ftfy", "imageio-ffmpeg", "fastapi", "uvicorn", "hf_xet"],
                   capture_output=True, text=True)
print("pip:", r.returncode, r.stderr[-1500:])
# 检查用到的接口都在（版本不对会在这里就报出来，而不是下载完 126GB 才发现）
CHECK = """
import inspect, torch, diffusers, transformers
from diffusers import WanImageToVideoPipeline, WanTransformer3DModel
from diffusers.utils import export_to_video
assert "transformer_2" in inspect.signature(WanImageToVideoPipeline.__init__).parameters, "pipeline 没有 transformer_2"
call = inspect.signature(WanImageToVideoPipeline.__call__).parameters
for k in ("image", "num_frames", "callback_on_step_end", "negative_prompt", "guidance_scale"):
    assert k in call, "pipeline 调用缺参数 " + k
assert hasattr(WanTransformer3DModel, "enable_layerwise_casting"), "没有 enable_layerwise_casting"
assert hasattr(torch, "float8_e4m3fn"), "torch 不支持 fp8"
import imageio_ffmpeg, fastapi, uvicorn
print("API_OK torch", torch.__version__, "diffusers", diffusers.__version__, "transformers", transformers.__version__)
"""
r = subprocess.run([sys.executable, "-c", CHECK], capture_output=True, text=True)
print(r.stdout.strip(), r.stderr[-1500:])
if r.returncode != 0:
    raise SystemExit("依赖导入失败")

env = dict(os.environ, RS_TOKEN=os.environ["RS_TOKEN"], RS_ROOT=ROOT, HF_HOME=os.path.join(ROOT, "hf"))
# 重复执行时先停掉旧的服务
subprocess.run(["pkill", "-f", "uvicorn server:app"], capture_output=True)
time.sleep(1)
subprocess.Popen([sys.executable, "-m", "uvicorn", "server:app", "--host", "127.0.0.1", "--port", "8000"], cwd=ROOT, env=env,
                 stdout=open(os.path.join(ROOT, "server.log"), "a"), stderr=subprocess.STDOUT, start_new_session=True)
for _ in range(60):
    time.sleep(2)
    try:
        urllib.request.urlopen("http://127.0.0.1:8000/health", timeout=5).read()
        print("SERVER_OK")
        break
    except Exception:  # noqa: BLE001
        pass
else:
    print("服务没起来：", open(os.path.join(ROOT, "server.log")).read()[-1500:])
    raise SystemExit(1)

# 默认不开公网隧道：本机用 colab ssh 端口转发连过来（Colab 出口 IP 常被 trycloudflare 限流）。
# 需要公网地址时设 RS_TUNNEL=cloudflare。
if os.environ.get("RS_TUNNEL") == "cloudflare":
    cf = os.path.join(ROOT, "cloudflared")
    if not os.path.exists(cf):
        urllib.request.urlretrieve("https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64", cf)
        os.chmod(cf, 0o755)
    subprocess.Popen([cf, "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:8000"],
                     stdout=open(os.path.join(ROOT, "tunnel.log"), "a"), stderr=subprocess.STDOUT, start_new_session=True)
    for _ in range(60):
        time.sleep(2)
        m = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", open(os.path.join(ROOT, "tunnel.log")).read())
        if m:
            open(os.path.join(ROOT, "public_url"), "w").write(m.group(0))
            print("PUBLIC_URL", m.group(0))
            break
    else:
        print("隧道没起来：", open(os.path.join(ROOT, "tunnel.log")).read()[-1500:])
