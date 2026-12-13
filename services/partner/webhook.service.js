// services/partner/webhook.service.js
// Sends merchants their delivery updates.
//
// Each PartnerWebhookEvent is POSTed as JSON to the merchant's webhook URL for
// that mode, signed with the merchant's webhook secret:
//   Riderr-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">
// A 2xx answer within 10 seconds counts as received. Anything else is retried
// after 1, 5, 15, 30 min, then 1, 2, 4, 8, 12 h, for up to 24 hours. Events of
// one delivery are sent in order: a later one waits while an earlier one is
// still being retried.
//
// Webhook URLs must be public HTTPS addresses: private, local and cloud
// metadata addresses are refused, so the feature can't be used to reach
// Riderr's own network.
import crypto from "crypto";
import dns from "dns";
import net from "net";
import Partner from "../../models/partner.model.js";
import PartnerWebhookEvent from "../../models/partnerWebhookEvent.model.js";
import { MerchantError, pageParams, pagination } from "./common.js";

const RETRY_MINUTES = [1, 5, 15, 30, 60, 120, 240, 480, 720];
const RETRY_WINDOW_MS = 24 * 3600 * 1000;
const TIMEOUT_MS = Number(process.env.MERCHANT_WEBHOOK_TIMEOUT_MS) || 10000;
const LOCK_MS = 60 * 1000;

export const signPayload = (secret, timestamp, body) =>
  crypto.createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

// ---------------------------------------------------------------------------
// URL safety
// ---------------------------------------------------------------------------

const allowHttp = () => process.env.NODE_ENV !== "production" && process.env.MERCHANT_WEBHOOK_ALLOW_HTTP === "true";

const privateV4 = (ip) => {
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
};

const privateIp = (ip) => {
  if (net.isIPv4(ip)) return privateV4(ip);
  const v6 = ip.toLowerCase();
  if (v6.startsWith("::ffff:")) return privateIp(v6.slice(7));
  return v6 === "::" || v6 === "::1" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe80") || v6.startsWith("ff");
};

/** Format check, when the merchant saves the URL. Returns the cleaned URL. */
export const checkWebhookUrl = (raw) => {
  let u;
  try {
    u = new URL(String(raw || "").trim());
  } catch {
    throw new MerchantError(400, "WEBHOOK_URL_INVALID", "Enter a full URL, e.g. https://shop.example.com/riderr/webhook");
  }
  if (u.protocol !== "https:" && !(allowHttp() && u.protocol === "http:")) {
    throw new MerchantError(400, "WEBHOOK_URL_INVALID", "The webhook URL must start with https://");
  }
  if (u.username || u.password) throw new MerchantError(400, "WEBHOOK_URL_INVALID", "Don't put a username or password in the URL");
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") ||
      (net.isIP(host) && privateIp(host) && !allowHttp())) {
    throw new MerchantError(400, "WEBHOOK_URL_NOT_ALLOWED", "The webhook URL must be a public address on the internet");
  }
  if (u.toString().length > 500) throw new MerchantError(400, "WEBHOOK_URL_INVALID", "The webhook URL is too long");
  return u.toString();
};

/** Before each send: the host must not resolve to a private address. */
const assertPublicHost = async (url) => {
  if (allowHttp()) return;
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.promises.lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => privateIp(a.address))) {
    throw new Error("The webhook URL points to a private address");
  }
};

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

/** POST one payload. Returns { ok, status, error, url }. */
const post = async (url, secret, eventId, type, payload) => {
  const body = JSON.stringify(payload);
  const t = Math.floor(Date.now() / 1000);
  try {
    await assertPublicHost(url);
    const res = await fetch(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Riderr-Webhooks/1.0",
        "Riderr-Event": type,
        "Riderr-Event-Id": eventId,
        "Riderr-Signature": `t=${t},v1=${signPayload(secret, t, body)}`,
      },
      body,
    });
    await res.text().catch(() => "");
    if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status, url };
    return { ok: false, status: res.status, error: `Your endpoint answered HTTP ${res.status}`, url };
  } catch (e) {
    const msg = e?.name === "TimeoutError" ? `No answer within ${TIMEOUT_MS / 1000} seconds` : e?.cause?.code || e?.message || "Request failed";
    return { ok: false, status: null, error: String(msg).slice(0, 300), url };
  }
};

