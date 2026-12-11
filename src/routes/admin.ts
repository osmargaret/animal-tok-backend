import { Router, Request, Response } from "express";
import bcrypt from "bcryptjs";
import { Server } from "socket.io";
import {
  deleteRowFromDb,
  ensureReady,
  getDb,
  upsertAdInDb,
  upsertAnimalInDb,
  upsertAuditLogInDb,
  upsertEventInDb,
  upsertPostInDb,
  upsertProductInDb,
  upsertReportInDb,
  upsertServiceInDb,
  upsertSoundInDb,
  upsertUserInDb,
} from "../db";
import { query } from "../db/postgres";
import { AuditLog } from "../types";
import { requireAdmin, signAdminToken } from "../middleware/auth";
import { DEFAULT_AD_PRICING, getAdPricingConfig, saveAdPricingConfig } from "../lib/adPricing";

export function createAdminRouter(io: Server) {
  const adminRouter = Router();

async function ensureEnvSeededAdmin() {
  await ensureReady();
  const { rows } = await query("SELECT COUNT(*) as count FROM admin_accounts");
  const count = Number(rows[0]?.count || 0);
  if (count === 0 && process.env.ADMIN_PASSWORD?.trim()) {
    const email = (process.env.ADMIN_EMAIL || "admin@animandler.com").trim().toLowerCase();
    const hash = await bcrypt.hash(process.env.ADMIN_PASSWORD.trim(), 12);
    await query(
      `INSERT INTO admin_accounts (id, name, email, password_hash, role)
       VALUES ($1, $2, $3, $4, 'Super Admin')
       ON CONFLICT (email) DO NOTHING`,
      [`adm_${Date.now()}`, "System Admin", email, hash]
    );
    return 1;
  }
  return count;
}

// Check whether initial admin setup is needed
adminRouter.get("/auth/status", async (_req: Request, res: Response) => {
  try {
    const count = await ensureEnvSeededAdmin();
    res.json({ needsSetup: count === 0 });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to check admin setup status" });
  }
});

// One-time initial Super Admin creation (only works when 0 admin accounts exist)
adminRouter.post("/auth/setup", async (req: Request, res: Response) => {
  try {
    const count = await ensureEnvSeededAdmin();
    if (count > 0) {
      return res.status(403).json({ error: "Admin account is already initialized. Please sign in." });
    }
    const { name, email, password } = req.body;
    const cleanEmail = String(email || "").trim().toLowerCase();
    const cleanName = String(name || "System Admin").trim() || "System Admin";
    const rawPass = String(password || "");
    if (!cleanEmail || !cleanEmail.includes("@") || rawPass.length < 8) {
      return res.status(400).json({ error: "Valid email and password (at least 8 characters) are required." });
    }
    const adminId = `adm_${Date.now()}`;
    const hash = await bcrypt.hash(rawPass, 12);
    await query(
      `INSERT INTO admin_accounts (id, name, email, password_hash, role) VALUES ($1, $2, $3, $4, 'Super Admin')`,
      [adminId, cleanName, cleanEmail, hash]
    );
    const token = signAdminToken(adminId, cleanEmail, "Super Admin");
    res.status(201).json({ token, admin: { id: adminId, name: cleanName, email: cleanEmail, role: "Super Admin" } });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to setup admin account" });
  }
});

// Admin Login
adminRouter.post("/auth/login", async (req: Request, res: Response) => {
  try {
    await ensureEnvSeededAdmin();
    const cleanEmail = String(req.body?.email || "").trim().toLowerCase();
    const rawPass = String(req.body?.password || "");
    if (!cleanEmail || !rawPass) {
      return res.status(400).json({ error: "Email and password are required." });
    }

    const { rows } = await query("SELECT * FROM admin_accounts WHERE LOWER(email) = $1 LIMIT 1", [cleanEmail]);
    if (rows.length > 0) {
      const adm = rows[0];
      const ok = await bcrypt.compare(rawPass, adm.password_hash);
      if (!ok) return res.status(401).json({ error: "Invalid admin credentials." });
      const token = signAdminToken(adm.id, adm.email, adm.role || "Super Admin");
      return res.json({ token, admin: { id: adm.id, name: adm.name, email: adm.email, role: adm.role } });
    }

    // Fallback: allow a user in users table with role === 'admin'
    const db = await getDb();
    const userAdmin = Object.values(db.users || {}).find(
      (u) => u.role === "admin" && (u.email || "").toLowerCase() === cleanEmail
    );
    if (userAdmin?.passwordHash && (await bcrypt.compare(rawPass, userAdmin.passwordHash))) {
      const token = signAdminToken(userAdmin.id, userAdmin.email, "Super Admin");
      return res.json({ token, admin: { id: userAdmin.id, name: userAdmin.name, email: userAdmin.email, role: "Super Admin" } });
    }

    return res.status(401).json({ error: "Invalid admin credentials." });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Admin login failed" });
  }
});

// Require admin JWT for all management routes below
adminRouter.use(requireAdmin);

// Helper to log admin actions
async function addAuditLog(adminName: string, action: string, details: string) {
  const db = await getDb();
  if (!db.auditLogs) db.auditLogs = [];
  const log: AuditLog = {
    id: `log_${Date.now()}`,
    adminName,
    action,
    details,
    timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  };
  db.auditLogs.unshift(log);
  await upsertAuditLogInDb(log);
}

// In-memory / DB state for team members & admin settings
const initialTeamMembers = [
  { id: "team_1", name: "System Admin", email: "admin@animaltok.com", role: "Super Admin", status: "active", invitedAt: "2024-01-01" },
  { id: "team_2", name: "Sarah Moderator", email: "moderator@animaltok.com", role: "Moderator", status: "active", invitedAt: "2024-03-15" }
];

// Admin Dashboard stats
adminRouter.get("/dashboard", async (req: Request, res: Response) => {
  try {
    const db = await getDb();

    const animalsList = Object.values(db.animals);
    const usersList = Object.values(db.users).map(({ passwordHash: _ph, ...safeUser }: any) => safeUser);
    const postsList = Object.values(db.posts);
    const productsList = Object.values(db.products);
    const servicesList = Object.values(db.services);
    const eventsList = Object.values(db.events);
    const reportsList = db.reports ? Object.values(db.reports) : [];
    const auditLogsList = db.auditLogs || [];
    const teamRes = await query("SELECT * FROM team_members ORDER BY invited_at DESC").catch(() => ({ rows: [] as any[] }));
    const teamMembers =
      teamRes.rows.length > 0
        ? teamRes.rows.map((m: any) => ({
            id: m.id,
            name: m.name,
            email: m.email,
            role: m.role,
            status: m.status,
            invitedAt: m.invited_at,
          }))
        : initialTeamMembers;

    const totalFollows = Object.keys(db.follows).length;
    const totalLikes = Object.keys(db.likes).length;

    const adsList = db.ads ? Object.values(db.ads) : [];
    const soundsList = db.sounds ? Object.values(db.sounds) : [];
    const totalAdImpressions = adsList.reduce((sum, a) => sum + (Number(a.impressions) || 0), 0);
    const totalAdClicks = adsList.reduce((sum, a) => sum + (Number(a.clicks) || 0), 0);
    const activeAdsCount = adsList.filter(a => a.status === 'active').length;
    const adPricing = await getAdPricingConfig();

    res.json({
      stats: {
        totalAnimals: animalsList.length,
        totalUsers: usersList.length,
        totalPosts: postsList.length,
        totalProducts: productsList.length,
        totalServices: servicesList.length,
        totalEvents: eventsList.length,
        totalReports: reportsList.filter(r => r.status === 'pending').length,
        totalFollows,
        totalLikes,
        totalAds: adsList.length,
        activeAds: activeAdsCount,
        totalSounds: soundsList.length,
        totalAdImpressions,
        totalAdClicks
      },
      animals: animalsList,
      users: usersList,
      posts: postsList,
      products: productsList,
      services: servicesList,
      events: eventsList,
      reports: reportsList,
      auditLogs: auditLogsList,
      ads: adsList,
      sounds: soundsList,
      teamMembers,
      adPricing,
    });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch admin dashboard stats" });
  }
});

// Invite Team Member (Admin / Moderator)
adminRouter.post("/team/invite", async (req: Request, res: Response) => {
  try {
    const { email, role, name } = req.body;
    if (!email || !role) return res.status(400).json({ error: "Email and role are required." });

    const newMember = {
      id: `team_${Date.now()}`,
      name: name || email.split('@')[0],
      email: String(email).trim(),
      role: role === 'admin' ? 'Admin' : 'Moderator',
      status: 'pending',
      invitedAt: new Date().toISOString().split('T')[0]
    };

    await query(
      `INSERT INTO team_members (id, name, email, role, status, invited_at) VALUES ($1,$2,$3,$4,$5,$6)`,
      [newMember.id, newMember.name, newMember.email, newMember.role, newMember.status, newMember.invitedAt]
    );
    const { rows } = await query("SELECT * FROM team_members ORDER BY invited_at DESC");
    const teamMembers = rows.map((m: any) => ({
      id: m.id,
      name: m.name,
      email: m.email,
      role: m.role,
      status: m.status,
      invitedAt: m.invited_at,
    }));

    await addAuditLog(req.auth?.email || "System Admin", `Invited ${newMember.role}`, `Sent invitation to ${email}`);

    res.status(201).json({ success: true, member: newMember, teamMembers });
  } catch (err) {
    res.status(500).json({ error: "Failed to send invitation" });
  }
});

// Update Admin Profile & Credentials
adminRouter.post("/profile/update", async (req: Request, res: Response) => {
  try {
    const { email, name, currentPassword, newPassword } = req.body;
    const adminId = req.auth!.userId;
    const { rows } = await query("SELECT * FROM admin_accounts WHERE id = $1 LIMIT 1", [adminId]);

    if (rows.length > 0) {
      const adm = rows[0];
      if (newPassword) {
        if (!currentPassword || !(await bcrypt.compare(String(currentPassword), adm.password_hash))) {
          return res.status(400).json({ error: "Current password is incorrect." });
        }
        if (String(newPassword).length < 8) {
          return res.status(400).json({ error: "New password must be at least 8 characters." });
        }
        const nextHash = await bcrypt.hash(String(newPassword), 12);
        await query(
          `UPDATE admin_accounts SET email = $1, name = $2, password_hash = $3, updated_at = NOW() WHERE id = $4`,
          [String(email || adm.email).trim().toLowerCase(), String(name || adm.name).trim(), nextHash, adminId]
        );
      } else {
        await query(
          `UPDATE admin_accounts SET email = $1, name = $2, updated_at = NOW() WHERE id = $3`,
          [String(email || adm.email).trim().toLowerCase(), String(name || adm.name).trim(), adminId]
        );
      }
    }

    await addAuditLog(req.auth?.email || "System Admin", "Updated Profile Settings", `Updated admin profile credentials`);

    res.json({ success: true, message: "Admin profile credentials updated successfully.", email, name });
  } catch (err) {
    res.status(500).json({ error: "Failed to update profile" });
  }
});

// Toggle verification status of animal
adminRouter.post("/animals/:id/verify", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const db = await getDb();
    const animal = db.animals[id];
    if (!animal) return res.status(404).json({ error: "Animal not found" });

    animal.isVerified = !animal.isVerified;
    await upsertAnimalInDb(animal);
    io.emit("animal_updated", animal);

    await addAuditLog("System Admin", animal.isVerified ? "Verified Pet Profile" : "Revoked Verification", `Profile @${animal.username}`);

    res.json({ success: true, animal });
  } catch (err) {
    res.status(500).json({ error: "Failed to toggle verification" });
  }
});

