import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import mongoSanitize from "express-mongo-sanitize";
import swaggerUi from "swagger-ui-express";
import swaggerSpec from "./config/swagger.js";
import apiRoutes from "./routes/index.route.js";
import newDriverRoutes from "./routes/newDriver.routes.js";
import newDeliveryRoutes from "./routes/newDelivery.routes.js";
import testRoutes from "./routes/test.routes.js";
import partnerDeliveryRoutes from "./routes/partnerDelivery.routes.js";
import partnerAdminRoutes from "./routes/partnerAdmin.routes.js";
import pricingAdminRoutes from "./routes/pricingAdmin.routes.js";
import merchantPortalRoutes from "./routes/merchantPortal.routes.js";
import whatsappRoutes from "./routes/whatsapp.routes.js";
import inviteRoutes from "./routes/invite.routes.js";

const app = express();

/**
 * CORS Configuration - MUST COME FIRST
 */
const corsOptions = {
  origin: (origin, callback) => {
    // Allow requests with no origin (like mobile apps or curl requests)
    if (!origin) return callback(null, true);

    const allowedOrigins = [
      "http://localhost:3000",
      "http://localhost:3001",
      "http://127.0.0.1:3000",
      "http://127.0.0.1:3001",
      "http://localhost:5173",
      "http://127.0.0.1:5173",
      "http://localhost:8081",
      "http://127.0.0.1:8081",
      "http://localhost:19006",
      "https://riderr.ng",
      "https://www.riderr.ng",
      "https://riderrr.vercel.app",
      "https://api.riderr.vercel.app",
      "https://api.riderrr.vercel.app",
      "https://api.riderr.ng/api",
      "https://riderr-backend.onrender.com/api",
      "https://riderr-backend.onrender.com",
      "http://10.44.168.181:5000",
      "https://logiq-admin-riderr.riderr.ng",
      "https://admin-rider.vercel.app",

      // Add your actual deployed backend URL
      process.env.FRONTEND_URL,
      process.env.CLIENT_URL,
      // Merchant developer portal (see DEVELOPER_PORTAL_API.md)
      process.env.DEVELOPER_PORTAL_URL,
    ].filter(Boolean);

    if (allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error("Not allowed by CORS"));
    }
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "X-Requested-With",
    "Accept",
    "Origin",
    "Access-Control-Request-Method",
    "Access-Control-Request-Headers",
  ],
  exposedHeaders: ["Content-Range", "X-Content-Range"],
  maxAge: 86400, // 24 hours
};

// Apply CORS middleware
app.use(cors(corsOptions));

// Handle preflight OPTIONS requests explicitly

/**
 * Security Middleware
 */
app.use(helmet());
app.set("trust proxy", true);

/**
 * WhatsApp Cloud API webhook. Mounted before the JSON body parser because
 * Meta's signature check needs the raw request body.
 */
app.use("/api/whatsapp", whatsappRoutes);

/**
 * Body Parser Middleware
 */
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));
// Express 5 leaves req.body undefined when a request has no body (e.g. most
// DELETE calls), and many handlers destructure it. Default it to {}.
app.use((req, res, next) => {
  if (req.body === undefined) req.body = {};
  next();
});

/**
 * Data Sanitization
 */
// Prevent NoSQL injection

/**
 * Logging
 */
if (process.env.NODE_ENV === "development") {
  app.use(morgan("dev"));
} else {
  app.use(morgan("combined"));
}

/**
 * Health check endpoint
 */
app.get("/api/health", (req, res) => {
  res.status(200).json({
    success: true,
    message: "Server is healthy",
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  });
});

/**
 * Temporary: Get server outbound IP (for Flutterwave whitelisting - REMOVE AFTER USE)
 */
app.get("/api/my-ip", async (req, res) => {
  const https = await import("https");
  https.get("https://api.ipify.org?format=json", (resp) => {
    let data = "";
    resp.on("data", (chunk) => (data += chunk));
    resp.on("end", () => res.json(JSON.parse(data)));
  }).on("error", (err) => res.status(500).json({ error: err.message }));
});

/**
 * Debug endpoint for deployment
 */
app.get("/api/debug", (req, res) => {
  res.json({
    success: true,
    environment: process.env.NODE_ENV,
    port: process.env.PORT,
    frontendUrl: process.env.FRONTEND_URL,
    backendUrl: process.env.BACKEND_URL,
    corsOrigins: [
      "http://localhost:3000",
      "http://localhost:3001",
      "https://riderr.ng",
      "https://www.riderr.ng",
      "https://riderrr.vercel.app",
      process.env.FRONTEND_URL,
      process.env.CLIENT_URL,
    ].filter(Boolean),
    requestOrigin: req.headers.origin,
    timestamp: new Date().toISOString(),
  });
});

/**
 * Test endpoint
 */
app.get("/api/test-cors", (req, res) => {
  res.json({
    success: true,
    message: "CORS is working!",
    origin: req.headers.origin,
    method: req.method,
  });
});

app.post("/api/test-cors", (req, res) => {
  console.log("Test CORS POST received:", req.body);
  res.json({
    success: true,
    message: "POST request successful",
    data: req.body,
    origin: req.headers.origin,
  });
});

/**
 * API Docs
 */
app.use("/api/docs", swaggerUi.serve, swaggerUi.setup(swaggerSpec, { explorer: true }));
app.get("/api/docs.json", (req, res) => res.json(swaggerSpec));

/**
 * Merchant API (online shops send deliveries from their own site), its
 * developer portal, and the admin side. See MERCHANT_API.md,
 * DEVELOPER_PORTAL_API.md and ADMIN_API.md.
 * Mounted BEFORE apiRoutes because index.route.js ends with a catch-all
 * 404 handler for any unmatched /api/* path, which would otherwise
 * swallow these requests before they ever reach these routers.
 */
app.use("/api/partner/v1", partnerDeliveryRoutes); // merchant's server, secret key
app.use("/api/merchant", merchantPortalRoutes);    // developer portal, merchant login
app.use("/api/admin/partners", partnerAdminRoutes);
app.use("/api/admin/pricing", pricingAdminRoutes);      // delivery rate cards (city + vehicle)

/**
 * API Routes
 */
app.use("/api", apiRoutes);
app.use("/api/drivers", newDriverRoutes);
app.use("/api/deliveries", newDeliveryRoutes);
app.use("/api/test", testRoutes); // Email testing routes

// Invite links (/r/:code) and the app-link files phones check (/.well-known/*).
app.use(inviteRoutes);

/**
 * Root Route
 */
app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "Riderr API",
    version: "1.0.0",
    endpoints: {
      auth: "/api/auth",
      users: "/api/users",
      rides: "/api/rides",
      health: "/api/health",
    },
  });
});

/**
 * 404 Handler
 */

/**
 * Global Error Handler
 */
app.use((err, req, res, next) => {
  console.error(" Error:", err);

  if (err.message === "Not allowed by CORS") {
    return res.status(403).json({
      success: false,
      message: "Origin not allowed by CORS",
      origin: req.headers.origin,
      allowedOrigins: ["http://localhost:3000", "http://localhost:3001"],
    });
  }

  const statusCode = err.statusCode || 500;
  const message = err.message || "Internal Server Error";

  res.status(statusCode).json({
    success: false,
    message,
    ...(process.env.NODE_ENV === "development" && {
      error: err.message,
      stack: err.stack,
    }),
  });
});

export default app;
