// The Firebase web API key of the registered "CAC Dashboard" web app
// in project enclave-497101. The key is a public identifier that ships
// in every Firebase web client; it is not a secret (AGENTS.md secret
// rules cover credentials, and Firebase documents the web config as
// safe to embed).
//
// Since ENC-1045 the dashboard runs Google sign-in server-side, so no
// browser code consumes a web config any more. The one surviving value
// is this key: the OIDC flow's Identity Toolkit exchange
// (google-oidc.ts) runs under it. The project's canonical id lives in
// config (cfg.firebase.projectId), not here, so nothing can drift
// against it.

export const FIREBASE_WEB_API_KEY = "AIzaSyD7TJ5IX-uF4w7qiDx5EgX_Tas4LNJylJ0";
