import { Router, Request, Response } from "express";
import bcrypt from "bcryptjs";
import { getDb, upsertAnimalInDb, upsertUserInDb } from "../db";
import { query } from "../db/postgres";
import {
  EmailDeliveryResult,
  sendOtpEmailDetailed,
  sendRegistrationOtpEmailDetailed,
  sendWelcomeEmail,
} from "../lib/email";
import { User, AnimalProfile } from "../types";
import { optionalAuth, requireAuth, signUserToken } from "../middleware/auth";

export const authRouter = Router();

const SALT_ROUNDS = 12;

function emailUnavailableError(result: EmailDeliveryResult, kind: "verification" | "reset"): string {
  if (result.reason === "domain_unverified" || result.reason === "not_configured") {
    return kind === "reset"
      ? "Password reset email service is not configured yet. Configure a verified EMAIL_FROM domain or SMTP credentials on the server."
      : "Email verification service is not configured for external recipients yet. Verify a sender domain in Resend (EMAIL_FROM) or add SMTP credentials on the server.";
  }
  if (result.reason === "smtp_auth_failed") {
    return kind === "reset"
      ? "Password reset email could not be sent because the server's SMTP credentials were rejected."
      : "Verification email could not be sent because the server's SMTP credentials were rejected.";
  }
  if (result.reason === "smtp_connection_blocked") {
    return kind === "reset"
      ? "Password reset email could not be sent because outbound SMTP is unreachable from the server."
      : "Verification email could not be sent because outbound SMTP is unreachable from the server.";
  }
  return kind === "reset"
    ? "We could not email your reset code. Try again in a few minutes."
    : "We could not email your verification code. Try again in a few minutes.";
}

interface PendingRegistration {
  name: string;
  username: string;
  email: string;
  passwordHash: string;
  accountType: 'handler' | 'vet' | 'business';
  clinicName?: string;
  specialization?: string;
  petName?: string;
  petBreed?: string;
  petAge?: string;
  petBio?: string;
  otp: string;
  expiresAt: number;
}

// In-memory cache for fast lookups (also backed by Postgres table registration_verifications)
const pendingRegistrations = new Map<string, PendingRegistration>();

