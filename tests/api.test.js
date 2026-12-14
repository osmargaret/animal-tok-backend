const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const Module = require("node:module");
const path = require("node:path");

const backendRoot = path.resolve(__dirname, "..");

// Ensure tests never leak or read real .env secrets
const tempTestCwd = path.join(backendRoot, "tests");
process.chdir(tempTestCwd);
process.env.JWT_SECRET = "unit_test_jwt_secret_do_not_use_in_production_123456";
process.env.NODE_ENV = "test";
delete process.env.CLOUDINARY_CLOUD_NAME;
delete process.env.CLOUDINARY_API_KEY;
delete process.env.CLOUDINARY_API_SECRET;
delete process.env.PAYSTACK_SECRET;
delete process.env.PAYSTACK_SECRET_KEY;

const sqlLog = [];
const mockTables = {
  users: [
    {
      id: "u_1",
      name: "Alex User",
      username: "alex",
      email: "alex@example.com",
      password_hash: "$2b$12$existingvalidhashstoredindbxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      avatar: "🐾",
      bio: "",
      role: "user",
      status: "active",
      subscription_plan: "free",
      animals: ["a_1"],
      push_token: null,
      account_type: "handler",
      business_name: "Alex Grooming Co",
      clinic_name: null,
      specialization: null,
      token_balance: 0,
      created_at: new Date().toISOString(),
    },
    {
      id: "u_2",
      name: "Taylor User",
      username: "taylor",
      email: "taylor@example.com",
      password_hash: null,
      avatar: "🐈",
      bio: "",
      role: "user",
      status: "active",
      subscription_plan: "free",
      animals: [],
      push_token: null,
      account_type: "handler",
      business_name: null,
      clinic_name: null,
      specialization: null,
      created_at: new Date().toISOString(),
    },
  ],
  animals: [
    {
      id: "a_1",
      name: "Max",
      username: "@max",
      avatar: "🐕",
      cover_image: "",
      breed: "Golden",
      age: "2y",
      location: "Lagos",
      bio: "",
      handler_id: "u_1",
      handler_name: "Alex User",
      followers_count: 1,
      following_count: 0,
      photos: [],
      is_verified: true,
      created_at: new Date().toISOString(),
    },
  ],
  posts: [
    {
      id: "p_old",
      animal_id: "a_1",
      animal_name: "Max",
      animal_avatar: "🐕",
      animal_username: "@max",
      video_url: "https://example.com/v1.mp4",
      image_url: "",
      caption: "Old video post",
      likes_count: 0,
      comments_count: 0,
      shares_count: 0,
      tags: [],
      audio_url: null,
      audio_name: null,
      filter_id: null,
      filter_name: null,
      filter_color: null,
      filter_opacity: null,
      filter_css: null,
      is_suspended: false,
      suspension_reason: null,
      suspended_at: null,
      created_at: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "p_new",
      animal_id: "a_1",
      animal_name: "Max",
      animal_avatar: "🐕",
      animal_username: "@max",
      video_url: "https://example.com/v2.mp4",
      image_url: "",
      caption: "Newest video post",
      likes_count: 0,
      comments_count: 0,
      shares_count: 0,
      tags: [],
      audio_url: null,
      audio_name: null,
      filter_id: null,
      filter_name: null,
      filter_color: null,
      filter_opacity: null,
      filter_css: null,
      is_suspended: false,
      suspension_reason: null,
      suspended_at: null,
      created_at: "2026-12-01T00:00:00.000Z",
    },
  ],
  products: [
    {
      id: "prod_1",
      title: "Organic Dog Kibble",
      price: 5500,
      currency: "₦",
      category: "Food",
      image: "https://example.com/kibble.jpg",
      rating: 5,
      reviews_count: 2,
      description: "Healthy kibble",
      seller_id: "u_1",
      seller_name: "Paws Shop",
      seller_avatar: "🛍️",
      in_stock: true,
      approval_status: "approved",
      tags: ["Food"],
      created_at: new Date().toISOString(),
    },
  ],
  services: [],
  events: [],
  notifications: [],
  messages: [
    {
      id: "m_1",
      thread_id: "thread_private_u1",
      sender_id: "u_1",
      recipient_id: "u_other",
      recipient_name: "Other",
      recipient_avatar: "🐾",
      sender_name: "Alex",
      sender_avatar: "🐾",
      text: "Secret DM",
      timestamp: "Now",
      created_at: new Date().toISOString(),
    },
  ],
  reports: [],
  audit_logs: [],
  ads: [],
  sounds: [],
  thread_meta: [],
  follows: [],
  likes: [],
  comments: [],
  admin_accounts: [],
  team_members: [],
  payment_cards: [],
  ad_charges: [],
  platform_settings: [],
  token_transactions: [],
};

