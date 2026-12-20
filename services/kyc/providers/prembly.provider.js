// services/kyc/providers/prembly.provider.js
// Prembly (IdentityPass) adapter for Nigerian NIN, selfie match and liveness.
// Docs: https://docs.prembly.com/api-reference/identity-verification/ng
//
// Env:
//   PREMBLY_SECRET_KEY   test_sk_... (sandbox) or live_sk_... (live). Only the
//                        secret key works for these calls; the public key
//                        (PREMBLY_PUBLIC_KEY) is for Prembly's app SDKs.
//   PREMBLY_BASE_URL     default https://api.prembly.com (same host for both;
//                        the key decides sandbox or live)
//   PREMBLY_LIVENESS_THRESHOLD  0-1, default 0.8. Prembly returns a liveness
//                        confidence but no pass/fail, so we decide.
//
// Endpoints (all POST, header X-API-Key):
//   /api/v1/verification/api/nin_basic/         { number }          NIN lookup
//   /api/v1/verification/api/nin_w_face/        { number, image }   NIN + selfie match
//   /api/v1/verification/api/liveliness_check/  { image }           liveness
//   /api/v1/verification/api/vehicle/           { vehicle_number }  plate number
//                        (override with PREMBLY_PLATE_PATH if Prembly moves it)
//
// Sandbox keys return the same sample person ("GRACE CHIMAMANDA AMANDA") for
// any NIN, so a test rider only passes the name check with that name.
//
// Parsing is defensive: a missing or unexpected field means NOT passed (the
// service then fails the check or sends it to manual review), never passed.
import { alertAdmins } from "../alerts.js";

const BASE_URL = () => (process.env.PREMBLY_BASE_URL || "https://api.prembly.com").replace(/\/$/, "");
const livenessThreshold = () => {
  const v = Number(process.env.PREMBLY_LIVENESS_THRESHOLD);
  return Number.isFinite(v) && v > 0 && v <= 1 ? v : 0.8;
};

const PATHS = {
  ninBasic: "/api/v1/verification/api/nin_basic/",
  ninWithFace: "/api/v1/verification/api/nin_w_face/",
  liveness: "/api/v1/verification/api/liveliness_check/",
  plate: () => process.env.PREMBLY_PLATE_PATH || "/api/v1/verification/api/vehicle/",
};

const key = () => {
  const k = process.env.PREMBLY_SECRET_KEY;
  if (!k) throw unavailable("PREMBLY_SECRET_KEY is not set");
  return k;
};

// Shown to the rider; details go to the server log only.
const unavailable = (detail, httpStatus) => {
  const err = new Error("Identity verification is temporarily unavailable. Please try again in a few minutes.");
  err.statusCode = 503;
  err.code = "KYC_PROVIDER_UNAVAILABLE";
  err.isProviderError = true;
  err.httpStatus = httpStatus;
  err.detail = detail;
  console.error(`[KYC] Prembly: ${detail}`);
  return err;
};

// The plate register is often slow. Give up well before the app does (60 s)
// so the rider gets "couldn't check right now" instead of a timeout.
const plateTimeoutMs = () => {
  const v = Number(process.env.PREMBLY_PLATE_TIMEOUT_MS);
  return Number.isFinite(v) && v >= 1000 ? v : 20000;
};