// 1. Initiate Registration -> Validate & Send 6-digit Email Verification OTP
authRouter.post("/register", async (req: Request, res: Response): Promise<any> => {
  try {
    const {
      name, username, email, password,
      accountType, clinicName, specialization,
      petName, petBreed, petAge, petBio
    } = req.body;

    if (!name || !username || !email) {
      return res.status(400).json({ error: "Name, username, and email are required." });
    }
    const hasLetter = /[a-zA-Z]/.test(password || "");
    const hasNumber = /[0-9]/.test(password || "");
    if (!password || password.length < 6 || !hasLetter || !hasNumber) {
      return res.status(400).json({ error: "Password must be at least 6 characters long and contain both letters and numbers." });
    }

    const baseCleanUsername =
      username.trim().toLowerCase().replace(/^@/, "").replace(/[^a-z0-9._-]/g, "") ||
      `user${Math.floor(1000 + Math.random() * 9000)}`;
    const cleanEmail = email.trim().toLowerCase();
    const resolvedAccountType: 'handler' | 'vet' | 'business' =
      accountType === 'vet' ? 'vet' : accountType === 'business' ? 'business' : 'handler';

    const db = await getDb();

    // Reject duplicate email (checking live Postgres too in case the 60s cache is stale)
    let emailExists = Object.values(db.users).some(
      (u) => (u.email || "").trim().toLowerCase() === cleanEmail
    );
    if (!emailExists) {
      try {
        const existingRow = await query(
          "SELECT id FROM users WHERE LOWER(TRIM(email)) = $1 LIMIT 1",
          [cleanEmail]
        );
        if (existingRow.rows && existingRow.rows.length > 0) emailExists = true;
      } catch {}
    }
    if (emailExists) {
      return res.status(400).json({ error: "An account with this email already exists. Please log in." });
    }

    // Automatically deduplicate auto-generated usernames instead of rejecting new emails
    let cleanUsername = baseCleanUsername;
    const isUsernameTaken = (candidate: string) =>
      Object.values(db.users).some(
        (u) => (u.username || "").trim().toLowerCase().replace(/^@/, "") === candidate
      );
    if (isUsernameTaken(cleanUsername)) {
      let attempt = `${baseCleanUsername}_${Math.floor(100 + Math.random() * 900)}`;
      while (isUsernameTaken(attempt)) {
        attempt = `${baseCleanUsername}_${Math.floor(1000 + Math.random() * 9000)}`;
      }
      cleanUsername = attempt;
    }

    const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = Date.now() + 15 * 60 * 1000; // 15 minutes validity

    const pendingData: PendingRegistration = {
      name: name.trim(),
      username: cleanUsername,
      email: cleanEmail,
      passwordHash,
      accountType: resolvedAccountType,
      clinicName: clinicName?.trim(),
      specialization: specialization?.trim(),
      petName: petName?.trim(),
      petBreed: petBreed?.trim(),
      petAge: petAge?.trim(),
      petBio: petBio?.trim(),
      otp,
      expiresAt,
    };

    pendingRegistrations.set(cleanEmail, pendingData);

    // Persist to PostgreSQL registration_verifications table
    try {
      await query(`
        INSERT INTO registration_verifications (email, otp, payload, expires_at)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (email) DO UPDATE SET
          otp = EXCLUDED.otp,
          payload = EXCLUDED.payload,
          expires_at = EXCLUDED.expires_at,
          created_at = NOW()
      `, [cleanEmail, otp, JSON.stringify(pendingData), new Date(expiresAt).toISOString()]);
    } catch (dbErr) {
      console.warn("Could not write to registration_verifications DB table:", dbErr);
    }

    // Dispatch 6-digit verification code email via SMTP or Resend
    const delivery = await sendRegistrationOtpEmailDetailed(cleanEmail, name.trim(), otp);
    if (!delivery.sent) {
      return res.status(503).json({
        error: emailUnavailableError(delivery, "verification"),
        code: delivery.reason || "email_delivery_failed",
      });
    }

    res.status(200).json({
      success: true,
      requiresOtp: true,
      email: cleanEmail,
      message: `A 6-digit verification code has been sent to ${cleanEmail}. Please enter it to complete registration.`,
    });
  } catch (err: any) {
    console.error("Registration error:", err);
    res.status(500).json({ error: err.message || "Registration failed." });
  }
});

