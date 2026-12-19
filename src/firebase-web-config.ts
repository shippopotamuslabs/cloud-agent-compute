// Firebase web app config for the CAC dashboard ("CAC Dashboard" web app
// in project enclave-497101). These values are public identifiers that
// ship in every Firebase web client; they are not secrets (AGENTS.md
// secret rules cover credentials, and Firebase documents the web config
// as safe to embed). The dashboard uses them to run Google sign-in in
// the browser and exchange the resulting ID token at
// POST /api/auth/firebase.
//
// This constant is the default. At startup index.ts overrides
// projectId and authDomain from the server configuration
// (CAC_FIREBASE_PROJECT_ID / cfg.firebase.projectId), the same value
// the token verifier is built from, so the browser and the verifier
// always name the same project. apiKey and appId stay with the
// registered web app recorded here.

export interface FirebaseWebConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId: string;
}

export const FIREBASE_WEB_CONFIG: FirebaseWebConfig = {
  apiKey: "AIzaSyD7TJ5IX-uF4w7qiDx5EgX_Tas4LNJylJ0",
  authDomain: "enclave-497101.firebaseapp.com",
  projectId: "enclave-497101",
  appId: "1:849232019603:web:8849c2e35d28ac2c420d66",
};
