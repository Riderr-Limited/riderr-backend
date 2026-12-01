// utils/kycCrypto.js
// Encryption for identity numbers (NIN). Never store a NIN in plain text.
//
// KYC_ENCRYPTION_KEY must be 32 bytes, given as 64 hex characters.
// Generate one with:  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
// Losing or changing this key makes stored NINs unreadable, so back it up.
import crypto from "crypto";

const getKey = () => {
  const hex = process.env.KYC_ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) {
    // Server misconfiguration, not the rider's fault: log the real reason,
    // show the rider a clear message instead of a generic 500.
    console.error(`[KYC] KYC_ENCRYPTION_KEY is ${hex ? "invalid (expected 64 hex characters)" : "missing"}. Set it in the server environment.`);
    const err = new Error("Identity verification isn't available right now. Please try again later.");
    err.statusCode = 503;
    err.code = "KYC_NOT_CONFIGURED";
    throw err;
  }
  return Buffer.from(hex, "hex");
};

// Separate key for hashing so the hash can't be used to decrypt anything.
const getHashKey = () => crypto.createHmac("sha256", getKey()).update("riderr-kyc-hash-v1").digest();

/** AES-256-GCM. Output: v1:<iv>:<tag>:<ciphertext> (base64 parts). */
export const encrypt = (plain) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getKey(), iv);
  const data = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ["v1", iv.toString("base64"), tag.toString("base64"), data.toString("base64")].join(":");
};

export const decrypt = (payload) => {
  const [version, iv, tag, data] = String(payload).split(":");
  if (version !== "v1") throw new Error("Unknown KYC ciphertext version");
  const decipher = crypto.createDecipheriv("aes-256-gcm", getKey(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
};

/** AES-256-GCM for binary data (selfie images). Returns { iv, tag, data } buffers. */
export const encryptBuffer = (buf) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getKey(), iv);
  const data = Buffer.concat([cipher.update(buf), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), data };
};

export const decryptBuffer = ({ iv, tag, data }) => {
  const decipher = crypto.createDecipheriv("aes-256-gcm", getKey(), Buffer.from(iv));
  decipher.setAuthTag(Buffer.from(tag));
  return Buffer.concat([decipher.update(Buffer.from(data)), decipher.final()]);
};

/** Deterministic keyed hash, for uniqueness lookups ("is this NIN already used?"). */
export const hashIdentifier = (value) =>
  crypto.createHmac("sha256", getHashKey()).update(String(value).trim()).digest("hex");

/** Random URL-safe token plus its SHA-256 (store only the hash). */
export const generateToken = () => {
  const token = crypto.randomBytes(32).toString("base64url");
  return { token, tokenHash: sha256(token) };
};

export const sha256 = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");

export const isKycCryptoConfigured = () => {
  try {
    getKey();
    return true;
  } catch {
    return false;
  }
};
