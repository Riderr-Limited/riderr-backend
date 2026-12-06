// services/payments/payout.service.js
// Pays out the rider's share of an in-app (card/transfer) payment once the job
// is done. Riderr keeps its commission (payment.platformFee); the rest
// (payment.companyAmount) goes to:
//   - the rider's company, if they belong to one (Company.bankAccount), or
//   - the rider themself, for individual riders (Driver.bankDetails).
import mongoose from "mongoose";
import Payment from "../../models/payments.models.js";
import Company from "../../models/company.models.js";
import Driver from "../../models/riders.models.js";
import { initiateTransfer } from "../../utils/flutterwave.js";
import { reserveCommission, releaseCommission, allocateRecovered } from "./commission.service.js";
import { classifyPayoutError, nextRetryAt, alertAdminsAboutPayouts, MAX_AUTO_RETRIES } from "./payoutIssues.service.js";
import { paysRiderBalance, creditRiderBalance, markWithdrawalFailedAtBank } from "./riderWallet.service.js";

export const platformFeePercent = (kind = "delivery") => {
  const specific = kind === "ride" ? parseFloat(process.env.RIDE_PLATFORM_FEE_PERCENTAGE) : NaN;
  if (Number.isFinite(specific)) return specific;
  return parseFloat(process.env.PLATFORM_FEE_PERCENTAGE) || 10;
};

/** Split an amount into Riderr's commission and the payee's share. */
export const splitAmount = (amount, kind = "delivery") => {
  const platformFee = Math.round((amount * platformFeePercent(kind)) / 100);
  return { platformFee, companyAmount: amount - platformFee };
};

/** Who gets paid for a job done by this rider, and their bank details. */
export const resolvePayee = async (driverOrId, { companyId } = {}) => {
  // An ObjectId also has an _id (pointing to itself), so check for a real
  // rider record before using it as one.
  const isDoc = driverOrId && typeof driverOrId === "object" && !(driverOrId instanceof mongoose.Types.ObjectId) && "userId" in driverOrId;
  const driver = isDoc ? driverOrId : driverOrId ? await Driver.findById(driverOrId) : null;
  if (!driver && !companyId) return { error: "Rider not found" };

  // A job that belongs to a company (e.g. a delivery the company accepted)
  // is paid to that company.
  const payCompanyId = companyId || driver?.companyId;
  if (payCompanyId) {
    const company = await Company.findById(payCompanyId?._id || payCompanyId);
    if (!company) return { error: "Company not found" };
    const b = company.bankAccount || {};
    if (!b.accountNumber || !b.bankCode || !b.accountName) {
      return { type: "company", id: company._id, name: company.name, error: "Company bank account is not set up" };
    }
    return { type: "company", id: company._id, name: company.name, bank: b };
  }

  const b = driver.bankDetails || {};
  if (!b.accountNumber || !b.bankCode || !b.accountName) {
    return { type: "driver", id: driver._id, error: "Rider has not added a bank account" };
  }
  if (!b.verified) {
    return { type: "driver", id: driver._id, error: "Rider's bank account is not verified" };
  }
  return { type: "driver", id: driver._id, bank: b };
};

/**
 * Pay the payee's share for a successful in-app payment. Safe to call more
 * than once: only the first call moves money.
 *   - Individual riders: the share goes into their Riderr balance and they
 *     withdraw it when they want (riderWallet.service.js). Returns held: true.
 *   - Companies: transferred to the company's bank account now.
 * Returns { success, held, status, transferId, transferReference, error, requiresAction }.
 */
