#!/usr/bin/env bash
set -euo pipefail

# Setup script to configure a user's Hermes Agent backend for Hermes-IDE.
# 1. Verifies `hermes` CLI is installed
# 2. Configures ~/.hermes/config.yaml to point at the Hermes-IDE model bridge
# 3. Starts `hermes serve` on 0.0.0.0:9119 (prompting for username/password on first run)

BRIDGE_URL="${1:-http://127.0.0.1:8083/v1}"
HERMES_PORT="${HERMES_PORT:-9119}"
HERMES_HOST="${HERMES_HOST:-0.0.0.0}"
CONFIG_FILE="${HOME}/.hermes/config.yaml"

if ! command -v hermes >/dev/null 2>&1; then
  echo "Error: 'hermes' CLI is not installed or not on PATH."
  echo "Install Hermes Agent first, then re-run this script."
  exit 1
fi

mkdir -p "${HOME}/.hermes"

if [ -f "${CONFIG_FILE}" ]; then
  cp "${CONFIG_FILE}" "${CONFIG_FILE}.bak.$(date +%Y%m%d%H%M%S)"
fi

python3 - "${CONFIG_FILE}" "${BRIDGE_URL}" <<'PY'
import sys, pathlib, re

cfg_path = pathlib.Path(sys.argv[1])
bridge_url = sys.argv[2]

if not cfg_path.exists():
    cfg_path.write_text(
        f"model:\n"
        f"  default: kilo-auto/free\n"
        f"  provider: custom\n"
        f"  base_url: {bridge_url}\n",
        encoding="utf-8",
    )
    sys.exit(0)

text = cfg_path.read_text(encoding="utf-8")

# Update top-level model.base_url / model.default / model.provider if present
if re.search(r"^model:\s*$", text, re.M):
    text = re.sub(r"(^model:\s*\n(?:[ \t]+.*\n)*?[ \t]+base_url:\s*).*$", rf"\g<1>{bridge_url}", text, count=1, flags=re.M)
    text = re.sub(r"(^model:\s*\n(?:[ \t]+.*\n)*?[ \t]+provider:\s*).*$", r"\g<1>custom", text, count=1, flags=re.M)
    text = re.sub(r"(^model:\s*\n(?:[ \t]+.*\n)*?[ \t]+default:\s*).*$", r"\g<1>kilo-auto/free", text, count=1, flags=re.M)
else:
    text = (
        f"model:\n"
        f"  default: kilo-auto/free\n"
        f"  provider: custom\n"
        f"  base_url: {bridge_url}\n\n" + text
    )

cfg_path.write_text(text, encoding="utf-8")
PY

LAN_IP=$(hostname -I 2>/dev/null | awk '{print $1}' || true)
echo ""
echo "Configured ${CONFIG_FILE} -> base_url=${BRIDGE_URL}"
echo ""
echo "Starting Hermes backend on ${HERMES_HOST}:${HERMES_PORT}..."
echo "  - If this is your first time on 0.0.0.0, choose [1] Username & password when prompted."
echo "  - In Hermes-IDE, click 'Connect to Hermes' and enter:"
echo "      URL:  ws://${LAN_IP:-127.0.0.1}:${HERMES_PORT}/api/ws"
echo "      Auth: <username>:<password>"
echo ""

exec hermes serve --skip-build --host "${HERMES_HOST}" --port "${HERMES_PORT}"

