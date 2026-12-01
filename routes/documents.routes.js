// routes/documents.routes.js
// GET /api/documents/:id  -> a rider document file (licence, vehicle photo...).
// Only the rider, their company's admins and Riderr admins can open it.
// Send the auth header: fetch it as a blob and show it with URL.createObjectURL.
import express from "express";
import { protect } from "../middlewares/auth.middleware.js";
import { validateObjectIds } from "../middlewares/validateObjectIds.js";
import { openDocument } from "../services/rider/documents.service.js";

const router = express.Router();
validateObjectIds(router);
router.use(protect);

router.get("/:id", async (req, res) => {
  try {
    const { buffer, contentType } = await openDocument(req.params.id, req.user);
    res.set("Cache-Control", "no-store, private");
    res.type(contentType).send(buffer);
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message, code: error.code });
    console.error("Open document error:", error);
    res.status(500).json({ success: false, message: "Could not open the document" });
  }
});

export default router;