// Delete post (Admin moderation)
adminRouter.delete("/posts/:id", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const db = await getDb();
    const post = db.posts[id];
    if (!post) return res.status(404).json({ error: "Post not found" });

    delete db.posts[id];
    delete db.comments[id];
    await deleteRowFromDb("posts", id);
    io.emit("post_deleted", { postId: id });

    await addAuditLog("System Admin", "Deleted Post", `Removed post ${id} by ${post.animalUsername}`);

    res.json({ success: true, message: "Post deleted by admin." });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete post" });
  }
});

// Suspend or Unsuspend post (Policy & Community Standards Moderation)
adminRouter.post("/posts/:id/suspend", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const { isSuspended, reason } = req.body;
    const db = await getDb();
    const post = db.posts[id];
    if (!post) return res.status(404).json({ error: "Post not found" });

    const newSuspendedState = isSuspended !== undefined ? Boolean(isSuspended) : !post.isSuspended;
    post.isSuspended = newSuspendedState;
    post.suspensionReason = newSuspendedState ? (reason || "Violation of Community Guidelines") : undefined;
    post.suspendedAt = newSuspendedState ? new Date().toISOString() : undefined;

    await upsertPostInDb(post);
    io.emit(post.isSuspended ? "post_suspended" : "post_restored", { postId: id, post });

    await addAuditLog(
      "System Admin",
      newSuspendedState ? "Suspended Post (Policy Violation)" : "Unsuspended Post",
      `Post ${id} (@${post.animalUsername}): ${post.suspensionReason || "Restored to active feed"}`
    );

    res.json({ success: true, post });
  } catch (err) {
    res.status(500).json({ error: "Failed to toggle post suspension" });
  }
});

