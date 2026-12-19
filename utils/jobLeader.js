// utils/jobLeader.js
// Several servers (AWS, Google Cloud, Render, a spare) can share one database,
// but the background jobs in jobs/ must run on exactly one of them, or
// dispatch, notifications and merchant webhooks happen twice.
//
// The servers agree through one MongoDB document: whoever holds its lease runs
// the jobs and renews it every RENEW_MS. If that server dies, the lease runs
// out after LEASE_MS and the next server to ask takes over, so the jobs move
// with failover without anyone touching a setting.
//
// Job files import this module in place of node-cron: `cron.schedule` here
// registers the task as usual, but each tick does nothing unless this server
// is the leader.
//
// RUN_JOBS=false keeps a server from ever taking the lease.
import os from "os";
import crypto from "crypto";
import mongoose from "mongoose";
import nodeCron from "node-cron";

const LOCK_ID = "background-jobs";
const LEASE_MS = 60_000;
const RENEW_MS = 15_000;
// Stop acting as leader a little before the lease ends, so two servers never
// run jobs at the same moment even if their clocks differ slightly.
const SAFETY_MS = 10_000;

const serverId = `${process.env.SERVER_NAME || os.hostname()}:${process.pid}:${crypto
  .randomBytes(3)
  .toString("hex")}`;

let leaderUntil = 0; // local time until which this server may act as leader
let timer = null;

const locks = () => mongoose.connection.collection("joblocks");

export const isJobLeader = () => Date.now() < leaderUntil;

const tryAcquire = async () => {
  const now = new Date();
  try {
    // Take the lease if it is ours or has run out. When another server holds
    // a live lease, the filter misses and the upsert hits the unique _id:
    // that duplicate-key error just means "not leader".
    await locks().updateOne(
      { _id: LOCK_ID, $or: [{ owner: serverId }, { expiresAt: { $lt: now } }] },
      { $set: { owner: serverId, expiresAt: new Date(now.getTime() + LEASE_MS), renewedAt: now } },
      { upsert: true },
    );
    const wasLeader = isJobLeader();
    leaderUntil = now.getTime() + LEASE_MS - SAFETY_MS;
    if (!wasLeader) console.log(` Background jobs: this server (${serverId}) is now running them`);
  } catch (error) {
    const wasLeader = isJobLeader();
    leaderUntil = 0;
    if (error?.code !== 11000) console.error(" Background jobs lock error:", error.message);
    else if (wasLeader) console.warn(" Background jobs: another server took over");
  }
};

/** Start competing for the lease. Call once, after MongoDB is connected. */
export const startJobLeaderElection = () => {
  if (process.env.RUN_JOBS?.trim().toLowerCase() === "false") {
    console.warn(" Background jobs are OFF on this server (RUN_JOBS=false)");
    return;
  }
  if (timer) return;
  tryAcquire();
  timer = setInterval(tryAcquire, RENEW_MS);
  timer.unref?.();
};

/** Give the lease up on shutdown so another server takes over at once. */
export const releaseJobLeader = async () => {
  if (timer) clearInterval(timer);
  timer = null;
  if (!isJobLeader()) return;
  leaderUntil = 0;
  try {
    await locks().deleteOne({ _id: LOCK_ID, owner: serverId });
  } catch {}
};

/** Drop-in for node-cron's schedule: the task only runs on the leader. */
const schedule = (expression, task, options) =>
  nodeCron.schedule(
    expression,
    (...args) => {
      if (isJobLeader()) return task(...args);
    },
    options,
  );

export default { schedule };