// 2. Verify Registration OTP & Complete Account Creation
authRouter.post("/verify-registration", async (req: Request, res: Response): Promise<any> => {
  try {
    const { email, otp } = req.body;
    const cleanEmail = (email || "").trim().toLowerCase();
    const cleanOtp = (otp || "").trim();

    if (!cleanEmail || !cleanOtp) {
      return res.status(400).json({ error: "Email address and 6-digit verification code are required." });
    }

    let pending = pendingRegistrations.get(cleanEmail);

    // If not in memory or expired, check PostgreSQL
    if (!pending || pending.otp !== cleanOtp || pending.expiresAt < Date.now()) {
      try {
        const result = await query(
          "SELECT * FROM registration_verifications WHERE LOWER(email) = $1 AND otp = $2 AND expires_at > NOW()",
          [cleanEmail, cleanOtp]
        );
        if (result.rows && result.rows.length > 0) {
          const row = result.rows[0];
          pending = typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload;
        }
      } catch (err) {
        console.warn("Error querying registration_verifications:", err);
      }
    }

    if (!pending || pending.otp !== cleanOtp) {
      return res.status(400).json({ error: "Invalid or expired verification code. Please check your email or request a new code." });
    }

    if (pending.expiresAt < Date.now()) {
      return res.status(400).json({ error: "Verification code has expired. Please request a new code." });
    }

    const db = await getDb();
    const userId = `u_${Date.now()}`;
    const resolvedRole: 'user' | 'vet' | 'business' =
      pending.accountType === 'vet' ? 'vet' : pending.accountType === 'business' ? 'business' : 'user';

    const newUser: User & { passwordHash?: string } = {
      id: userId,
      name: pending.name,
      username: `@${pending.username}`,
      email: cleanEmail,
      avatar: `https://ui-avatars.com/api/?name=${encodeURIComponent(pending.name)}&background=027A69&color=fff&size=200&bold=true`,
      bio: pending.petBio || (pending.accountType === 'vet' ? `Licensed Veterinarian at ${pending.clinicName || 'Animal Hospital'}` : `Handler of ${pending.petName || 'pets'}`),
      role: resolvedRole,
      accountType: pending.accountType,
      clinicName: pending.clinicName,
      specialization: pending.specialization,
      status: "active",
      subscriptionPlan: "free",
      animals: [],
      createdAt: new Date().toISOString(),
      passwordHash: pending.passwordHash,
    };

    let newAnimal: AnimalProfile | null = null;
    if (pending.petName) {
      const animalId = `a_${Date.now()}`;
      newAnimal = {
        id: animalId,
        name: pending.petName,
        username: `@${pending.petName.toLowerCase().replace(/\s+/g, '')}.pet`,
        avatar: "🐾",
        coverImage: "https://images.unsplash.com/photo-1548767797-d8c844163c4c?w=800&auto=format&fit=crop&q=80",
        breed: pending.petBreed || "Mixed Breed",
        age: pending.petAge || "1 yr",
        location: "United States",
        bio: pending.petBio || `Hello from ${pending.petName}! 🐾`,
        handlerId: userId,
        handlerName: pending.name,
        followersCount: 0,
        followingCount: 0,
        photos: ["https://images.unsplash.com/photo-1548767797-d8c844163c4c?w=500&auto=format&fit=crop&q=80"],
        isVerified: false,
        createdAt: new Date().toISOString()
      };
      db.animals[animalId] = newAnimal;
      newUser.animals.push(animalId);
    }

    db.users[userId] = newUser as User;
    await upsertUserInDb(newUser as User);
    if (newAnimal) {
      await upsertAnimalInDb(newAnimal);
    }

    // Clean up verification entry
    pendingRegistrations.delete(cleanEmail);
    query("DELETE FROM registration_verifications WHERE LOWER(email) = $1", [cleanEmail]).catch(() => {});

    // Dispatch warm membership welcome email asynchronously (non-blocking)
    sendWelcomeEmail({
      toEmail: cleanEmail,
      name: pending.name,
      username: `@${pending.username}`,
      accountType: pending.accountType,
      petName: pending.petName,
    }).catch((e) => console.warn("Welcome email async notice:", e));

    const token = signUserToken(userId, resolvedRole);
    const { passwordHash: _ph, ...safeUser } = newUser as any;
    res.status(201).json({
      success: true,
      user: safeUser,
      animal: newAnimal,
      token,
      message: "Email verified successfully! Welcome to Animandler. 🐾"
    });
  } catch (err: any) {
    console.error("verify-registration error:", err);
    res.status(500).json({ error: err.message || "Registration verification failed." });
  }
});