// User Status Management (Ban / Suspend / Reinstate)
adminRouter.post("/users/:id/status", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const { status } = req.body;
    const db = await getDb();
    const user = db.users[id];
    if (!user) return res.status(404).json({ error: "User not found" });

    user.status = status || "active";
    await upsertUserInDb(user);

    await addAuditLog("System Admin", `Updated User Status to ${status.toUpperCase()}`, `User ${user.name} (@${user.username})`);

    res.json({ success: true, user });
  } catch (err) {
    res.status(500).json({ error: "Failed to update user status" });
  }
});

// User Subscription Management
adminRouter.post("/users/:id/subscription", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const { subscriptionPlan } = req.body;
    const db = await getDb();
    const user = db.users[id];
    if (!user) return res.status(404).json({ error: "User not found" });

    user.subscriptionPlan = subscriptionPlan || "free";
    await upsertUserInDb(user);

    await addAuditLog("System Admin", `Changed Subscription Plan`, `User ${user.name} upgraded/changed to ${subscriptionPlan}`);

    res.json({ success: true, user });
  } catch (err) {
    res.status(500).json({ error: "Failed to update subscription" });
  }
});

// Moderation Reports Handler (Resolve / Dismiss)
adminRouter.post("/reports/:id/action", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const { action } = req.body;
    const db = await getDb();
    if (!db.reports || !db.reports[id]) return res.status(404).json({ error: "Report not found" });

    const report = db.reports[id];
    report.status = action || "resolved";

    await upsertReportInDb(report);
    await addAuditLog("System Admin", `Report Action: ${action}`, `Target: ${report.targetTitle}`);

    res.json({ success: true, report });
  } catch (err) {
    res.status(500).json({ error: "Failed to process report action" });
  }
});

