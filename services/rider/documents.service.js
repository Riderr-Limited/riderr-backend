// services/rider/documents.service.js
// Rider documents (driver's licence, vehicle photo, insurance, ...).
//
// Files are stored encrypted in the database (KycFile, kind "document"), like
// KYC selfies: Render wipes the server's disk on every deploy. Each document
// is an entry in Driver.documents with url /api/documents/<fileId>, which only
// the rider, their company and admins can open.
import sharp from "sharp";
import Driver from "../../models/riders.models.js";
import KycFile from "../../models/kycFile.model.js";
import { encryptBuffer, decryptBuffer } from "../../utils/kycCrypto.js";
import { RiderError } from "./schedule.service.js";

export const DOC_TYPES = [
  "driver_license",
  "vehicle_photo",
  "vehicle_registration",
  "insurance",
  "road_worthiness",
  "id_card",
  "profile_photo",
];
// Needed before a company approves a rider from their documents.
export const REQUIRED_DOCS = ["driver_license", "vehicle_photo"];

// Field names older app versions send.
const LEGACY = {
  licensePhoto: "driver_license",
  vehiclePhoto: "vehicle_photo",
  insurancePhoto: "insurance",
  idCardPhoto: "id_card",
  vehicleRegistrationPhoto: "vehicle_registration",
};
export const UPLOAD_FIELDS = [...DOC_TYPES, ...Object.keys(LEGACY)];
export const MAX_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];

const typeOf = (field) => LEGACY[field] || field;
const fileUrl = (id) => `/api/documents/${id}`;
const ownFileId = (url) => (/^\/api\/documents\/([0-9a-f]{24})$/.exec(url || "") || [])[1] || null;

const prepare = async (file) => {
  if (file.size > MAX_BYTES) throw new RiderError(`${file.fieldname}: file must be under 8 MB`, 400, "FILE_TOO_LARGE");
  if (file.mimetype === "application/pdf") {
    if (file.buffer.subarray(0, 4).toString() !== "%PDF") throw new RiderError(`${file.fieldname}: not a valid PDF`, 400, "INVALID_FILE");
    return { buffer: file.buffer, contentType: "application/pdf" };
  }
  if (!IMAGE_TYPES.includes(file.mimetype)) {
    throw new RiderError(`${file.fieldname}: use a JPEG, PNG, WEBP or PDF`, 400, "INVALID_FILE");
  }
  try {
    // Re-encode: proves it's an image, fixes rotation, strips location data.
    const buffer = await sharp(file.buffer).rotate().resize({ width: 2000, height: 2000, fit: "inside" }).jpeg({ quality: 85 }).toBuffer();
    return { buffer, contentType: "image/jpeg" };
  } catch {
    throw new RiderError(`${file.fieldname}: that file isn't a valid image`, 400, "INVALID_FILE");
  }
};

const summary = (driver) => {
  const docs = (driver.documents || []).map((d) => ({
    type: d.type,
    url: d.url,
    uploadedAt: d.uploadedAt,
    verified: !!d.verified,
    verifiedAt: d.verifiedAt || null,
    expiryDate: d.expiryDate || null,
    rejectionReason: d.rejectionReason || null,
  }));
  const have = new Set(docs.map((d) => d.type));
  return {
    documents: docs,
    required: REQUIRED_DOCS,
    missing: REQUIRED_DOCS.filter((t) => !have.has(t)),
    allRequiredVerified: REQUIRED_DOCS.every((t) => docs.some((d) => d.type === t && d.verified)),
  };
};

export const listDocuments = (driver) => summary(driver);

/**
 * Save uploaded files (multipart, one field per document type) and/or links
 * to files hosted elsewhere (JSON: { "driver_license": "https://..." }).
 * Optional expiry dates: expiryDates: { driver_license: "2027-05-01" }.
 */