const loadEndpoint = async (partnerId, mode) => {
  const p = await Partner.findById(partnerId).select(`+webhooks.${mode}.secret`).lean();
  const w = p?.webhooks?.[mode];
  if (!p || p.status === "suspended") return null;
  return w?.url && w?.secret ? { url: w.url, secret: w.secret } : null;
};

/** Try to send one claimed event and record the result. */
const deliverEvent = async (ev) => {
  const endpoint = await loadEndpoint(ev.partnerId, ev.mode);
  const now = new Date();
  if (!endpoint) {
    await PartnerWebhookEvent.updateOne({ _id: ev._id }, { $set: { status: "no_endpoint", lockedUntil: null, lastError: "No webhook URL set for this mode" } });
    return "no_endpoint";
  }
  const r = await post(endpoint.url, endpoint.secret, ev.payload.id, ev.type, ev.payload);
  const attempts = (ev.attempts || 0) + 1;
  if (r.ok) {
    await PartnerWebhookEvent.updateOne(
      { _id: ev._id },
      { $set: { status: "delivered", deliveredAt: now, attempts, lastAttemptAt: now, lastResponseStatus: r.status, lastError: null, lockedUntil: null, url: r.url } }
    );
    return "delivered";
  }
  const windowStart = new Date(ev.retryWindowStartedAt || ev.createdAt).getTime();
  const delayMin = RETRY_MINUTES[Math.min(attempts - 1, RETRY_MINUTES.length - 1)];
  const next = new Date(now.getTime() + delayMin * 60 * 1000);
  const giveUp = attempts > RETRY_MINUTES.length || next.getTime() - windowStart > RETRY_WINDOW_MS;
  await PartnerWebhookEvent.updateOne(
    { _id: ev._id },
    {
      $set: {
        status: giveUp ? "failed" : "pending",
        attempts,
        nextAttemptAt: giveUp ? null : next,
        lastAttemptAt: now,
        lastResponseStatus: r.status,
        lastError: r.error,
        lockedUntil: null,
        url: r.url,
      },
    }
  );
  return giveUp ? "failed" : "retry";
};

/** Run by jobs/partnerEvents.js: send what is due. Safe on several servers. */
export const processWebhookQueue = async ({ max = 50 } = {}) => {
  const now = new Date();
  // Events left "sending" by a server that stopped.
  await PartnerWebhookEvent.updateMany({ status: "sending", lockedUntil: { $lt: now } }, { $set: { status: "pending", lockedUntil: null } });

  const counts = { delivered: 0, retry: 0, failed: 0, no_endpoint: 0, waiting: 0 };
  for (let i = 0; i < max; i++) {
    const ev = await PartnerWebhookEvent.findOneAndUpdate(
      { status: "pending", nextAttemptAt: { $lte: new Date() } },
      { $set: { status: "sending", lockedUntil: new Date(Date.now() + LOCK_MS) } },
      { sort: { createdAt: 1 }, returnDocument: "after" }
    ).lean();
    if (!ev) break;

    // Keep one delivery's updates in order.
    if (ev.deliveryId) {
      const earlier = await PartnerWebhookEvent.exists({
        deliveryId: ev.deliveryId,
        _id: { $ne: ev._id },
        sequence: { $lt: ev.sequence },
        status: { $in: ["pending", "sending"] },
      });
      if (earlier) {
        await PartnerWebhookEvent.updateOne({ _id: ev._id }, { $set: { status: "pending", lockedUntil: null, nextAttemptAt: new Date(Date.now() + 15 * 1000) } });
        counts.waiting++;
        continue;
      }
    }
    counts[await deliverEvent(ev)]++;
  }
  return counts;
};

// ---------------------------------------------------------------------------
// Portal actions
// ---------------------------------------------------------------------------

export const eventView = (e) => ({
  id: e.payload?.id || `evt_${e._id}`,
  type: e.type,
  livemode: e.mode === "live",
  deliveryId: e.deliveryId ? String(e.deliveryId) : null,
  sequence: e.sequence,
  status: e.status,
  attempts: e.attempts,
  nextAttemptAt: e.status === "pending" ? e.nextAttemptAt : null,
  lastAttemptAt: e.lastAttemptAt,
  lastResponseStatus: e.lastResponseStatus,
  lastError: e.lastError,
  deliveredAt: e.deliveredAt,
  createdAt: e.createdAt,
});

