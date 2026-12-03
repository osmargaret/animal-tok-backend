import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import { getDb } from "../db";

const rawJwtSecret = process.env.JWT_SECRET?.trim();
const isProd = process.env.NODE_ENV === "production";

// Generate ephemeral random secret for non-production local runs without .env so no static secret is ever hardcoded
const EPHEMERAL_DEV_SECRET = crypto.randomBytes(32).toString("hex");

if (!rawJwtSecret) {
  if (isProd) {
    console.error("FATAL: JWT_SECRET environment variable is required in production.");
  } else {
    console.warn("⚠️ JWT_SECRET not set; using ephemeral development secret for this process.");
  }
}

export function getJwtSecret(): string {
  if (rawJwtSecret) return rawJwtSecret;
  if (isProd) {
    throw new Error("JWT_SECRET environment variable is not configured.");
  }
  return EPHEMERAL_DEV_SECRET;
}

export interface AuthPayload {
  userId: string;
  role?: string;
  isAdmin?: boolean;
  email?: string;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthPayload;
    }
  }
}

export function signUserToken(userId: string, role = "user"): string {
  return jwt.sign({ userId, role }, getJwtSecret(), { expiresIn: "30d" });
}

export function signAdminToken(adminId: string, email: string, role = "Super Admin"): string {
  return jwt.sign(
    { userId: adminId, email, role, isAdmin: true },
    getJwtSecret(),
    { expiresIn: "7d" }
  );
}

export function extractTokenFromHeaders(headers: Record<string, any>): string | null {
  const authHeader = headers?.authorization || headers?.Authorization;
  if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
    return authHeader.slice(7).trim();
  }
  const alt = headers?.["x-auth-token"] || headers?.["x-admin-token"];
  if (typeof alt === "string" && alt.trim()) {
    return alt.trim();
  }
  return null;
}

export function verifyAuthToken(token?: string | null): AuthPayload | null {
  if (!token) return null;
  try {
    const decoded = jwt.verify(token, getJwtSecret()) as any;
    if (!decoded || !decoded.userId) return null;
    return {
      userId: String(decoded.userId),
      role: decoded.role ? String(decoded.role) : undefined,
      isAdmin: Boolean(decoded.isAdmin),
      email: decoded.email ? String(decoded.email) : undefined,
    };
  } catch {
    return null;
  }
}

export async function optionalAuth(req: Request, _res: Response, next: NextFunction) {
  const token = extractTokenFromHeaders(req.headers);
  const payload = verifyAuthToken(token);
  if (payload) {
    req.auth = payload;
  }
  next();
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  try {
    const token = extractTokenFromHeaders(req.headers);
    const payload = verifyAuthToken(token);
    if (!payload) {
      return res.status(401).json({ error: "Authentication required. Please sign in." });
    }

    if (!payload.isAdmin) {
      const db = await getDb();
      const user = db.users?.[payload.userId];
      if (!user) {
        return res.status(401).json({ error: "Account not found. Please sign in again." });
      }
      if (user.status === "banned" || user.status === "suspended") {
        return res.status(403).json({ error: `Account is ${user.status}.` });
      }
    }

    req.auth = payload;
    next();
  } catch (err: any) {
    return res.status(401).json({ error: err?.message || "Invalid authentication token." });
  }
}

export async function requireAdmin(req: Request, res: Response, next: NextFunction) {
  try {
    const token = extractTokenFromHeaders(req.headers);
    const payload = verifyAuthToken(token);
    if (!payload) {
      return res.status(401).json({ error: "Admin authentication required." });
    }
    if (payload.isAdmin || payload.role === "admin" || payload.role === "Super Admin" || payload.role === "Moderator") {
      req.auth = payload;
      return next();
    }
    const db = await getDb();
    const user = db.users?.[payload.userId];
    if (user?.role === "admin") {
      req.auth = payload;
      return next();
    }
    return res.status(403).json({ error: "Admin privileges required." });
  } catch {
    return res.status(401).json({ error: "Invalid admin token." });
  }
}

