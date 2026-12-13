import crypto from "crypto";
import { createRemoteJWKSet, jwtVerify, SignJWT, importPKCS8 } from "jose";

/**
 * "Continue with Google / Apple".
 *
 * The app signs the user in with the provider natively and sends us the
 * provider's ID token (a JWT). We verify its signature against the provider's
 * published keys, its issuer, its audience (our own client IDs, so a token
 * minted for some other app is rejected) and its expiry, then trust its
 * `sub` (stable user id) and email.
 *
 * Environment:
 *   GOOGLE_CLIENT_IDS   comma-separated OAuth client IDs whose tokens we
 *                       accept: the Web client ID (what the native Google
 *                       SDK puts in `aud`), plus the iOS/Android IDs.
 *   APPLE_CLIENT_IDS    comma-separated; defaults to the iOS bundle ID.
 *   APPLE_TEAM_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY
 *                       optional "Sign in with Apple" key (.p8). With it we
 *                       keep an Apple refresh token so the grant can be
 *                       revoked when the user deletes their account, as App
 *                       Store guideline 5.1.1(v) requires.
 */

const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const APPLE_ISSUER = "https://appleid.apple.com";
const DEFAULT_APPLE_CLIENT_ID = "com.usman260.rider";

// Keys are fetched once and cached; jose refreshes them when a token names
// a key id it hasn't seen (both providers rotate keys).
const googleJWKS = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
const appleJWKS = createRemoteJWKSet(new URL("https://appleid.apple.com/auth/keys"));