// Marketplace Product / Service Approval Handler
adminRouter.post("/marketplace/:type/:id/approval", async (req: Request, res: Response) => {
  try {
    const type = String(req.params.type);
    const id = String(req.params.id);
    const { status } = req.body;
    const db = await getDb();

    if (type === "product") {
      const prod = db.products[id];
      if (!prod) return res.status(404).json({ error: "Product not found" });
      prod.approvalStatus = status;
      await upsertProductInDb(prod);
      io.emit("marketplace_updated", { type: "product", id, item: prod });
      await addAuditLog("System Admin", `Product ${status.toUpperCase()}`, `${prod.title}`);
      return res.json({ success: true, item: prod });
    } else if (type === "service") {
      const serv = db.services[id];
      if (!serv) return res.status(404).json({ error: "Service not found" });
      serv.approvalStatus = status;
      await upsertServiceInDb(serv);
      io.emit("marketplace_updated", { type: "service", id, item: serv });
      await addAuditLog("System Admin", `Service ${status.toUpperCase()}`, `${serv.title}`);
      return res.json({ success: true, item: serv });
    }

    res.status(400).json({ error: "Invalid marketplace item type" });
  } catch (err) {
    res.status(500).json({ error: "Failed to set approval status" });
  }
});

// Delete Marketplace Product
adminRouter.delete("/products/:id", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const db = await getDb();
    if (!db.products || !db.products[id]) return res.status(404).json({ error: "Product not found" });

    const title = db.products[id].title;
    delete db.products[id];
    await deleteRowFromDb("products", id);
    io.emit("marketplace_deleted", { type: "product", id });

    await addAuditLog("System Admin", "Deleted Marketplace Product", `Removed "${title}"`);
    res.json({ success: true, message: "Product deleted" });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete product" });
  }
});

// Create Marketplace Product from Admin
adminRouter.post("/products", async (req: Request, res: Response) => {
  try {
    const { title, price, category, image, description, inStock, sellerName } = req.body;
    if (!title) return res.status(400).json({ error: "Product title is required." });

    const db = await getDb();
    const productId = `prod_${Date.now()}`;
    const newProduct = {
      id: productId,
      title: title.trim(),
      price: Number(price) || 19.99,
      currency: "$",
      category: category || "General",
      image: image || "https://images.unsplash.com/photo-1545249390-6bdfa286032f?w=500&auto=format&fit=crop&q=80",
      rating: 5.0,
      reviewsCount: 1,
      description: description || "Quality item verified by Animandler team.",
      sellerId: "admin",
      sellerName: sellerName || "Animandler Official Store",
      sellerAvatar: "🛍️",
      inStock: inStock !== undefined ? Boolean(inStock) : true,
      tags: [category || "PetCare"],
      approvalStatus: "approved" as const,
    };

    db.products[productId] = newProduct as any;
    await upsertProductInDb(newProduct as any);

    await addAuditLog("System Admin", "Added Marketplace Product", `"${newProduct.title}" (${newProduct.price})`);
    res.status(201).json({ success: true, product: newProduct });
  } catch (err) {
    res.status(500).json({ error: "Failed to create product" });
  }
});

