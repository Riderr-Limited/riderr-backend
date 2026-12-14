// utils/secretBox.js
// Encrypts secrets we must keep but never show again (merchants' payment
// gateway keys), with AES-256-GCM.
//
// Key: PARTNER_SECRETS_KEY (any long random string; e.g. `openssl rand -hex 32`).
// Required in production. Changing it makes stored secrets unreadable: the
// merchants then have to connect their gateway again.
import crypto from "crypto";

const keyBytes = () => {
  const raw = process.env.PARTNER_SECRETS_KEY;
  if (!raw) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("PARTNER_SECRETS_KEY is not set: can't store payment gateway keys");
    }
    return crypto.createHash("sha256").update(`dev-only:${process.env.JWT_SECRET || "riderr"}`).digest();
  }
  return crypto.createHash("sha256").update(raw).digest();
};

export const canStoreSecrets = () => !!process.env.PARTNER_SECRETS_KEY || process.env.NODE_ENV !== "production";

/** "v1:<iv>:<tag>:<ciphertext>", all base64. */
export const seal = (plain) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", keyBytes(), iv);
  const ct = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), ct.toString("base64")].join(":");
};

export const open = (sealed) => {
  const [v, iv, tag, ct] = String(sealed || "").split(":");
  if (v !== "v1" || !iv || !tag || !ct) throw new Error("Stored secret is unreadable");
  const decipher = crypto.createDecipheriv("aes-256-gcm", keyBytes(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ct, "base64")), decipher.final()]).toString("utf8");
};