// 3. Resend Registration OTP Code
authRouter.post("/resend-registration-otp", async (req: Request, res: Response): Promise<any> => {
  try {
    const { email } = req.body;
    const cleanEmail = (email || "").trim().toLowerCase();
    if (!cleanEmail) {
      return res.status(400).json({ error: "Email address is required." });
    }

    let pending = pendingRegistrations.get(cleanEmail);
    if (!pending) {
      try {
        const result = await query(
          "SELECT * FROM registration_verifications WHERE LOWER(email) = $1 AND expires_at > NOW()",
          [cleanEmail]
        );
        if (result.rows && result.rows.length > 0) {
          const row = result.rows[0];
          pending = typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload;
        }
      } catch (err) {}
    }

    if (!pending) {
      return res.status(404).json({ error: "No pending registration found for this email. Please sign up again." });
    }

    const newOtp = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = Date.now() + 15 * 60 * 1000;
    pending.otp = newOtp;
    pending.expiresAt = expiresAt;
    pendingRegistrations.set(cleanEmail, pending);

    query(
      "UPDATE registration_verifications SET otp = $1, expires_at = $2 WHERE LOWER(email) = $3",
      [newOtp, new Date(expiresAt).toISOString(), cleanEmail]
    ).catch(() => {});

    const delivery = await sendRegistrationOtpEmailDetailed(cleanEmail, pending.name, newOtp);
    if (!delivery.sent) {
      return res.status(503).json({
        error: emailUnavailableError(delivery, "verification"),
        code: delivery.reason || "email_delivery_failed",
      });
    }

    res.json({
      success: true,
      message: `A new verification code has been sent to ${cleanEmail}.`,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to resend verification code." });
  }
});

// Login
authRouter.post("/login", async (req: Request, res: Response): Promise<any> => {
  try {
    const { username, email, password } = req.body;
    const loginIdentifier = (username || email || "").trim().toLowerCase();

    if (!loginIdentifier) {
      return res.status(400).json({ error: "Username or email is required." });
    }
    if (!password) {
      return res.status(400).json({ error: "Password is required." });
    }

    const cleanInput = loginIdentifier.replace(/^@/, "");
    const db = await getDb();

    let user = Object.values(db.users).find((u) => {
      const uName = (u.username || "").trim().toLowerCase().replace(/^@/, "");
      const uEmail = (u.email || "").trim().toLowerCase();
      return uName === cleanInput || uEmail === loginIdentifier;
    });

    const refreshUserFromPostgres = async () => {
      try {
        const resRow = await query(
          "SELECT * FROM users WHERE LOWER(TRIM(email)) = $1 OR LOWER(REPLACE(TRIM(username), '@', '')) = $2 LIMIT 1",
          [loginIdentifier, cleanInput]
        );
        const r = resRow.rows?.[0];
        if (!r) return undefined;
        const freshUser = {
          id: r.id,
          name: r.name,
          username: r.username,
          email: r.email,
          passwordHash: r.password_hash || undefined,
          avatar: r.avatar,
          bio: r.bio,
          role: r.role,
          status: r.status,
          subscriptionPlan: r.subscription_plan,
          accountType:
            r.account_type ||
            (r.role === "vet" ? "vet" : r.role === "business" ? "business" : "handler"),
          businessName: r.business_name || undefined,
          clinicName: r.clinic_name || undefined,
          specialization: r.specialization || undefined,
          animals: r.animals || [],
          pushToken: r.push_token,
          tokenBalance: Number(r.token_balance || 0),
          createdAt: r.created_at,
        } as User & { passwordHash?: string };
        db.users[freshUser.id] = freshUser;
        return freshUser;
      } catch {
        return undefined;
      }
    };

    if (!user) {
      user = await refreshUserFromPostgres();
    }

    if (!user) {
      return res.status(401).json({ error: "Invalid credentials." });
    }

    if (user.status === "banned" || user.status === "suspended") {
      return res.status(403).json({ error: `Your account is currently ${user.status}. Please contact support.` });
    }

    let userWithHash = user as any;
    let valid = userWithHash.passwordHash
      ? await bcrypt.compare(password, userWithHash.passwordHash)
      : false;

    // Re-check Neon Postgres once on hash miss/absence in case cache held a pre-reset row
    if (!valid) {
      const fresh = await refreshUserFromPostgres();
      if (fresh) {
        user = fresh;
        userWithHash = fresh as any;
        valid = userWithHash.passwordHash
          ? await bcrypt.compare(password, userWithHash.passwordHash)
          : false;
      }
    }

    if (!userWithHash.passwordHash) {
      return res.status(401).json({
        error: "Password setup required for this account. Please tap Forgot Password to set a password.",
      });
    }
    if (!valid) {
      return res.status(401).json({ error: "Invalid credentials." });
    }

    const token = signUserToken(user.id, user.role);
    const userAnimals = Object.values(db.animals || {}).filter(
      (a) => a.handlerId === user.id || (Array.isArray(user.animals) && user.animals.includes(a.id))
    );
    const animal = userAnimals[0] || null;

    const { passwordHash: _ph, ...safeUser } = userWithHash;
    res.json({ user: safeUser, animal, animals: userAnimals, token });
  } catch (err: any) {
    console.error("Login error:", err);
    res.status(500).json({ error: "Login failed." });
  }
});

// Get current or public handler profile
authRouter.get("/me", optionalAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const requestedId = String(req.query.userId || req.auth?.userId || "").trim();
    if (!requestedId) {
      return res.status(401).json({ error: "Authentication or userId is required" });
    }
    const db = await getDb();
    const user = db.users[requestedId];
    if (!user) return res.status(404).json({ error: "User not found" });

    const userAnimals = Object.values(db.animals || {}).filter(
      (a) => a.handlerId === user.id || (Array.isArray(user.animals) && user.animals.includes(a.id))
    );
    const { passwordHash: _ph, ...safeUser } = user as any;
    if (req.auth?.userId !== requestedId && !req.auth?.isAdmin) {
      delete safeUser.email;
      delete safeUser.pushToken;
    }
    res.json({ user: safeUser, animals: userAnimals });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch current user" });
  }
});

