import { Router, Request, Response } from "express";
import crypto from "crypto";
import { query } from "../db/postgres";
import { creditUserTokensIdempotent, getDb, upsertAuditLogInDb, upsertNotificationInDb } from "../db";
import { SavedPaymentCard } from "../types";
import { requireAuth } from "../middleware/auth";
import { getAdPricingConfig } from "../lib/adPricing";

export const paymentsRouter = Router();

function paystackSecret(): string {
  return (process.env.PAYSTACK_SECRET || process.env.PAYSTACK_SECRET_KEY || "").trim();
}

if (!paystackSecret()) {
  console.warn("⚠️ PAYSTACK_SECRET is not set. Card linking & payments are disabled until configured.");
}

const USD_TO_NGN_RATE = Number(process.env.USD_TO_NGN_RATE || 1600);

export function resolveCountryBilling(countryCode?: string): {
  countryCode: string;
  currency: "NGN" | "USD";
  verifyAmount: number;
  thresholdAmount: number;
} {
  const clean = String(countryCode || "NG").trim().toUpperCase() || "NG";
  if (clean === "NG" || clean === "NIGERIA") {
    return {
      countryCode: "NG",
      currency: "NGN",
      verifyAmount: 100, // ₦100 Paystack card verification charge
      thresholdAmount: 2500, // ₦2,500 auto-charge threshold
    };
  }
  return {
    countryCode: clean.slice(0, 8),
    currency: "USD",
    verifyAmount: 1, // $1.00 international Paystack card verification charge
    thresholdAmount: 10, // $10.00 auto-charge threshold
  };
}

/**
 * Automatically detects the caller's country from proxy GeoIP headers or device locale hint.
 */
export function resolveRequestCountry(req: Request, explicitCountry?: string): string {
  const geoHeaders = [
    req.headers["cf-ipcountry"],
    req.headers["x-vercel-ip-country"],
    req.headers["x-country-code"],
    req.headers["fly-client-country"],
  ];
  for (const raw of geoHeaders) {
    const val = Array.isArray(raw) ? raw[0] : raw;
    const code = String(val || "").trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(code) && code !== "XX" && code !== "T1") {
      return code;
    }
  }
  const explicit = String(explicitCountry || "").trim().toUpperCase();
  if (explicit) {
    return explicit === "NIGERIA" ? "NG" : explicit.slice(0, 8);
  }
  const acceptLang = String(req.headers["accept-language"] || "").toUpperCase();
  if (acceptLang.includes("-NG") || acceptLang.includes("_NG")) {
    return "NG";
  }
  return "NG";
}

export function sanitizeCard(c: SavedPaymentCard) {
  return {
    id: c.id,
    userId: c.userId,
    email: c.email,
    countryCode: c.countryCode,
    currency: c.currency,
    cardType: c.cardType,
    last4: c.last4,
    expMonth: c.expMonth,
    expYear: c.expYear,
    bank: c.bank,
    isDefault: c.isDefault,
    createdAt: c.createdAt,
  };
}

function mapCardRow(r: any): SavedPaymentCard {
  return {
    id: r.id,
    userId: r.user_id,
    email: r.email,
    countryCode: r.country_code || "NG",
    currency: (r.currency === "USD" ? "USD" : "NGN") as "NGN" | "USD",
    authorizationCode: r.authorization_code,
    cardType: r.card_type || "Card",
    last4: r.last4 || "0000",
    expMonth: r.exp_month || "12",
    expYear: r.exp_year || "2028",
    bank: r.bank || "",
    reference: r.reference || "",
    isDefault: Boolean(r.is_default),
    createdAt: r.created_at,
  };
}

export async function getUserCards(userId: string): Promise<SavedPaymentCard[]> {
  if (!userId) return [];
  const { rows } = await query(
    "SELECT * FROM payment_cards WHERE user_id = $1 ORDER BY is_default DESC, created_at DESC",
    [userId]
  );
  return rows.map(mapCardRow);
}

export async function getCardForBilling(userId: string, cardId?: string): Promise<SavedPaymentCard | null> {
  const cards = await getUserCards(userId);
  if (cards.length === 0) return null;
  if (cardId) {
    const matched = cards.find((c) => c.id === cardId);
    if (matched) return matched;
  }
  return cards.find((c) => c.isDefault) || cards[0];
}

