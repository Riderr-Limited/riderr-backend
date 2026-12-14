// Creates (or resets) a demo merchant for the developer portal, so the
// frontend team can log in and see every screen without signing up.
//
//   npm run seed-demo-merchant              # test mode only (safe default)
//   npm run seed-demo-merchant -- --approve # also approve live mode
//
// The account: email already verified, one pickup location in Kabuga, Kano, and a
// fresh test API key. It prints the login and the test key once.
// Running it again resets the password and test key.
//
// Uses MONGODB_URL from .env. Point it at a dev/staging database: with
// --approve on production, the demo merchant could create real deliveries.
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import dns from "dns";
import dotenv from "dotenv";
import User from "../models/user.models.js";
import Partner from "../models/partner.model.js";

dotenv.config();

const EMAIL = (process.env.DEMO_MERCHANT_EMAIL || "demo.merchant@riderr.ng").toLowerCase();
const PHONE = process.env.DEMO_MERCHANT_PHONE || "08000000001";
const PASSWORD = process.env.DEMO_MERCHANT_PASSWORD || `Demo-${crypto.randomBytes(4).toString("hex")}`;
const APPROVE = process.argv.includes("--approve");

// The demo pickup location. Coordinates are Kabuga, Kano (approximate).
const DEMO_ADDRESS = "Kabuga, Kano";
const DEMO_LOCATION = {
  name: "Demo store (Kabuga)",
  address: DEMO_ADDRESS,
  lat: 11.989,
  lng: 8.495,
  instructions: "Demo location",
};

const run = async () => {
  if (PASSWORD.length < 8) throw new Error("DEMO_MERCHANT_PASSWORD must be at least 8 characters");
  if (!process.env.MONGODB_URL) throw new Error("MONGODB_URL is not set");
  try {
    await mongoose.connect(process.env.MONGODB_URL);
  } catch (e) {
    // Some home/ISP DNS servers can't answer the SRV lookup mongodb+srv:// needs
    // ("querySrv EBADRESP / ECONNREFUSED"). Retry with public DNS.
    if (!/querySrv|ENOTFOUND|EBADRESP|ECONNREFUSED/.test(String(e?.message))) throw e;
    console.log("Your DNS couldn't find the database address; retrying with public DNS (1.1.1.1, 8.8.8.8)...");
    dns.setServers(["1.1.1.1", "8.8.8.8"]);
    await mongoose.connect(process.env.MONGODB_URL);
  }

  let user = await User.findOne({ email: EMAIL });
  if (user && user.role !== "merchant") {
    throw new Error(`${EMAIL} already belongs to a ${user.role} account. Set DEMO_MERCHANT_EMAIL to another address.`);
  }
  const phoneOwner = await User.findOne({ phone: PHONE, email: { $ne: EMAIL } }).select("_id");
  if (phoneOwner) throw new Error(`Phone ${PHONE} is used by another account. Set DEMO_MERCHANT_PHONE to another number.`);

  const password = await bcrypt.hash(PASSWORD, 10);
  if (user) {
    await User.updateOne(
      { _id: user._id },
      { $set: { password, isVerified: true, isActive: true }, $unset: { emailVerificationToken: 1, emailVerificationExpires: 1 } }
    );
  } else {
    user = await User.create({
      role: "merchant",
      name: "Demo Merchant",
      email: EMAIL,
      phone: PHONE,
      password,
      isVerified: true,
      isActive: true,
    });
  }

  let partner = await Partner.findOne({ ownerUserId: user._id });
  if (!partner) {
    partner = new Partner({
      ownerUserId: user._id,
      businessName: "Riderr Demo Shop",
      contactName: "Demo Merchant",
      contactEmail: EMAIL,
      contactPhone: PHONE,
      website: "https://example.com",
      status: "pending_review",
    });
  }
  partner.businessAddress = DEMO_ADDRESS;
  // Move the location this script made earlier (e.g. the old Ikeja one) to
  // Kabuga; locations the user added in the portal are left alone.
  const seeded = partner.pickupLocations.find((l) => l.instructions === DEMO_LOCATION.instructions);
  if (seeded) {
    seeded.set({ ...DEMO_LOCATION, isActive: true });
  } else if (!partner.activePickupLocations().length) {
    partner.pickupLocations.push({
      ...DEMO_LOCATION,
      contactName: "Demo Merchant",
      contactPhone: PHONE,
      isDefault: true,
    });
  }
  if (APPROVE) {
    partner.status = "active";
    partner.set("review.reviewedAt", new Date());
    partner.set("review.note", "Demo account");
  }
  const { key, record } = Partner.newApiKey("test");
  partner.set("keys.test", record);
  await partner.save();

  console.log("\nDemo merchant ready\n");
  console.log(`  Portal login email:    ${EMAIL}`);
  console.log(`  Portal login password: ${PASSWORD}`);
  console.log(`  Test API key:          ${key}`);
  console.log(`  Pickup location id:    ${partner.activePickupLocations()[0]._id}`);
  console.log(`  Status:                ${partner.status}${APPROVE ? " (live mode approved)" : " (test mode only)"}\n`);
  console.log("The key and password are shown only now. Run this again to reset them.");
  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error("Could not create the demo merchant:", err.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
