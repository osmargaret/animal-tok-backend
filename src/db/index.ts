/**
 * Neon Postgres-backed database layer.
 * Replaces the old JSON file-based getDb / saveDb.
 *
 * All routes that call getDb() / saveDb() will transparently use Neon now.
 * We reconstruct the same DatabaseSchema shape so existing routes need no changes.
 */
import { query } from "./postgres";
import { DatabaseSchema } from "../types";
import { initialDbData } from "./initialData";
import { runMigrations } from "./migrate";

let migrated = false;

/** Run migrations once on first call, then seed initial data if tables are empty. */
async function ensureReady() {
  if (migrated) return;
  migrated = true;
  await runMigrations();
  await seedIfEmpty();
}

async function seedIfEmpty() {
  const { rows } = await query("SELECT COUNT(*) as count FROM users");
  if (Number(rows[0].count) === 0) {
    console.log("🌱 Seeding Neon database with initial data...");
    await seedAll(initialDbData);
    console.log("✅ Seed complete.");
    return;
  }

  // Seed sample Ads if ads table is empty
  const adsCountRes = await query("SELECT COUNT(*) as count FROM ads");
  if (Number(adsCountRes.rows[0].count) === 0 && initialDbData.ads) {
    console.log("📢 Seeding initial ads into Neon database...");
    for (const a of Object.values(initialDbData.ads)) {
      await query(`
        INSERT INTO ads (id, title, advertiser_name, advertiser_avatar, ad_type, media_url,
          caption, category, sponsor_badge, cta_text, cta_url, status, target_type, target_id,
          impressions, clicks, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
        ON CONFLICT (id) DO NOTHING
      `, [a.id, a.title, a.advertiserName, a.advertiserAvatar, a.adType, a.mediaUrl,
          a.caption, a.category, a.sponsorBadge, a.ctaText, a.ctaUrl, a.status,
          a.targetType, a.targetId || null, a.impressions || 0, a.clicks || 0, a.createdAt]);
    }
  }

  // Seed sample Sounds if sounds table is empty
  const soundsCountRes = await query("SELECT COUNT(*) as count FROM sounds");
  if (Number(soundsCountRes.rows[0].count) === 0 && initialDbData.sounds) {
    console.log("🎵 Seeding initial sounds into Neon database...");
    for (const s of Object.values(initialDbData.sounds)) {
      await query(`
        INSERT INTO sounds (id, title, artist, duration, category, is_promoted, sponsor_badge,
          cover_url, preview_url, usage_count, external_url, status, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        ON CONFLICT (id) DO NOTHING
      `, [s.id, s.title, s.artist, s.duration, s.category, s.isPromoted,
          s.sponsorBadge, s.coverUrl, s.previewUrl, s.usageCount,
          s.externalUrl || null, s.status, s.createdAt]);
    }
  }
}

// ─── READ ─────────────────────────────────────────────────────────────────

// Cache with 60-second TTL to avoid hitting Neon on every read while still
// reflecting writes within a minute after Render restarts or cross-instance writes.
let inMemoryDb: DatabaseSchema | null = null;
let inMemoryCachedAt: number = 0;
const CACHE_TTL_MS = 60_000; // 60 seconds

