#!/bin/bash
# Curated environment: python-documents-data (ENC-806)
# Python document and data stack for sessions that build and read
# documents, spreadsheets, presentations, and PDFs.
#
# Execution model: CAC runs this script on a fresh clean-room VM with
# `bash -euo pipefail`, a scrubbed environment, and stdin from
# /dev/null. Keep it idempotent, non-interactive, and loud on failure:
# every install step either completes or exits nonzero.
#
# Put every file the user should keep in outbox/ inside the session workspace.
# At session end, everything in outbox/ transfers to the user unconditionally.
# Files left outside outbox/ stay temporary and are removed when the session ends.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  SUDO="sudo -n"
fi

# System tools: Pandoc (document conversion), LibreOffice headless
# (office conversion), ffmpeg (media), ImageMagick (images), and
# poppler-utils (pdftotext and friends).
$SUDO apt-get update
$SUDO apt-get install -y --no-install-recommends \
  python3 \
  python3-pip \
  pandoc \
  libreoffice \
  ffmpeg \
  imagemagick \
  poppler-utils \
  fonts-dejavu-core

# Python document/data libraries.
python3 -m pip install --break-system-packages \
  python-pptx \
  python-docx \
  openpyxl \
  reportlab \
  pypdf \
  pandas

# Fail loudly when a promised tool is missing.
command -v python3 >/dev/null
command -v pandoc >/dev/null
command -v soffice >/dev/null
command -v ffmpeg >/dev/null
command -v convert >/dev/null
command -v pdftotext >/dev/null
python3 -c "import pptx, docx, openpyxl, reportlab, pypdf, pandas"
