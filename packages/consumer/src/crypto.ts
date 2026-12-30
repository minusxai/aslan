import crypto from "node:crypto";

// ASN.1 SPKI DER prefix for a raw 32-byte Ed25519 public key.
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function authChallengeMessage(origin: string, connectionId: string, nonce: string): Buffer {
  return Buffer.from(`aslan-auth-v0.1\n${origin}\n${connectionId}\n${nonce}`, "utf8");
}

export function verifyEd25519Challenge(params: {
  publicKeyBase64: string;
  origin: string;
  connectionId: string;
  nonce: string;
  signatureBase64: string;
}): boolean {
  try {
    const rawKey = Buffer.from(params.publicKeyBase64, "base64");
    const sig = Buffer.from(params.signatureBase64, "base64");
    if (sig.length !== 64) return false;
    let keyObj: crypto.KeyObject;
    if (rawKey.length === 32) {
      const der = Buffer.concat([ED25519_SPKI_PREFIX, rawKey]);
      keyObj = crypto.createPublicKey({ key: der, format: "der", type: "spki" });
    } else {
      keyObj = crypto.createPublicKey({ key: rawKey, format: "der", type: "spki" });
    }
    const payload = authChallengeMessage(params.origin, params.connectionId, params.nonce);
    return crypto.verify(null, payload, keyObj, sig);
  } catch {
    return false;
  }
}

export function generateUserCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(6);
  let out = "";
  for (let i = 0; i < 6; i++) {
    out += alphabet[bytes[i]! % alphabet.length];
    if (i === 2) out += "-";
  }
  return out;
}

export function randomToken(bytes = 24): string {
  return crypto.randomBytes(bytes).toString("hex");
}