export async function getDb(): Promise<DatabaseSchema> {
  const now = Date.now();
  if (inMemoryDb && (now - inMemoryCachedAt) < CACHE_TTL_MS) {
    return inMemoryDb;
  }

  try {
    await ensureReady();

    const [
      usersRes, animalsRes, followsRes, postsRes, likesRes, commentsRes,
      productsRes, servicesRes, eventsRes, notificationsRes, messagesRes,
      reportsRes, auditLogsRes, adsRes, soundsRes
    ] = await Promise.all([
      query("SELECT * FROM users ORDER BY created_at"),
      query("SELECT * FROM animals ORDER BY created_at"),
      query("SELECT * FROM follows"),
      query("SELECT * FROM posts ORDER BY created_at DESC"),
      query("SELECT * FROM likes"),
      query("SELECT * FROM comments ORDER BY created_at"),
      query("SELECT * FROM products ORDER BY created_at DESC"),
      query("SELECT * FROM services ORDER BY created_at DESC"),
      query("SELECT * FROM events ORDER BY created_at"),
      query("SELECT * FROM notifications ORDER BY created_at DESC"),
      query("SELECT * FROM messages ORDER BY created_at"),
      query("SELECT * FROM reports ORDER BY created_at DESC"),
      query("SELECT * FROM audit_logs ORDER BY created_at DESC"),
      query("SELECT * FROM ads ORDER BY created_at DESC"),
      query("SELECT * FROM sounds ORDER BY created_at DESC"),
    ]);

  // Reconstruct the users dict
  const users: DatabaseSchema["users"] = {};
  for (const u of usersRes.rows) {
    users[u.id] = {
      id: u.id, name: u.name, username: u.username, email: u.email,
      avatar: u.avatar, bio: u.bio, role: u.role, status: u.status,
      subscriptionPlan: u.subscription_plan,
      accountType: u.account_type || (u.role === 'vet' ? 'vet' : u.role === 'business' ? 'business' : 'handler'),
      clinicName: u.clinic_name || undefined,
      specialization: u.specialization || undefined,
      animals: u.animals || [],
      pushToken: u.push_token,
      createdAt: u.created_at,
    };
  }

  // Animals dict
  const animals: DatabaseSchema["animals"] = {};
  for (const a of animalsRes.rows) {
    animals[a.id] = {
      id: a.id, name: a.name, username: a.username, avatar: a.avatar,
      coverImage: a.cover_image, breed: a.breed, age: a.age, location: a.location,
      bio: a.bio, handlerId: a.handler_id, handlerName: a.handler_name,
      followersCount: Number(a.followers_count), followingCount: Number(a.following_count),
      photos: a.photos || [], isVerified: a.is_verified,
      createdAt: a.created_at,
    };
  }

  // Follows dict
  const follows: DatabaseSchema["follows"] = {};
  for (const f of followsRes.rows) {
    follows[`${f.user_id}_${f.animal_id}`] = true;
  }

  // Posts dict
  const posts: DatabaseSchema["posts"] = {};
  for (const p of postsRes.rows) {
    posts[p.id] = {
      id: p.id, animalId: p.animal_id, animalName: p.animal_name,
      animalAvatar: p.animal_avatar, animalUsername: p.animal_username,
      videoUrl: p.video_url, imageUrl: p.image_url, caption: p.caption,
      likesCount: Number(p.likes_count), commentsCount: Number(p.comments_count),
      sharesCount: Number(p.shares_count), tags: p.tags || [],
      audioUrl: p.audio_url, audioName: p.audio_name, createdAt: p.created_at,
      filterId: p.filter_id, filterName: p.filter_name, filterColor: p.filter_color,
      filterOpacity: p.filter_opacity ? Number(p.filter_opacity) : undefined, filterCss: p.filter_css,
    };
  }

  // Likes dict
  const likes: DatabaseSchema["likes"] = {};
  for (const l of likesRes.rows) {
    likes[`${l.user_id}_${l.post_id}`] = true;
  }

  // Comments dict (grouped by post_id)
  const comments: DatabaseSchema["comments"] = {};
  for (const c of commentsRes.rows) {
    if (!comments[c.post_id]) comments[c.post_id] = [];
    comments[c.post_id].push({
      id: c.id, postId: c.post_id, user: c.user_handle,
      avatar: c.avatar, text: c.text, createdAt: c.created_at,
    });
  }

  // Products dict
  const products: DatabaseSchema["products"] = {};
  for (const p of productsRes.rows) {
    products[p.id] = {
      id: p.id, title: p.title, price: Number(p.price), currency: p.currency,
      category: p.category, image: p.image, rating: Number(p.rating),
      reviewsCount: Number(p.reviews_count), description: p.description,
      sellerId: p.seller_id, sellerName: p.seller_name, sellerAvatar: p.seller_avatar,
      inStock: p.in_stock, approvalStatus: p.approval_status, tags: p.tags || [],
    };
  }

  // Services dict
  const services: DatabaseSchema["services"] = {};
  for (const s of servicesRes.rows) {
    services[s.id] = {
      id: s.id, title: s.title, providerName: s.provider_name,
      providerAvatar: s.provider_avatar, category: s.category,
      providerId: s.provider_id || undefined,
      rating: Number(s.rating), reviewsCount: Number(s.reviews_count),
      price: s.price, image: s.image, description: s.description,
      location: s.location, contactEmail: s.contact_email,
      approvalStatus: s.approval_status,
    };
  }

  // Events dict
  const events: DatabaseSchema["events"] = {};
  for (const e of eventsRes.rows) {
    events[e.id] = {
      id: e.id, title: e.title, date: e.date, time: e.time,
      location: e.location, image: e.image,
      attendeesCount: Number(e.attendees_count), category: e.category,
      petType: e.pet_type || 'all',
      organizerId: e.organizer_id || undefined,
      description: e.description, organizerName: e.organizer_name,
    };
  }

  // Notifications dict (grouped by user_id)
  const notifications: DatabaseSchema["notifications"] = {};
  for (const n of notificationsRes.rows) {
    if (!notifications[n.user_id]) notifications[n.user_id] = [];
    notifications[n.user_id].push({
      id: n.id, userId: n.user_id, type: n.type, title: n.title,
      message: n.message, timestamp: n.timestamp, read: n.is_read,
    });
  }

  // Messages dict (grouped by thread_id)
  const messages: DatabaseSchema["messages"] = {};
  for (const m of messagesRes.rows) {
    if (!messages[m.thread_id]) messages[m.thread_id] = [];
    messages[m.thread_id].push({
      id: m.id, threadId: m.thread_id, senderId: m.sender_id,
      recipientId: m.recipient_id,
      recipientName: m.recipient_name,
      recipientAvatar: m.recipient_avatar,
      senderName: m.sender_name, senderAvatar: m.sender_avatar,
      text: m.text, timestamp: m.timestamp,
    } as any);
  }

  // Reports dict
  const reports: DatabaseSchema["reports"] = {};
  for (const r of reportsRes.rows) {
    reports[r.id] = {
      id: r.id, targetType: r.target_type, targetId: r.target_id,
      targetTitle: r.target_title, reason: r.reason,
      reporterName: r.reporter_name, status: r.status,
      createdAt: r.created_at,
    };
  }

  // Audit logs array
  const auditLogs = auditLogsRes.rows.map(l => ({
    id: l.id, adminName: l.admin_name, action: l.action,
    details: l.details, timestamp: l.timestamp,
  }));

  // Ads dict
  const ads: DatabaseSchema["ads"] = {};
  for (const a of adsRes.rows) {
    ads[a.id] = {
      id: a.id,
      ownerId: a.owner_id || undefined,
      title: a.title,
      advertiserName: a.advertiser_name,
      advertiserAvatar: a.advertiser_avatar,
      adType: a.ad_type,
      mediaUrl: a.media_url,
      caption: a.caption,
      category: a.category,
      sponsorBadge: a.sponsor_badge,
      ctaText: a.cta_text,
      ctaUrl: a.cta_url,
      ctaPrice: a.cta_price || undefined,
      status: a.status,
      targetType: a.target_type,
      targetId: a.target_id,
      billingModel: a.billing_model || "click",
      currency: a.currency || "NGN",
      countryCode: a.country_code || "NG",
      unitRate: a.unit_rate !== null && a.unit_rate !== undefined ? Number(a.unit_rate) : 50,
      budgetCap: a.budget_cap !== null && a.budget_cap !== undefined ? Number(a.budget_cap) : 5000,
      spentAmount: Number(a.spent_amount || 0),
      pendingCharge: Number(a.pending_charge || 0),
      totalBilled: Number(a.total_billed || 0),
      chargeThreshold: a.charge_threshold !== null && a.charge_threshold !== undefined ? Number(a.charge_threshold) : 2500,
      placements: Array.isArray(a.placements) && a.placements.length > 0 ? a.placements : ["feed", "explore"],
      billingStatus: a.billing_status || "ok",
      paymentMethodId: a.payment_method_id || undefined,
      impressions: Number(a.impressions || 0),
      views: Number(a.views || 0),
      clicks: Number(a.clicks || 0),
      createdAt: a.created_at,
    };
  }

  // Sounds dict
  const sounds: DatabaseSchema["sounds"] = {};
  for (const s of soundsRes.rows) {
    sounds[s.id] = {
      id: s.id, title: s.title, artist: s.artist, duration: s.duration,
      category: s.category, isPromoted: Boolean(s.is_promoted),
      sponsorBadge: s.sponsor_badge, coverUrl: s.cover_url, previewUrl: s.preview_url,
      usageCount: s.usage_count, externalUrl: s.external_url, status: s.status,
      createdAt: s.created_at,
    };
  }

  inMemoryDb = { users, animals, follows, posts, likes, comments, products, services, events, notifications, messages, reports, auditLogs, ads, sounds };
    inMemoryCachedAt = Date.now();
    return inMemoryDb;
  } catch (err) {
    console.warn("Neon Postgres fetch failed, using memory/fallback:", err);
    if (!inMemoryDb) {
      inMemoryDb = JSON.parse(JSON.stringify(initialDbData));
    }
    return inMemoryDb!;
  }
}

