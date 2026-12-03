#!/bin/sh
# Container entrypoint: materialise key files from Fly secrets, seed the data disk, run monitor + server.
set -eu
CFG="$HOME/.config/hazard"
mkdir -p "$CFG" "$HAZARD_DATA_DIR" "$HAZARD_MONITOR_DATA_DIR"
chmod 700 "$CFG"
write() { # $1 = secret variable name, $2 = file; secrets hold the whole file, base64-encoded
  eval "v=\${$1:-}"
  if [ -n "$v" ]; then printf '%s' "$v" | base64 -d > "$CFG/$2"; chmod 600 "$CFG/$2"; fi
}
write HAZARD_DESKS_ENV_B64 desks.env
write HAZARD_GATEWAY_ENV_B64 gateway.env
write HAZARD_WATCH_ENV_B64 watch.env
write HAZARD_RECLAIM_ENV_B64 reclaim.env
write HAZARD_LLM_ENV_B64 llm.env
# first boot: seed scan data shipped in the image (never overwrite what the monitor has collected since)
for f in packages/monitor/data/*; do [ -e "$HAZARD_MONITOR_DATA_DIR/$(basename "$f")" ] || cp "$f" "$HAZARD_MONITOR_DATA_DIR/"; done
[ -e "$HAZARD_DATA_DIR/activity.json" ] || cp packages/agents/data/activity.json "$HAZARD_DATA_DIR/" 2>/dev/null || true
node --import tsx packages/monitor/src/cli.ts --interval-min 30 &
exec node --import tsx packages/agents/src/demoServer.ts