function handleSql(text, params = []) {
  const clean = text.replace(/\s+/g, " ").trim();
  sqlLog.push(clean);

  if (clean.startsWith("SELECT COUNT(*)")) {
    const m = clean.match(/FROM (\w+)/i);
    const tbl = m ? m[1] : "";
    return { rows: [{ count: String((mockTables[tbl] || []).length) }], rowCount: 1 };
  }
  if (clean.startsWith("SELECT * FROM admin_accounts")) {
    if (clean.includes("LOWER(email)")) {
      const em = String(params[0] || "").toLowerCase();
      return { rows: mockTables.admin_accounts.filter((r) => r.email.toLowerCase() === em) };
    }
    return { rows: mockTables.admin_accounts };
  }
  if (clean.startsWith("SELECT * FROM payment_cards")) {
    return { rows: mockTables.payment_cards.filter((c) => c.user_id === params[0]) };
  }
  if (clean.startsWith("SELECT token_balance FROM users")) {
    const u = mockTables.users.find((r) => r.id === params[0]);
    return { rows: u ? [{ token_balance: u.token_balance || 0 }] : [], rowCount: u ? 1 : 0 };
  }
  if (clean.startsWith("UPDATE users SET token_balance = COALESCE(token_balance, 0) +")) {
    const u = mockTables.users.find((r) => r.id === params[0]);
    if (!u) return { rows: [], rowCount: 0 };
    u.token_balance = Number(u.token_balance || 0) + Number(params[1] || 0);
    return { rows: [{ token_balance: u.token_balance }], rowCount: 1 };
  }
  if (clean.startsWith("UPDATE users SET token_balance = COALESCE(token_balance, 0) -")) {
    const u = mockTables.users.find((r) => r.id === params[0]);
    const cost = Number(params[1] || 0);
    if (!u || Number(u.token_balance || 0) < cost) return { rows: [], rowCount: 0 };
    u.token_balance = Number(u.token_balance || 0) - cost;
    return { rows: [{ token_balance: u.token_balance }], rowCount: 1 };
  }
  if (clean.startsWith("SELECT * FROM token_transactions")) {
    return { rows: mockTables.token_transactions.filter((t) => t.user_id === params[0]) };
  }
  if (clean.startsWith("INSERT INTO token_transactions")) {
    if (clean.includes("ON CONFLICT (reference)")) {
      const reference = params[5];
      if (mockTables.token_transactions.some((t) => t.reference === reference)) {
        return { rows: [], rowCount: 0 };
      }
      const rec = {
        id: params[0],
        user_id: params[1],
        type: "purchase",
        tokens: Number(params[2]),
        amount: Number(params[3]),
        currency: params[4] || "NGN",
        reference,
        description: params[6],
      };
      mockTables.token_transactions.push(rec);
      return { rows: [{ id: rec.id }], rowCount: 1 };
    }
    mockTables.token_transactions.push({
      id: params[0],
      user_id: params[1],
      type: "boost_spend",
      tokens: Number(params[2]),
      ad_id: params[3],
      description: params[4],
    });
    return { rows: [], rowCount: 1 };
  }
  if (clean.startsWith("SELECT id FROM users WHERE LOWER(TRIM(email))")) {
    const em = String(params[0] || "").trim().toLowerCase();
    const matches = mockTables.users.filter((u) => String(u.email || "").trim().toLowerCase() === em);
    return { rows: matches.map((u) => ({ id: u.id })), rowCount: matches.length };
  }
  if (clean.startsWith("SELECT * FROM users WHERE LOWER(TRIM(email))")) {
    const em = String(params[0] || "").trim().toLowerCase();
    const un = String(params[1] || "").trim().toLowerCase();
    const matches = mockTables.users.filter(
      (u) =>
        String(u.email || "").trim().toLowerCase() === em ||
        String(u.username || "").trim().toLowerCase().replace(/^@/, "") === un
    );
    return { rows: matches, rowCount: matches.length };
  }
  if (clean.startsWith("SELECT * FROM ")) {
    const m = clean.match(/^SELECT \* FROM (\w+)/i);
    const tbl = m ? m[1] : "";
    return { rows: mockTables[tbl] || [], rowCount: (mockTables[tbl] || []).length };
  }
  if (clean.startsWith("INSERT INTO admin_accounts")) {
    mockTables.admin_accounts.push({
      id: params[0],
      name: params[1],
      email: params[2],
      password_hash: params[3],
      role: params[4],
    });
    return { rows: [], rowCount: 1 };
  }
  if (clean.startsWith("INSERT INTO ads")) {
    const row = {
      id: params[0],
      owner_id: params[1],
      title: params[2],
      advertiser_name: params[3],
      advertiser_avatar: params[4],
      ad_type: params[5],
      media_url: params[6],
      caption: params[7],
      category: params[8],
      sponsor_badge: params[9],
      cta_text: params[10],
      cta_url: params[11],
      cta_price: params[12],
      cta_action: params[13],
      status: params[14],
      target_type: params[15],
      target_id: params[16],
      target_reach: params[17] || 0,
      location_preference: params[18] || "country",
      pet_handler_preference: params[19] || ["all"],
      tokens_spent: params[20] || 0,
      impressions: params[33] || 0,
      views: params[34] || 0,
      clicks: params[35] || 0,
      created_at: params[36] || new Date().toISOString(),
    };
    const idx = mockTables.ads.findIndex((a) => a.id === row.id);
    if (idx >= 0) mockTables.ads[idx] = { ...mockTables.ads[idx], ...row };
    else mockTables.ads.push(row);
    return { rows: [], rowCount: 1 };
  }
  if (clean.startsWith("UPDATE ads SET")) {
    const target = mockTables.ads.find((a) => a.id === params[0]);
    if (target) {
      target.impressions = params[1];
      target.views = params[2];
      target.clicks = params[3];
    }
    return { rows: [], rowCount: 1 };
  }
  if (clean.startsWith("SELECT value FROM platform_settings")) {
    const row = mockTables.platform_settings.find((r) => r.key === "ad_pricing");
    return { rows: row ? [{ value: row.value }] : [], rowCount: row ? 1 : 0 };
  }
  if (clean.startsWith("INSERT INTO platform_settings")) {
    const val = typeof params[0] === "string" ? JSON.parse(params[0]) : params[0];
    const idx = mockTables.platform_settings.findIndex((r) => r.key === "ad_pricing");
    if (idx >= 0) mockTables.platform_settings[idx].value = val;
    else mockTables.platform_settings.push({ key: "ad_pricing", value: val });
    return { rows: [], rowCount: 1 };
  }
  if (clean.startsWith("DELETE FROM ")) {
    const m = clean.match(/^DELETE FROM (\w+)/i);
    const tbl = m ? m[1] : "";
    if (mockTables[tbl]) {
      mockTables[tbl] = mockTables[tbl].filter((r) => r.id !== params[0]);
    }
    return { rows: [], rowCount: 1 };
  }
  return { rows: [], rowCount: 1 };
}

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "pg" || request.endsWith("/db/postgres") || request.endsWith("\\db\\postgres")) {
    if (request === "pg") {
      return {
        Pool: class MockPool {
          async query(text, params) {
            return handleSql(text, params);
          }
          on() {}
        },
      };
    }
    return {
      pool: { on() {} },
      query: async (text, params) => handleSql(text, params),
    };
  }
  return origLoad.apply(this, arguments);
};