// ─── WRITE ────────────────────────────────────────────────────────────────
// Instead of replacing the whole DB, each route mutates specific rows.
// saveDb reconstructs diffs and upserts changed rows.

export async function saveDb(data: DatabaseSchema): Promise<void> {
  // Update in-memory cache and reset its timestamp so next read is fresh from Neon
  inMemoryDb = data;
  inMemoryCachedAt = 0; // force refresh on next getDb() call

  try {
    await ensureReady();

  // Upsert users
  for (const u of Object.values(data.users)) {
    await query(`
      INSERT INTO users (id, name, username, email, avatar, bio, role, status, subscription_plan, animals, push_token, account_type, clinic_name, specialization, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
      ON CONFLICT (id) DO UPDATE SET
        name=EXCLUDED.name, username=EXCLUDED.username, email=EXCLUDED.email,
        avatar=EXCLUDED.avatar, bio=EXCLUDED.bio, role=EXCLUDED.role,
        status=EXCLUDED.status, subscription_plan=EXCLUDED.subscription_plan,
        animals=EXCLUDED.animals, push_token=COALESCE(EXCLUDED.push_token, users.push_token),
        account_type=EXCLUDED.account_type, clinic_name=EXCLUDED.clinic_name, specialization=EXCLUDED.specialization
    `, [u.id, u.name, u.username, u.email, u.avatar || null, u.bio || '', u.role || 'user', u.status || 'active',
        u.subscriptionPlan || 'free', u.animals || [], u.pushToken || null,
        u.accountType || (u.role === 'vet' ? 'vet' : u.role === 'business' ? 'business' : 'handler'),
        u.clinicName || null, u.specialization || null, u.createdAt || new Date().toISOString()]);
  }

  // Upsert animals
  for (const a of Object.values(data.animals)) {
    await query(`
      INSERT INTO animals (id, name, username, avatar, cover_image, breed, age, location, bio,
        handler_id, handler_name, followers_count, following_count, photos, is_verified, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
      ON CONFLICT (id) DO UPDATE SET
        name=EXCLUDED.name, username=EXCLUDED.username, avatar=EXCLUDED.avatar,
        cover_image=EXCLUDED.cover_image, breed=EXCLUDED.breed, age=EXCLUDED.age,
        location=EXCLUDED.location, bio=EXCLUDED.bio, handler_id=EXCLUDED.handler_id,
        handler_name=EXCLUDED.handler_name, followers_count=EXCLUDED.followers_count,
        following_count=EXCLUDED.following_count, photos=EXCLUDED.photos,
        is_verified=EXCLUDED.is_verified
    `, [a.id, a.name, a.username, a.avatar, a.coverImage, a.breed, a.age, a.location,
        a.bio, a.handlerId, a.handlerName, a.followersCount, a.followingCount,
        a.photos, a.isVerified, a.createdAt]);
  }

  // Upsert posts
  for (const p of Object.values(data.posts)) {
    await query(`
      INSERT INTO posts (id, animal_id, animal_name, animal_avatar, animal_username,
        video_url, image_url, caption, likes_count, comments_count, shares_count, tags,
        audio_url, audio_name, filter_id, filter_name, filter_color, filter_opacity, filter_css, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
      ON CONFLICT (id) DO UPDATE SET
        animal_id=EXCLUDED.animal_id, animal_name=EXCLUDED.animal_name,
        animal_avatar=EXCLUDED.animal_avatar, animal_username=EXCLUDED.animal_username,
        caption=EXCLUDED.caption, likes_count=EXCLUDED.likes_count,
        comments_count=EXCLUDED.comments_count, shares_count=EXCLUDED.shares_count,
        tags=EXCLUDED.tags, video_url=EXCLUDED.video_url, image_url=EXCLUDED.image_url,
        audio_url=EXCLUDED.audio_url, audio_name=EXCLUDED.audio_name,
        filter_id=EXCLUDED.filter_id, filter_name=EXCLUDED.filter_name,
        filter_color=EXCLUDED.filter_color, filter_opacity=EXCLUDED.filter_opacity,
        filter_css=EXCLUDED.filter_css
    `, [p.id, p.animalId, p.animalName, p.animalAvatar, p.animalUsername,
        p.videoUrl, p.imageUrl, p.caption, p.likesCount, p.commentsCount, p.sharesCount,
        p.tags, p.audioUrl, p.audioName, p.filterId || null, p.filterName || null,
        p.filterColor || null, p.filterOpacity ?? null, p.filterCss || null, p.createdAt]);
  }

  // Upsert products
  for (const p of Object.values(data.products)) {
    await query(`
      INSERT INTO products (id, title, price, currency, category, image, rating, reviews_count,
        description, seller_id, seller_name, seller_avatar, in_stock, approval_status, tags)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
      ON CONFLICT (id) DO UPDATE SET
        title=EXCLUDED.title, price=EXCLUDED.price, category=EXCLUDED.category,
        image=EXCLUDED.image, rating=EXCLUDED.rating, reviews_count=EXCLUDED.reviews_count,
        description=EXCLUDED.description, seller_id=EXCLUDED.seller_id,
        seller_name=EXCLUDED.seller_name, seller_avatar=EXCLUDED.seller_avatar,
        in_stock=EXCLUDED.in_stock, approval_status=EXCLUDED.approval_status, tags=EXCLUDED.tags
    `, [p.id, p.title, p.price, p.currency, p.category, p.image, p.rating, p.reviewsCount,
        p.description, p.sellerId, p.sellerName, p.sellerAvatar, p.inStock,
        p.approvalStatus || 'pending', p.tags]);
  }

  // Upsert services
  for (const s of Object.values(data.services)) {
    await query(`
      INSERT INTO services (id, title, provider_name, provider_avatar, category, rating,
        reviews_count, price, image, description, location, contact_email, approval_status, provider_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
      ON CONFLICT (id) DO UPDATE SET
        title=EXCLUDED.title, provider_name=EXCLUDED.provider_name,
        provider_avatar=EXCLUDED.provider_avatar, category=EXCLUDED.category,
        rating=EXCLUDED.rating, reviews_count=EXCLUDED.reviews_count, price=EXCLUDED.price,
        image=EXCLUDED.image, description=EXCLUDED.description, location=EXCLUDED.location,
        contact_email=EXCLUDED.contact_email, approval_status=EXCLUDED.approval_status,
        provider_id=EXCLUDED.provider_id
    `, [s.id, s.title, s.providerName, s.providerAvatar, s.category, s.rating,
        s.reviewsCount, s.price, s.image, s.description, s.location,
        s.contactEmail, s.approvalStatus || 'pending', s.providerId || null]);
  }

  // Upsert events
  for (const e of Object.values(data.events)) {
    await query(`
      INSERT INTO events (id, title, date, time, location, image, attendees_count,
        category, description, organizer_name, organizer_id, pet_type)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      ON CONFLICT (id) DO UPDATE SET
        title=EXCLUDED.title, date=EXCLUDED.date, time=EXCLUDED.time,
        location=EXCLUDED.location, image=EXCLUDED.image,
        attendees_count=EXCLUDED.attendees_count, category=EXCLUDED.category,
        description=EXCLUDED.description, organizer_name=EXCLUDED.organizer_name,
        organizer_id=EXCLUDED.organizer_id, pet_type=EXCLUDED.pet_type
    `, [e.id, e.title, e.date, e.time, e.location, e.image,
        e.attendeesCount, e.category, e.description, e.organizerName,
        e.organizerId || null, e.petType || 'all']);
  }

  // Upsert notifications (flat)
  for (const userNotifs of Object.values(data.notifications || {})) {
    for (const n of userNotifs) {
      await query(`
        INSERT INTO notifications (id, user_id, type, title, message, timestamp, is_read)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (id) DO UPDATE SET is_read=EXCLUDED.is_read, message=EXCLUDED.message
      `, [n.id, n.userId, n.type, n.title, n.message, n.timestamp, n.read]);
    }
  }

  // Upsert comments (grouped by post_id)
  for (const postComments of Object.values(data.comments || {})) {
    for (const c of postComments) {
      await query(`
        INSERT INTO comments (id, post_id, user_handle, avatar, text, created_at)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (id) DO NOTHING
      `, [c.id, c.postId, c.user, c.avatar, c.text, (c as any).createdAt || new Date().toISOString()]);
    }
  }

  // Upsert messages (flat)
  for (const threadMsgs of Object.values(data.messages || {})) {
    for (const m of threadMsgs) {
      await query(`
        INSERT INTO messages (id, thread_id, sender_id, recipient_id, recipient_name, recipient_avatar, sender_name, sender_avatar, text, timestamp)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        ON CONFLICT (id) DO NOTHING
      `, [m.id, m.threadId, m.senderId, (m as any).recipientId || null, (m as any).recipientName || null, (m as any).recipientAvatar || null, m.senderName, m.senderAvatar, m.text, m.timestamp]);
    }
  }

  // Upsert reports
  for (const r of Object.values(data.reports || {})) {
    await query(`
      INSERT INTO reports (id, target_type, target_id, target_title, reason, reporter_name, status)
      VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status
    `, [r.id, r.targetType, r.targetId, r.targetTitle, r.reason, r.reporterName, r.status]);
  }

  // Upsert audit logs
  for (const l of (data.auditLogs || [])) {
    await query(`
      INSERT INTO audit_logs (id, admin_name, action, details, timestamp)
      VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (id) DO NOTHING
    `, [l.id, l.adminName, l.action, l.details, l.timestamp]);
  }

  // Upsert ads
  for (const a of Object.values(data.ads || {})) {
    await query(`
      INSERT INTO ads (
        id, owner_id, title, advertiser_name, advertiser_avatar, ad_type, media_url,
        caption, category, sponsor_badge, cta_text, cta_url, cta_price, status, target_type, target_id,
        billing_model, currency, country_code, unit_rate, budget_cap, spent_amount, pending_charge,
        total_billed, charge_threshold, placements, billing_status, payment_method_id,
        impressions, views, clicks, created_at
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32)
      ON CONFLICT (id) DO UPDATE SET
        owner_id=EXCLUDED.owner_id,
        title=EXCLUDED.title, advertiser_name=EXCLUDED.advertiser_name,
        advertiser_avatar=EXCLUDED.advertiser_avatar, ad_type=EXCLUDED.ad_type,
        media_url=EXCLUDED.media_url, caption=EXCLUDED.caption, category=EXCLUDED.category,
        sponsor_badge=EXCLUDED.sponsor_badge, cta_text=EXCLUDED.cta_text, cta_url=EXCLUDED.cta_url,
        cta_price=EXCLUDED.cta_price, status=EXCLUDED.status, target_type=EXCLUDED.target_type, target_id=EXCLUDED.target_id,
        billing_model=EXCLUDED.billing_model, currency=EXCLUDED.currency, country_code=EXCLUDED.country_code,
        unit_rate=EXCLUDED.unit_rate, budget_cap=EXCLUDED.budget_cap, spent_amount=EXCLUDED.spent_amount,
        pending_charge=EXCLUDED.pending_charge, total_billed=EXCLUDED.total_billed,
        charge_threshold=EXCLUDED.charge_threshold, placements=EXCLUDED.placements,
        billing_status=EXCLUDED.billing_status, payment_method_id=EXCLUDED.payment_method_id,
        impressions=EXCLUDED.impressions, views=EXCLUDED.views, clicks=EXCLUDED.clicks
    `, [
      a.id, a.ownerId || null, a.title, a.advertiserName, a.advertiserAvatar, a.adType, a.mediaUrl,
      a.caption, a.category, a.sponsorBadge, a.ctaText, a.ctaUrl, a.ctaPrice || null, a.status,
      a.targetType, a.targetId || null,
      a.billingModel || "click", a.currency || "NGN", a.countryCode || "NG",
      a.unitRate ?? 50, a.budgetCap ?? 5000, a.spentAmount ?? 0, a.pendingCharge ?? 0,
      a.totalBilled ?? 0, a.chargeThreshold ?? 2500,
      a.placements && a.placements.length > 0 ? a.placements : ["feed", "explore"],
      a.billingStatus || "ok", a.paymentMethodId || null,
      a.impressions || 0, a.views || 0, a.clicks || 0, a.createdAt
    ]);
  }

  // Upsert sounds
  for (const s of Object.values(data.sounds || {})) {
    await query(`
      INSERT INTO sounds (id, title, artist, duration, category, is_promoted, sponsor_badge,
        cover_url, preview_url, usage_count, external_url, status, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      ON CONFLICT (id) DO UPDATE SET
        title=EXCLUDED.title, artist=EXCLUDED.artist, duration=EXCLUDED.duration,
        category=EXCLUDED.category, is_promoted=EXCLUDED.is_promoted,
        sponsor_badge=EXCLUDED.sponsor_badge, cover_url=EXCLUDED.cover_url,
        preview_url=EXCLUDED.preview_url, usage_count=EXCLUDED.usage_count,
        external_url=EXCLUDED.external_url, status=EXCLUDED.status
    `, [s.id, s.title, s.artist, s.duration, s.category, s.isPromoted,
        s.sponsorBadge, s.coverUrl, s.previewUrl, s.usageCount,
        s.externalUrl || null, s.status, s.createdAt]);
  }

  // Sync follows table from in-memory follows dict
  // (individual follow/unfollow ops are handled directly in the animals route)
  } catch (err) {
    console.warn("Background Neon Postgres sync failed:", err);
  }
}