// Delete Service
adminRouter.delete("/services/:id", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const db = await getDb();
    if (!db.services || !db.services[id]) return res.status(404).json({ error: "Service not found" });

    const title = db.services[id].title;
    delete db.services[id];
    await deleteRowFromDb("services", id);
    io.emit("marketplace_deleted", { type: "service", id });

    await addAuditLog("System Admin", "Deleted Pet Care Service", `Removed "${title}"`);
    res.json({ success: true, message: "Service deleted" });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete service" });
  }
});

// Create Service from Admin
adminRouter.post("/services", async (req: Request, res: Response) => {
  try {
    const { title, category, price, providerName, location, description, contactEmail, image } = req.body;
    if (!title) return res.status(400).json({ error: "Service title is required." });

    const db = await getDb();
    const serviceId = `srv_${Date.now()}`;
    const newService = {
      id: serviceId,
      title: title.trim(),
      providerId: "admin",
      providerName: providerName || "Verified Pet Specialist",
      providerAvatar: "🩺",
      category: category || "Pet Care",
      rating: 5.0,
      reviewsCount: 1,
      price: price || "$45/session",
      image: image || "https://images.unsplash.com/photo-1516734212186-a967f81ad0d7?w=800&fit=crop",
      description: description || "Professional animal care service.",
      location: location || "Austin, TX & Virtual",
      contactEmail: contactEmail || "care@animandler.app",
      approvalStatus: "approved" as const,
    };

    db.services[serviceId] = newService as any;
    await upsertServiceInDb(newService as any);

    await addAuditLog("System Admin", "Added Pet Care Service", `"${newService.title}" by ${newService.providerName}`);
    res.status(201).json({ success: true, service: newService });
  } catch (err) {
    res.status(500).json({ error: "Failed to create service" });
  }
});

// ─── EVENTS MANAGEMENT ──────────────────────────────────────────────────

// Create Event from Admin
adminRouter.post("/events", async (req: Request, res: Response) => {
  try {
    const { title, date, time, location, category, petType, description, image, isPaid, ticketPrice, capacity } = req.body;
    if (!title) return res.status(400).json({ error: "Event title is required." });

    const db = await getDb();
    const eventId = `evt_${Date.now()}`;
    const numericPrice = parseFloat(String(ticketPrice || "0").replace(/[^0-9.]/g, "")) || 0;

    const newEvent = {
      id: eventId,
      title: title.trim(),
      date: date || "Upcoming Weekend",
      time: time || "10:00 AM",
      location: location || "Community Dog Park",
      image: image || "https://images.unsplash.com/photo-1548767797-d8c844163c4c?w=600&fit=crop",
      attendeesCount: 1,
      category: category || "Meetup",
      petType: petType || "all",
      description: description || "Official Animandler community pet meetup!",
      organizerId: "admin",
      organizerName: "Animandler Official Host",
      isAttending: true,
      isPaid: Boolean(isPaid && numericPrice > 0),
      ticketPrice: numericPrice > 0 ? `$${numericPrice.toFixed(2)}` : "Free",
      currency: "$",
      capacity: capacity ? Number(capacity) : 100,
      ticketsSold: 0,
      status: "upcoming" as const,
    };

    db.events[eventId] = newEvent as any;
    await upsertEventInDb(newEvent as any);

    await addAuditLog("System Admin", "Created Pet Event", `"${newEvent.title}" (${newEvent.date})`);
    res.status(201).json({ success: true, event: newEvent });
  } catch (err) {
    res.status(500).json({ error: "Failed to create event" });
  }
});

// Update Event
adminRouter.put("/events/:id", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const db = await getDb();
    if (!db.events || !db.events[id]) return res.status(404).json({ error: "Event not found" });

    const ev = db.events[id];
    const allowed = ["title", "date", "time", "location", "category", "petType", "description", "image", "isPaid", "ticketPrice", "capacity", "status"];
    for (const key of allowed) {
      if (req.body[key] !== undefined) {
        (ev as any)[key] = req.body[key];
      }
    }

    await upsertEventInDb(ev);
    await addAuditLog("System Admin", "Updated Event", `Modified "${ev.title}"`);
    res.json({ success: true, event: ev });
  } catch (err) {
    res.status(500).json({ error: "Failed to update event" });
  }
});

// Delete Event
adminRouter.delete("/events/:id", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const db = await getDb();
    if (!db.events || !db.events[id]) return res.status(404).json({ error: "Event not found" });

    const title = db.events[id].title;
    delete db.events[id];
    await deleteRowFromDb("events", id);

    await addAuditLog("System Admin", "Deleted Event", `Removed "${title}"`);
    res.json({ success: true, message: "Event deleted" });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete event" });
  }
});

// ─── ADS & PROMOTIONS MANAGEMENT ──────────────────────────────────────────