export const payoutPayment = async (paymentId, driverOrId, { companyId } = {}) => {
  const current = await Payment.findById(paymentId).select("driverId companyId").lean();
  if (current && (await paysRiderBalance(current, driverOrId, companyId))) {
    if (!current.driverId) {
      const id = driverOrId?._id || driverOrId;
      if (id) await Payment.updateOne({ _id: paymentId, driverId: null }, { $set: { driverId: id } });
    }
    return creditRiderBalance(paymentId);
  }
  // Claim the payout atomically so two calls can't both transfer.
  const payment = await Payment.findOneAndUpdate(
    {
      _id: paymentId,
      status: "successful",
      paymentMethod: { $ne: "cash" },
      purpose: { $ne: "commission" },
      "escrowDetails.settledToCompany": { $ne: true },
      "metadata.payoutStatus": { $nin: ["processing", "paid"] },
      // Never pay out a payment that is being refunded to the customer.
      "refund.status": { $nin: ["pending", "processing", "refunded"] }
    },
    { $set: { "metadata.payoutStatus": "processing", "metadata.payoutStartedAt": new Date() } },
    { new: true }
  );
  if (!payment) return { success: false, skipped: true, error: "Not eligible for payout (unpaid, cash, or already paid out)" };

  const driverId = payment.driverId || (driverOrId instanceof mongoose.Types.ObjectId ? driverOrId : driverOrId?._id || driverOrId);
  let deducted = 0;

  const fail = async (error, requiresAction) => {
    if (deducted) await releaseCommission(driverId, deducted);
    const issue = classifyPayoutError(error, requiresAction);
    const attempts = (payment.metadata?.payoutAttempts || 0) + 1;
    const autoRetry = issue.retry && attempts < MAX_AUTO_RETRIES;
    await Payment.updateOne(
      { _id: payment._id },
      {
        $set: {
          "metadata.payoutStatus": "failed",
          "metadata.payoutError": error,
          "metadata.payoutRequiresAction": issue.riderAction || requiresAction || null,
          "metadata.payoutFailureCode": issue.code,
          "metadata.payoutFailureMessage": issue.rider,
          "metadata.payoutFailedAt": new Date(),
          "metadata.payoutAttempts": attempts,
          "metadata.payoutNextRetryAt": autoRetry ? nextRetryAt(attempts) : null,
        },
        $push: { auditLog: { action: "payout_failed", timestamp: new Date(), details: { error, code: issue.code, attempts } } }
      }
    );
    console.warn(` Payout failed (${issue.code}) for payment ${payment._id}: ${error}`);
    alertAdminsAboutPayouts(issue).catch(() => {});
    return { success: false, error, requiresAction: issue.riderAction || requiresAction, code: issue.code, message: issue.rider };
  };

  const payee = await resolvePayee(driverOrId || payment.driverId, { companyId: companyId || payment.companyId });
  if (payee.error || !payee.bank) {
    return fail(payee.error || "No payee", payee.type === "driver" ? "rider_add_bank_account" : "company_add_bank_account");
  }

  // Take any commission the rider owes out of this payout. If an earlier try
  // already took some (and the bank then refused the transfer), don't take it again.
  const already = Math.max(0, payment.metadata?.priorCommissionDeducted || 0);
  const share = Math.max(0, payment.companyAmount - already);
  deducted = await reserveCommission(driverId, share);
  const transferAmount = share - deducted;

  const reference = `PAYOUT-${payment.paystackReference || payment._id}-${Date.now()}`;
  const job = payment.rideId ? `ride ${payment.rideId}` : `delivery ${payment.deliveryId}`;
  let result;
  if (transferAmount > 0) {
    result = await initiateTransfer({
      accountBank: payee.bank.bankCode,
      accountNumber: payee.bank.accountNumber,
      amount: transferAmount,
      beneficiaryName: payee.bank.accountName,
      reference,
      reason: `Riderr payout for ${job}`
    });
    if (!result.success) return fail(result.message || "Transfer failed");
  } else {
    // The whole share went to paying off cash commission: nothing to send.
    result = { success: true, data: { transferCode: null, reference: null, status: "not_needed" } };
  }
  if (deducted) await allocateRecovered(driverId, deducted, "payout", { payoutPaymentId: payment._id });

  await Payment.updateOne(
    { _id: payment._id },
    {
      $set: {
        "escrowDetails.settledToCompany": true,
        "escrowDetails.settlementDate": new Date(),
        "escrowDetails.paystackTransferId": result.data.transferCode,
        "metadata.payoutStatus": "paid",
        "metadata.payoutError": null,
        "metadata.payoutFailureCode": null,
        "metadata.payoutFailureMessage": null,
        "metadata.payoutNextRetryAt": null,
        "metadata.settlementReference": result.data.reference,
        "metadata.settlementStatus": result.data.status,
        "metadata.payee": { type: payee.type, id: payee.id },
        "metadata.commissionDeducted": already + deducted,
        "metadata.amountTransferred": transferAmount
      },
      $push: {
        auditLog: {
          action: payee.type === "company" ? "settled_to_company" : "settled_to_driver",
          timestamp: new Date(),
          details: { transferId: result.data.transferCode, amount: transferAmount, commissionDeducted: deducted, payee: payee.type }
        }
      }
    }
  );

  return {
    success: true,
    status: result.data.status,
    transferId: result.data.transferCode,
    transferReference: result.data.reference,
    amount: transferAmount,
    commissionDeducted: already + deducted,
    settledAt: new Date(),
    payee: payee.type
  };
};