// ─── SEED ─────────────────────────────────────────────────────────────────

async function seedAll(data: DatabaseSchema) {
  // Insert in dependency order: users → animals → posts → products → services → events → …
  for (const u of Object.values(data.users)) {
    await query(`
      INSERT INTO users (id, name, username, email, avatar, bio, role, status, subscription_plan, animals, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (id) DO NOTHING
    `, [u.id, u.name, u.username, u.email, u.avatar, u.bio, u.role, u.status,
        u.subscriptionPlan, u.animals, u.createdAt]);
  }

  for (const a of Object.values(data.animals)) {
    await query(`
      INSERT INTO animals (id, name, username, avatar, cover_image, breed, age, location, bio,
        handler_id, handler_name, followers_count, following_count, photos, is_verified, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
      ON CONFLICT (id) DO NOTHING
    `, [a.id, a.name, a.username, a.avatar, a.coverImage, a.breed, a.age, a.location,
        a.bio, a.handlerId, a.handlerName, a.followersCount, a.followingCount,
        a.photos, a.isVerified, a.createdAt]);
  }

  for (const p of Object.values(data.posts)) {
    await query(`
      INSERT INTO posts (id, animal_id, animal_name, animal_avatar, animal_username,
        video_url, image_url, caption, likes_count, comments_count, shares_count, tags, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      ON CONFLICT (id) DO NOTHING
    `, [p.id, p.animalId, p.animalName, p.animalAvatar, p.animalUsername,
        p.videoUrl, p.imageUrl, p.caption, p.likesCount, p.commentsCount, p.sharesCount,
        p.tags, p.createdAt]);
  }

  for (const p of Object.values(data.products)) {
    await query(`
      INSERT INTO products (id, title, price, currency, category, image, rating, reviews_count,
        description, seller_id, seller_name, seller_avatar, in_stock, approval_status, tags)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
      ON CONFLICT (id) DO NOTHING
    `, [p.id, p.title, p.price, p.currency, p.category, p.image, p.rating, p.reviewsCount,
        p.description, p.sellerId, p.sellerName, p.sellerAvatar, p.inStock,
        p.approvalStatus || 'approved', p.tags]);
  }

  for (const s of Object.values(data.services)) {
    await query(`
      INSERT INTO services (id, title, provider_name, provider_avatar, category, rating,
        reviews_count, price, image, description, location, contact_email, approval_status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      ON CONFLICT (id) DO NOTHING
    `, [s.id, s.title, s.providerName, s.providerAvatar, s.category, s.rating,
        s.reviewsCount, s.price, s.image, s.description, s.location,
        s.contactEmail, s.approvalStatus || 'approved']);
  }

  for (const e of Object.values(data.events)) {
    await query(`
      INSERT INTO events (id, title, date, time, location, image, attendees_count, category, description, organizer_name)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT (id) DO NOTHING
    `, [e.id, e.title, e.date, e.time, e.location, e.image,
        e.attendeesCount, e.category, e.description, e.organizerName]);
  }

  for (const notifs of Object.values(data.notifications || {})) {
    for (const n of notifs) {
      await query(`
        INSERT INTO notifications (id, user_id, type, title, message, timestamp, is_read)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING
      `, [n.id, n.userId, n.type, n.title, n.message, n.timestamp, n.read]);
    }
  }

  for (const msgs of Object.values(data.messages || {})) {
    for (const m of msgs) {
      await query(`
        INSERT INTO messages (id, thread_id, sender_id, sender_name, sender_avatar, text, timestamp)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING
      `, [m.id, m.threadId, m.senderId, m.senderName, m.senderAvatar, m.text, m.timestamp]);
    }
  }

  for (const r of Object.values(data.reports || {})) {
    await query(`
      INSERT INTO reports (id, target_type, target_id, target_title, reason, reporter_name, status, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING
    `, [r.id, r.targetType, r.targetId, r.targetTitle, r.reason, r.reporterName, r.status, r.createdAt]);
  }

  for (const l of (data.auditLogs || [])) {
    await query(`
      INSERT INTO audit_logs (id, admin_name, action, details, timestamp)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING
    `, [l.id, l.adminName, l.action, l.details, l.timestamp]);
  }

  for (const a of Object.values(data.ads || {})) {
    await query(`
      INSERT INTO ads (id, title, advertiser_name, advertiser_avatar, ad_type, media_url,
        caption, category, sponsor_badge, cta_text, cta_url, status, target_type, target_id,
        impressions, clicks, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) ON CONFLICT (id) DO NOTHING
    `, [a.id, a.title, a.advertiserName, a.advertiserAvatar, a.adType, a.mediaUrl,
        a.caption, a.category, a.sponsorBadge, a.ctaText, a.ctaUrl, a.status,
        a.targetType, a.targetId || null, a.impressions || 0, a.clicks || 0, a.createdAt]);
  }

  for (const s of Object.values(data.sounds || {})) {
    await query(`
      INSERT INTO sounds (id, title, artist, duration, category, is_promoted, sponsor_badge,
        cover_url, preview_url, usage_count, external_url, status, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (id) DO NOTHING
    `, [s.id, s.title, s.artist, s.duration, s.category, s.isPromoted,
        s.sponsorBadge, s.coverUrl, s.previewUrl, s.usageCount,
        s.externalUrl || null, s.status, s.createdAt]);
  }
}
