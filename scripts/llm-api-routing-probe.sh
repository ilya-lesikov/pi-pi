#!/usr/bin/env bash
# Sends one request to the Flant LLM API gateway with OpenRouter provider routing
# and an x-session-id header, and prints which upstream actually served it.
# The gateway's response headers reveal whether it forwarded the routing and the
# session header; the provider name in the body reveals which deployment answered.
#
# Usage: LLM_API_KEY=... scripts/llm-api-routing-probe.sh [model]
# Default model: moonshotai/kimi-k3.1-pro (no gateway-side pinned deployment).
set -euo pipefail

: "${LLM_API_KEY:?set LLM_API_KEY to the gateway key}"
model="${1:-moonshotai/kimi-k3.1-pro}"
session="probe-$(date +%s)"

# Pin to the maker the way flant-infra.ts maps it, then forbid fallbacks.
# Same derivation as flant-infra.ts: the maker is the namespace of the OpenRouter id.
maker=$(node -e '
  const id = process.argv[1];
  const m = id.replace(/^zdr\//, "").replace(/-official$/, "");
  const ns = m.includes("/") ? m.split("/")[0]
    : /^claude-/.test(m) ? "anthropic"
    : /^gpt-|^o3-/.test(m) ? "openai"
    : /^kimi-/.test(m) ? "moonshotai"
    : /^minimax-/.test(m) ? "minimax"
    : /^qwen/.test(m) ? "qwen"
    : /^deepseek-/.test(m) ? "deepseek"
    : /^grok-/.test(m) ? "x-ai"
    : /^gemini-/.test(m) ? "google"
    : "";
  process.stdout.write(ns);
' "$model")
[ -n "$maker" ] || { echo "no maker mapping for $model; edit the probe" >&2; exit 2; }

body=$(jq -n --arg m "$model" --arg maker "$maker" '{
  model: $m,
  messages: [{role: "user", content: "Reply with the single word OK."}],
  max_tokens: 8,
  provider: {only: [$maker], allow_fallbacks: false}
}')

echo "model=$model"
echo "maker=$maker"
echo "session=$session"
echo "---"
curl -sS --max-time 60 -X POST 'https://llm-api.flant.ru/v1/chat/completions' \
  -H "Authorization: Bearer $LLM_API_KEY" \
  -H 'Content-Type: application/json' \
  -H "x-session-id: $session" \
  -D /tmp/llm-api-probe.hdr \
  -o /tmp/llm-api-probe.json \
  -w 'http_status=%{http_code}\n' \
  -d "$body"

echo "--- response headers that reveal forwarding ---"
rg -i '^(x-session-id|x-or-|openrouter-|x-litellm-|x-provider|x-upstream|x-request-id|cf-ray|server)' /tmp/llm-api-probe.hdr | sed -E 's/^/  /' || echo "  (none of the routing/session headers came back)"
echo "--- body (provider field names the upstream that answered) ---"
jq '{provider, model, choices: [.choices[]?.message.content], usage: .usage}' /tmp/llm-api-probe.json 2>/dev/null || head -c 600 /tmp/llm-api-probe.json
echo
echo "--- interpretation ---"
echo "  routing forwarded  => body 'provider' equals '$maker' (or request rejected if upstream rejects the field)"
echo "  session forwarded   => 'x-session-id' echoes in response headers"
echo "  neither            => gateway drops client routing; the gateway-side fix (option 3) is required"