describe("AnimalTok Backend Security, DB, Payments & Promote API", () => {
  let server;
  let io;
  let base;
  let dbMod;
  let authMod;
  let cloudMod;
  let userToken;
  let u2Token;
  let adminToken;
  let promotedProductAdId;

  before(async () => {
    const express = require(path.join(backendRoot, "node_modules/express"));
    const { Server } = require(path.join(backendRoot, "node_modules/socket.io"));
    dbMod = require(path.join(backendRoot, "dist/db/index.js"));
    authMod = require(path.join(backendRoot, "dist/middleware/auth.js"));
    cloudMod = require(path.join(backendRoot, "dist/lib/cloudinary.js"));
    const { authRouter } = require(path.join(backendRoot, "dist/routes/auth.js"));
    const { paymentsRouter } = require(path.join(backendRoot, "dist/routes/payments.js"));
    const { adsRouter } = require(path.join(backendRoot, "dist/routes/ads.js"));
    const { createMessagesRouter } = require(path.join(backendRoot, "dist/routes/messages.js"));
    const { createNotificationsRouter } = require(path.join(backendRoot, "dist/routes/notifications.js"));
    const { createFeedRouter } = require(path.join(backendRoot, "dist/routes/feed.js"));
    const { eventsRouter } = require(path.join(backendRoot, "dist/routes/events.js"));
    const { adminRouter } = require(path.join(backendRoot, "dist/routes/admin.js"));
    const { createAnimalsRouter } = require(path.join(backendRoot, "dist/routes/animals.js"));

    const app = express();
    app.set("trust proxy", 1);
    app.use(express.json());
    server = http.createServer(app);
    io = new Server(server);

    app.use("/api/auth", authRouter);
    app.use("/api/payments", paymentsRouter);
    app.use("/api/ads", adsRouter);
    app.use("/api/messages", createMessagesRouter(io));
    app.use("/api/notifications", createNotificationsRouter(io));
    app.use("/api/feed", createFeedRouter(io));
    app.use("/api/events", eventsRouter);
    app.use("/api/admin", adminRouter);
    app.use("/api/follow", createAnimalsRouter(io));

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${server.address().port}/api`;
    userToken = authMod.signUserToken("u_1", "user");
    u2Token = authMod.signUserToken("u_2", "user");
  });

  after(() => {
    if (io) io.close();
    if (server) server.close();
  });

  it("removes hardcoded Cloudinary credentials", () => {
    assert.equal(cloudMod.isCloudinaryConfigured, false);
  });

  it("hydrates passwordHash and businessName cleanly from DB", async () => {
    const db = await dbMod.getDb();
    assert.equal(db.users["u_1"].passwordHash, "$2b$12$existingvalidhashstoredindbxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx");
    assert.equal(db.users["u_1"].businessName, "Alex Grooming Co");
  });

  it("rejects unauthenticated requests across private and admin routes", async () => {
    for (const [method, url] of [
      ["PUT", `${base}/auth/me`],
      ["GET", `${base}/payments/cards`],
      ["POST", `${base}/payments/initialize`],
      ["GET", `${base}/payments/verify/some-ref`],
      ["GET", `${base}/ads/mine`],
      ["POST", `${base}/ads/promote`],
      ["GET", `${base}/messages/threads`],
      ["POST", `${base}/messages/send`],
      ["GET", `${base}/notifications`],
      ["GET", `${base}/admin/dashboard`],
      ["POST", `${base}/admin/ads/promote`],
    ]) {
      const r = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: method === "GET" ? undefined : "{}",
      });
      assert.equal(r.status, 401, `Expected 401 for ${method} ${url}`);
    }
  });

  it("blocks non-admin roles, empty password hashes, unconfigured Paystack, and unauthorized DM access", async () => {
    const r403 = await fetch(`${base}/admin/dashboard`, { headers: { Authorization: `Bearer ${userToken}` } });
    assert.equal(r403.status, 403);

    const rBlankPw = await fetch(`${base}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "taylor@example.com", password: "any" }),
    });
    assert.equal(rBlankPw.status, 401);

    const rPay503 = await fetch(`${base}/payments/initialize`, {
      method: "POST",
      headers: { Authorization: `Bearer ${userToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email: "alex@example.com", amount: 5000, currency: "NGN" }),
    });
    assert.equal(rPay503.status, 503);

    const db = await dbMod.getDb();
    db.follows["u_1_a_1"] = true;
    const spoofedFollow = await (await fetch(`${base}/follow/check?animalId=a_1&userId=u_1`, {
      headers: { Authorization: `Bearer ${u2Token}` },
    })).json();
    assert.equal(spoofedFollow.isFollowing, false);
    const ownFollow = await (await fetch(`${base}/follow/check?animalId=a_1&userId=u_2`, {
      headers: { Authorization: `Bearer ${userToken}` },
    })).json();
    assert.equal(ownFollow.isFollowing, true);

    process.env.PAYSTACK_SECRET = "sk_test_unit_only";
    const paystackCalls = [];
    const originalFetch = global.fetch;
    global.fetch = async (url, opts) => {
      if (String(url).includes("api.paystack.co")) {
        paystackCalls.push(JSON.parse(opts.body));
        return {
          ok: true,
          json: async () => ({
            status: true,
            data: { authorization_url: "https://paystack.test/pay", reference: "ref_test_1" },
          }),
        };
      }
      return originalFetch(url, opts);
    };
    try {
      const priced = await fetch(`${base}/payments/initialize`, {
        method: "POST",
        headers: { Authorization: `Bearer ${u2Token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "taylor@example.com",
          amount: 1,
          currency: "USD",
          productId: "prod_1",
          quantity: 2,
          metadata: { type: "token_topup", customerId: "u_1", tokens: 99999 },
        }),
      });
      assert.equal(priced.status, 200);
      assert.equal(paystackCalls.length, 1);
      assert.equal(paystackCalls[0].amount, 1100000);
      assert.equal(paystackCalls[0].currency, "NGN");
      assert.equal(paystackCalls[0].metadata.type, "product_checkout");
      assert.equal(paystackCalls[0].metadata.customerId, "u_2");
      assert.equal(paystackCalls[0].metadata.tokens, undefined);
    } finally {
      global.fetch = originalFetch;
      delete process.env.PAYSTACK_SECRET;
    }

    const rPriv = await fetch(`${base}/messages/thread_private_u1`, {
      headers: { Authorization: `Bearer ${u2Token}` },
    });
    assert.equal(rPriv.status, 403);
  });

  it("supports one-time Admin setup/login, product promotion, custom ad creation, and targeted SQL", async () => {
    const statusRes = await (await fetch(`${base}/admin/auth/status`)).json();
    assert.equal(statusRes.needsSetup, true);

    const setupRes = await fetch(`${base}/admin/auth/setup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Super Admin", email: "boss@animandler.com", password: "StrongPassword123!" }),
    });
    assert.equal(setupRes.status, 201);

    const loginRes = await fetch(`${base}/admin/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "boss@animandler.com", password: "StrongPassword123!" }),
    });
    const loginJson = await loginRes.json();
    assert.ok(loginJson.token);
    adminToken = loginJson.token;

    sqlLog.length = 0;
    const promoRes = await fetch(`${base}/admin/ads/promote`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ targetType: "product", targetId: "prod_1", placements: ["feed", "explore"] }),
    });
    assert.equal(promoRes.status, 201);
    const promoJson = await promoRes.json();
    promotedProductAdId = promoJson.ad.id;
    assert.equal(promoJson.ad.targetType, "product");
    assert.equal(promoJson.ad.ownerId, undefined);
    assert.equal(sqlLog.some((q) => q.startsWith("INSERT INTO users")), false);
    assert.equal(sqlLog.some((q) => q.startsWith("INSERT INTO ads")), true);
  });

  it("dedupes ad clicks across spoofed viewerIds and preserves page 1 focusPostId", async () => {
    const rFeed = await fetch(`${base}/feed?page=1&limit=1&focusPostId=p_old`);
    const feedJson = await rFeed.json();
    assert.equal(feedJson[0].id, "p_old");

    sqlLog.length = 0;
    const c1 = await (await fetch(`${base}/ads/${promotedProductAdId}/click`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ viewerId: "spoof_a" }),
    })).json();
    const c2 = await (await fetch(`${base}/ads/${promotedProductAdId}/click`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ viewerId: "spoof_b" }),
    })).json();
    assert.equal(c1.clicks, 1);
    assert.equal(c2.clicks, 1);
    assert.equal(sqlLog.some((q) => q.startsWith("SELECT * FROM users")), false);
  });

  it("uses targeted single-row SQL on likes, auto-created animals on post create, and NGN events", async () => {
    sqlLog.length = 0;
    const likeRes = await fetch(`${base}/feed/p_new/like`, {
      method: "POST",
      headers: { Authorization: `Bearer ${userToken}`, "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(likeRes.status, 200);
    assert.equal(sqlLog.some((q) => q.startsWith("INSERT INTO likes")), true);
    assert.equal(sqlLog.some((q) => q.startsWith("INSERT INTO users")), false);

    sqlLog.length = 0;
    const postRes = await fetch(`${base}/feed`, {
      method: "POST",
      headers: { Authorization: `Bearer ${userToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        animalId: "a_new_auto",
        animalName: "Rocky",
        caption: "Hello world",
        imageUrl: "https://example.com/rocky.jpg",
      }),
    });
    assert.equal(postRes.status, 201);
    assert.equal(sqlLog.some((q) => q.startsWith("INSERT INTO animals")), true);
    assert.equal(sqlLog.some((q) => q.startsWith("INSERT INTO posts")), true);

    const evtRes = await fetch(`${base}/events`, {
      method: "POST",
      headers: { Authorization: `Bearer ${userToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Lagos Dog Fest",
        isPaid: true,
        ticketPrice: "5000",
        currency: "₦",
      }),
    });
    assert.equal(evtRes.status, 201);
    const evtJson = await evtRes.json();
    assert.equal(evtJson.currency, "₦");
    assert.equal(evtJson.ticketPrice, "₦5,000");
  });

  it("allows Admin to update live NGN/USD ad pricing, persists to platform_settings, and drives /ads/pricing & card holds", async () => {
    const { invalidateAdPricingCache } = require(path.join(backendRoot, "dist/lib/adPricing.js"));

    const getRes = await fetch(`${base}/admin/ads/pricing`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(getRes.status, 200);
    const getJson = await getRes.json();
    assert.equal(getJson.pricing.NGN.verifyAmount, 100);
    assert.equal(getJson.pricing.USD.verifyAmount, 1);

    sqlLog.length = 0;
    const putRes = await fetch(`${base}/admin/ads/pricing`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        NGN: {
          verifyAmount: 250,
          threshold: 4000,
          minCharge: 200,
          budgets: [4000, 8000, 15000],
          models: {
            click: { rates: [40, 75, 120], defaultRate: 75 },
          },
        },
        USD: {
          verifyAmount: 2,
          models: {
            click: { rates: [0.08, 0.15, 0.3], defaultRate: 0.15 },
          },
        },
      }),
    });
    assert.equal(putRes.status, 200);
    const putJson = await putRes.json();
    assert.equal(putJson.success, true);
    assert.equal(putJson.pricing.NGN.verifyAmount, 250);
    assert.equal(putJson.pricing.NGN.models.click.defaultRate, 75);
    assert.equal(putJson.pricing.NGN.models.view.defaultRate, 10);
    assert.equal(putJson.pricing.USD.verifyAmount, 2);
    assert.equal(sqlLog.some((q) => q.startsWith("INSERT INTO platform_settings")), true);
    assert.equal(mockTables.platform_settings.length, 1);

    // Clear in-memory cache so public GET /ads/pricing must reload from platform_settings
    invalidateAdPricingCache();

    const pubNg = await (await fetch(`${base}/ads/pricing?countryCode=NG`)).json();
    assert.equal(pubNg.verifyAmount, 250);
    assert.equal(pubNg.threshold, 4000);
    assert.deepEqual(pubNg.budgets, [4000, 8000, 15000]);
    assert.equal(pubNg.models.click.defaultRate, 75);
    assert.equal(pubNg.all.USD.verifyAmount, 2);

    const dashJson = await (
      await fetch(`${base}/admin/dashboard`, { headers: { Authorization: `Bearer ${adminToken}` } })
    ).json();
    assert.equal(dashJson.adPricing.NGN.verifyAmount, 250);

    // Verify POST /payments/cards/initialize sends updated verifyAmount (250 NGN => 25000 kobo) to Paystack
    const express = require(path.join(backendRoot, "node_modules/express"));
    const prevPaystackSecret = process.env.PAYSTACK_SECRET;
    const origFetch = global.fetch;
    const paymentsPath = path.join(backendRoot, "dist/routes/payments.js");
    delete require.cache[paymentsPath];
    process.env.PAYSTACK_SECRET = "sk_test_mock_secret_12345";
    let capturedPaystackBody = null;
    global.fetch = async (url, init) => {
      if (String(url).startsWith("https://api.paystack.co/")) {
        capturedPaystackBody = JSON.parse(String(init?.body || "{}"));
        return new Response(
          JSON.stringify({
            status: true,
            data: { authorization_url: "https://checkout.paystack.com/test_ref", reference: "ref_mock_1" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return origFetch(url, init);
    };

    let payServer;
    try {
      const { paymentsRouter: freshPaymentsRouter } = require(paymentsPath);
      const payApp = express();
      payApp.use(express.json());
      payApp.use("/payments", freshPaymentsRouter);
      payServer = http.createServer(payApp);
      await new Promise((resolve) => payServer.listen(0, "127.0.0.1", resolve));
      const payPort = payServer.address().port;

      const cardInitRes = await origFetch(`http://127.0.0.1:${payPort}/payments/cards/initialize`, {
        method: "POST",
        headers: { Authorization: `Bearer ${userToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ countryCode: "NG", email: "alex@example.com" }),
      });
      assert.equal(cardInitRes.status, 200);
      const cardInitJson = await cardInitRes.json();
      assert.equal(cardInitJson.verifyAmount, 250);
      assert.equal(capturedPaystackBody.amount, 25000);
      assert.equal(capturedPaystackBody.currency, "NGN");
    } finally {
      global.fetch = origFetch;
      if (prevPaystackSecret === undefined) delete process.env.PAYSTACK_SECRET;
      else process.env.PAYSTACK_SECRET = prevPaystackSecret;
      delete require.cache[paymentsPath];
      if (payServer) await new Promise((resolve) => payServer.close(resolve));
    }
  });

  it("auto-detects country currency, credits boost tokens idempotently via Paystack, and launches reach/location/action boosts", async () => {
    // 1. GeoIP header auto-detects US vs NG currency without manual currency picker
    const ngPrice = await (await fetch(`${base}/ads/pricing`, { headers: { "cf-ipcountry": "NG" } })).json();
    assert.equal(ngPrice.currency, "NGN");
    assert.equal(ngPrice.tokenPrice, 25);

    const usPrice = await (await fetch(`${base}/ads/pricing`, { headers: { "cf-ipcountry": "US" } })).json();
    assert.equal(usPrice.currency, "USD");
    assert.equal(usPrice.tokenPrice, 0.05);

    // 2. Reject visit_link without URL (400) and reject boost when token balance is insufficient (402)
    const noUrlRes = await fetch(`${base}/ads/promote`, {
      method: "POST",
      headers: { Authorization: `Bearer ${userToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        targetType: "post",
        targetId: "p_new",
        ctaAction: "visit_link",
        targetReach: 1000,
      }),
    });
    assert.equal(noUrlRes.status, 400);

    const needTokRes = await fetch(`${base}/ads/promote`, {
      method: "POST",
      headers: { Authorization: `Bearer ${userToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        targetType: "profile",
        targetId: "a_1",
        ctaAction: "follow",
        targetReach: 1000,
        locationScope: "state",
        locationPreference: "state:Edo|Benin City,Ekpoma",
        petHandlerPreference: ["cats", "dogs"],
        placements: ["feed", "explore"],
      }),
    });
    assert.equal(needTokRes.status, 402);
    const needTokJson = await needTokRes.json();
    assert.equal(needTokJson.requiresTokens, true);
    assert.equal(needTokJson.requiredTokens, 115);

    // 3. Purchase 200 Boost Tokens via Paystack (auto NGN) & verify idempotently
    const express = require(path.join(backendRoot, "node_modules/express"));
    const prevPaystackSecret = process.env.PAYSTACK_SECRET;
    const origFetch = global.fetch;
    const paymentsPath = path.join(backendRoot, "dist/routes/payments.js");
    delete require.cache[paymentsPath];
    process.env.PAYSTACK_SECRET = "sk_test_mock_secret_tokens";
    let initPayload = null;
    global.fetch = async (url, init) => {
      if (String(url).includes("/transaction/initialize")) {
        initPayload = JSON.parse(String(init?.body || "{}"));
        return new Response(
          JSON.stringify({
            status: true,
            data: { authorization_url: "https://checkout.paystack.com/tok_1", reference: "tok_ref_abc" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (String(url).includes("/transaction/verify/tok_ref_abc")) {
        return new Response(
          JSON.stringify({
            status: true,
            data: {
              status: "success",
              amount: 500000,
              currency: "NGN",
              metadata: { type: "token_topup", userId: "u_1", tokens: 200, preferredCurrency: "NGN" },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return origFetch(url, init);
    };

    let payServer;
    try {
      const { paymentsRouter: freshPaymentsRouter } = require(paymentsPath);
      const payApp = express();
      payApp.use(express.json());
      payApp.use("/payments", freshPaymentsRouter);
      payServer = http.createServer(payApp);
      await new Promise((resolve) => payServer.listen(0, "127.0.0.1", resolve));
      const payPort = payServer.address().port;

      const topUpRes = await origFetch(`http://127.0.0.1:${payPort}/payments/tokens/initialize`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${userToken}`,
          "Content-Type": "application/json",
          "cf-ipcountry": "NG",
        },
        body: JSON.stringify({ tokens: 200, email: "alex@example.com" }),
      });
      const topUpInit = await topUpRes.json();
      assert.equal(topUpRes.status, 403);
      assert.match(String(topUpInit.error || ""), /not sold in the app/);
      assert.equal(initPayload, null);

      // Verify twice: second call must not double-credit tokens
      const v1 = await (await origFetch(`http://127.0.0.1:${payPort}/payments/tokens/verify/tok_ref_abc`, {
        headers: { Authorization: `Bearer ${userToken}` },
      })).json();
      assert.equal(v1.credited, true);
      assert.equal(v1.tokenBalance, 200);

      const v2 = await (await origFetch(`http://127.0.0.1:${payPort}/payments/tokens/verify/tok_ref_abc`, {
        headers: { Authorization: `Bearer ${userToken}` },
      })).json();
      assert.equal(v2.credited, false);
      assert.equal(v2.tokenBalance, 200);
    } finally {
      global.fetch = origFetch;
      if (prevPaystackSecret === undefined) delete process.env.PAYSTACK_SECRET;
      else process.env.PAYSTACK_SECRET = prevPaystackSecret;
      delete require.cache[paymentsPath];
      if (payServer) await new Promise((resolve) => payServer.close(resolve));
    }

    // 4. Launch Edo state/city Profile boost with Follow objective & Watch video boost
    const launchRes = await fetch(`${base}/ads/promote`, {
      method: "POST",
      headers: { Authorization: `Bearer ${userToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        targetType: "profile",
        targetId: "a_1",
        ctaAction: "follow",
        targetReach: 1000,
        locationScope: "state",
        locationPreference: "state:Edo|Benin City,Ekpoma",
        petHandlerPreference: ["cats", "dogs"],
        placements: ["feed", "explore"],
      }),
    });
    assert.equal(launchRes.status, 201);
    const launchJson = await launchRes.json();
    assert.equal(launchJson.ad.ctaAction, "follow");
    assert.equal(launchJson.ad.targetReach, 1000);
    assert.equal(launchJson.ad.locationPreference, "state:Edo|Benin City,Ekpoma");
    assert.deepEqual(launchJson.ad.petHandlerPreference, ["cats", "dogs"]);
    assert.equal(launchJson.ad.tokensSpent, 115);
    assert.equal(launchJson.tokenBalance, 85);
  });

  it("derives JPG thumbnails for video posts, resolves peer on reply messages, and toggles follow on user profiles", async () => {
    const vidPostRes = await fetch(`${base}/feed`, {
      method: "POST",
      headers: { Authorization: `Bearer ${userToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        animalId: "a_1",
        caption: "Cloudinary video frame thumb",
        videoUrl: "https://res.cloudinary.com/demo/video/upload/v123/dog_clip.mp4",
      }),
    });
    assert.equal(vidPostRes.status, 201);
    const vidPost = await vidPostRes.json();
    assert.equal(
      vidPost.imageUrl,
      "https://res.cloudinary.com/demo/video/upload/so_0,f_jpg,q_auto/v123/dog_clip.jpg"
    );

    const rawVidPostRes = await fetch(`${base}/feed`, {
      method: "POST",
      headers: { Authorization: `Bearer ${userToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        animalId: "a_1",
        caption: "Non-cloudinary local video",
        videoUrl: "https://cdn.example.com/uploads/raw_pet.mp4",
      }),
    });
    assert.equal(rawVidPostRes.status, 201);
    const rawVidPost = await rawVidPostRes.json();
    assert.equal(rawVidPost.imageUrl, "");

    const msg1Res = await fetch(`${base}/messages/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${userToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        threadId: "dm_u_1_u_2",
        recipientId: "u_2",
        text: "Hey Taylor!",
      }),
    });
    assert.equal(msg1Res.status, 201);

    const replyWithoutRecipientRes = await fetch(`${base}/messages/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${u2Token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        threadId: "dm_u_1_u_2",
        text: "Got your message in real time!",
      }),
    });
    assert.equal(replyWithoutRecipientRes.status, 201);
    const replyJson = await replyWithoutRecipientRes.json();
    assert.equal(replyJson.recipientId, "u_1");

    const userProfileRes = await fetch(`${base}/follow/u_2`);
    assert.equal(userProfileRes.status, 200);
    const userProfile = await userProfileRes.json();
    assert.equal(userProfile.id, "u_2");

    const toggleFollowRes = await fetch(`${base}/follow/follow`, {
      method: "POST",
      headers: { Authorization: `Bearer ${userToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ animalId: "u_2" }),
    });
    assert.equal(toggleFollowRes.status, 200);
    const toggleJson = await toggleFollowRes.json();
    assert.equal(toggleJson.isFollowing, true);
    assert.equal(toggleJson.followerCount, 1);
  });

  it("handles email config 503 cleanly, deduplicates usernames via SMTP signup, and resolves logins directly from DB", async () => {
    // 1. Without SMTP or Resend config, /auth/register returns clear 503 and never exposes OTP
    const noEmailRes = await fetch(`${base}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Alex Clone",
        username: "alex",
        email: "new_signup@example.com",
        password: "Password1",
      }),
    });
    assert.equal(noEmailRes.status, 503);
    const noEmailJson = await noEmailRes.json();
    assert.equal(noEmailJson.otp, undefined);
    assert.equal(noEmailJson.code, "not_configured");

    // 2. With SMTP configured, duplicate @alex username auto-deduplicates and OTP verifies -> login resolves even if cache misses row
    const nodemailer = require(path.join(backendRoot, "node_modules/nodemailer"));
    const origCreateTransport = nodemailer.createTransport;
    let sentMail = null;
    nodemailer.createTransport = () => ({
      sendMail: async (msg) => {
        sentMail = msg;
        return { messageId: "mock_smtp_1" };
      },
    });
    process.env.SMTP_HOST = "smtp.test.local";
    process.env.SMTP_USER = "noreply@test.local";
    process.env.SMTP_PASS = "mock-pass";

    try {
      const regRes = await fetch(`${base}/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Alex Clone",
          username: "alex",
          email: "smtp_user@example.com",
          password: "Password1",
        }),
      });
      assert.equal(regRes.status, 200);
      assert.ok(sentMail && sentMail.to === "smtp_user@example.com");
      const codeMatch = String(sentMail.subject || "").match(/(\d{6})/);
      assert.ok(codeMatch);

      const verifyRes = await fetch(`${base}/auth/verify-registration`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "smtp_user@example.com", otp: codeMatch[1] }),
      });
      assert.equal(verifyRes.status, 201);
      const verifyJson = await verifyRes.json();
      assert.notEqual(verifyJson.user.username, "@alex");
      assert.match(verifyJson.user.username, /^@alex_\d+$/);
      assert.ok(verifyJson.token);

      // Push row into mockTables.users and delete from inMemoryDb to simulate stale/cross-instance cache
      const bcrypt = require(path.join(backendRoot, "node_modules/bcryptjs"));
      const freshHash = await bcrypt.hash("Password1", 4);
      mockTables.users.push({
        id: "u_sql_only",
        name: "SQL Only",
        username: "@sqlonly",
        email: "sqlonly@example.com",
        password_hash: freshHash,
        avatar: "🐾",
        bio: "",
        role: "user",
        status: "active",
        subscription_plan: "free",
        animals: [],
        push_token: null,
        account_type: "handler",
        token_balance: 0,
        created_at: new Date().toISOString(),
      });

      const loginSqlRes = await fetch(`${base}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "sqlonly@example.com", password: "Password1" }),
      });
      assert.equal(loginSqlRes.status, 200);
      const loginSqlJson = await loginSqlRes.json();
      assert.equal(loginSqlJson.user.id, "u_sql_only");
      assert.ok(loginSqlJson.token);
    } finally {
      nodemailer.createTransport = origCreateTransport;
      delete process.env.SMTP_HOST;
      delete process.env.SMTP_USER;
      delete process.env.SMTP_PASS;
    }

    // 3. GMAIL_USER + spaced GMAIL_APP_PASSWORD normalizes spaces, ignores sandbox EMAIL_FROM, and reports SMTP errors cleanly
    let capturedTransportOpts = null;
    let capturedMailMsg = null;
    process.env.GMAIL_USER = "AppOwner@Gmail.com";
    process.env.GMAIL_APP_PASSWORD = "abcd efgh ijkl mnop";
    process.env.EMAIL_FROM = "Animandler <onboarding@resend.dev>";
    process.env.RESEND_API_KEY = "re_test_sandbox_only";

    try {
      nodemailer.createTransport = (opts) => {
        capturedTransportOpts = opts;
        return {
          sendMail: async (msg) => {
            capturedMailMsg = msg;
            return { messageId: "mock_gmail_1" };
          },
        };
      };

      const gmailOkRes = await fetch(`${base}/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Gmail Tester",
          username: "gmailtester",
          email: "gmail_recipient@example.com",
          password: "Password1",
        }),
      });
      assert.equal(gmailOkRes.status, 200);
      assert.equal(capturedTransportOpts.host, "smtp.gmail.com");
      assert.equal(capturedTransportOpts.port, 465);
      assert.equal(capturedTransportOpts.secure, true);
      assert.equal(capturedTransportOpts.auth.user, "AppOwner@Gmail.com");
      assert.equal(capturedTransportOpts.auth.pass, "abcdefghijklmnop");
      assert.equal(capturedMailMsg.from, "Animandler <AppOwner@Gmail.com>");

      nodemailer.createTransport = () => ({
        sendMail: async () => {
          throw new Error("Invalid login: 535-5.7.8 Username and Password not accepted");
        },
      });
      const authErrRes = await fetch(`${base}/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Bad Auth",
          username: "badauthuser",
          email: "bad_auth@example.com",
          password: "Password1",
        }),
      });
      assert.equal(authErrRes.status, 503);
      const authErrJson = await authErrRes.json();
      assert.equal(authErrJson.code, "smtp_auth_failed");
      assert.equal(authErrJson.otp, undefined);

      nodemailer.createTransport = () => ({
        sendMail: async () => {
          throw new Error("Connection timeout ETIMEDOUT");
        },
      });
      const timeoutRes = await fetch(`${base}/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Blocked Smtp",
          username: "blockedsmtp",
          email: "blocked_smtp@example.com",
          password: "Password1",
        }),
      });
      assert.equal(timeoutRes.status, 503);
      const timeoutJson = await timeoutRes.json();
      assert.equal(timeoutJson.code, "smtp_connection_blocked");
      assert.equal(timeoutJson.otp, undefined);
    } finally {
      nodemailer.createTransport = origCreateTransport;
      delete process.env.GMAIL_USER;
      delete process.env.GMAIL_APP_PASSWORD;
      delete process.env.EMAIL_FROM;
      delete process.env.RESEND_API_KEY;
    }

    // 4. GMAIL_WEBHOOK_URL (HTTPS bridge) runs before blocked SMTP and sends via JSON POST
    let webhookBody = null;
    const webhookServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        webhookBody = JSON.parse(body || "{}");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise((resolve) => webhookServer.listen(0, "127.0.0.1", resolve));
    const webhookPort = webhookServer.address().port;

    process.env.GMAIL_WEBHOOK_URL = `http://127.0.0.1:${webhookPort}/exec`;
    process.env.GMAIL_WEBHOOK_SECRET = "webhook_sec_123";
    process.env.GMAIL_USER = "owner@gmail.com";
    process.env.GMAIL_APP_PASSWORD = "xxxx xxxx xxxx xxxx";
    nodemailer.createTransport = () => ({
      sendMail: async () => {
        throw new Error("Should not call blocked SMTP when webhook is configured");
      },
    });
    try {
      const hookRes = await fetch(`${base}/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Webhook User",
          username: "webhookuser",
          email: "webhook_user@example.com",
          password: "Password1",
        }),
      });
      assert.equal(hookRes.status, 200);
      assert.equal(webhookBody.secret, "webhook_sec_123");
      assert.equal(webhookBody.to, "webhook_user@example.com");
      assert.equal(webhookBody.senderName, "Animandler");
      assert.match(webhookBody.subject, /Animandler Email Verification Code: \d{6}/);
    } finally {
      nodemailer.createTransport = origCreateTransport;
      delete process.env.GMAIL_WEBHOOK_URL;
      delete process.env.GMAIL_WEBHOOK_SECRET;
      delete process.env.GMAIL_USER;
      delete process.env.GMAIL_APP_PASSWORD;
      await new Promise((resolve) => webhookServer.close(resolve));
    }

    // 5. BREVO_API_KEY sends over HTTPS port 443 REST API
    const origFetch = global.fetch;
    let brevoReq = null;
    global.fetch = async (url, opts) => {
      if (String(url) === "https://api.brevo.com/v3/smtp/email") {
        brevoReq = { url: String(url), headers: opts?.headers, body: JSON.parse(String(opts?.body || "{}")) };
        return { ok: true, status: 201, text: async () => '{"messageId":"brevo_1"}' };
      }
      return origFetch(url, opts);
    };
    process.env.BREVO_API_KEY = "xkeysib-test-123";
    process.env.GMAIL_USER = "owner@gmail.com";
    try {
      const brevoRes = await origFetch(`${base}/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Brevo User",
          username: "brevouser",
          email: "brevo_user@example.com",
          password: "Password1",
        }),
      });
      assert.equal(brevoRes.status, 200);
      assert.equal(brevoReq.headers["api-key"], "xkeysib-test-123");
      assert.equal(brevoReq.body.sender.email, "owner@gmail.com");
      assert.equal(brevoReq.body.to[0].email, "brevo_user@example.com");
    } finally {
      global.fetch = origFetch;
      delete process.env.BREVO_API_KEY;
      delete process.env.GMAIL_USER;
    }
  });
});

