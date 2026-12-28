// Shared cac-validate-html fixture bits (CAC-102): marker
// extraction from both curated setup scripts.

import { extractHeredocHelper, repoFileText } from "./render-preview.js";

export const PYTHON_SETUP_SCRIPT = "docs/curated-environments/python-documents-data.sh";
export const NODE_SETUP_SCRIPT = "docs/curated-environments/node-typescript.sh";
export const SETUP_SCRIPTS = [PYTHON_SETUP_SCRIPT, NODE_SETUP_SCRIPT] as const;
export const VALIDATE_BEGIN_MARKER = "# BEGIN cac-validate-html";
export const VALIDATE_END_MARKER = "# END cac-validate-html";
export const VALIDATE_HEREDOC_DELIM = "CAC_VALIDATE_HTML_EOF";

/** Extract the helper body from one setup script heredoc between markers. */
export function extractValidateHelper(scriptRelPath: string): string {
  return extractHeredocHelper(scriptRelPath, VALIDATE_BEGIN_MARKER, VALIDATE_END_MARKER, VALIDATE_HEREDOC_DELIM);
}

export { repoFileText };