// Update authenticated user / handler profile
authRouter.put("/me", requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const { name, username, bio, avatar, businessName } = req.body;
    const db = await getDb();
    const targetUserId = req.auth!.userId;
    const user = db.users[targetUserId];

    if (!user) return res.status(404).json({ error: "User not found" });

    if (name) user.name = name;
    if (username) user.username = username;
    if (bio !== undefined) user.bio = bio;
    if (avatar) user.avatar = avatar;
    if (businessName !== undefined) user.businessName = businessName;

    await upsertUserInDb(user);
    const { passwordHash: _ph, ...safeUser } = user as any;
    return res.json({ success: true, user: safeUser });
  } catch (err) {
    return res.status(500).json({ error: "Failed to update profile" });
  }
});

// Permanently delete the signed-in account and the pets and posts they own.
authRouter.delete("/me", requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.auth!.userId;
    const db = await getDb();
    const user = db.users?.[userId];
    if (!user) return res.status(404).json({ error: "Account not found." });

    const animalIds = Object.keys(db.animals || {}).filter((id) => db.animals[id]?.handlerId === userId);
    if (animalIds.length > 0) {
      await query("DELETE FROM posts WHERE animal_id = ANY($1::text[])", [animalIds]);
    }
    await query("DELETE FROM animals WHERE handler_id = $1", [userId]);
    await query("DELETE FROM follows WHERE user_id = $1", [userId]);
    await query("DELETE FROM likes WHERE user_id = $1", [userId]);
    await query("DELETE FROM notifications WHERE user_id = $1", [userId]);
    await query("DELETE FROM payment_cards WHERE user_id = $1", [userId]);
    if (user.email) {
      const email = user.email.toLowerCase();
      await query("DELETE FROM password_resets WHERE LOWER(email) = $1", [email]);
      await query("DELETE FROM registration_verifications WHERE LOWER(email) = $1", [email]);
    }
    await query("DELETE FROM users WHERE id = $1", [userId]);

    const postIds = Object.keys(db.posts || {}).filter(
      (id) => animalIds.includes(String(db.posts[id]?.animalId)) || db.posts[id]?.animalId === userId
    );
    for (const postId of postIds) delete db.posts[postId];
    for (const animalId of animalIds) delete db.animals[animalId];
    if (db.notifications) delete db.notifications[userId];
    for (const key of Object.keys(db.follows || {})) {
      if (key.startsWith(`${userId}_`)) delete db.follows[key];
    }
    for (const key of Object.keys(db.likes || {})) {
      if (key.startsWith(`${userId}_`)) delete db.likes[key];
    }
    delete db.users[userId];

    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Could not delete this account." });
  }
});