async function saveVerifiedPaystackCard(txData: any, overrideUserId?: string, overrideCountryCode?: string): Promise<SavedPaymentCard | null> {
  const auth = txData?.authorization;
  if (!auth?.authorization_code) return null;

  const metadata = txData.metadata || {};
  const userId = String(overrideUserId || metadata.userId || "").trim();
  if (!userId) return null;

  const email = String(txData.customer?.email || metadata.email || "").trim() || "user@animandler.com";
  const billing = resolveCountryBilling(overrideCountryCode || metadata.countryCode || auth.country_code || "NG");
  const cardId = `card_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  // Avoid saving duplicate exact reference
  const ref = String(txData.reference || "");
  if (ref) {
    const existing = await query("SELECT * FROM payment_cards WHERE reference = $1", [ref]);
    if (existing.rows.length > 0) {
      return mapCardRow(existing.rows[0]);
    }
  }

  // Mark previous cards as non-default so newly verified card becomes default
  await query("UPDATE payment_cards SET is_default = false WHERE user_id = $1", [userId]);

  await query(
    `INSERT INTO payment_cards (
      id, user_id, email, country_code, currency, authorization_code,
      card_type, last4, exp_month, exp_year, bank, reference, is_default
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true)`,
    [
      cardId,
      userId,
      email,
      billing.countryCode,
      billing.currency,
      auth.authorization_code,
      String(auth.card_type || auth.brand || "Card").trim(),
      String(auth.last4 || "0000"),
      String(auth.exp_month || "12"),
      String(auth.exp_year || "2028"),
      String(auth.bank || ""),
      ref,
    ]
  );

  const cards = await getUserCards(userId);
  return cards.find((c) => c.id === cardId) || cards[0] || null;
}

/**
 * Charge a saved Paystack card authorization for accrued ad spend.
 * Supports NGN natively and falls back cleanly to NGN conversion if USD isn't enabled on merchant Paystack.
 */
export async function chargeSavedCardForAd(params: {
  userId: string;
  adId: string;
  adTitle?: string;
  amount: number;
  currency: "NGN" | "USD";
  paymentMethodId?: string;
  reason: string;
}): Promise<{ ok: boolean; reference?: string; chargedAmount?: number; chargedCurrency?: string; error?: string }> {
  const { userId, adId, adTitle, amount, currency, paymentMethodId, reason } = params;
  if (!paystackSecret()) {
    return { ok: false, error: "Paystack payment gateway is not configured." };
  }
  const card = await getCardForBilling(userId, paymentMethodId);
  if (!card) {
    return { ok: false, error: "No saved payment card found." };
  }

  const roundedAmount = Math.max(0.5, Number(amount.toFixed(2)));
  let chargeCurrency: "NGN" | "USD" = currency === "USD" ? "USD" : "NGN";
  let subunitAmount = Math.round(roundedAmount * 100);

  const attemptCharge = async (curr: "NGN" | "USD", minorAmount: number) => {
    const res = await fetch("https://api.paystack.co/transaction/charge_authorization", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${paystackSecret()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        authorization_code: card.authorizationCode,
        email: card.email,
        amount: minorAmount,
        currency: curr,
        metadata: {
          type: "ad_auto_charge",
          adId,
          userId,
          reason,
          displayAmount: roundedAmount,
          displayCurrency: currency,
        },
      }),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok && data?.status && data?.data?.status === "success", data };
  };

  try {
    let result = await attemptCharge(chargeCurrency, subunitAmount);

    // If Paystack merchant only supports NGN settlement, convert USD -> NGN and retry cleanly
    if (!result.ok && chargeCurrency === "USD") {
      const ngnEquivalent = Math.max(100, Math.round(roundedAmount * USD_TO_NGN_RATE));
      result = await attemptCharge("NGN", ngnEquivalent * 100);
      if (result.ok) {
        chargeCurrency = "NGN";
        subunitAmount = ngnEquivalent * 100;
      }
    }

    const chargeId = `chg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const reference = result.data?.data?.reference || "";
    const status = result.ok ? "success" : "failed";

    await query(
      `INSERT INTO ad_charges (id, ad_id, user_id, amount, currency, reference, status, reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [chargeId, adId, userId, roundedAmount, currency, reference, status, reason]
    );

    try {
      const db = await getDb();
      const adNotif = {
        id: `n_ad_${Date.now()}`,
        userId,
        type: "system" as const,
        title: result.ok ? "Ad Auto-Charge Receipt 💳" : "Ad Billing Attention Needed ⚠️",
        message: result.ok
          ? `Charged ${currency === "NGN" ? "₦" : "$"}${roundedAmount.toFixed(currency === "NGN" ? 0 : 2)} to card •••• ${card.last4} for "${adTitle || "Promoted Campaign"}".`
          : `Auto-charge failed on card •••• ${card.last4} for "${adTitle || "Promoted Campaign"}". Campaign paused until card is updated.`,
        timestamp: "Just now",
        read: false,
      };
      if (!db.notifications[userId]) db.notifications[userId] = [];
      db.notifications[userId].unshift(adNotif);
      await upsertNotificationInDb(adNotif);
    } catch {}

    if (!result.ok) {
      return {
        ok: false,
        error: result.data?.message || result.data?.data?.gateway_response || "Card charge declined",
      };
    }

    return {
      ok: true,
      reference,
      chargedAmount: roundedAmount,
      chargedCurrency: currency,
    };
  } catch (err: any) {
    return { ok: false, error: err?.message || "Paystack authorization charge failed" };
  }
}

/**
 * List saved Paystack payment cards for the authenticated user
 * GET /api/payments/cards
 */
paymentsRouter.get("/cards", requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = req.auth!.userId;
    const cards = await getUserCards(userId);
    res.json(cards.map(sanitizeCard));
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to fetch saved cards" });
  }
});

/**
 * Initialize a Paystack Card-Only Checkout to tokenize & save the authenticated user's card
 * POST /api/payments/cards/initialize
 */
paymentsRouter.post("/cards/initialize", requireAuth, async (req: Request, res: Response) => {
  try {
    if (!paystackSecret()) {
      return res.status(503).json({ status: false, error: "Paystack is not configured on the server." });
    }
    const userId = req.auth!.userId;
    const db = await getDb();
    const email = String(req.body?.email || db.users?.[userId]?.email || "").trim();
    const { countryCode, callback_url } = req.body;
    if (!email) {
      return res.status(400).json({ status: false, error: "Billing email is required to add a card." });
    }

    const billing = resolveCountryBilling(countryCode);
    const cfgMap = await getAdPricingConfig();
    const verifyAmount = cfgMap[billing.currency]?.verifyAmount || billing.verifyAmount;
    const reference = `CARD_${Date.now()}_${Math.random().toString(36).slice(2, 7).toUpperCase()}`;

    const attemptInit = async (currency: "NGN" | "USD", amountUnits: number) => {
      const payload: Record<string, any> = {
        email: String(email).trim(),
        amount: Math.round(amountUnits * 100),
        currency,
        reference,
        channels: ["card"],
        metadata: {
          type: "card_link",
          userId: String(userId),
          email: String(email).trim(),
          countryCode: billing.countryCode,
          preferredCurrency: billing.currency,
        },
      };
      if (callback_url) payload.callback_url = callback_url;

      const psRes = await fetch("https://api.paystack.co/transaction/initialize", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${paystackSecret()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
      const psData = await psRes.json();
      return { ok: psRes.ok && Boolean(psData?.status), data: psData };
    };

    let initRes = await attemptInit(billing.currency, verifyAmount);
    if (!initRes.ok && billing.currency === "USD") {
      initRes = await attemptInit("NGN", Math.max(100, Math.round(verifyAmount * USD_TO_NGN_RATE)));
    }

    if (!initRes.ok) {
      return res.status(400).json(initRes.data || { status: false, error: "Unable to initialize Paystack card checkout" });
    }

    res.json({
      status: true,
      authorizationUrl: initRes.data.data?.authorization_url,
      reference: initRes.data.data?.reference || reference,
      currency: billing.currency,
      countryCode: billing.countryCode,
      verifyAmount,
    });
  } catch (err: any) {
    res.status(500).json({ status: false, error: err.message || "Card initialization failed" });
  }
});

/**
 * Verify a completed Paystack card-link transaction and persist reusable card authorization
 * GET /api/payments/cards/verify/:reference
 */
paymentsRouter.get("/cards/verify/:reference", requireAuth, async (req: Request, res: Response) => {
  try {
    if (!paystackSecret()) {
      return res.status(503).json({ status: false, error: "Paystack is not configured on the server." });
    }
    const reference = String(req.params.reference || "").trim();
    const userId = req.auth!.userId;
    const countryCode = String(req.query.countryCode || "").trim();

    if (!reference) {
      return res.status(400).json({ status: false, error: "Reference is required." });
    }

    const psRes = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${paystackSecret()}` },
    });
    const psData = await psRes.json();

    if (!psRes.ok || !psData?.status || psData?.data?.status !== "success") {
      return res.status(400).json({
        status: false,
        error: psData?.data?.gateway_response || psData?.message || "Card verification has not completed yet on Paystack.",
      });
    }

    const txUserId = psData?.data?.metadata?.userId;
    if (txUserId && String(txUserId) !== userId) {
      return res.status(403).json({ status: false, error: "This card transaction belongs to another user." });
    }

    const saved = await saveVerifiedPaystackCard(psData.data, userId, countryCode || undefined);
    if (!saved) {
      return res.status(400).json({
        status: false,
        error: "Paystack did not return a reusable card authorization for this transaction.",
      });
    }

    res.json({ status: true, card: sanitizeCard(saved) });
  } catch (err: any) {
    res.status(500).json({ status: false, error: err.message || "Failed to verify saved card" });
  }
});