// Get all ads
adminRouter.get("/ads", async (req: Request, res: Response) => {
  try {
    const db = await getDb();
    const adsList = db.ads ? Object.values(db.ads) : [];
    res.json(adsList);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch ads" });
  }
});

function normalizeAdminPlacements(input: any): ("feed" | "explore")[] {
  if (Array.isArray(input)) {
    const clean = input.filter((p) => p === "feed" || p === "explore") as ("feed" | "explore")[];
    if (clean.length > 0) return Array.from(new Set(clean));
  }
  return ["feed", "explore"];
}

// Create new Ad Campaign (Companies, Vets, Hospitals, Brands, or Custom Product/Service Creative)
adminRouter.post("/ads", async (req: Request, res: Response) => {
  try {
    const {
      title,
      advertiserName,
      advertiserAvatar,
      adType,
      mediaUrl,
      caption,
      category,
      sponsorBadge,
      ctaText,
      ctaUrl,
      ctaPrice,
      targetType,
      targetId,
      placements,
    } = req.body;

    if (!title || !advertiserName || !mediaUrl) {
      return res.status(400).json({ error: "Title, advertiserName, and mediaUrl are required." });
    }

    const validTargets = ["external", "post", "product", "event", "service", "sound"];
    const resolvedTargetType = validTargets.includes(targetType) ? targetType : "external";

    const db = await getDb();
    if (!db.ads) db.ads = {};

    const newAd = {
      id: `ad_${Date.now()}`,
      title: String(title).trim(),
      advertiserName: String(advertiserName).trim(),
      advertiserAvatar: advertiserAvatar || "https://images.unsplash.com/photo-1628009368231-7bb7cfcb0def?w=150&auto=format&fit=crop&q=80",
      adType: (adType === "image" || adType === "audio" ? adType : "video") as "video" | "image" | "audio",
      mediaUrl: String(mediaUrl).trim(),
      caption: caption ? String(caption) : "",
      category: category || "Vet Care",
      sponsorBadge: sponsorBadge || "Sponsored",
      ctaText: ctaText || "Learn More",
      ctaUrl: ctaUrl || "https://animandler.app",
      ctaPrice: ctaPrice ? String(ctaPrice) : undefined,
      status: "active" as const,
      targetType: resolvedTargetType as any,
      targetId: targetId ? String(targetId) : undefined,
      placements: normalizeAdminPlacements(placements),
      billingModel: "impression" as const,
      unitRate: 0,
      budgetCap: 0,
      spentAmount: 0,
      pendingCharge: 0,
      totalBilled: 0,
      chargeThreshold: 0,
      impressions: 0,
      views: 0,
      clicks: 0,
      createdAt: new Date().toISOString()
    };

    db.ads[newAd.id] = newAd;
    await upsertAdInDb(newAd);
    io.emit("ad_updated", { adId: newAd.id, ad: newAd });

    await addAuditLog(req.auth?.email || "System Admin", `Created ${newAd.adType.toUpperCase()} Ad Campaign`, `"${newAd.title}" for ${newAd.advertiserName}`);

    res.status(201).json({ success: true, ad: newAd });
  } catch (err) {
    res.status(500).json({ error: "Failed to create ad campaign" });
  }
});

