// Public invite links:  GET /r/:code
//
// With App Links (Android) / Universal Links (iOS) set up, tapping the link
// opens the app directly and this page is never shown. Otherwise the page:
//  - on Android, hands off to the app (or the Play Store if it isn't installed)
//  - everywhere, offers "Open the app", the store links, and the code to copy,
//    so the code survives an install.
//
// Also serves the two files phones check before opening links in the app:
//   /.well-known/assetlinks.json            needs ANDROID_CERT_SHA256 (comma-separated fingerprints)
//   /.well-known/apple-app-site-association needs APPLE_TEAM_ID
import express from "express";
import crypto from "crypto";
import { normalizeCode, resolveReferralCode, inviteBaseUrl } from "../utils/referral.js";

const router = express.Router();

const ANDROID_PACKAGE = process.env.ANDROID_PACKAGE || "com.usman260.rider";
const IOS_BUNDLE_ID = process.env.IOS_BUNDLE_ID || "com.usman260.rider";
const APP_SCHEME = "riderr";
const PLAY_URL = (code) =>
  `https://play.google.com/store/apps/details?id=${ANDROID_PACKAGE}&referrer=${encodeURIComponent(`ref=${code}`)}`;
const IOS_URL = process.env.IOS_APP_STORE_URL || ""; // e.g. https://apps.apple.com/app/id123456789

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// A few lookups per minute per IP is plenty for a person; this stops scraping codes.
const hits = new Map();
const limited = (ip) => {
  const now = Date.now();
  const h = hits.get(ip);
  if (!h || now - h.at > 60_000) {
    hits.set(ip, { at: now, n: 1 });
    if (hits.size > 5000) hits.clear();
    return false;
  }
  return ++h.n > 30;
};

