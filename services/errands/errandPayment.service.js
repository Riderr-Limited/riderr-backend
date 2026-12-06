// services/errands/errandPayment.service.js
// Errand money. The customer pays up front, in the app:
//
//   total = item money (what the rider may spend) + delivery fee
//
//   - Riderr's commission is taken from the delivery fee only.
//   - When the rider starts the errand, the item money is sent to them
//     (their bank; a company rider's goes to their company) so they can buy.
//   - When the customer confirms completion, the rider gets the fee (minus
//     commission and any cash commission they owe). Item money they didn't
//     spend is taken off that payout and refunded to the customer (manual
//     refund queue, like other refunds).
//   - Cancelled before the start (the only time it can be cancelled): full refund.
import crypto from "crypto";
import Payment from "../../models/payments.models.js";
import Driver from "../../models/riders.models.js";
import { calculateFare } from "../../utils/fareCalculator.js";
import { initiateTransfer } from "../../utils/flutterwave.js";
import { resolvePayee, payoutPayment, platformFeePercent } from "../payments/payout.service.js";
import { markRefundPending } from "../payments/refund.service.js";
import { getRoute } from "../maps/routing.service.js";

export class ErrandPaymentError extends Error {
  constructor(message, statusCode = 400, code) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

const money = (n) => Math.round(Number(n) || 0);

/** Price an errand on the server (customers can't set the fee themselves). */
export const quoteErrand = async ({ errandType, spendingLimit, estimatedItemCost, pickupLat, pickupLng, destinationLat, destinationLng }) => {
  const itemMoney = money(errandType === "PURCHASE" ? spendingLimit : estimatedItemCost);
  if (itemMoney < 0) throw new ErrandPaymentError("Item money can't be negative", 400, "INVALID_AMOUNT");
  const hasRoute = [pickupLat, pickupLng, destinationLat, destinationLng].every((v) => Number.isFinite(Number(v)));
  // Road distance (Google Routes when configured, otherwise an estimate).
  const km = hasRoute
    ? (await getRoute({ lat: Number(pickupLat), lng: Number(pickupLng) }, { lat: Number(destinationLat), lng: Number(destinationLng) })).distanceMeters / 1000
    : 0;
  const fare = calculateFare({ distance: Math.max(km, 1), itemType: "parcel", itemWeight: 1, vehicleType: "bike" });
  const deliveryFee = money((fare.totalFare || 0) + Number(process.env.ERRAND_SERVICE_CHARGE || 0));
  const platformFee = money((deliveryFee * platformFeePercent("delivery")) / 100);
  return { itemMoney, deliveryFee, platformFee, riderFee: deliveryFee - platformFee, total: itemMoney + deliveryFee, distanceKm: Math.round(km * 10) / 10 };
};

/** The payment the customer completes through the checkout page. */
export const createErrandPayment = async (errand, customer, quote) => {
  const reference = `RIDERR-ERR-${Date.now()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
  return Payment.create({
    errandId: errand._id,
    customerId: customer._id,
    companyId: errand.companyId || null,
    amount: quote.total,
    currency: "NGN",
    status: "pending",
    paymentMethod: "checkout",
    paystackReference: reference,
    gatewayReference: reference,
    platformFee: quote.platformFee,
    // The rider's share of the fee. Item money is handled separately.
    companyAmount: quote.riderFee,
    metadata: { kind: "errand", itemMoney: quote.itemMoney, deliveryFee: quote.deliveryFee, customerEmail: customer.email },
  });
};

const paymentFor = (errandId) => Payment.findOne({ errandId, purpose: { $ne: "commission" }, "metadata.kind": "errand" }).sort({ createdAt: -1 });

/**
 * Send the item money to the rider when they start. Safe to call again:
 * it's claimed atomically and only sent once.
 */
export const releaseItemMoney = async (errand, driver) => {
  const payment = await paymentFor(errand._id);
  const amount = money(payment?.metadata?.itemMoney);
  if (!payment || payment.status !== "successful" || amount <= 0) return { status: "not_needed", amount: 0 };

  const claimed = await Payment.findOneAndUpdate(
    { _id: payment._id, "metadata.itemMoneyStatus": { $nin: ["processing", "sent"] } },
    { $set: { "metadata.itemMoneyStatus": "processing", "metadata.itemMoneyStartedAt": new Date() } },
    { new: true }
  );
  if (!claimed) return { status: payment.metadata?.itemMoneyStatus || "processing", amount };

  const payee = await resolvePayee(driver, { companyId: errand.companyId });
  const fail = async (error) => {
    await Payment.updateOne({ _id: payment._id }, { $set: { "metadata.itemMoneyStatus": "failed", "metadata.itemMoneyError": error } });
    return { status: "failed", amount, error };
  };
  if (payee.error || !payee.bank) return fail(payee.error || "No bank account to send it to");

  const result = await initiateTransfer({
    accountBank: payee.bank.bankCode,
    accountNumber: payee.bank.accountNumber,
    amount,
    beneficiaryName: payee.bank.accountName,
    reference: `ERRAND-ITEM-${errand.referenceId || errand._id}-${Date.now()}`,
    reason: `Riderr errand ${errand.referenceId || ""} item money`,
  });
  if (!result.success) return fail(result.message || "Transfer failed");
  await Payment.updateOne(
    { _id: payment._id },
    { $set: { "metadata.itemMoneyStatus": "sent", "metadata.itemMoneySent": amount, "metadata.itemMoneySentAt": new Date(), "metadata.itemMoneyReference": result.data?.reference, "metadata.itemMoneyPayee": payee.type } }
  );
  return { status: "sent", amount, to: payee.type };
};

/**
 * After the customer confirms: pay the rider their fee, minus unused item
 * money, and queue a refund of the unused item money to the customer.
 */
export const settleErrand = async (errand) => {
  const payment = await paymentFor(errand._id);
  if (!payment || payment.status !== "successful") return { status: "not_paid_in_app" };

  const itemMoney = money(payment.metadata?.itemMoney);
  const sent = payment.metadata?.itemMoneyStatus === "sent" ? money(payment.metadata.itemMoneySent) : 0;
  const spent = Math.min(money(errand.actualSpend), itemMoney);
  const riderFee = money(payment.metadata?.riderFeeOriginal ?? payment.companyAmount);
  // What the rider is owed now: fee, plus anything they spent beyond what was sent, minus what they kept.
  const owedToRider = riderFee + spent - sent;
  const unused = itemMoney - spent; // back to the customer

  let refundQueued = 0;
  if (unused > 0 && !payment.metadata?.unusedRefundId) {
    const refundDoc = await Payment.create({
      errandId: errand._id,
      customerId: payment.customerId,
      amount: unused,
      currency: "NGN",
      status: "successful",
      paymentMethod: payment.paymentMethod === "cash" ? "card" : payment.paymentMethod,
      paystackReference: `${payment.paystackReference}-UNUSED`,
      platformFee: 0,
      companyAmount: 0,
      metadata: { kind: "errand_unused", parentPaymentId: payment._id, payoutStatus: "not_applicable" },
    });
    markRefundPending(refundDoc, { amount: unused, cancellationFee: 0, reason: `Unused item money from errand ${errand.referenceId}`, requestedBy: payment.customerId });
    await refundDoc.save();
    refundQueued = unused;
    await Payment.updateOne({ _id: payment._id }, { $set: { "metadata.unusedRefundId": refundDoc._id } });
  }

  // The rider kept more than they're owed: the rest is added to what they owe Riderr.
  if (owedToRider < 0 && !payment.metadata?.errandDebtRecorded && errand.driverId) {
    await Driver.updateOne({ _id: errand.driverId }, { $inc: { "commission.owed": -owedToRider, "commission.totalCharged": -owedToRider } });
    await Payment.updateOne({ _id: payment._id }, { $set: { "metadata.errandDebtRecorded": -owedToRider } });
  }

  await Payment.updateOne(
    { _id: payment._id },
    { $set: { companyAmount: Math.max(0, owedToRider), driverId: errand.driverId, "metadata.riderFeeOriginal": riderFee, "metadata.errandSpent": spent } }
  );
  const payout = owedToRider > 0
    ? await payoutPayment(payment._id, errand.driverId, { companyId: errand.companyId })
    : { success: true, skipped: true, amount: 0 };
  return { riderFee, spent, itemMoneySent: sent, paidToRider: owedToRider > 0 ? owedToRider : 0, refundToCustomer: refundQueued, payout };
};

/** Cancelled before the start: refund everything that was paid. */
export const refundErrand = async (errand, requestedBy, reason) => {
  const payment = await paymentFor(errand._id);
  if (!payment || payment.status !== "successful") return { refundPending: false };
  const pending = markRefundPending(payment, { amount: payment.amount, cancellationFee: 0, reason: `Errand ${errand.referenceId} cancelled: ${reason}`, requestedBy });
  if (pending.pending) await payment.save();
  return { refundPending: !!pending.pending, amount: pending.amount };
};

export const errandPaymentStatus = async (errandId) => {
  const p = await paymentFor(errandId);
  if (!p) return null;
  return {
    reference: p.paystackReference,
    status: p.status,
    total: p.amount,
    itemMoney: p.metadata?.itemMoney || 0,
    deliveryFee: p.metadata?.deliveryFee || 0,
    itemMoneyStatus: p.metadata?.itemMoneyStatus || "not_sent",
    payoutStatus: p.metadata?.payoutStatus || null,
    refund: p.refund?.status ? { status: p.refund.status, amount: p.refund.amount } : null,
  };
};