// Request Password Reset OTP
authRouter.post("/forgot-password", async (req: Request, res: Response): Promise<any> => {
  try {
    const { email } = req.body;
    const cleanEmail = (email || "").trim().toLowerCase();

    if (!cleanEmail) {
      return res.status(400).json({ error: "Email address is required." });
    }

    const db = await getDb();
    const user = Object.values(db.users).find((u) => (u.email || "").toLowerCase() === cleanEmail);

    if (!user) {
      return res.status(404).json({ error: "No account found with this email address." });
    }

    // Generate 6-digit OTP
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const id = `otp_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    // Invalidate any existing unused OTPs for this email
    await query("UPDATE password_resets SET used = true WHERE email = $1", [cleanEmail]);

    // Store new OTP
    await query(
      "INSERT INTO password_resets (id, email, otp, expires_at, used) VALUES ($1, $2, $3, $4, false)",
      [id, cleanEmail, otp, expiresAt.toISOString()]
    );

    // Send email via SMTP or Resend
    const delivery = await sendOtpEmailDetailed(cleanEmail, otp);
    if (!delivery.sent) {
      return res.status(503).json({
        error: emailUnavailableError(delivery, "reset"),
        code: delivery.reason || "email_delivery_failed",
      });
    }

    return res.json({
      success: true,
      sent: true,
      message: `A 6-digit verification code has been sent to ${cleanEmail}.`,
    });
  } catch (err: any) {
    console.error("Forgot password error:", err);
    return res.status(500).json({ error: err.message || "Failed to process password reset request." });
  }
});

// Verify OTP
authRouter.post("/verify-otp", async (req: Request, res: Response): Promise<any> => {
  try {
    const { email, otp } = req.body;
    const cleanEmail = (email || "").trim().toLowerCase();
    const cleanOtp = (otp || "").trim();

    if (!cleanEmail || !cleanOtp) {
      return res.status(400).json({ error: "Email and OTP code are required." });
    }

    const { rows } = await query(
      "SELECT * FROM password_resets WHERE email = $1 AND otp = $2 AND used = false AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1",
      [cleanEmail, cleanOtp]
    );

    if (rows.length === 0) {
      return res.status(400).json({ error: "Invalid or expired verification code." });
    }

    return res.json({ success: true, message: "Code verified successfully." });
  } catch (err: any) {
    console.error("Verify OTP error:", err);
    return res.status(500).json({ error: "Failed to verify code." });
  }
});

// Reset Password with verified OTP
authRouter.post("/reset-password", async (req: Request, res: Response): Promise<any> => {
  try {
    const { email, otp, newPassword } = req.body;
    const cleanEmail = (email || "").trim().toLowerCase();
    const cleanOtp = (otp || "").trim();

    if (!cleanEmail || !cleanOtp || !newPassword) {
      return res.status(400).json({ error: "Email, OTP code, and new password are required." });
    }

    const hasLetter = /[a-zA-Z]/.test(newPassword || "");
    const hasNumber = /[0-9]/.test(newPassword || "");
    if (!newPassword || newPassword.length < 6 || !hasLetter || !hasNumber) {
      return res.status(400).json({ error: "Password must be at least 6 characters long and contain both letters and numbers." });
    }

    // Verify OTP one more time
    const { rows } = await query(
      "SELECT * FROM password_resets WHERE email = $1 AND otp = $2 AND used = false AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1",
      [cleanEmail, cleanOtp]
    );

    if (rows.length === 0) {
      return res.status(400).json({ error: "Invalid or expired verification code." });
    }

    // Mark OTP as used
    await query("UPDATE password_resets SET used = true WHERE id = $1", [rows[0].id]);

    // Hash new password
    const newHash = await bcrypt.hash(newPassword, SALT_ROUNDS);

    // Update in Neon Postgres
    await query("UPDATE users SET password_hash = $1 WHERE LOWER(TRIM(email)) = $2", [newHash, cleanEmail]);

    // Update in-memory DB cache (Postgres row was already updated above)
    const db = await getDb();
    const user = Object.values(db.users).find((u) => (u.email || "").trim().toLowerCase() === cleanEmail);
    if (user) {
      (user as any).passwordHash = newHash;
    }

    return res.json({ success: true, message: "Your password has been reset successfully! You can now log in." });
  } catch (err: any) {
    console.error("Reset password error:", err);
    return res.status(500).json({ error: "Failed to reset password." });
  }
});