/**
 * Retry failed payouts that can be retried automatically (Riderr-side
 * problems such as an empty payout balance), when their retry time comes.
 * Run by jobs/payoutRetry.js.
 */
export const retryFailedPayouts = async ({ now = new Date(), limit = 50 } = {}) => {
  // (Individual riders' failed payouts go back into their balance here.)
  const due = await Payment.find({
    status: "successful",
    "metadata.payoutStatus": "failed",
    "metadata.payoutNextRetryAt": { $ne: null, $lte: now },
    "escrowDetails.settledToCompany": { $ne: true },
  })
    .sort({ "metadata.payoutNextRetryAt": 1 })
    .limit(limit)
    .select("_id driverId companyId")
    .lean();
  let paid = 0;
  let failed = 0;
  for (const p of due) {
    const r = await payoutPayment(p._id, p.driverId, { companyId: p.companyId });
    if (r.success) paid++;
    else if (!r.skipped) failed++;
  }
  return { due: due.length, paid, failed };
};

/**
 * Flutterwave accepted a transfer, then the bank refused it (transfer.completed
 * with status FAILED). Mark the payout failed again so it can be retried.
 */
export const markTransferFailed = async (transferRef, reason) => {
  if (!transferRef) return null;
  const w = await markWithdrawalFailedAtBank(transferRef, reason);
  if (w) return w;
  const payment = await Payment.findOne({ "metadata.settlementReference": transferRef, "metadata.payoutStatus": "paid" });
  if (!payment) return null;
  const issue = classifyPayoutError(reason);
  const attempts = (payment.metadata?.payoutAttempts || 0) + 1;
  const autoRetry = issue.retry && attempts < MAX_AUTO_RETRIES;
  await Payment.updateOne(
    { _id: payment._id, "metadata.payoutStatus": "paid" },
    {
      $set: {
        "escrowDetails.settledToCompany": false,
        "metadata.payoutStatus": "failed",
        "metadata.payoutError": reason || "Transfer failed at the bank",
        "metadata.payoutRequiresAction": issue.riderAction || null,
        "metadata.payoutFailureCode": issue.code,
        "metadata.payoutFailureMessage": issue.rider,
        "metadata.payoutFailedAt": new Date(),
        "metadata.payoutAttempts": attempts,
        "metadata.payoutNextRetryAt": autoRetry ? nextRetryAt(attempts) : null,
        // The commission taken from this payout stays taken; the retry sends the rest.
        "metadata.priorCommissionDeducted": payment.metadata?.commissionDeducted || 0,
        "metadata.amountTransferred": 0,
      },
      $push: { auditLog: { action: "payout_failed_at_bank", timestamp: new Date(), details: { transferRef, reason, code: issue.code } } },
    }
  );
  console.warn(` Payout ${transferRef} failed at the bank (${issue.code}): ${reason}`);
  alertAdminsAboutPayouts(issue).catch(() => {});
  return { paymentId: payment._id, code: issue.code };
};
