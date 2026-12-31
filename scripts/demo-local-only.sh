#!/usr/bin/env bash
# Pure local-only inference demo: llama.cpp + self-trained Qwen2.5-3B Q4_K_M GGUF.
# Requires llama-server on 127.0.0.1:8080 (see README / docs/LOCAL_ONLY_DEMO.md).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CLI="$ROOT/dist/cli/index.js"
MODEL_FILE="${HOME}/.local/share/agentctl/models/jindy-local-q4_k_m.gguf"
LLAMA_SERVER="${LLAMA_SERVER:-/opt/homebrew/bin/llama-server}"
UI_URL="${UI_URL:-http://127.0.0.1:4173}"

echo "== 0. llama.cpp endpoint =="
if ! curl -fsS --max-time 3 http://127.0.0.1:8080/v1/models >/dev/null; then
  echo "starting llama-server with $MODEL_FILE ..."
  "$LLAMA_SERVER" -m "$MODEL_FILE" --alias jindy-local-q4 \
    --host 127.0.0.1 --port 8080 -c 2048 --n-gpu-layers 99 \
    > /tmp/agentctl-llama-server.log 2>&1 &
  for _ in $(seq 1 30); do
    curl -fsS --max-time 1 http://127.0.0.1:8080/v1/models >/dev/null && break
    sleep 0.5
  done
fi
curl -fsS --max-time 3 http://127.0.0.1:8080/v1/models | node -e \
  "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log('llamacpp models:',j.data.map(m=>m.id+' ('+m.meta.ftype+')').join(', '))})"

echo
echo "== 1. enable llamacpp provider =="
node -e '
const fs=require("fs");
const p=process.env.HOME+"/.local/share/agentctl/model-providers.json";
const j=JSON.parse(fs.readFileSync(p,"utf8"));
const lp=j.providers.find(x=>x.id==="llamacpp");
lp.enabled=true; lp.priority=15;
fs.writeFileSync(p,JSON.stringify(j,null,2)+"\n",{mode:0o600});
console.log("llamacpp enabled, priority=15");
'

echo
echo "== 2. model catalog (policy=local-only) =="
node "$CLI" models --refresh --policy local-only --json | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  const j=JSON.parse(s);
  console.log("providers:", j.providers.map(p=>p.id+"="+p.health).join(", "));
  console.log("models:", j.models.map(m=>m.id+" local="+m.local).join(", "));
  console.log("decision:", j.decision.selected?.id, "|", j.decision.reason, "| fallbackUsed=", j.decision.fallbackUsed);
  if (j.decision.fallbackUsed || !j.decision.selected?.local) process.exit(1);
})'

echo
echo "== 3. CLI real inference (policy=local-only) =="
node "$CLI" chat "用一句话解释什么是本地优先模型路由" --policy local-only --json | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  const j=JSON.parse(s);
  console.log("modelId:", j.modelId, "| fallbackUsed:", j.fallbackUsed, "| session:", j.sessionId);
  console.log("answer:", j.content);
  if (j.fallbackUsed || !String(j.modelId).startsWith("llamacpp:")) process.exit(1);
})'

echo
echo "== 4. UI API real inference (policy=local-only) =="
curl -fsS --max-time 120 -X POST "$UI_URL/api/chat" \
  -H 'content-type: application/json' \
  -d '{"prompt":"用一句话说明 llama.cpp 的 Q4_K_M 量化有什么好处","policy":"local-only","mode":"model"}' \
  | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  const j=JSON.parse(s);
  console.log("modelId:", j.message.modelId, "| fallbackUsed:", j.fallbackUsed, "| durationMs:", j.message.durationMs);
  console.log("answer:", j.message.content);
  if (j.fallbackUsed || !String(j.message.modelId).startsWith("llamacpp:")) process.exit(1);
})'

echo
echo "ALL LOCAL-ONLY CHECKS PASSED"