router.get("/r/:code", async (req, res) => {
  const code = normalizeCode(req.params.code).slice(0, 16);
  let owner = null;
  if (/^[A-Z0-9]{4,16}$/.test(code) && !limited(req.ip)) {
    owner = await resolveReferralCode(code).catch(() => null);
  }

  const isRider = owner?.kind === "rider";
  const appPath = `r/${encodeURIComponent(code)}`;
  const appUrl = `${APP_SCHEME}://${appPath}`;
  // Android: open the app if installed, else the Play Store (with the code as install referrer).
  const intentUrl = `intent://${appPath}#Intent;scheme=${APP_SCHEME};package=${ANDROID_PACKAGE};S.browser_fallback_url=${encodeURIComponent(PLAY_URL(code))};end`;

  const title = isRider ? "Ride with Riderr" : "Send packages with Riderr";
  const lead = owner?.firstName
    ? `${esc(owner.firstName)} invited you to ${isRider ? "earn as a rider on Riderr" : "Riderr"}.`
    : `You've been invited to ${isRider ? "earn as a rider on Riderr" : "Riderr"}.`;
  const sub = isRider
    ? "Deliver on your own schedule and get paid fast."
    : "Fast, tracked pickups and deliveries around town.";

  const nonce = crypto.randomBytes(16).toString("base64");
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src 'self' data:; base-uri 'none'; form-action 'none'`,
  );
  res.setHeader("Cache-Control", "public, max-age=300");
  res.setHeader("X-Robots-Tag", "noindex");

  res.status(owner ? 200 : 404).send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(sub)}">
<style nonce="${nonce}">
  *{box-sizing:border-box}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#F6F8FB;color:#111827}
  .hero{background:linear-gradient(135deg,#337BFF,#1D5FD6);color:#fff;padding:48px 24px 72px;text-align:center}
  .logo{font-weight:800;font-size:28px;letter-spacing:-.5px}.hero h1{margin:20px 0 8px;font-size:24px}.hero p{margin:0;opacity:.9;line-height:1.5}
  .card{background:#fff;margin:-40px 16px 24px;border-radius:20px;padding:24px;box-shadow:0 10px 30px rgba(15,23,42,.08);max-width:440px}
  @media(min-width:480px){.card{margin:-40px auto 24px}}
  .label{font-size:12px;letter-spacing:.8px;color:#6B7280;text-transform:uppercase}
  .code{display:flex;align-items:center;justify-content:space-between;margin:8px 0 6px;padding:14px 16px;border:1.5px dashed #337BFF;border-radius:14px;background:#EEF4FF}
  .code b{font-size:22px;letter-spacing:2px;color:#1D4ED8}.copy{border:0;background:none;color:#337BFF;font-weight:600;font-size:15px}
  .hint{font-size:13px;color:#6B7280;margin:0 0 20px}
  .btn{display:block;text-align:center;text-decoration:none;font-weight:600;padding:15px;border-radius:14px;margin-top:10px}
  .primary{background:#337BFF;color:#fff}.ghost{background:#F1F5F9;color:#1F2937}
  .bad{color:#B91C1C;background:#FEF2F2;padding:12px 14px;border-radius:12px;font-size:14px;margin-bottom:12px}
</style>
</head>
<body>
<div class="hero">
  <div class="logo">Riderr</div>
  <h1>${owner ? lead : "This invite link isn't valid"}</h1>
  <p>${esc(sub)}</p>
</div>
<div class="card">
  ${owner ? `
  <div class="label">Invite code</div>
  <div class="code"><b id="code">${esc(code)}</b><button class="copy" id="copy" type="button">Copy</button></div>
  <p class="hint">Enter this code when you sign up${isRider ? " as a rider" : ""}.</p>` : `
  <div class="bad">Ask your friend for a new link, or sign up without a code.</div>`}
  <a class="btn primary" id="open" href="${esc(appUrl)}">Open Riderr</a>
  <a class="btn ghost" href="${esc(PLAY_URL(code))}">Get it on Google Play</a>
  ${IOS_URL ? `<a class="btn ghost" href="${esc(IOS_URL)}">Download on the App Store</a>` : ""}
</div>
<script nonce="${nonce}">
  (function () {
    var android = /android/i.test(navigator.userAgent);
    var open = document.getElementById("open");
    if (android) open.href = ${JSON.stringify(intentUrl)};
    var copy = document.getElementById("copy");
    if (copy) copy.onclick = function () {
      var t = document.getElementById("code").textContent;
      (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(
        function () { copy.textContent = "Copied"; },
        function () { copy.textContent = t; }
      );
    };
    // Android: go straight to the app (or the store if it isn't installed).
    ${owner ? "if (android) setTimeout(function () { location.href = open.href; }, 300);" : ""}
  })();
</script>
</body>
</html>`);
});

// Digital Asset Links: lets Android open /r/* links in the app without asking.
router.get("/.well-known/assetlinks.json", (req, res) => {
  const fingerprints = String(process.env.ANDROID_CERT_SHA256 || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!fingerprints.length) return res.status(404).json({ message: "Not configured" });
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.json([
    {
      relation: ["delegate_permission/common.handle_all_urls"],
      target: { namespace: "android_app", package_name: ANDROID_PACKAGE, sha256_cert_fingerprints: fingerprints },
    },
  ]);
});

// Universal Links: lets iOS open /r/* links in the app.
router.get(["/.well-known/apple-app-site-association", "/apple-app-site-association"], (req, res) => {
  const team = String(process.env.APPLE_TEAM_ID || "").trim();
  if (!team) return res.status(404).json({ message: "Not configured" });
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.type("application/json").send(
    JSON.stringify({
      applinks: {
        apps: [],
        details: [{ appID: `${team}.${IOS_BUNDLE_ID}`, appIDs: [`${team}.${IOS_BUNDLE_ID}`], paths: ["/r/*"], components: [{ "/": "/r/*" }] }],
      },
    }),
  );
});

export { inviteBaseUrl };
export default router;