/**
 * Delete a saved card for the authenticated user
 * DELETE /api/payments/cards/:id
 */
paymentsRouter.delete("/cards/:id", requireAuth, async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id || "");
    const userId = req.auth!.userId;
    if (!id) {
      return res.status(400).json({ error: "Card id is required" });
    }
    await query("DELETE FROM payment_cards WHERE id = $1 AND user_id = $2", [id, userId]);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to remove card" });
  }
});

/**
 * Fetch authenticated user's Boost Token wallet balance & local currency token packs
 * GET /api/payments/tokens
 */
paymentsRouter.get("/tokens", requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = req.auth!.userId;
    const countryCode = resolveRequestCountry(req, req.query?.countryCode as string | undefined);
    const billing = resolveCountryBilling(countryCode);
    const cfgMap = await getAdPricingConfig();
    const pricing = cfgMap[billing.currency];

    const balRes = await query("SELECT token_balance FROM users WHERE id = $1 LIMIT 1", [userId]);
    const db = await getDb();
    const tokenBalance = Number(
      balRes.rows?.[0]?.token_balance ?? db.users?.[userId]?.tokenBalance ?? 0
    );

    const txRes = await query(
      "SELECT * FROM token_transactions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 25",
      [userId]
    ).catch(() => ({ rows: [] as any[] }));

    res.json({
      tokenBalance,
      countryCode: billing.countryCode,
      currency: billing.currency,
      symbol: pricing.symbol,
      tokenPrice: pricing.tokenPrice,
      tokensPer100Reach: pricing.tokensPer100Reach,
      tokenPacks: pricing.tokenPacks,
      transactions: (txRes.rows || []).map((r: any) => ({
        id: r.id,
        type: r.type,
        tokens: Number(r.tokens),
        amount: Number(r.amount || 0),
        currency: r.currency,
        reference: r.reference,
        adId: r.ad_id,
        description: r.description,
        createdAt: r.created_at,
      })),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to fetch token wallet" });
  }
});

