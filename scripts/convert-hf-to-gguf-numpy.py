#!/usr/bin/env python3
"""Convert a standard Qwen2/Qwen2.5 HuggingFace safetensors model to GGUF
using only numpy + safetensors (no torch / transformers required).

Used to bring the locally fine-tuned `jindy-local` weights into llama.cpp
without any network access. Output is F16 GGUF; run `llama-quantize` afterwards
to produce Q4_K_M etc.

Usage:
  python3 convert-hf-to-gguf-numpy.py \
      --src /path/to/fused/jindy-local-f16 \
      --tokenizer /path/to/fused/jindy-local-q8/tokenizer.json \
      --out /path/to/jindy-local-f16.gguf
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
from safetensors import safe_open

# gguf-py ships with llama.cpp; allow pointing at an external checkout.
GGUF_PY = Path.home() / ".local/share/strata/install/third_party/llama.cpp/gguf-py"
if GGUF_PY.exists():
    sys.path.insert(0, str(GGUF_PY))
import gguf  # noqa: E402


def load_config(src: Path) -> dict:
    return json.loads((src / "config.json").read_text(encoding="utf-8"))


def write_vocab(writer: gguf.GGUFWriter, src: Path, tokenizer_path: Path, cfg: dict) -> None:
    tok = json.loads(tokenizer_path.read_text(encoding="utf-8"))
    vocab_size = int(cfg.get("vocab_size", 151936))
    base_vocab = tok["model"]["vocab"]
    inv = {int(i): str(t) for t, i in base_vocab.items()}
    added = tok.get("added_tokens", [])

    tokens: list[str] = []
    toktypes: list[int] = []
    for i in range(vocab_size):
        if i in inv:
            tokens.append(inv[i])
            toktypes.append(gguf.TokenType.NORMAL)
        else:
            tokens.append(f"[PAD{i}]")
            toktypes.append(gguf.TokenType.UNUSED)
    for item in added:
        idx = int(item["id"])
        if 0 <= idx < vocab_size:
            tokens[idx] = item["content"]
            toktypes[idx] = gguf.TokenType.CONTROL if item.get("special") else gguf.TokenType.USER_DEFINED

    writer.add_tokenizer_model("gpt2")
    writer.add_tokenizer_pre("qwen2")
    writer.add_token_list(tokens)
    writer.add_token_types(toktypes)

    special_vocab = gguf.SpecialVocab(src, load_merges=False)
    if tok["model"].get("merges"):
        special_vocab.merges = [m if isinstance(m, str) else " ".join(m) for m in tok["model"]["merges"]]
    special_vocab.special_token_ids = {
        "bos": int(tok["model"].get("bos_token_id", 151643)),
        "eos": int(tok["model"].get("eos_token_id", 151645)),
        "pad": int(tok["model"].get("pad_token_id", 151643)),
    }
    chat_template = src / "chat_template.jinja"
    if chat_template.exists():
        special_vocab.chat_template = chat_template.read_text(encoding="utf-8")
    special_vocab.add_to_gguf(writer)


def map_tensor_name(name: str) -> tuple[str, int | None]:
    """Map HF Qwen2 tensor name -> GGUF tensor name and block id."""
    if name == "model.embed_tokens.weight":
        return "token_embd.weight", None
    if name == "model.norm.weight":
        return "output_norm.weight", None
    if name == "lm_head.weight":
        return "output.weight", None
    if not name.startswith("model.layers."):
        return "", None

    parts = name.split(".")
    bid = int(parts[2])
    suffix = ".".join(parts[3:])
    mapping = {
        "input_layernorm.weight": "attn_norm.weight",
        "post_attention_layernorm.weight": "ffn_norm.weight",
        "self_attn.q_proj.weight": "attn_q.weight",
        "self_attn.q_proj.bias": "attn_q.bias",
        "self_attn.k_proj.weight": "attn_k.weight",
        "self_attn.k_proj.bias": "attn_k.bias",
        "self_attn.v_proj.weight": "attn_v.weight",
        "self_attn.v_proj.bias": "attn_v.bias",
        "self_attn.o_proj.weight": "attn_output.weight",
        "mlp.gate_proj.weight": "ffn_gate.weight",
        "mlp.up_proj.weight": "ffn_up.weight",
        "mlp.down_proj.weight": "ffn_down.weight",
    }
    return f"blk.{bid}.{mapping[suffix]}" if suffix in mapping else "", bid


def iter_tensors(src: Path):
    shards = sorted(src.glob("model*.safetensors"))
    if not shards:
        raise FileNotFoundError(f"no safetensors shards in {src}")
    for shard in shards:
        with safe_open(str(shard), framework="np") as f:
            for key in f.keys():
                yield key, f.get_tensor(key)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True, type=Path)
    ap.add_argument("--tokenizer", required=True, type=Path)
    ap.add_argument("--out", required=True, type=Path)
    ap.add_argument("--name", default="jindy-local")
    args = ap.parse_args()

    cfg = load_config(args.src)
    if cfg.get("model_type") not in ("qwen2", "qwen3"):
        raise ValueError(f"unsupported model_type: {cfg.get('model_type')}")
    arch = "qwen2" if cfg["model_type"] == "qwen2" else "qwen3"

    args.out.parent.mkdir(parents=True, exist_ok=True)
    writer = gguf.GGUFWriter(str(args.out), arch)
    writer.add_type(gguf.GGUFType.MODEL)
    writer.add_name(args.name)
    writer.add_context_length(int(cfg.get("max_position_embeddings", 32768)))
    writer.add_embedding_length(int(cfg["hidden_size"]))
    writer.add_block_count(int(cfg["num_hidden_layers"]))
    writer.add_feed_forward_length(int(cfg["intermediate_size"]))
    writer.add_rope_freq_base(float(cfg.get("rope_theta", 1000000.0)))
    writer.add_rope_dimension_count(int(cfg["hidden_size"]) // int(cfg["num_attention_heads"]))
    writer.add_head_count(int(cfg["num_attention_heads"]))
    writer.add_head_count_kv(int(cfg["num_key_value_heads"]))
    writer.add_layer_norm_rms_eps(float(cfg.get("rms_norm_eps", 1e-6)))
    writer.add_file_type(gguf.LlamaFileType.MOSTLY_F16)
    write_vocab(writer, args.src, args.tokenizer, cfg)

    count = 0
    embed = None
    has_output = False
    for name, arr in iter_tensors(args.src):
        if name == "model.embed_tokens.weight":
            embed = arr
        new_name, _ = map_tensor_name(name)
        if new_name == "output.weight":
            has_output = True
        if not new_name:
            print(f"skip unmapped tensor: {name}", file=sys.stderr)
            continue
        # 1D norms / biases stay F32, matching llama.cpp's converter; others F16.
        if arr.ndim <= 1 or new_name.endswith("_norm.weight") or new_name.endswith("_norm.bias"):
            data = np.ascontiguousarray(arr, dtype=np.float32)
            qtype = gguf.GGMLQuantizationType.F32
        else:
            data = np.ascontiguousarray(arr, dtype=np.float16)
            qtype = gguf.GGMLQuantizationType.F16
        writer.add_tensor(new_name, data, raw_dtype=qtype)
        count += 1

    # Tied output head: Qwen2.5 shares embed_tokens with lm_head.
    if embed is not None and not has_output:
        writer.add_tensor("output.weight", np.ascontiguousarray(embed, dtype=np.float16),
                          raw_dtype=gguf.GGMLQuantizationType.F16)
        count += 1

    writer.write_header_to_file()
    writer.write_kv_data_to_file()
    writer.write_tensors_to_file()
    writer.close()
    print(f"wrote {args.out} ({count} tensors, {args.out.stat().st_size / 1e9:.2f} GB)")


if __name__ == "__main__":
    main()
