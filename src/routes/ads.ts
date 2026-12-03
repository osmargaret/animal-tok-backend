import { Router, Request, Response } from "express";
import crypto from "crypto";
import rateLimit from "express-rate-limit";
import { deleteRowFromDb, getDb, upsertAdInDb, upsertAdMetricsInDb, upsertNotificationInDb } from "../db";
import { query } from "../db/postgres";
import { AdCampaign } from "../types";
import { chargeSavedCardForAd, getCardForBilling, resolveCountryBilling } from "./payments";
import { optionalAuth, requireAuth } from "../middleware/auth";

export const adsRouter = Router();

export const AD_PRICING_BY_CURRENCY = {
  NGN: {
    currency: "NGN" as const,
    symbol: "₦",
    threshold: 2500,
    minCharge: 100,
    budgets: [2500, 5000, 10000, 25000],
    models: {
      click: {
        label: "Pay Per Click (CPC)",
        description: "Debited only when someone taps to view or buy",
        rates: [25, 50, 100],
        defaultRate: 50,
      },
      view: {
        label: "Pay Per Video View (CPV)",
        description: "Debited when users watch your promoted video",
        rates: [5, 10, 20],
        defaultRate: 10,
      },
      impression: {
        label: "Pay Per Impression",
        description: "Broad reach across Home Feed & Explore",
        rates: [3, 6, 12],
        defaultRate: 6,
      },
    },
  },
  USD: {
    currency: "USD" as const,
    symbol: "$",
    threshold: 10,
    minCharge: 1,
    budgets: [10, 25, 50, 100],
    models: {
      click: {
        label: "Pay Per Click (CPC)",
        description: "Debited only when someone taps to view or buy",
        rates: [0.05, 0.10, 0.25],
        defaultRate: 0.10,
      },
      view: {
        label: "Pay Per Video View (CPV)",
        description: "Debited when users watch your promoted video",
        rates: [0.01, 0.02, 0.05],
        defaultRate: 0.02,
      },
      impression: {
        label: "Pay Per Impression",
        description: "Broad reach across Home Feed & Explore",
        rates: [0.005, 0.01, 0.025],
        defaultRate: 0.01,
      },
    },
  },
};

// Dedupe ad metering per authenticated user (or strict IP+UA digest) + prevent concurrent threshold charges
const recentEngagements = new Map<string, number>();
const DEDUPE_MS = 10 * 60 * 1000;
const chargingAds = new Set<string>();

const adMeterLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many ad engagement events. Please try again later." },
});

function resolveViewerKey(req: Request): string {
  // Always trust verified JWT identity first; never accept unauthenticated caller-supplied viewerId as the sole key
  if (req.auth?.userId) {
    return `u:${String(req.auth.userId).trim()}`;
  }
  const ip = req.ip || req.socket?.remoteAddress || "unknown";
  const ua = String(req.headers["user-agent"] || "unknown");
  const digest = crypto.createHash("sha256").update(`${ip}|${ua}`).digest("hex").slice(0, 16);
  return `anon:${digest}`;
}

function isDuplicateEngagement(adId: string, eventType: string, viewerKey: string): boolean {
  const key = `${adId}:${eventType}:${viewerKey}`;
  const last = recentEngagements.get(key) || 0;
  const now = Date.now();
  if (now - last < DEDUPE_MS) {
    return true;
  }
  recentEngagements.set(key, now);
  if (recentEngagements.size > 10000) {
    for (const [k, t] of recentEngagements.entries()) {
      if (now - t > DEDUPE_MS) recentEngagements.delete(k);
    }
  }
  return false;
}

async function processAutoChargeIfNeeded(ad: AdCampaign, reason: "threshold" | "budget_completed" | "manual_settle") {
  if (!ad.ownerId) return;
  const pending = Number(ad.pendingCharge || 0);
  const currency = ad.currency === "USD" ? "USD" : "NGN";
  const pricing = AD_PRICING_BY_CURRENCY[currency];
  const threshold = Number(ad.chargeThreshold || pricing.threshold);

  const shouldCharge =
    reason === "threshold"
      ? pending >= threshold
      : pending >= pricing.minCharge;

  if (!shouldCharge || chargingAds.has(ad.id)) return;

  chargingAds.add(ad.id);
  try {
    const res = await chargeSavedCardForAd({
      userId: ad.ownerId,
      adId: ad.id,
      adTitle: ad.title,
      amount: pending,
      currency,
      paymentMethodId: ad.paymentMethodId,
      reason,
    });

    const db = await getDb();
    const targetAd = db.ads?.[ad.id];
    if (targetAd) {
      if (res.ok) {
        targetAd.totalBilled = Number(((targetAd.totalBilled || 0) + pending).toFixed(2));
        targetAd.pendingCharge = 0;
        targetAd.billingStatus = targetAd.status === "completed" ? "completed" : "ok";
      } else {
        targetAd.billingStatus = "payment_failed";
        targetAd.status = "paused";
      }
      await upsertAdMetricsInDb(targetAd);
    }
  } finally {
    chargingAds.delete(ad.id);
  }
}