/**
 * Initialize a Paystack Checkout to purchase Boost Tokens in the user's country currency
 * POST /api/payments/tokens/initialize
 */
paymentsRouter.post("/tokens/initialize", requireAuth, async (req: Request, res: Response) => {
  try {
    if (!paystackSecret()) {
      return res.status(503).json({ status: false, error: "Paystack is not configured on the server." });
    }
    const userId = req.auth!.userId;
    const db = await getDb();
    const email = String(req.body?.email || db.users?.[userId]?.email || "").trim();
    const requestedTokens = Math.round(Number(req.body?.tokens || 0));
    const callback_url = req.body?.callback_url;

    if (!email) {
      return res.status(400).json({ status: false, error: "Email is required to purchase tokens." });
    }
    if (!Number.isFinite(requestedTokens) || requestedTokens < 10 || requestedTokens > 100_000) {
      return res.status(400).json({ status: false, error: "Select between 10 and 100,000 tokens." });
    }

    const countryCode = resolveRequestCountry(req, req.body?.countryCode);
    const billing = resolveCountryBilling(countryCode);
    const cfgMap = await getAdPricingConfig();
    const pricing = cfgMap[billing.currency];
    const totalAmount = Number((requestedTokens * pricing.tokenPrice).toFixed(2));
    const reference = `TOK_${Date.now()}_${Math.random().toString(36).slice(2, 7).toUpperCase()}`;

    const attemptInit = async (currency: "NGN" | "USD", amountUnits: number) => {
      const payload: Record<string, any> = {
        email,
        amount: Math.max(100, Math.round(amountUnits * 100)),
        currency,
        reference,
        metadata: {
          type: "token_topup",
          userId: String(userId),
          tokens: requestedTokens,
          countryCode: billing.countryCode,
          preferredCurrency: billing.currency,
          unitPrice: pricing.tokenPrice,
        },
      };
      if (callback_url) payload.callback_url = callback_url;

      const psRes = await fetch("https://api.paystack.co/transaction/initialize", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${paystackSecret()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
      return psRes.json();
    };

    let initRes = await attemptInit(billing.currency, totalAmount);
    if (!initRes?.status && billing.currency === "USD") {
      initRes = await attemptInit("NGN", Math.max(100, Math.round(totalAmount * USD_TO_NGN_RATE)));
    }
    if (!initRes?.status || !initRes?.data?.authorization_url) {
      return res.status(400).json({
        status: false,
        error: initRes?.message || "Could not initialize Paystack token purchase.",
      });
    }

    res.json({
      status: true,
      authorization_url: initRes.data.authorization_url,
      reference: initRes.data.reference || reference,
      tokens: requestedTokens,
      amount: totalAmount,
      currency: billing.currency,
      symbol: pricing.symbol,
    });
  } catch (err: any) {
    res.status(500).json({ status: false, error: err.message || "Failed to initialize token purchase" });
  }
});

/**
 * Verify a completed Paystack Token Top-Up and credit the user's token_balance idempotently
 * GET /api/payments/tokens/verify/:reference
 */
paymentsRouter.get("/tokens/verify/:reference", requireAuth, async (req: Request, res: Response) => {
  try {
    if (!paystackSecret()) {
      return res.status(503).json({ status: false, error: "Paystack is not configured on the server." });
    }
    const reference = String(req.params.reference || "").trim();
    const userId = req.auth!.userId;
    if (!reference) {
      return res.status(400).json({ status: false, error: "Reference is required." });
    }

    const psRes = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${paystackSecret()}` },
    });
    const psData = await psRes.json();
    if (!psRes.ok || !psData?.status || psData?.data?.status !== "success") {
      return res.status(400).json({
        status: false,
        error: psData?.data?.gateway_response || psData?.message || "Token payment is not completed yet.",
      });
    }

    const meta = psData?.data?.metadata || {};
    if (meta.userId && String(meta.userId) !== userId) {
      return res.status(403).json({ status: false, error: "This transaction belongs to another user." });
    }

    const tokens = Math.max(1, Math.round(Number(meta.tokens || 0)));
    const amountPaid = Number(psData.data.amount || 0) / 100;
    const txCurrency = String(psData.data.currency || meta.preferredCurrency || "NGN");

    const result = await creditUserTokensIdempotent({
      userId,
      tokens,
      amount: amountPaid,
      currency: txCurrency,
      reference,
      description: `Added ${tokens.toLocaleString()} Boost Tokens (${txCurrency} ${amountPaid.toLocaleString()})`,
    });

    res.json({
      status: true,
      credited: result.credited,
      addedTokens: tokens,
      tokenBalance: result.tokenBalance,
    });
  } catch (err: any) {
    res.status(500).json({ status: false, error: err.message || "Failed to verify token purchase" });
  }
});

function checkoutCurrency(currency?: string): "NGN" | "USD" {
  const raw = String(currency || "");
  if (raw.includes("₦") || raw.toUpperCase().includes("NGN")) return "NGN";
  return "USD";
}

/**
 * Initialize a Paystack Checkout session for one catalog product.
 * The charged total is the stored unit price times quantity. The amount in the request is ignored.
 * POST /api/payments/initialize
 */
paymentsRouter.post("/initialize", requireAuth, async (req: Request, res: Response) => {
  try {
    if (!paystackSecret()) {
      return res.status(503).json({ status: false, error: "Paystack is not configured on the server." });
    }
    const userId = req.auth!.userId;
    const productId = String(req.body?.productId || "").trim();
    const quantity = Math.round(Number(req.body?.quantity ?? 1));
    if (!productId) {
      return res.status(400).json({ status: false, error: "productId is required." });
    }
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      return res.status(400).json({ status: false, error: "Quantity must be between 1 and 99." });
    }

    const db = await getDb();
    const product = db.products?.[productId];
    if (!product) {
      return res.status(404).json({ status: false, error: "Product not found." });
    }
    if (product.inStock === false) {
      return res.status(400).json({ status: false, error: "This product is out of stock." });
    }
    if (product.approvalStatus && product.approvalStatus !== "approved") {
      return res.status(400).json({ status: false, error: "This product is not available for purchase." });
    }

    const unitAmount = Number(product.price);
    if (!Number.isFinite(unitAmount) || unitAmount <= 0) {
      return res.status(400).json({ status: false, error: "This product does not have a payable price." });
    }
    const numericAmount = Math.round(unitAmount * quantity * 100) / 100;
    const chargeCurrency = checkoutCurrency(product.currency);
    const buyer = db.users?.[userId];
    const email = String(req.body?.email || buyer?.email || "").trim();
    if (!email.includes("@")) {
      return res.status(400).json({ status: false, error: "A billing email is required." });
    }

    const clientMeta = req.body?.metadata && typeof req.body.metadata === "object" ? req.body.metadata : {};
    const callbackUrl = String(req.body?.callback_url || "");
    const subunitAmount = Math.round(numericAmount * 100);

    const payload: Record<string, any> = {
      email,
      amount: subunitAmount,
      currency: chargeCurrency,
      metadata: {
        type: "product_checkout",
        customerId: userId,
        userId,
        productId: product.id,
        sellerId: product.sellerId,
        itemName: product.title,
        quantity,
        unitPrice: unitAmount,
        currency: chargeCurrency,
        orderId: String(clientMeta.orderId || "").slice(0, 80),
        buyerName: String(clientMeta.buyerName || buyer?.name || "").slice(0, 80),
        fulfillment: req.body?.fulfillment === "pickup" ? "pickup" : "delivery",
      },
    };

    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(callbackUrl) && callbackUrl.length <= 500) {
      payload.callback_url = callbackUrl;
    }

    const paystackRes = await fetch("https://api.paystack.co/transaction/initialize", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${paystackSecret()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    const data = await paystackRes.json();

    if (!paystackRes.ok || !data.status) {
      if (payload.currency === "USD") {
        // Convert USD order amount to NGN if Paystack merchant only settles NGN
        payload.currency = "NGN";
        payload.amount = Math.max(10000, Math.round(numericAmount * USD_TO_NGN_RATE * 100));
        const retryRes = await fetch("https://api.paystack.co/transaction/initialize", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${paystackSecret()}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        });
        const retryData = await retryRes.json();
        if (retryData.status) return res.json(retryData);
      }
      return res.status(400).json(data);
    }

    res.json(data);
  } catch (err: any) {
    console.error("Paystack initialize exception:", err);
    res.status(500).json({ status: false, error: err.message || "Failed to initialize payment" });
  }
});

/**
 * Verify a Paystack transaction
 * GET /api/payments/verify/:reference
 */
paymentsRouter.get("/verify/:reference", requireAuth, async (req: Request, res: Response) => {
  try {
    if (!paystackSecret()) {
      return res.status(503).json({ status: false, error: "Paystack is not configured on the server." });
    }
    const { reference } = req.params;
    if (!reference) {
      return res.status(400).json({ status: false, error: "Reference is required" });
    }

    const refStr = Array.isArray(reference) ? reference[0] : String(reference);
    const paystackRes = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(refStr)}`, {
      headers: {
        Authorization: `Bearer ${paystackSecret()}`,
      },
    });

    const data = await paystackRes.json();

    if (!paystackRes.ok || !data.status) {
      return res.status(400).json(data);
    }

    const ownerId = String(data.data?.metadata?.customerId || data.data?.metadata?.userId || "");
    if (ownerId && ownerId !== req.auth!.userId && !req.auth!.isAdmin) {
      return res.status(403).json({ status: false, error: "This transaction belongs to another user." });
    }

    if (data.data?.status === "success") {
      if (data.data?.metadata?.type === "card_link") {
        await saveVerifiedPaystackCard(data.data, req.auth!.userId).catch((e) => console.warn("Card link verify warn:", e));
      }

      try {
        const db = await getDb();
        const customerEmail = data.data.customer?.email;
        const metadata = data.data.metadata || {};
        const notifyUserId = String(ownerId || req.auth!.userId);

        const notifId = `notif_${Date.now()}`;
        const newNotif = {
          id: notifId,
          userId: notifyUserId,
          type: "system" as const,
          title: "Payment Confirmed 🎉",
          message: `Your payment of ${data.data.currency} ${(data.data.amount / 100).toFixed(2)} for "${metadata.itemName || "Marketplace Item"}" was successful! Ref: ${reference}`,
          timestamp: new Date().toISOString(),
          read: false,
        };

        if (!db.notifications[newNotif.userId]) {
          db.notifications[newNotif.userId] = [];
        }
        db.notifications[newNotif.userId].unshift(newNotif);

        const paymentAuditLog = {
          id: `audit_${Date.now()}`,
          adminName: "Paystack Gateway",
          action: "PAYMENT_SUCCESS",
          details: `Ref ${reference} | ${customerEmail} | ${data.data.currency} ${data.data.amount / 100}`,
          timestamp: new Date().toISOString(),
        };
        db.auditLogs.unshift(paymentAuditLog);

        Promise.all([
          upsertNotificationInDb(newNotif),
          upsertAuditLogInDb(paymentAuditLog),
        ]).catch((e) => console.warn("Targeted payment DB record error:", e));
      } catch (dbErr) {
        console.warn("Could not save payment to DB:", dbErr);
      }
    }

    res.json(data);
  } catch (err: any) {
    console.error("Paystack verify exception:", err);
    res.status(500).json({ status: false, error: err.message || "Failed to verify transaction" });
  }
});

/**
 * Paystack Webhook Handler
 * POST /api/payments/webhook
 */
paymentsRouter.post("/webhook", async (req: Request, res: Response) => {
  try {
    if (!paystackSecret()) {
      return res.sendStatus(503);
    }
    const hash = crypto
      .createHmac("sha512", paystackSecret())
      .update(JSON.stringify(req.body))
      .digest("hex");

    if (hash === req.headers["x-paystack-signature"]) {
      const event = req.body;
      if (event.event === "charge.success") {
        console.log(`💰 Paystack Webhook: Payment success for ref ${event.data?.reference}`);
        if (event.data?.metadata?.type === "card_link") {
          await saveVerifiedPaystackCard(event.data).catch(() => {});
        } else if (event.data?.metadata?.type === "token_topup" && event.data?.metadata?.userId) {
          const meta = event.data.metadata;
          const tokens = Math.max(1, Math.round(Number(meta.tokens || 0)));
          const amountPaid = Number(event.data.amount || 0) / 100;
          await creditUserTokensIdempotent({
            userId: String(meta.userId),
            tokens,
            amount: amountPaid,
            currency: String(event.data.currency || meta.preferredCurrency || "NGN"),
            reference: String(event.data.reference || ""),
          }).catch(() => {});
        }
      }
      res.sendStatus(200);
    } else {
      res.sendStatus(400);
    }
  } catch (err) {
    res.sendStatus(500);
  }
});
