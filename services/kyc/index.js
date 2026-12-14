// services/kyc/index.js
// Picks the identity provider. KYC_PROVIDER = "mock" (default) | "prembly" | "youverify" | "dojah".
// The mock is blocked in production unless KYC_ALLOW_MOCK=true, so nobody can
// pass verification for free by accident.
import mockProvider from "./providers/mock.provider.js";
import dojahProvider from "./providers/dojah.provider.js";
import premblyProvider from "./providers/prembly.provider.js";
import youverifyProvider from "./providers/youverify.provider.js";

const providers = { mock: mockProvider, dojah: dojahProvider, prembly: premblyProvider, youverify: youverifyProvider };

export const getKycProvider = () => {
  const name = (process.env.KYC_PROVIDER || "mock").toLowerCase();
  const provider = providers[name];
  if (!provider) throw new Error(`Unknown KYC_PROVIDER "${name}"`);

  if (
    provider.name === "mock" &&
    process.env.NODE_ENV === "production" &&
    process.env.KYC_ALLOW_MOCK !== "true"
  ) {
    const err = new Error("Identity verification is not configured yet. Please try again later.");
    err.statusCode = 503;
    throw err;
  }
  return provider;
};

/**
 * Who looks up plate numbers: the KYC provider if it can, otherwise Prembly
 * when its key is set (only Prembly and the mock have lookupPlate).
 * null = nobody can, so plate checks come back "unavailable".
 */
export const getPlateProvider = () => {
  let provider = null;
  try {
    provider = getKycProvider();
  } catch {
    provider = null;
  }
  if (provider?.lookupPlate) return provider;
  if (process.env.PREMBLY_SECRET_KEY) return premblyProvider;
  return null;
};

export const kycConfig = () => ({
  // Guarantors are off by default; set KYC_REQUIRED_GUARANTORS=2 to require them again.
  requiredGuarantors: Number(process.env.KYC_REQUIRED_GUARANTORS || 0),
  // Onboarding is NIN + live selfie (face matched to the NIN photo) + vehicle
  // (plate number and a photo). Set KYC_REQUIRE_SELFIE=false to skip the selfie.
  requireSelfie: process.env.KYC_REQUIRE_SELFIE !== "false",
  // Documents the vehicle step needs (types from services/rider/documents.service.js).
  // Set KYC_VEHICLE_DOCS=vehicle_photo,vehicle_registration to ask for papers again.
  vehicleDocs: (process.env.KYC_VEHICLE_DOCS || "vehicle_photo").split(",").map((s) => s.trim()).filter(Boolean),
  maxNinAttempts: Number(process.env.KYC_MAX_NIN_ATTEMPTS || 3),
  maxFaceAttempts: Number(process.env.KYC_MAX_FACE_ATTEMPTS || 3),
  faceMatchThreshold: Number(process.env.KYC_FACE_MATCH_THRESHOLD || 0.8),
  // How many riders one person may guarantee at the same time.
  maxRidersPerGuarantor: Number(process.env.KYC_MAX_RIDERS_PER_GUARANTOR || 2),
  guarantorLinkTtlHours: Number(process.env.KYC_GUARANTOR_LINK_TTL_HOURS || 72),
  publicAppUrl: (process.env.KYC_GUARANTOR_LINK_BASE_URL || process.env.FRONTEND_URL || "https://riderr.ng").replace(/\/$/, "")
});