async function recordAdEngagement(
  adId: string,
  eventType: "impression" | "view" | "click",
  viewerKey: string,
  viewerUserId?: string
) {
  const db = await getDb();
  const ad = db.ads?.[adId];
  if (!ad) return null;

  // Never bill the creator when previewing or interacting with their own promoted item
  const isOwnerViewer = Boolean(viewerUserId && ad.ownerId && String(viewerUserId) === String(ad.ownerId));
  const duplicate = isDuplicateEngagement(adId, eventType, viewerKey);

  if (duplicate) {
    return ad;
  }

  if (eventType === "impression") ad.impressions = (Number(ad.impressions) || 0) + 1;
  else if (eventType === "view") ad.views = (Number(ad.views) || 0) + 1;
  else if (eventType === "click") ad.clicks = (Number(ad.clicks) || 0) + 1;

  let settledReason: "threshold" | "budget_completed" | null = null;
  if (!isOwnerViewer && ad.status === "active" && ad.ownerId) {
    const model = ad.billingModel || "click";
    if (model === eventType) {
      const rate = Number(ad.unitRate || 0);
      const budget = Number(ad.budgetCap || 0);
      const currentSpent = Number(ad.spentAmount || 0);
      const chargeIncrement = budget > 0 ? Math.min(rate, Math.max(0, budget - currentSpent)) : rate;

      if (chargeIncrement > 0) {
        ad.spentAmount = Number((currentSpent + chargeIncrement).toFixed(4));
        ad.pendingCharge = Number(((ad.pendingCharge || 0) + chargeIncrement).toFixed(4));
      }

      const threshold = Number(ad.chargeThreshold || AD_PRICING_BY_CURRENCY[ad.currency === "USD" ? "USD" : "NGN"].threshold);
      if (budget > 0 && ad.spentAmount >= budget) {
        ad.status = "completed";
        ad.billingStatus = "completed";
        settledReason = "budget_completed";
      } else if ((ad.pendingCharge || 0) >= threshold) {
        settledReason = "threshold";
      }
    }
  }

  await upsertAdMetricsInDb(ad);

  if (settledReason) {
    processAutoChargeIfNeeded(ad, settledReason).catch((e) =>
      console.warn("Async ad auto-charge error:", e)
    );
  }

  return ad;
}

// Get selectable pricing options for a country
adsRouter.get("/pricing", (req: Request, res: Response) => {
  const countryCode = String(req.query.countryCode || "NG");
  const billing = resolveCountryBilling(countryCode);
  res.json({
    countryCode: billing.countryCode,
    ...AD_PRICING_BY_CURRENCY[billing.currency],
  });
});

// Get creator's own campaigns + charge receipts
adsRouter.get("/mine", requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = req.auth!.userId;

    const db = await getDb();
    const campaigns = Object.values(db.ads || {})
      .filter((a) => a.ownerId === userId)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    const chargesRes = await query(
      "SELECT * FROM ad_charges WHERE user_id = $1 ORDER BY created_at DESC LIMIT 30",
      [userId]
    ).catch(() => ({ rows: [] }));

    const charges = chargesRes.rows.map((r: any) => ({
      id: r.id,
      adId: r.ad_id,
      userId: r.user_id,
      amount: Number(r.amount),
      currency: r.currency,
      reference: r.reference,
      status: r.status,
      reason: r.reason,
      createdAt: r.created_at,
    }));

    res.json({ campaigns, charges });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to load user campaigns" });
  }
});