const post = async (path, body, timeoutMs = 45000) => {
  let res;
  try {
    res = await fetch(`${BASE_URL()}${path}`, {
      method: "POST",
      headers: { "X-API-Key": key(), "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if (e.isProviderError) throw e;
    throw unavailable(`${path} request failed: ${e.name === "TimeoutError" ? "timed out" : e.message}`);
  }
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { ok: res.ok, status: res.status, json };
};

const succeeded = (j) => j?.status === true && String(j?.response_code) === "00";

// "Not found" from Prembly: response_code "01", or a message saying so.
// Account problems (empty wallet, rejected key) are never "NIN not found",
// whatever response code comes with them: that would cost the rider an attempt.
const isAccountProblem = (r) =>
  [401, 402, 403].includes(r.status) || /insufficient|wallet|balance/i.test(`${r.json?.message || ""} ${r.json?.detail || ""}`);

const isNotFound = (r) =>
  !isAccountProblem(r) &&
  (String(r.json?.response_code) === "01" ||
    /not\s*found|no\s*record|does\s*not\s*exist|invalid\s*nin/i.test(`${r.json?.message || ""} ${r.json?.detail || ""}`));

const failure = (what, r) => {
  const msg = r.json?.message || r.json?.detail || "no details";
  if (r.status === 401 || r.status === 403) {
    alertAdmins("Prembly", "key");
    return unavailable(`${what}: key rejected (HTTP ${r.status}): ${msg}`, r.status);
  }
  if (r.status === 402 || /insufficient|wallet|balance/i.test(msg)) {
    alertAdmins("Prembly", "wallet");
    return unavailable(`${what}: Prembly wallet needs funding (HTTP ${r.status}): ${msg}`, r.status);
  }
  return unavailable(`${what} failed (HTTP ${r.status}, code ${r.json?.response_code ?? "?"}): ${msg}`, r.status);
};

const ref = (j) => j?.reference_id || j?.verification?.reference || null;
const stripDataUrl = (b64) => String(b64).replace(/^data:image\/[a-zA-Z]+;base64,/, "");

// Prembly mixes 0-1 and 0-100 scales; normalise to 0-1.
const toUnit = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return null;
  return v > 1 ? v / 100 : v;
};

// Prembly dates are DD-MM-YYYY; store ISO (YYYY-MM-DD).
const isoDate = (d) => {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(d || ""));
  return m ? `${m[3]}-${m[2]}-${m[1]}` : d || null;
};

const person = (d = {}) => ({
  firstName: d.firstname || d.first_name || "",
  middleName: d.middlename || d.middle_name || "",
  lastName: d.surname || d.lastname || d.last_name || "",
  dateOfBirth: isoDate(d.birthdate || d.dob || d.date_of_birth),
  gender: d.gender || null,
  phone: d.telephoneno || d.phone || d.phone_number || null,
});

export default {
  name: "prembly",

  async lookupNin(nin) {
    const r = await post(PATHS.ninBasic, { number: String(nin) });
    if (succeeded(r.json)) {
      const d = r.json.data || {};
      const p = person(d);
      if (!p.firstName && !p.lastName) return { found: false };
      return { found: true, ...p, providerRef: ref(r.json) };
    }
    if (isNotFound(r)) return { found: false };
    throw failure("NIN lookup", r);
  },

  /** Vehicle on the national register: make and colour (no owner name). */
  async lookupPlate(plate) {
    const r = await post(PATHS.plate(), { vehicle_number: String(plate) }, plateTimeoutMs());
    if (succeeded(r.json)) {
      const d = r.json.data || {};
      const vehicleName = d.vehicle_name || d.vehicleName || d.vehicle_make || d.make || null;
      const vehicleColor = d.vehicle_color || d.vehicleColor || d.color || d.colour || null;
      if (!vehicleName && !vehicleColor) return { found: false };
      return { found: true, vehicleName, vehicleColor, providerRef: ref(r.json) };
    }
    // A 404 without Prembly's response_code means the URL is wrong, not that
    // the plate doesn't exist: never tell the rider "not found" for that.
    if (r.status === 404 && r.json?.response_code == null) {
      throw unavailable(`Plate lookup: endpoint not found (HTTP 404) at ${PATHS.plate()}. Set PREMBLY_PLATE_PATH.`, 404);
    }
    if (isNotFound(r)) return { found: false };
    throw failure("Plate lookup", r);
  },

  async checkLiveness(selfieBase64) {
    const r = await post(PATHS.liveness, { image: stripDataUrl(selfieBase64) });
    if (!succeeded(r.json)) {
      // A clear "not a live face" answer is a result, not an outage.
      if (r.status < 500 && r.json && !isAccountProblem(r)) {
        return { live: false, score: toUnit(r.json?.data?.confidence) ?? 0, providerRef: ref(r.json) };
      }
      throw failure("liveness", r);
    }
    const score = toUnit(r.json.data?.confidence ?? r.json.data?.confidence_in_percentage);
    return { live: score != null && score >= livenessThreshold(), score, providerRef: ref(r.json) };
  },

  async matchSelfieToNin(nin, selfieBase64) {
    const liveness = await this.checkLiveness(selfieBase64);
    // Not a live face: the selfie fails anyway, so don't pay for a face match.
    if (!liveness.live) {
      return { live: false, livenessScore: liveness.score, match: false, matchScore: null, providerRef: liveness.providerRef };
    }

    const r = await post(PATHS.ninWithFace, { number: String(nin), image: stripDataUrl(selfieBase64) });
    const face = r.json?.data?.face_data || r.json?.data?.nin_data?.face_data;
    if (!succeeded(r.json) && !face) {
      if (isNotFound(r)) return { live: liveness.live, livenessScore: liveness.score, match: false, matchScore: 0, providerRef: ref(r.json) };
      throw failure("NIN selfie match", r);
    }
    const matched = face?.status === true && String(face?.response_code ?? "00") === "00" && !/no\s*match|not\s*match|mismatch/i.test(face?.message || "");
    return {
      live: liveness.live,
      livenessScore: liveness.score,
      match: matched,
      matchScore: toUnit(face?.confidence),
      providerRef: ref(r.json) || liveness.providerRef,
    };
  },
};
