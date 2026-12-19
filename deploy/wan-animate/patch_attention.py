# 给官方 Wan2.2 代码打补丁：没有 flash_attn 时改用 PyTorch 自带的 scaled_dot_product_attention。
# 原因：flash_attn 没有 Blackwell（sm_120）+ Python 3.13 的现成包，现编译要几个小时。
# 用法：python patch_attention.py /content/ra/Wan2.2   （重复执行没关系）
import sys, pathlib

p = pathlib.Path(sys.argv[1]) / "wan/modules/attention.py"
s = p.read_text(encoding="utf-8")
if "_sdpa_attention" in s:
    print("PATCH_ALREADY")
else:
  s = s.replace("def flash_attention(", "def _flash_attention_orig(", 1)
  s += '''

def _sdpa_attention(q, k, v, q_lens=None, k_lens=None, dropout_p=0., softmax_scale=None, q_scale=None,
                    causal=False, window_size=(-1, -1), deterministic=False, dtype=torch.bfloat16, version=None):
    """q/k/v: [B, L, N, C]，和 flash_attention 一样；padding 用 k_lens 做掩码。"""
    import torch.nn.functional as F
    out_dtype = q.dtype
    half = (torch.float16, torch.bfloat16)
    if q.dtype not in half:
        q, k, v = q.to(dtype), k.to(dtype), v.to(dtype)
    if q_scale is not None:
        q = q * q_scale
    lq, lk = q.size(1), k.size(1)
    qt, kt, vt = q.transpose(1, 2), k.transpose(1, 2), v.transpose(1, 2)
    if kt.size(1) != qt.size(1):
        rep = qt.size(1) // kt.size(1)
        kt, vt = kt.repeat_interleave(rep, 1), vt.repeat_interleave(rep, 1)
    mask = None
    if k_lens is not None:
        kl = torch.as_tensor(k_lens, device=q.device)
        if bool((kl < lk).any()):
            mask = (torch.arange(lk, device=q.device)[None, :] < kl[:, None])[:, None, None, :]
    out = F.scaled_dot_product_attention(qt, kt, vt, attn_mask=mask, dropout_p=dropout_p,
                                         is_causal=bool(causal) and mask is None, scale=softmax_scale)
    out = out.transpose(1, 2).contiguous()
    if q_lens is not None:
        ql = torch.as_tensor(q_lens, device=q.device)
        if bool((ql < lq).any()):
            keep = (torch.arange(lq, device=q.device)[None, :] < ql[:, None])[:, :, None, None]
            out = out * keep
    return out.to(out_dtype)


def flash_attention(*args, **kwargs):
    if FLASH_ATTN_2_AVAILABLE or FLASH_ATTN_3_AVAILABLE:
        return _flash_attention_orig(*args, **kwargs)
    return _sdpa_attention(*args, **kwargs)
'''
  p.write_text(s, encoding="utf-8")
  print("PATCH_OK")

# 换人模型的表情模块（face_blocks.py）也直接调了 flash_attn_func，没有时换成同样排布的 SDPA
fb = pathlib.Path(sys.argv[1]) / "wan/modules/animate/face_blocks.py"
t = fb.read_text(encoding="utf-8")
if "_sdpa_bsad" in t:
    print("FACE_PATCH_ALREADY")
else:
    t = t.replace("    flash_attn_func = None\n", """    flash_attn_func = None


def _sdpa_bsad(q, k, v):
    # 输入输出都是 [b, s, heads, d]，和 flash_attn_func 一样
    import torch.nn.functional as _F
    return _F.scaled_dot_product_attention(q.transpose(1, 2), k.transpose(1, 2), v.transpose(1, 2)).transpose(1, 2).contiguous()
""", 1)
    assert "_sdpa_bsad" in t, "face_blocks.py 结构变了，补丁没打上"
    t = t.replace("x = flash_attn_func(", "x = (flash_attn_func or _sdpa_bsad)(")
    fb.write_text(t, encoding="utf-8")
    print("FACE_PATCH_OK")
