// Must be the first import: ES modules run every import before this file's
// own code, so a dotenv.config() call further down would load .env only
// after modules like utils/flutterwave.js had already read process.env.
import "dotenv/config";
import mongoose from "mongoose";
import { setServers } from 'dns';
setServers(['8.8.8.8', '8.8.4.4']);
import { createServer } from "http";
import { Server } from "socket.io";
import app from "./app.js";


import { setupDeliverySocket } from "./socket/deliverySocket.js";
import { setupVoiceCallSocket } from "./socket/voiceCallSocket.js";
import supportSocket from "./socket/supportSocket.js";
import adminChatSocket from "./socket/adminChatSocket.js";
import startAutoExpireJob from "./jobs/autoExpireDeliveries.js";
import startNotifyUnassignedPartnerDeliveriesJob from "./jobs/notifyUnassignedPartnerDeliveries.js";
import startDispatchWavesJob from "./jobs/dispatchWaves.js";
import startRiderProgramsJob from "./jobs/riderPrograms.js";
import startPayoutRetryJob from "./jobs/payoutRetry.js";
import startPaymentReconcileJob from "./jobs/paymentReconcile.js";
import startPartnerEventsJob from "./jobs/partnerEvents.js";
import { migrateUserIndexes } from "./utils/migrateUserIndexes.js";
import { startJobLeaderElection, releaseJobLeader } from "./utils/jobLeader.js";

import path from "path";
import { fileURLToPath } from "url";
import express from "express"; 




 const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

app.use("/uploads", express.static(path.join(__dirname, "uploads")));

const PORT = process.env.PORT || 5000;
const MONGODB_URL =
  process.env.MONGODB_URL || "mongodb://localhost:27017/riderr";

/**
 * Connect to MongoDB
 */
const connectDB = async () => {
  try {
    const conn = await mongoose.connect(MONGODB_URL);

    console.log(` MongoDB Connected: ${conn.connection.host}`);
    console.log(` Database: ${conn.connection.name}`);

    mongoose.connection.on("error", (err) => {
      console.error(" MongoDB connection error:", err);
    });

    mongoose.connection.on("disconnected", () => {
      console.warn(" MongoDB disconnected");
    });

    mongoose.connection.on("reconnected", () => {
      console.log(" MongoDB reconnected");
    });
  } catch (error) {
    console.error(" MongoDB Connection Error:", error);
    console.error(" Make sure MongoDB is running and accessible");
    process.exit(1);
  }
};

/**
 * Graceful shutdown
 */
const gracefulShutdown = async (server, io) => {
  console.log(" Received shutdown signal, closing connections...");

  try {
    // Close Socket.IO connections
    if (io) {
      io.close(() => {
        console.log(" Socket.IO connections closed");
      });
    }

    // Close HTTP server
    if (server) {
      server.close(() => {
        console.log(" HTTP server closed");
      });
    }

    // Hand the background jobs to another server straight away
    await releaseJobLeader();

    // Close MongoDB connection
    await mongoose.connection.close();
    console.log(" MongoDB connection closed");

    process.exit(0);
  } catch (error) {
    console.error(" Error during shutdown:", error);
    process.exit(1);
  }
};

/**
 * Start Server
 */
const startServer = async () => {
  try {
    // Connect to database
    await connectDB();

    // Create HTTP server from Express app
    const httpServer = createServer(app);

    // Initialize Socket.IO with CORS configuration
    const io = new Server(httpServer, {
      cors: {
        origin: [
          "http://localhost:3000",
          "http://localhost:3001",
          "http://127.0.0.1:3000",
          "http://localhost:8081",
          "http://127.0.0.1:8081",
          "http://localhost:19006",
          "https://riderr.ng",
          "https://www.riderr.ng",
          "https://riderrr.vercel.app",
          "https://riderr-backend.onrender.com",
          "http://10.44.168.181:5000",
          process.env.FRONTEND_URL,
          process.env.CLIENT_URL,
        ].filter(Boolean),
        methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        credentials: true,
      },
      transports: ["websocket", "polling"],
      pingTimeout: 60000,
      pingInterval: 25000,
    });

    // Setup delivery, voice call, support, and admin chat socket events
    setupDeliverySocket(io);
    setupVoiceCallSocket(io);
    supportSocket(io);
    adminChatSocket(io);
    console.log(
      " Socket.IO initialized and all socket namespaces setup complete",
    );

    // Background jobs. Several servers can share this database: they agree
    // through MongoDB on one of them to run the jobs, and another takes over
    // within about a minute if it stops (utils/jobLeader.js). Every server
    // registers the schedules; only the leader's ticks do anything.
    // RUN_JOBS=false keeps this server from ever running them.
    startAutoExpireJob();
    startNotifyUnassignedPartnerDeliveriesJob();
    startDispatchWavesJob(() => app.get("io"));
    startRiderProgramsJob();
    startPayoutRetryJob();
    startPaymentReconcileJob();
    startPartnerEventsJob();
    startJobLeaderElection();

    // Store io instance BEFORE server starts so controllers can access it
    app.set("io", io);
    globalThis.__riderrIo = io; // for services without a request (e.g. payment confirmation)

    // Start the server
    // Identity checks can't save NINs or selfies without this key.
    if (!/^[0-9a-fA-F]{64}$/.test(process.env.KYC_ENCRYPTION_KEY || "")) {
      console.error(" WARNING: KYC_ENCRYPTION_KEY is missing or invalid. Rider identity verification will fail until it is set (64 hex characters, same value on every server).");
    }

    httpServer.listen(PORT, "0.0.0.0", () => {
      console.log("\n" + "=".repeat(60));
      console.log(` Server running on port ${PORT}`);
      console.log(` Environment: ${process.env.NODE_ENV || "development"}`);
      console.log(` API available at: http://localhost:${PORT}/api`);
      console.log(` Health check: http://localhost:${PORT}/api/health`);
      console.log(` WebSocket available at: ws://localhost:${PORT}`);
      console.log(` Uploads available at: http://localhost:${PORT}/uploads`);
      console.log(` Voice calls enabled with WebRTC`);
    });

    // Handle server errors
    httpServer.on("error", (error) => {
      if (error.code === "EADDRINUSE") {
        console.error(` Port ${PORT} is already in use`);
      } else {
        console.error(" Server error:", error);
      }
      process.exit(1);
    });

    // Handle graceful shutdown
    process.on("SIGTERM", () => gracefulShutdown(httpServer, io));
    process.on("SIGINT", () => gracefulShutdown(httpServer, io));
  } catch (error) {
    console.error(" Failed to start server:", error);
    process.exit(1);
  }
};

// Handle uncaught exceptions
process.on("uncaughtException", (error) => {
  console.error(" Uncaught Exception:", error);
  process.exit(1);
});

// Handle unhandled promise rejections
process.on("unhandledRejection", (error) => {
  console.error(" Unhandled Rejection:", error);
  process.exit(1);
});

// Start the server
startServer();