export const listEvents = async (partnerId, mode, query = {}, { withPayload = false } = {}) => {
  const { page, limit, skip } = pageParams(query, 100);
  const filter = { partnerId, mode };
  if (query.status) filter.status = { $in: String(query.status).split(",") };
  if (query.type) filter.type = { $in: String(query.type).split(",") };
  if (query.deliveryId) {
    if (!/^[a-f0-9]{24}$/i.test(String(query.deliveryId))) throw new MerchantError(400, "INVALID_ID", "Invalid deliveryId");
    filter.deliveryId = query.deliveryId;
  }
  if (query.since) {
    const since = new Date(query.since);
    if (Number.isNaN(since.getTime())) throw new MerchantError(400, "VALIDATION_FAILED", "since must be a date-time");
    filter.createdAt = { $gt: since };
  }
  const ascending = !!query.since; // polling: oldest first, so nothing is skipped
  const [rows, total] = await Promise.all([
    PartnerWebhookEvent.find(filter).sort({ createdAt: ascending ? 1 : -1 }).skip(skip).limit(limit).lean(),
    PartnerWebhookEvent.countDocuments(filter),
  ]);
  return {
    // withPayload (the Merchant API's GET /events): the event exactly as the
    // webhook sends it, plus how sending it went.
    events: rows.map((e) => {
      if (!withPayload) return eventView(e);
      const { status, attempts, lastAttemptAt, lastResponseStatus, lastError, deliveredAt } = eventView(e);
      return { ...e.payload, webhook: { status, attempts, lastAttemptAt, lastResponseStatus, lastError, deliveredAt } };
    }),
    pagination: pagination(total, page, limit),
  };
};

/** Send an event again (any status), with a fresh 24-hour retry window. */
export const resendEvent = async (partnerId, rawEventId) => {
  const eventId = String(rawEventId || "").replace(/^evt_/, ""); // the "evt_..." id or the bare one
  if (!/^[a-f0-9]{24}$/i.test(eventId)) throw new MerchantError(400, "INVALID_ID", "Invalid eventId");
  const ev = await PartnerWebhookEvent.findOneAndUpdate(
    { _id: eventId, partnerId, status: { $ne: "sending" } },
    { $set: { status: "pending", attempts: 0, nextAttemptAt: new Date(), retryWindowStartedAt: new Date(), lastError: null } },
    { returnDocument: "after" }
  ).lean();
  if (!ev) throw new MerchantError(404, "EVENT_NOT_FOUND", "Event not found (or it is being sent right now)");
  return eventView(ev);
};

/** A `ping` event sent straight away, so the merchant can check its endpoint and signature code. */
export const sendTestPing = async (partner, mode) => {
  const endpoint = await loadEndpoint(partner._id, mode);
  if (!endpoint) throw new MerchantError(400, "WEBHOOK_NOT_SET", `Set a ${mode} webhook URL first`);
  const ev = await PartnerWebhookEvent.create({
    partnerId: partner._id,
    mode,
    deliveryId: null,
    key: `ping:${Date.now()}:${crypto.randomBytes(4).toString("hex")}`,
    type: "ping",
    payload: { placeholder: true },
    status: "sending",
    lockedUntil: new Date(Date.now() + LOCK_MS),
  });
  const payload = { id: `evt_${ev._id}`, type: "ping", created: new Date().toISOString(), livemode: mode === "live", data: { message: "Webhook test from Riderr" } };
  await PartnerWebhookEvent.updateOne({ _id: ev._id }, { $set: { payload } });
  const r = await post(endpoint.url, endpoint.secret, payload.id, "ping", payload);
  const now = new Date();
  await PartnerWebhookEvent.updateOne(
    { _id: ev._id },
    { $set: { status: r.ok ? "delivered" : "failed", attempts: 1, lastAttemptAt: now, deliveredAt: r.ok ? now : null, lastResponseStatus: r.status, lastError: r.ok ? null : r.error, lockedUntil: null, nextAttemptAt: null, url: r.url } }
  );
  return { delivered: r.ok, url: endpoint.url, responseStatus: r.status, error: r.ok ? null : r.error, eventId: payload.id };
};
