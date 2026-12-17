// Shared ENC-807/ENC-808 test helpers: RSA keypairs, the
// Enclave-format tenant-secret encryptor, an in-memory
// SecretManagerLike fake, and tenant environment/run-session
// seeding. (tenant-vault.test.ts's GCP-REST-level FakeSecretManager
// is a different fake and stays in that suite.)

import { createCipheriv, generateKeyPairSync, randomBytes } from "node:crypto";
import type { Daemon } from "../../src/daemon.js";
import { tenantPrincipal } from "../../src/principal.js";
import type { SecretManagerLike, TenantCiphertext } from "../../src/secret-manager.js";
import { hashVaultToken, newVaultToken, vaultSecretAad } from "../../src/vault.js";

export function makeKeypair(): { privatePem: string; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

/** Enclave-format encryptor: AES-256-GCM, iv(12) || ciphertext || tag(16), AAD-bound alias (legacyNoAad skips the AAD). */
export function encryptTenantSecret(dek: Buffer, plaintext: string, alias: string, legacyNoAad = false): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", dek, iv);
  if (!legacyNoAad) cipher.setAAD(vaultSecretAad(alias));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, ct, cipher.getAuthTag()]);
}

/** In-memory SecretManagerLike recording every read by name. */
export class InMemorySecretManager implements SecretManagerLike {
  store = new Map<string, { bytes: Buffer; alias: string }>();
  reads: string[] = [];

  async listTenantSecretNames(uid: string): Promise<string[]> {
    return [...this.store.keys()]
      .filter((k) => k.startsWith(`${uid}:`))
      .map((k) => k.slice(uid.length + 1))
      .sort();
  }
  async getCiphertext(uid: string, name: string): Promise<TenantCiphertext | null> {
    this.reads.push(name);
    const hit = this.store.get(`${uid}:${name}`);
    return hit ? { bytes: hit.bytes, alias: hit.alias } : null;
  }
  async putCiphertext(uid: string, name: string, alias: string, bytes: Buffer): Promise<void> {
    this.store.set(`${uid}:${name}`, { bytes, alias });
  }
  async exists(uid: string, name: string): Promise<boolean> {
    return this.store.has(`${uid}:${name}`);
  }
}

export function seedTenantEnv(daemon: Daemon, tenantId: string, env: string): string {
  const setupId = `${env}-setup`;
  daemon.store.upsertEnvironment(tenantId, env, "local");
  daemon.store.registerSession({
    tenant_id: tenantId,
    session_id: setupId,
    environment: env,
    project: "p",
    provider: "local",
    provider_ref: "seeded",
    workdir: "/tmp/seeded",
    kind: "setup",
  });
  daemon.store.appendEvent({
    tenant_id: tenantId,
    session_id: setupId,
    seq: 1,
    type: "env.setup_started",
    ts: new Date().toISOString(),
    payload: { environment: env },
  });
  return setupId;
}

export async function seedRunCredential(
  daemon: Daemon,
  tenantId: string,
  sessionId: string,
  env: string,
  project = "p",
): Promise<string> {
  daemon.store.registerSession({
    tenant_id: tenantId,
    session_id: sessionId,
    environment: env,
    project,
    provider: "local",
    provider_ref: "seeded",
    workdir: "/tmp/seeded",
    kind: "run",
  });
  const token = newVaultToken();
  daemon.store.putVaultBootstrap({
    tenant_id: tenantId,
    session_id: sessionId,
    environment: env,
    bootstrap_hash: hashVaultToken(token),
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  });
  const exchanged = await daemon.exchangeVaultBootstrap(sessionId, token, tenantPrincipal(tenantId));
  return exchanged.credential;
}
