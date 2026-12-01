// services/kyc/alerts.js
// Tell Riderr admins when identity checks are failing for a reason only they
// can fix (empty provider wallet, rejected key), instead of riders silently
// getting "try again later". At most one alert per problem per hour.
import User from "../../models/user.models.js";
import { sendNotification } from "../../utils/notification.js";

const lastSent = new Map(); // problem -> time
const EVERY_MS = 60 * 60 * 1000;

const PROBLEMS = {
  wallet: {
    title: "Identity checks stopped: wallet empty",
    message: (p) => `${p} says the wallet has no funds, so riders can't verify their NIN or selfie. Top up the ${p} wallet (and cancel any queued checks first, or they'll be charged).`,
  },
  key: {
    title: "Identity checks stopped: API key rejected",
    message: (p) => `${p} rejected Riderr's API key, so riders can't verify their identity. Check the ${p} secret key on the server (and any IP whitelist).`,
  },
};

export const alertAdmins = async (provider, kind) => {
  const problem = PROBLEMS[kind];
  if (!problem) return;
  const key = `${provider}:${kind}`;
  const now = Date.now();
  if (now - (lastSent.get(key) || 0) < EVERY_MS) return;
  lastSent.set(key, now);
  try {
    const admins = await User.find({ role: "admin", isActive: true }).select("_id").lean();
    await Promise.all(
      admins.map((a) =>
        sendNotification({
          userId: a._id,
          type: "system",
          priority: "urgent",
          title: problem.title,
          message: problem.message(provider),
          data: { type: "kyc_provider_problem", provider, problem: kind },
        })
      )
    );
  } catch (e) {
    console.error("KYC admin alert failed:", e.message);
  }
};
