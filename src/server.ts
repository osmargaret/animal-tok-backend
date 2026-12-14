import express from "express";
import cors from "cors";
import rateLimit from "express-rate-limit";
import http from "http";
import path from "path";
import fs from "fs";
import { Server } from "socket.io";
import dotenv from "dotenv";
import { getDb } from "./db";

import { authRouter } from "./routes/auth";
import { createAnimalsRouter } from "./routes/animals";
import { createFeedRouter } from "./routes/feed";
import { marketplaceRouter } from "./routes/marketplace";
import { eventsRouter } from "./routes/events";
import { createNotificationsRouter } from "./routes/notifications";
import { createMessagesRouter } from "./routes/messages";
import { createAdminRouter } from "./routes/admin";
import { uploadRouter } from "./routes/upload";
import { paymentsRouter } from "./routes/payments";
import { adsRouter, soundsRouter } from "./routes/ads";
import { searchRouter } from "./routes/search";
import { verifyAuthToken } from "./middleware/auth";
import { getEmailTransportSummary } from "./lib/email";

dotenv.config();

const app = express();
app.set("trust proxy", 1);

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"]
  }
});

app.use(cors());
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

// Rate limiting — protect all API endpoints
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 300,                   // 300 requests per 15 min per IP
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests, please try again later." },
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20, // stricter for auth endpoints
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many login attempts, please wait before trying again." },
});

app.use("/api", globalLimiter);
app.use("/api/auth/login", authLimiter);
app.use("/api/auth/register", authLimiter);

// Ensure uploads folder exists and serve it statically
const uploadsDir = path.join(__dirname, "../uploads");
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}
app.use("/uploads", express.static(uploadsDir));

// Real-Time Socket.IO Handlers with JWT room gating
io.use((socket, next) => {
  const token = socket.handshake.auth?.token || socket.handshake.query?.token;
  const authPayload = verifyAuthToken(typeof token === "string" ? token : undefined);
  if (authPayload) {
    socket.data.userId = authPayload.userId;
    socket.data.role = authPayload.role;
    socket.data.isAdmin = Boolean(authPayload.isAdmin);
  }
  next();
});

io.on("connection", (socket) => {
  // Room subscriptions
  socket.on("join_user", (userId: string) => {
    if (!userId) return;
    if (socket.data.userId === userId || socket.data.isAdmin) {
      socket.join(`user_${userId}`);
    }
  });

  socket.on("leave_user", (userId: string) => {
    if (!userId) return;
    if (socket.data.userId === userId || socket.data.isAdmin) {
      socket.leave(`user_${userId}`);
    }
  });

  socket.on("join_profile", (profileId: string) => {
    if (profileId) {
      socket.join(`profile_${profileId}`);
    }
  });

  socket.on("join_thread", async (threadId: string) => {
    const userId = socket.data.userId ? String(socket.data.userId) : "";
    if (!threadId || !userId) return;
    if (socket.data.isAdmin) {
      socket.join(`thread_${threadId}`);
      return;
    }
    try {
      const db = await getDb();
      const msgs = db.messages?.[threadId] || [];
      const meta = db.threadMeta?.[threadId];
      const hasParticipants = msgs.length > 0 || Boolean(meta?.recipientId);
      const isParticipant =
        threadId.includes(userId) ||
        meta?.recipientId === userId ||
        msgs.some((m) => m.senderId === userId || m.recipientId === userId);

      if (!hasParticipants || isParticipant) {
        socket.join(`thread_${threadId}`);
      } else {
        socket.emit("thread_error", { error: "Not authorized to join this conversation." });
      }
    } catch {
      // Do not join private rooms when participant verification fails
    }
  });

  socket.on("leave_thread", (threadId: string) => {
    socket.leave(`thread_${threadId}`);
  });

  socket.on("disconnect", () => {});
});

// Health Check Endpoint
app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    service: "AnimalTok Backend API",
    version: "1.0.0",
    timestamp: new Date().toISOString()
  });
});

// Register Routers
app.use("/api/auth", authRouter);
app.use("/api/animals", createAnimalsRouter(io));
app.use("/api/follow", createAnimalsRouter(io)); // Support legacy /api/follow routes
app.use("/api/animal", createAnimalsRouter(io)); // Support legacy /api/animal/:id route
app.use("/api/feed", createFeedRouter(io));
app.use("/api/posts", createFeedRouter(io));
app.use("/api/marketplace", marketplaceRouter);
app.use("/api/events", eventsRouter);
app.use("/api/notifications", createNotificationsRouter(io));
app.use("/api/messages", createMessagesRouter(io));
app.use("/api/admin", createAdminRouter(io));
app.use("/api/ads", adsRouter);
app.use("/api/sounds", soundsRouter);
app.use("/api/upload", uploadRouter);
app.use("/api/payments", paymentsRouter);
app.use("/api/search", searchRouter);

const PORT = process.env.PORT || 5000;

async function startServer() {
  try {
    await getDb();
    console.log("⚡ Database initialized successfully.");
  } catch (err) {
    console.error("⚠️ Database warm-up warning:", err);
  }
  server.listen(PORT, () => {
    console.log(`🚀 AnimalTok Server listening on port ${PORT}`);
    console.log(`📧 Email transport: ${getEmailTransportSummary()}`);
  });
}

startServer();
