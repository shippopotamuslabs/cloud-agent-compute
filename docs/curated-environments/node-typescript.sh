#!/bin/bash
# Curated environment: node-typescript (ENC-806)
# Node and TypeScript stack for web apps, scrapers, and automation.
#
# Execution model: CAC runs this script on a fresh clean-room VM with
# `bash -euo pipefail`, a scrubbed environment, and stdin from
# /dev/null. Keep it idempotent, non-interactive, and loud on failure:
# every install step either completes or exits nonzero.
#
# Put every file the user should keep in outbox/ inside the session workspace.
# At session end, everything in outbox/ transfers to the user unconditionally.
# Files left outside outbox/ stay temporary and are removed when the session ends.
# Living HTML documents follow the contract in the environment description:
# use window.CACBridge for state, keep one self-contained HTML file,
# and declare the data-cac-state-schema block inside the file.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  SUDO="sudo -n"
fi

$SUDO apt-get update
$SUDO apt-get install -y --no-install-recommends \
  ca-certificates \
  curl \
  git \
  jq \
  ripgrep \
  build-essential \
  python3

# Node 22 LTS from NodeSource.
curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO bash -
$SUDO apt-get install -y --no-install-recommends nodejs

# Common global tooling for TypeScript web work.
$SUDO npm install -g typescript tsx prettier eslint

# Fail loudly when a promised tool is missing.
command -v node >/dev/null
command -v npm >/dev/null
command -v tsc >/dev/null
command -v tsx >/dev/null
node --version
npm --version
