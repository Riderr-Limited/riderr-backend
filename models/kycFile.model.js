// models/kycFile.model.js
// Private KYC images (selfies), encrypted with KYC_ENCRYPTION_KEY and kept in
// the database so they survive redeploys. (Render wipes the server's disk on
// every deploy.) Never served publicly: admins fetch them through the API.
import mongoose from "mongoose";

const kycFileSchema = new mongoose.Schema(
  {
    driverId: { type: mongoose.Schema.Types.ObjectId, ref: "Driver", required: true, index: true },
    kind: { type: String, enum: ["selfie", "document"], required: true },
    docType: String, // for kind "document": driver_license, vehicle_photo, ...
    contentType: { type: String, default: "image/jpeg" },
    size: Number, // bytes before encryption
    iv: { type: Buffer, required: true },
    tag: { type: Buffer, required: true },
    data: { type: Buffer, required: true },
  },
  { timestamps: true }
);

export default mongoose.models.KycFile || mongoose.model("KycFile", kycFileSchema);