// Quick-Promote an in-app Product, Service, Event, or Post into an Ad
adminRouter.post("/ads/promote", async (req: Request, res: Response) => {
  try {
    const { targetType, targetId, customCtaText, sponsorBadge, placements } = req.body;
    if (!targetType || !targetId) {
      return res.status(400).json({ error: "targetType and targetId are required." });
    }
    if (!["product", "service", "event", "post"].includes(targetType)) {
      return res.status(400).json({ error: "targetType must be product, service, event, or post." });
    }

    const db = await getDb();
    if (!db.ads) db.ads = {};

    let title = "";
    let advertiserName = "";
    let advertiserAvatar = "";
    let adType: "video" | "image" | "audio" = "video";
    let mediaUrl = "";
    let caption = "";
    let category = "Promoted";
    let ctaText = customCtaText || "View on Animandler";
    const ctaUrl = `https://animandler.app/${targetType}/${targetId}`;
    let ctaPrice: string | undefined;

    if (targetType === "post") {
      const post = db.posts[targetId];
      if (!post) return res.status(404).json({ error: "Post not found" });
      title = `Promoted: ${post.animalName}`;
      advertiserName = post.animalName || post.animalUsername;
      advertiserAvatar = post.animalAvatar;
      adType = post.videoUrl ? "video" : "image";
      mediaUrl = post.videoUrl || post.imageUrl || post.animalAvatar || "";
      caption = post.caption;
      category = "Pet Video";
      ctaText = customCtaText || "View Post 🐾";
    } else if (targetType === "product") {
      const prod = db.products[targetId];
      if (!prod) return res.status(404).json({ error: "Product not found" });
      const currencySymbol = prod.currency || "$";
      title = prod.title;
      advertiserName = prod.sellerName || "Animandler Shop";
      advertiserAvatar = prod.sellerAvatar || prod.image || "https://images.unsplash.com/photo-1545249390-6bdfa286032f?w=150&auto=format&fit=crop&q=80";
      adType = "image";
      mediaUrl = prod.image || advertiserAvatar;
      caption = prod.description || `${prod.category || "Pet Essential"} — ${currencySymbol}${prod.price}`;
      category = prod.category || "Pet Product";
      ctaPrice = `${currencySymbol}${prod.price}`;
      ctaText = customCtaText || `Shop Now (${currencySymbol}${prod.price}) 🛍️`;
    } else if (targetType === "service") {
      const serv = db.services[targetId];
      if (!serv) return res.status(404).json({ error: "Service not found" });
      title = serv.title;
      advertiserName = serv.providerName;
      advertiserAvatar = serv.providerAvatar || serv.image || "https://images.unsplash.com/photo-1516734212186-a967f81ad0d7?w=150&fit=crop";
      adType = "image";
      mediaUrl = serv.image || advertiserAvatar;
      caption = serv.description;
      category = serv.category || "Pet Service";
      ctaPrice = serv.price;
      ctaText = customCtaText || `Book Service (${serv.price}) 🩺`;
    } else if (targetType === "event") {
      const ev = db.events[targetId];
      if (!ev) return res.status(404).json({ error: "Event not found" });
      title = ev.title;
      advertiserName = ev.organizerName;
      advertiserAvatar = ev.image || "https://images.unsplash.com/photo-1548767797-d8c844163c4c?w=150&fit=crop";
      adType = "image";
      mediaUrl = ev.image || advertiserAvatar;
      caption = `${ev.date} @ ${ev.location} - ${ev.description}`;
      category = ev.category || "Pet Event";
      ctaPrice = ev.ticketPrice !== undefined && ev.ticketPrice !== null && String(ev.ticketPrice).trim()
        ? (typeof ev.ticketPrice === "number" ? `${ev.currency || "$"}${ev.ticketPrice}` : String(ev.ticketPrice).trim())
        : "Free";
      ctaText = customCtaText || "Join Event 📅";
    }

    const newAd = {
      id: `ad_promo_${Date.now()}`,
      title,
      advertiserName,
      advertiserAvatar,
      adType,
      mediaUrl,
      caption,
      category,
      sponsorBadge: sponsorBadge || "Promoted",
      ctaText,
      ctaUrl,
      ctaPrice,
      status: "active" as const,
      targetType: targetType as any,
      targetId: String(targetId),
      placements: normalizeAdminPlacements(placements),
      billingModel: "impression" as const,
      unitRate: 0,
      budgetCap: 0,
      spentAmount: 0,
      pendingCharge: 0,
      totalBilled: 0,
      chargeThreshold: 0,
      impressions: 0,
      views: 0,
      clicks: 0,
      createdAt: new Date().toISOString()
    };

    db.ads[newAd.id] = newAd;
    await upsertAdInDb(newAd);
    io.emit("ad_updated", { adId: newAd.id, ad: newAd });

    await addAuditLog(req.auth?.email || "System Admin", `Promoted ${targetType.toUpperCase()}`, `Boosted "${title}" to app placements`);

    res.status(201).json({ success: true, ad: newAd });
  } catch (err) {
    res.status(500).json({ error: "Failed to promote item" });
  }
});

// Get Ad Pricing Configuration (NGN & USD)
adminRouter.get("/ads/pricing", async (_req: Request, res: Response) => {
  try {
    const pricing = await getAdPricingConfig();
    res.json({ pricing, defaults: DEFAULT_AD_PRICING });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to load ad pricing configuration" });
  }
});

// Update Ad Pricing Configuration from Admin (NGN & USD rates, budgets, thresholds)
adminRouter.put("/ads/pricing", async (req: Request, res: Response) => {
  try {
    const pricing = await saveAdPricingConfig(req.body);
    await addAuditLog(
      req.auth?.email || "System Admin",
      "Updated Ad Pricing",
      `Updated NGN (CPC ${pricing.NGN.models.click.defaultRate}, threshold ${pricing.NGN.threshold}) & USD (CPC ${pricing.USD.models.click.defaultRate}, threshold ${pricing.USD.threshold}) rates`
    );
    res.json({ success: true, pricing });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to update ad pricing configuration" });
  }
});

