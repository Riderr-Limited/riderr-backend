// services/kyc/providers/youverify.provider.js
// YouVerify (https://youverify.co) adapter for Nigerian NIN and selfie match.
// Docs: https://doc.youverify.co/api-reference/quickcheck/kyc--nigeria/verify-national-identification-number-nin
//
// Env:
//   YOUVERIFY_API_KEY    secret key (header `token`). Sandbox and live keys
//                        are separate and only work on their own host.
//   YOUVERIFY_BASE_URL   default https://api.sandbox.youverify.co;
//                        live is https://api.youverify.co
//   YOUVERIFY_PUBLIC_MERCHANT_KEY  for YouVerify's app SDKs (liveness), not used here
//   YOUVERIFY_WEBHOOK_SIGNING_KEY  for YouVerify webhooks, not used here
//
// Endpoint: POST /v2/api/identity/ng/nin
//   { id, isSubjectConsent: true, validations?: { selfie: { image } } }
//   The selfie must be a data URL (raw base64 is rejected) and at most 1MB.
//   Result: data.status "found" | "not_found";
//           data.validations.selfie.selfieVerification { match, confidenceLevel, threshold }
//   (data.selfieValidation only says a selfie was sent, NOT that it matched.)
//
// LIVENESS: YouVerify only checks liveness inside its app SDK, not through
// this API. So `live` is null (not checked) and the KYC service sends a
// matching selfie to manual review instead of passing it automatically.
//
// Sandbox test NINs: 11111111111 -> found ("Sarah Jane Doe"),
// 00000000000 -> not found. Any other number is refused in sandbox.
import sharp from "sharp";
import { alertAdmins } from "../alerts.js";

const BASE_URL = () => (process.env.YOUVERIFY_BASE_URL || "https://api.sandbox.youverify.co").replace(/\/$/, "");
const NIN_PATH = "/v2/api/identity/ng/nin";
const MAX_IMAGE_BYTES = 1024 * 1024;

const key = () => {
  const k = process.env.YOUVERIFY_API_KEY;
  if (!k) throw unavailable("YOUVERIFY_API_KEY is not set");
  return k;
};

const unavailable = (detail, httpStatus) => {
  const err = new Error("Identity verification is temporarily unavailable. Please try again in a few minutes.");
  err.statusCode = 503;
  err.code = "KYC_PROVIDER_UNAVAILABLE";
  err.isProviderError = true;
  err.httpStatus = httpStatus;
  err.detail = detail;
  console.error(`[KYC] YouVerify: ${detail}`);
  return err;
};

const post = async (body) => {
  let res;
  try {
    res = await fetch(`${BASE_URL()}${NIN_PATH}`, {
      method: "POST",
      headers: { token: key(), "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(45000),
    });
  } catch (e) {
    if (e.isProviderError) throw e;
    throw unavailable(`request failed: ${e.name === "TimeoutError" ? "timed out" : e.message}`);
  }
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { ok: res.ok, status: res.status, json };
};

const failure = (what, r) => {
  const msg = r.json?.message || "no details";
  if (r.status === 429) {
    // YouVerify limits repeated checks on one NIN (about 10 minutes).
    const err = new Error("Too many checks on this NIN in a short time. Please try again in 10 minutes.");
    err.statusCode = 429;
    err.code = "KYC_TRY_LATER";
    err.isProviderError = true;
    return err;
  }
  if (r.status === 402) {
    alertAdmins("YouVerify", "wallet");
    return unavailable(`${what}: YouVerify wallet needs funding: ${msg}`, r.status);
  }
  if (r.status === 401 || r.status === 403) {
    alertAdmins("YouVerify", "key");
    return unavailable(`${what}: key rejected (HTTP ${r.status}): ${msg}`, r.status);
  }
  return unavailable(`${what} failed (HTTP ${r.status}, ${r.json?.name || "?"}): ${msg}`, r.status);
};

const isoDate = (d) => {
  if (!d) return null;
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(d));
  return m ? `${m[3]}-${m[2]}-${m[1]}` : String(d).slice(0, 10);
};

// YouVerify sends "Female"/"Male"; the rest of the app uses "f"/"m".
const gender = (g) => (g ? String(g).trim().charAt(0).toLowerCase() : null);

/** Data URL under 1MB (YouVerify's limit). Our selfies are already JPEG. */
const toDataUrl = async (b64) => {
  let buf = Buffer.from(String(b64).replace(/^data:image\/[a-zA-Z]+;base64,/, ""), "base64");
  if (buf.length > MAX_IMAGE_BYTES) {
    buf = await sharp(buf).resize({ width: 800, height: 800, fit: "inside" }).jpeg({ quality: 80 }).toBuffer();
  }
  return `data:image/jpeg;base64,${buf.toString("base64")}`;
};

export default {
  name: "youverify",

  async lookupNin(nin) {
    const r = await post({ id: String(nin), isSubjectConsent: true });
    if (!r.ok || r.json?.success !== true) throw failure("NIN lookup", r);
    const d = r.json.data || {};
    if (d.status !== "found") return { found: false };
    if (!d.firstName && !d.lastName) return { found: false };
    return {
      found: true,
      firstName: d.firstName || "",
      middleName: d.middleName || "",
      lastName: d.lastName || "",
      dateOfBirth: isoDate(d.dateOfBirth),
      gender: gender(d.gender),
      phone: d.mobile || null,
      providerRef: d.id || null,
    };
  },

  async checkLiveness() {
    return { live: null, score: null, providerRef: null };
  },

  async matchSelfieToNin(nin, selfieBase64) {
    const r = await post({
      id: String(nin),
      isSubjectConsent: true,
      validations: { selfie: { image: await toDataUrl(selfieBase64) } },
    });
    if (!r.ok || r.json?.success !== true) throw failure("NIN selfie match", r);
    const d = r.json.data || {};
    const sv = d.validations?.selfie?.selfieVerification;
    const score = Number(sv?.confidenceLevel);
    return {
      live: null, // not checked by this API (see top of file)
      livenessScore: null,
      match: d.status === "found" && sv?.match === true,
      matchScore: Number.isFinite(score) ? score / 100 : null,
      providerRef: d.id || null,
    };
  },
};
