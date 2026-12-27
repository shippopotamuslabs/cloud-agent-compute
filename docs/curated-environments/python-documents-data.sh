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
# This script also installs cac-render-preview. The helper renders a PDF
# preview beside each Office document inside an outbox/ directory.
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

# BEGIN cac-render-preview
$SUDO tee /usr/local/bin/cac-render-preview >/dev/null <<'CAC_RENDER_PREVIEW_EOF'
#!/bin/bash
# cac-render-preview <document-path>
#
# Render a PDF preview beside a document inside an outbox directory.
# The preview name is the full document filename plus ".preview.pdf",
# so report.xlsx.preview.pdf pairs with report.xlsx only.
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "cac-render-preview: expected exactly one document path" >&2
  exit 1
fi

doc="$1"

if [ ! -f "$doc" ]; then
  echo "cac-render-preview: not a regular file: $doc" >&2
  exit 1
fi

doc_dir="$(dirname -- "$doc")"
doc_base="$(basename -- "$doc")"

abs_dir="$(cd -- "$doc_dir" && pwd)"
case "/$abs_dir/" in
  */outbox/*)
    ;;
  *)
    echo "cac-render-preview: document is outside an outbox directory: $doc" >&2
    exit 1
    ;;
esac

if ! command -v soffice >/dev/null 2>&1; then
  echo "cac-render-preview: soffice is missing" >&2
  exit 1
fi

tmpdir="$(mktemp -d)"
trap 'rm -rf -- "$tmpdir"' EXIT

if ! soffice --headless --convert-to pdf --outdir "$tmpdir" "$doc"; then
  echo "cac-render-preview: soffice conversion failed: $doc" >&2
  exit 1
fi

case "$doc_base" in
  *.*) stem="${doc_base%.*}" ;;
  *) stem="$doc_base" ;;
esac
if [ -z "$stem" ]; then
  stem="$doc_base"
fi

converted="$tmpdir/$stem.pdf"
if [ ! -f "$converted" ]; then
  converted=""
  for candidate in "$tmpdir"/*.pdf; do
    if [ -f "$candidate" ]; then
      converted="$candidate"
    fi
  done
  if [ -z "$converted" ]; then
    echo "cac-render-preview: soffice produced no PDF: $doc" >&2
    exit 1
  fi
fi

preview="$doc_dir/$doc_base.preview.pdf"

if ! mv -- "$converted" "$preview"; then
  rm -f -- "$preview"
  echo "cac-render-preview: could not place preview beside document: $doc" >&2
  exit 1
fi

printf '%s\n' "$preview"
CAC_RENDER_PREVIEW_EOF
$SUDO chmod 0755 /usr/local/bin/cac-render-preview
# END cac-render-preview

# Fail loudly when a promised tool is missing.
command -v python3 >/dev/null
command -v pandoc >/dev/null
command -v soffice >/dev/null
command -v cac-render-preview >/dev/null
command -v ffmpeg >/dev/null
command -v convert >/dev/null
command -v pdftotext >/dev/null
python3 -c "import pptx, docx, openpyxl, reportlab, pypdf, pandas"