// Update Ad Campaign (status, details, or campaign rate/budget)
adminRouter.put("/ads/:id", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const db = await getDb();
    if (!db.ads || !db.ads[id]) return res.status(404).json({ error: "Ad not found" });

    const ad = db.ads[id];
    const allowed = [
      "title",
      "advertiserName",
      "advertiserAvatar",
      "adType",
      "mediaUrl",
      "caption",
      "category",
      "sponsorBadge",
      "ctaText",
      "ctaUrl",
      "ctaPrice",
      "targetType",
      "targetId",
      "status",
      "billingModel",
      "currency",
    ];
    for (const key of allowed) {
      if (req.body[key] !== undefined) {
        (ad as any)[key] = req.body[key];
      }
    }
    if (req.body.unitRate !== undefined && Number(req.body.unitRate) >= 0) {
      ad.unitRate = Number(req.body.unitRate);
    }
    if (req.body.budgetCap !== undefined && Number(req.body.budgetCap) >= 0) {
      ad.budgetCap = Number(req.body.budgetCap);
    }
    if (req.body.chargeThreshold !== undefined && Number(req.body.chargeThreshold) >= 0) {
      ad.chargeThreshold = Number(req.body.chargeThreshold);
    }
    if (req.body.placements !== undefined) {
      ad.placements = normalizeAdminPlacements(req.body.placements);
    }

    await upsertAdInDb(ad);
    io.emit("ad_updated", { adId: id, ad });
    await addAuditLog(req.auth?.email || "System Admin", `Updated Ad`, `Modified ad "${ad.title}"`);
    res.json({ success: true, ad });
  } catch (err) {
    res.status(500).json({ error: "Failed to update ad" });
  }
});

// Delete Ad Campaign
adminRouter.delete("/ads/:id", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const db = await getDb();
    if (!db.ads || !db.ads[id]) return res.status(404).json({ error: "Ad not found" });

    const title = db.ads[id].title;
    delete db.ads[id];
    await deleteRowFromDb("ads", id);
    io.emit("ad_deleted", { adId: id });

    await addAuditLog("System Admin", `Deleted Ad Campaign`, `Removed "${title}"`);
    res.json({ success: true, message: "Ad deleted" });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete ad" });
  }
});

// ─── PROMOTED SOUNDS & ARTIST TRACKS ──────────────────────────────────────

// Get all sounds (for admin)
adminRouter.get("/sounds", async (req: Request, res: Response) => {
  try {
    const db = await getDb();
    const soundsList = db.sounds ? Object.values(db.sounds) : [];
    res.json(soundsList);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch sounds" });
  }
});

// Add Promoted Artist Track
adminRouter.post("/sounds", async (req: Request, res: Response) => {
  try {
    const { title, artist, previewUrl, coverUrl, category, duration, sponsorBadge, externalUrl } = req.body;
    if (!title || !artist || !previewUrl) {
      return res.status(400).json({ error: "Title, artist, and previewUrl are required." });
    }

    const db = await getDb();
    if (!db.sounds) db.sounds = {};

    const newSound = {
      id: `sound_${Date.now()}`,
      title: title.trim(),
      artist: artist.trim(),
      previewUrl: previewUrl.trim(),
      coverUrl: coverUrl || "https://images.unsplash.com/photo-1543466835-00a7907e9de1?auto=format&fit=crop&w=150&q=80",
      category: category || "Promoted",
      duration: duration || "0:30",
      isPromoted: true,
      sponsorBadge: sponsorBadge || "Artist Spotlight",
      usageCount: "Active Track",
      externalUrl: externalUrl || undefined,
      status: "active" as const,
      createdAt: new Date().toISOString()
    };

    db.sounds[newSound.id] = newSound as any;
    await upsertSoundInDb(newSound as any);
    io.emit("sound_updated", { soundId: newSound.id, sound: newSound });

    await addAuditLog("System Admin", `Added Promoted Song`, `"${newSound.title}" by ${newSound.artist}`);

    res.status(201).json({ success: true, sound: newSound });
  } catch (err) {
    res.status(500).json({ error: "Failed to add promoted sound" });
  }
});

// Delete or archive Sound
adminRouter.delete("/sounds/:id", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const db = await getDb();
    if (!db.sounds || !db.sounds[id]) return res.status(404).json({ error: "Sound not found" });

    const track = db.sounds[id].title;
    delete db.sounds[id];
    await deleteRowFromDb("sounds", id);
    io.emit("sound_deleted", { soundId: id });

    await addAuditLog("System Admin", `Removed Sound`, `Deleted track "${track}"`);
    res.json({ success: true, message: "Sound removed" });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete sound" });
  }
});

  return adminRouter;
}