// Get active ads (supports ?placement=feed|explore and ?targetType=product|service|event|post)
adsRouter.get("/", async (req: Request, res: Response) => {
  try {
    const placement = String(req.query.placement || "").trim() as "" | "feed" | "explore";
    const targetType = String(req.query.targetType || "").trim();
    const db = await getDb();

    let activeAds = Object.values(db.ads || {}).filter((a) => {
      if (a.status !== "active") return false;
      if (a.budgetCap && (a.spentAmount || 0) >= a.budgetCap) return false;
      if (placement && Array.isArray(a.placements) && !a.placements.includes(placement)) {
        return false;
      }
      if (targetType && a.targetType !== targetType) return false;
      return true;
    });

    activeAds = activeAds.sort((a, b) => {
      const rateDiff = Number(b.unitRate || 0) - Number(a.unitRate || 0);
      if (rateDiff !== 0) return rateDiff;
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });

    res.json(activeAds);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch ads" });
  }
});

// Creator Self-Serve Promote: boost a Product, Service, Event, or Video/Post using saved Paystack card
adsRouter.post("/promote", requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.auth!.userId;
    const {
      targetType,
      targetId,
      billingModel,
      unitRate,
      budgetCap,
      countryCode,
      placements,
      paymentMethodId,
      title: snapTitle,
      mediaUrl: snapMedia,
      caption: snapCaption,
      category: snapCategory,
      price: snapPrice,
      ctaText: snapCta,
      adType: snapAdType,
      advertiserName: snapAdvertiserName,
      advertiserAvatar: snapAdvertiserAvatar,
    } = req.body;

    if (!targetType || !targetId) {
      return res.status(400).json({ error: "targetType and targetId are required." });
    }

    const validTypes = ["product", "service", "event", "post"];
    if (!validTypes.includes(targetType)) {
      return res.status(400).json({ error: "targetType must be product, service, event, or post." });
    }

    const db = await getDb();
    const user = db.users?.[userId];

    // Enforce saved Paystack card before activating self-serve ad
    const savedCard = await getCardForBilling(userId, paymentMethodId);
    if (!savedCard) {
      return res.status(402).json({
        error: "Please add a payment card before launching a promotion.",
        requiresCard: true,
        code: "NO_SAVED_CARD",
      });
    }

    const resolvedBilling = resolveCountryBilling(countryCode || savedCard.countryCode || "NG");
    const pricing = AD_PRICING_BY_CURRENCY[resolvedBilling.currency];
    const resolvedModel: "click" | "view" | "impression" =
      billingModel === "view" || billingModel === "impression" ? billingModel : "click";
    const modelCfg = pricing.models[resolvedModel];
    const resolvedRate = Number(unitRate) > 0 ? Number(unitRate) : modelCfg.defaultRate;
    const resolvedBudget = Math.max(resolvedRate * 5, Number(budgetCap) || pricing.budgets[1]);

    let title = snapTitle || "Promoted Item";
    let advertiserName = snapAdvertiserName || user?.businessName || user?.clinicName || user?.name || "Animandler Creator";
    let advertiserAvatar =
      snapAdvertiserAvatar ||
      user?.avatar ||
      "https://images.unsplash.com/photo-1548767797-d8c844163c4c?w=200&fit=crop";
    let adType: "video" | "image" | "audio" = snapAdType === "video" ? "video" : "image";
    let mediaUrl =
      snapMedia ||
      "https://images.unsplash.com/photo-1583337130417-3346a1be7dee?w=800&fit=crop";
    let caption = snapCaption || "";
    let category = snapCategory || "Promoted";
    let ctaText = snapCta || "View Details";
    let ctaPrice = snapPrice ? String(snapPrice) : undefined;

    if (targetType === "post") {
      const post = db.posts?.[targetId];
      if (post) {
        const linkedAnimal = post.animalId ? db.animals?.[post.animalId] : undefined;
        if (linkedAnimal?.handlerId && linkedAnimal.handlerId !== userId) {
          return res.status(403).json({ error: "You can only promote your own posts." });
        }
        title = snapTitle || `${post.animalName || "Pet"} Spotlight`;
        advertiserName = post.animalName || advertiserName;
        advertiserAvatar = post.animalAvatar || advertiserAvatar;
        adType = post.videoUrl ? "video" : "image";
        mediaUrl = post.videoUrl || post.imageUrl || mediaUrl;
        caption = post.caption || caption;
        category = "Promoted Post";
        ctaText = snapCta || "Watch & Connect 🐾";
      }
    } else if (targetType === "product") {
      const prod = db.products?.[targetId];
      if (prod) {
        if (prod.sellerId && prod.sellerId !== userId) {
          const isPetOwner = db.animals?.[prod.sellerId]?.handlerId === userId;
          if (!isPetOwner) {
            return res.status(403).json({ error: "You can only promote your own products." });
          }
        }
        title = prod.title;
        advertiserName = prod.sellerName || advertiserName;
        advertiserAvatar = prod.sellerAvatar || advertiserAvatar;
        adType = "image";
        mediaUrl = prod.image || mediaUrl;
        caption = prod.description || caption;
        category = prod.category || "Pet Product";
        ctaPrice = typeof prod.price === "number" ? `$${prod.price.toFixed(2)}` : String(prod.price);
        ctaText = snapCta || `Shop Now • ${ctaPrice}`;
      } else if (!ctaText || ctaText === "View Details") {
        ctaText = ctaPrice ? `Shop Now • ${ctaPrice}` : "Shop Product 🛍️";
      }
    } else if (targetType === "service") {
      const serv = db.services?.[targetId];
      if (serv) {
        if (serv.providerId && serv.providerId !== userId) {
          const isPetOwner = db.animals?.[serv.providerId]?.handlerId === userId;
          if (!isPetOwner) {
            return res.status(403).json({ error: "You can only promote your own services." });
          }
        }
        title = serv.title;
        advertiserName = serv.providerName || advertiserName;
        advertiserAvatar = serv.providerAvatar || advertiserAvatar;
        adType = "image";
        mediaUrl = serv.image || mediaUrl;
        caption = serv.description || caption;
        category = serv.category || "Pet Service";
        ctaPrice = String(serv.price);
        ctaText = snapCta || `Book Service • ${ctaPrice}`;
      } else if (!ctaText || ctaText === "View Details") {
        ctaText = ctaPrice ? `Book Service • ${ctaPrice}` : "Book Service 🩺";
      }
    } else if (targetType === "event") {
      const ev = db.events?.[targetId];
      if (ev) {
        if (ev.organizerId && ev.organizerId !== userId) {
          const isPetOwner = db.animals?.[ev.organizerId]?.handlerId === userId;
          if (!isPetOwner) {
            return res.status(403).json({ error: "You can only promote your own events." });
          }
        }
        title = ev.title;
        advertiserName = ev.organizerName || advertiserName;
        advertiserAvatar = ev.image || advertiserAvatar;
        adType = "image";
        mediaUrl = ev.image || mediaUrl;
        caption = `${ev.date || ""} • ${ev.location || ""}${ev.description ? ` — ${ev.description}` : ""}`;
        category = ev.category || "Pet Event";
        ctaPrice = String(ev.ticketPrice || "Free");
        ctaText = snapCta || (ev.isPaid ? `Attend • ${ctaPrice}` : "Attend Event 📅");
      } else if (!ctaText || ctaText === "View Details") {
        ctaText = "Attend Event 📅";
      }
    }

    const cleanPlacements: ("feed" | "explore")[] =
      Array.isArray(placements) && placements.length > 0
        ? placements.filter((p) => p === "feed" || p === "explore")
        : ["feed", "explore"];

    const newAd: AdCampaign = {
      id: `ad_boost_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      ownerId: userId,
      title,
      advertiserName,
      advertiserAvatar,
      adType,
      mediaUrl,
      caption,
      category,
      sponsorBadge: "Promoted",
      ctaText,
      ctaUrl: `animandler://${targetType}/${targetId}`,
      ctaPrice,
      status: "active",
      targetType,
      targetId: String(targetId),
      billingModel: resolvedModel,
      currency: resolvedBilling.currency,
      countryCode: resolvedBilling.countryCode,
      unitRate: resolvedRate,
      budgetCap: resolvedBudget,
      spentAmount: 0,
      pendingCharge: 0,
      totalBilled: 0,
      chargeThreshold: pricing.threshold,
      placements: cleanPlacements.length > 0 ? cleanPlacements : ["feed", "explore"],
      billingStatus: "ok",
      paymentMethodId: savedCard.id,
      impressions: 0,
      views: 0,
      clicks: 0,
      createdAt: new Date().toISOString(),
    };

    if (!db.ads) db.ads = {};
    db.ads[newAd.id] = newAd;

    const promoNotif = {
      id: `n_promo_${Date.now()}`,
      userId,
      type: "system" as const,
      title: "Promotion Live 🚀",
      message: `"${title}" is now boosted across ${newAd.placements?.join(" & ")} (${pricing.symbol}${resolvedRate}/${resolvedModel}).`,
      timestamp: "Just now",
      read: false,
    };
    if (!db.notifications[userId]) db.notifications[userId] = [];
    db.notifications[userId].unshift(promoNotif);

    await upsertAdInDb(newAd);
    await upsertNotificationInDb(promoNotif);
    res.status(201).json({ success: true, ad: newAd });
  } catch (err: any) {
    console.error("Failed to create user promotion:", err);
    res.status(500).json({ error: err.message || "Failed to launch promotion" });
  }
});