const list = (value) =>
  String(value || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

export const googleClientIds = () => list(process.env.GOOGLE_CLIENT_IDS || process.env.GOOGLE_CLIENT_ID);
export const appleClientIds = () => {
  const ids = list(process.env.APPLE_CLIENT_IDS || process.env.APPLE_CLIENT_ID);
  return ids.length ? ids : [DEFAULT_APPLE_CLIENT_ID];
};

/** Error with an HTTP status and a stable code the app can branch on. */
export class SocialAuthError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const asBool = (v) => v === true || v === "true";

function rethrowAsInvalid(err, provider) {
  if (err instanceof SocialAuthError) throw err;
  const expired = err?.code === "ERR_JWT_EXPIRED";
  console.warn(` ${provider} token rejected:`, err?.code || err?.message);
  throw new SocialAuthError(
    401,
    expired ? "SOCIAL_TOKEN_EXPIRED" : "SOCIAL_TOKEN_INVALID",
    expired
      ? `Your ${provider} sign-in expired. Please try again.`
      : `We couldn't verify your ${provider} sign-in. Please try again.`,
  );
}

/**
 * @returns {{ sub, email, emailVerified, name, picture }}
 */
export async function verifyGoogleIdToken(idToken) {
  if (!idToken || typeof idToken !== "string") {
    throw new SocialAuthError(400, "SOCIAL_TOKEN_MISSING", "Google ID token is required");
  }
  const audience = googleClientIds();
  if (!audience.length) {
    console.error(" GOOGLE_CLIENT_IDS is not set; Google sign-in is disabled");
    throw new SocialAuthError(503, "PROVIDER_NOT_CONFIGURED", "Google sign-in isn't available right now");
  }

  try {
    const { payload } = await jwtVerify(idToken, googleJWKS, {
      issuer: GOOGLE_ISSUERS,
      audience,
      clockTolerance: 60,
    });
    if (!payload.sub) throw new SocialAuthError(401, "SOCIAL_TOKEN_INVALID", "Invalid Google token");
    return {
      sub: String(payload.sub),
      email: payload.email ? String(payload.email).toLowerCase().trim() : null,
      emailVerified: asBool(payload.email_verified),
      name: payload.name ? String(payload.name).trim() : null,
      picture: payload.picture ? String(payload.picture) : null,
    };
  } catch (err) {
    rethrowAsInvalid(err, "Google");
  }
}

/**
 * Apple sends the user's name only on the very first authorization, and
 * only to the app (never in the token), so the app passes it alongside.
 *
 * `rawNonce`: the app hashes a random nonce (SHA-256) and hands the hash to
 * Apple, which echoes it in the token. We hash the raw value again and
 * compare, so a token lifted from another session can't be replayed.
 *
 * @returns {{ sub, email, emailVerified, isPrivateEmail }}
 */
export async function verifyAppleIdToken(identityToken, rawNonce) {
  if (!identityToken || typeof identityToken !== "string") {
    throw new SocialAuthError(400, "SOCIAL_TOKEN_MISSING", "Apple identity token is required");
  }

  try {
    const { payload } = await jwtVerify(identityToken, appleJWKS, {
      issuer: APPLE_ISSUER,
      audience: appleClientIds(),
      clockTolerance: 60,
    });
    if (!payload.sub) throw new SocialAuthError(401, "SOCIAL_TOKEN_INVALID", "Invalid Apple token");

    if (payload.nonce || rawNonce) {
      const expected = rawNonce
        ? crypto.createHash("sha256").update(String(rawNonce)).digest("hex")
        : null;
      if (!expected || payload.nonce !== expected) {
        throw new SocialAuthError(401, "SOCIAL_TOKEN_INVALID", "We couldn't verify your Apple sign-in. Please try again.");
      }
    }

    return {
      sub: String(payload.sub),
      email: payload.email ? String(payload.email).toLowerCase().trim() : null,
      // Apple only issues addresses it has verified (including relay ones).
      emailVerified: payload.email ? payload.email_verified === undefined || asBool(payload.email_verified) : false,
      isPrivateEmail: asBool(payload.is_private_email),
    };
  } catch (err) {
    rethrowAsInvalid(err, "Apple");
  }
}

/* ------------------------------------------------------------------------ *
 * Apple refresh token: keep one so the grant can be revoked on deletion.
 * ------------------------------------------------------------------------ */

const appleKeyConfigured = () =>
  !!(process.env.APPLE_TEAM_ID && process.env.APPLE_KEY_ID && process.env.APPLE_PRIVATE_KEY);

let cachedSecret = null; // { value, exp, clientId }

/** Apple's "client secret" is a short-lived ES256 JWT signed with our .p8 key. */
async function appleClientSecret(clientId) {
  const now = Math.floor(Date.now() / 1000);
  if (cachedSecret && cachedSecret.clientId === clientId && cachedSecret.exp - 300 > now) {
    return cachedSecret.value;
  }
  const pem = process.env.APPLE_PRIVATE_KEY.replace(/\\n/g, "\n");
  const key = await importPKCS8(pem, "ES256");
  const exp = now + 60 * 60 * 24 * 30; // Apple allows up to 6 months
  const value = await new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: process.env.APPLE_KEY_ID })
    .setIssuer(process.env.APPLE_TEAM_ID)
    .setIssuedAt(now)
    .setExpirationTime(exp)
    .setAudience(APPLE_ISSUER)
    .setSubject(clientId)
    .sign(key);
  cachedSecret = { value, exp, clientId };
  return value;
}

/**
 * Exchanges the one-time authorization code from the app for an Apple refresh
 * token. Returns null (and logs) when the key isn't configured or Apple says
 * no: sign-in itself must not fail because of this.
 */
export async function exchangeAppleAuthorizationCode(authorizationCode) {
  if (!authorizationCode || !appleKeyConfigured()) return null;
  const clientId = appleClientIds()[0];
  try {
    const res = await fetch(`${APPLE_ISSUER}/auth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: await appleClientSecret(clientId),
        code: authorizationCode,
        grant_type: "authorization_code",
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.warn(" Apple code exchange failed:", res.status, data?.error);
      return null;
    }
    return data.refresh_token || null;
  } catch (err) {
    console.warn(" Apple code exchange error:", err?.message);
    return null;
  }
}

/** Revokes the user's Apple grant. Best effort; never throws. */
export async function revokeAppleToken(refreshToken) {
  if (!refreshToken || !appleKeyConfigured()) return false;
  const clientId = appleClientIds()[0];
  try {
    const res = await fetch(`${APPLE_ISSUER}/auth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: await appleClientSecret(clientId),
        token: refreshToken,
        token_type_hint: "refresh_token",
      }),
    });
    if (!res.ok) console.warn(" Apple token revoke failed:", res.status);
    return res.ok;
  } catch (err) {
    console.warn(" Apple token revoke error:", err?.message);
    return false;
  }
}