export const saveDocuments = async (driver, files = [], body = {}) => {
  const incoming = [];
  for (const file of files) {
    const type = typeOf(file.fieldname);
    if (!DOC_TYPES.includes(type)) continue;
    const { buffer, contentType } = await prepare(file);
    incoming.push({ type, buffer, contentType });
  }
  for (const [field, value] of Object.entries(body || {})) {
    const type = typeOf(field);
    if (!DOC_TYPES.includes(type) || typeof value !== "string" || incoming.some((x) => x.type === type)) continue;
    if (!/^https:\/\/\S+$/.test(value)) throw new RiderError(`${field}: send a file, or an https:// link`, 400, "INVALID_FILE");
    incoming.push({ type, link: value });
  }
  if (!incoming.length) {
    throw new RiderError(`Send at least one document. Fields: ${DOC_TYPES.join(", ")}`, 400, "NO_DOCUMENTS");
  }

  let expiry = body.expiryDates;
  if (typeof expiry === "string") {
    try { expiry = JSON.parse(expiry); } catch { expiry = {}; }
  }

  const fresh = await Driver.findById(driver._id);
  const replacedFiles = [];
  for (const doc of incoming) {
    let url = doc.link;
    if (doc.buffer) {
      const stored = await KycFile.create({
        driverId: fresh._id,
        kind: "document",
        docType: doc.type,
        contentType: doc.contentType,
        size: doc.buffer.length,
        ...encryptBuffer(doc.buffer),
      });
      url = fileUrl(stored._id);
    }
    const old = fresh.documents.find((d) => d.type === doc.type);
    if (old && ownFileId(old.url)) replacedFiles.push(ownFileId(old.url));
    const exp = expiry?.[doc.type] ? new Date(expiry[doc.type]) : undefined;
    fresh.documents = fresh.documents.filter((d) => d.type !== doc.type);
    // A new document always needs checking again.
    fresh.documents.push({ type: doc.type, url, uploadedAt: new Date(), verified: false, ...(exp && !isNaN(exp) ? { expiryDate: exp } : {}) });
  }
  await fresh.save();
  if (replacedFiles.length) await KycFile.deleteMany({ _id: { $in: replacedFiles }, driverId: fresh._id, kind: "document" });
  return summary(fresh);
};

/** The file behind /api/documents/:fileId, if this user may see it. */
export const openDocument = async (fileId, user) => {
  const file = await KycFile.findOne({ _id: fileId, kind: "document" });
  if (!file) throw new RiderError("Document not found", 404, "NOT_FOUND");
  const driver = await Driver.findById(file.driverId).select("userId companyId").lean();
  const isOwner = driver && String(driver.userId) === String(user._id);
  const userCompany = user.companyId?._id || user.companyId; // may be a populated company
  const isCompany = driver?.companyId && user.role === "company_admin" && String(userCompany) === String(driver.companyId);
  if (!isOwner && !isCompany && user.role !== "admin") throw new RiderError("Document not found", 404, "NOT_FOUND");
  return { buffer: decryptBuffer(file), contentType: file.contentType || "image/jpeg" };
};

/**
 * A company (or admin) checks one document. Once every required document is
 * verified, the rider is approved (approvalStatus "approved").
 */
export const verifyDocument = async (driver, { documentType, approve = true, reason }, reviewer) => {
  const type = typeOf(documentType);
  const doc = driver.documents.find((d) => d.type === type);
  if (!doc) throw new RiderError(`The rider hasn't uploaded ${type}`, 400, "DOCUMENT_MISSING");
  if (approve) {
    doc.verified = true;
    doc.verifiedBy = reviewer._id;
    doc.verifiedAt = new Date();
    doc.rejectionReason = undefined;
  } else {
    if (!reason) throw new RiderError("Give a reason when rejecting a document", 400, "REASON_REQUIRED");
    doc.verified = false;
    doc.rejectionReason = String(reason).slice(0, 300);
  }
  const s = summary(driver);
  let approved = false;
  if (approve && s.allRequiredVerified && driver.approvalStatus !== "approved") {
    driver.approvalStatus = "approved";
    driver.isVerified = true;
    driver.approvedBy = reviewer._id;
    driver.approvedAt = new Date();
    approved = true;
  }
  await driver.save();
  return { ...summary(driver), approvalStatus: driver.approvalStatus, riderApproved: approved };
};