// Update campaign status / rate / budget / placements by owner
adsRouter.patch("/:id", requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const id = String(req.params.id);
    const userId = req.auth!.userId;
    const { status, budgetCap, unitRate, billingModel, placements, paymentMethodId, settleNow } = req.body;
    const db = await getDb();
    const ad = db.ads?.[id];
    if (!ad) return res.status(404).json({ error: "Campaign not found" });
    if (ad.ownerId !== userId && !req.auth!.isAdmin) {
      return res.status(403).json({ error: "Not authorized to modify this campaign" });
    }

    if (status === "active" || status === "paused" || status === "completed") ad.status = status;
    if (budgetCap !== undefined) ad.budgetCap = Math.max(Number(budgetCap), Number(ad.spentAmount || 0));
    if (unitRate !== undefined && Number(unitRate) > 0) ad.unitRate = Number(unitRate);
    if (billingModel === "click" || billingModel === "view" || billingModel === "impression") {
      ad.billingModel = billingModel;
    }
    if (Array.isArray(placements) && placements.length > 0) {
      ad.placements = placements.filter((p) => p === "feed" || p === "explore");
    }
    if (paymentMethodId) {
      ad.paymentMethodId = String(paymentMethodId);
      if (ad.billingStatus === "payment_failed") ad.billingStatus = "ok";
    }

    await upsertAdMetricsInDb(ad);

    if (settleNow || status === "completed" || status === "paused") {
      processAutoChargeIfNeeded(ad, status === "completed" ? "budget_completed" : "manual_settle").catch(() => {});
    }

    res.json({ success: true, ad });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to update campaign" });
  }
});

// Delete campaign
adsRouter.delete("/:id", requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const id = String(req.params.id);
    const userId = req.auth!.userId;
    const db = await getDb();
    const ad = db.ads?.[id];
    if (!ad) return res.status(404).json({ error: "Campaign not found" });
    if (ad.ownerId !== userId && !req.auth!.isAdmin) {
      return res.status(403).json({ error: "Not authorized to delete this campaign" });
    }

    if ((ad.pendingCharge || 0) > 0) {
      await processAutoChargeIfNeeded(ad, "manual_settle").catch(() => {});
    }
    delete db.ads![id];
    await deleteRowFromDb("ads", id);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to delete campaign" });
  }
});

// Record Ad Impression
adsRouter.post("/:id/impression", adMeterLimiter, optionalAuth, async (req: Request, res: Response) => {
  try {
    const ad = await recordAdEngagement(
      String(req.params.id),
      "impression",
      resolveViewerKey(req),
      req.auth?.userId
    );
    if (!ad) return res.status(404).json({ error: "Ad not found" });
    res.json({ success: true, impressions: ad.impressions, spentAmount: ad.spentAmount || 0, status: ad.status });
  } catch (err) {
    res.status(500).json({ error: "Failed to record impression" });
  }
});

// Record Video / Content View
adsRouter.post("/:id/view", adMeterLimiter, optionalAuth, async (req: Request, res: Response) => {
  try {
    const ad = await recordAdEngagement(
      String(req.params.id),
      "view",
      resolveViewerKey(req),
      req.auth?.userId
    );
    if (!ad) return res.status(404).json({ error: "Ad not found" });
    res.json({ success: true, views: ad.views || 0, spentAmount: ad.spentAmount || 0, status: ad.status });
  } catch (err) {
    res.status(500).json({ error: "Failed to record view" });
  }
});

// Record Ad Click
adsRouter.post("/:id/click", adMeterLimiter, optionalAuth, async (req: Request, res: Response) => {
  try {
    const ad = await recordAdEngagement(
      String(req.params.id),
      "click",
      resolveViewerKey(req),
      req.auth?.userId
    );
    if (!ad) return res.status(404).json({ error: "Ad not found" });
    res.json({ success: true, clicks: ad.clicks, spentAmount: ad.spentAmount || 0, status: ad.status });
  } catch (err) {
    res.status(500).json({ error: "Failed to record click" });
  }
});

// Public Sounds catalog endpoint for SoundPickerModal
export const soundsRouter = Router();

soundsRouter.get("/", async (req: Request, res: Response) => {
  try {
    const db = await getDb();
    const sounds = Object.values(db.sounds || {}).filter((s) => s.status !== "archived");
    res.json(sounds);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch sounds" });
  }
});
