/**
 * AnimalTok — Neon Postgres Schema Migration
 * Run once to create all tables, or re-run safely (IF NOT EXISTS).
 */
import { query } from "./postgres";

export async function runMigrations() {
  console.log("🐘 Running Neon Postgres migrations...");

  // Users table
  await query(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      username TEXT UNIQUE NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT,
      avatar TEXT,
      bio TEXT,
      role TEXT NOT NULL DEFAULT 'user',
      status TEXT NOT NULL DEFAULT 'active',
      subscription_plan TEXT NOT NULL DEFAULT 'free',
      animals TEXT[] DEFAULT '{}',
      push_token TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Ensure user columns exist safely
  await query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS push_token TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS account_type TEXT DEFAULT 'handler';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS clinic_name TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS specialization TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS token_balance DOUBLE PRECISION NOT NULL DEFAULT 0;
  `);

  // Animal profiles table
  await query(`
    CREATE TABLE IF NOT EXISTS animals (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      username TEXT UNIQUE NOT NULL,
      avatar TEXT,
      cover_image TEXT,
      breed TEXT,
      age TEXT,
      location TEXT,
      bio TEXT,
      handler_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      handler_name TEXT,
      followers_count INTEGER NOT NULL DEFAULT 0,
      following_count INTEGER NOT NULL DEFAULT 0,
      photos TEXT[] DEFAULT '{}',
      is_verified BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Follows table
  await query(`
    CREATE TABLE IF NOT EXISTS follows (
      user_id TEXT NOT NULL,
      animal_id TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, animal_id)
    )
  `);

  // Posts table
  await query(`
    CREATE TABLE IF NOT EXISTS posts (
      id TEXT PRIMARY KEY,
      animal_id TEXT NOT NULL,
      animal_name TEXT,
      animal_avatar TEXT,
      animal_username TEXT,
      video_url TEXT,
      image_url TEXT,
      caption TEXT,
      likes_count INTEGER NOT NULL DEFAULT 0,
      comments_count INTEGER NOT NULL DEFAULT 0,
      shares_count INTEGER NOT NULL DEFAULT 0,
      tags TEXT[] DEFAULT '{}',
      audio_url TEXT,
      audio_name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Post likes table
  await query(`
    CREATE TABLE IF NOT EXISTS likes (
      user_id TEXT NOT NULL,
      post_id TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, post_id)
    )
  `);

  // Post comments table
  await query(`
    CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY,
      post_id TEXT NOT NULL,
      user_handle TEXT,
      avatar TEXT,
      text TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Products table
  await query(`
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      price NUMERIC NOT NULL DEFAULT 0,
      currency TEXT DEFAULT '$',
      category TEXT,
      image TEXT,
      rating NUMERIC NOT NULL DEFAULT 5.0,
      reviews_count INTEGER NOT NULL DEFAULT 0,
      description TEXT,
      seller_id TEXT,
      seller_name TEXT,
      seller_avatar TEXT,
      in_stock BOOLEAN NOT NULL DEFAULT true,
      approval_status TEXT DEFAULT 'pending',
      tags TEXT[] DEFAULT '{}',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Services table
  await query(`
    CREATE TABLE IF NOT EXISTS services (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      provider_name TEXT,
      provider_avatar TEXT,
      category TEXT,
      rating NUMERIC NOT NULL DEFAULT 5.0,
      reviews_count INTEGER NOT NULL DEFAULT 0,
      price TEXT,
      image TEXT,
      description TEXT,
      location TEXT,
      contact_email TEXT,
      approval_status TEXT DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Events table
  await query(`
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      date TEXT,
      time TEXT,
      location TEXT,
      image TEXT,
      attendees_count INTEGER NOT NULL DEFAULT 0,
      category TEXT,
      description TEXT,
      organizer_name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Notifications table
  await query(`
    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      type TEXT,
      title TEXT,
      message TEXT,
      timestamp TEXT,
      is_read BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Messages table
  await query(`
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      sender_id TEXT,
      recipient_id TEXT,
      sender_name TEXT,
      sender_avatar TEXT,
      text TEXT NOT NULL,
      timestamp TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Ensure recipient columns exist if table already existed
  await query(`
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS recipient_id TEXT;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS recipient_name TEXT;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS recipient_avatar TEXT;
  `);

  // Indexes for fast message lookups
  await query(`
    CREATE INDEX IF NOT EXISTS idx_messages_thread_id ON messages (thread_id);
    CREATE INDEX IF NOT EXISTS idx_messages_sender_id ON messages (sender_id);
    CREATE INDEX IF NOT EXISTS idx_messages_recipient_id ON messages (recipient_id);
  `);

  // Reports table
  await query(`
    CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY,
      target_type TEXT,
      target_id TEXT,
      target_title TEXT,
      reason TEXT,
      reporter_name TEXT,
      status TEXT DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Audit logs table
  await query(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      admin_name TEXT,
      action TEXT,
      details TEXT,
      timestamp TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Password resets / OTP table
  await query(`
    CREATE TABLE IF NOT EXISTS password_resets (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      otp TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      used BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Registration Email Verifications table
  await query(`
    CREATE TABLE IF NOT EXISTS registration_verifications (
      email TEXT PRIMARY KEY,
      otp TEXT NOT NULL,
      payload JSONB NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Ads & Promoted Campaigns table (Company ads, Vet/Hospital ads, User Promoted Posts/Services)
  await query(`
    CREATE TABLE IF NOT EXISTS ads (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      advertiser_name TEXT NOT NULL,
      advertiser_avatar TEXT,
      ad_type TEXT NOT NULL DEFAULT 'video',
      media_url TEXT NOT NULL,
      caption TEXT,
      category TEXT,
      sponsor_badge TEXT DEFAULT 'Sponsored',
      cta_text TEXT DEFAULT 'Learn More',
      cta_url TEXT,
      status TEXT DEFAULT 'active',
      target_type TEXT DEFAULT 'external',
      target_id TEXT,
      impressions INTEGER DEFAULT 0,
      clicks INTEGER DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Promoted Sounds & Artist Tracks table
  await query(`
    CREATE TABLE IF NOT EXISTS sounds (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      artist TEXT NOT NULL,
      duration TEXT DEFAULT '0:30',
      category TEXT DEFAULT 'Promoted',
      is_promoted BOOLEAN DEFAULT true,
      sponsor_badge TEXT DEFAULT 'Artist Spotlight',
      cover_url TEXT,
      preview_url TEXT NOT NULL,
      usage_count TEXT DEFAULT 'Active Track',
      external_url TEXT,
      status TEXT DEFAULT 'active',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Self-serve ad campaign billing, rate, and placement columns
  await query(`
    ALTER TABLE ads ADD COLUMN IF NOT EXISTS owner_id TEXT;
    ALTER TABLE ads ADD COLUMN IF NOT EXISTS billing_model TEXT DEFAULT 'click';
    ALTER TABLE ads ADD COLUMN IF NOT EXISTS currency TEXT DEFAULT 'NGN';
    ALTER TABLE ads ADD COLUMN IF NOT EXISTS country_code TEXT DEFAULT 'NG';
    ALTER TABLE ads ADD COLUMN IF NOT EXISTS unit_rate DOUBLE PRECISION DEFAULT 50;
    ALTER TABLE ads ADD COLUMN IF NOT EXISTS budget_cap DOUBLE PRECISION DEFAULT 5000;
    ALTER TABLE ads ADD COLUMN IF NOT EXISTS spent_amount DOUBLE PRECISION DEFAULT 0;
    ALTER TABLE ads ADD COLUMN IF NOT EXISTS pending_charge DOUBLE PRECISION DEFAULT 0;
    ALTER TABLE ads ADD COLUMN IF NOT EXISTS total_billed DOUBLE PRECISION DEFAULT 0;
    ALTER TABLE ads ADD COLUMN IF NOT EXISTS charge_threshold DOUBLE PRECISION DEFAULT 2500;
    ALTER TABLE ads ADD COLUMN IF NOT EXISTS views INTEGER DEFAULT 0;
    ALTER TABLE ads ADD COLUMN IF NOT EXISTS placements TEXT[] DEFAULT ARRAY['feed','explore'];
    ALTER TABLE ads ADD COLUMN IF NOT EXISTS billing_status TEXT DEFAULT 'ok';
    ALTER TABLE ads ADD COLUMN IF NOT EXISTS payment_method_id TEXT;
    ALTER TABLE ads ADD COLUMN IF NOT EXISTS cta_price TEXT;
    ALTER TABLE ads ADD COLUMN IF NOT EXISTS cta_action TEXT;
    ALTER TABLE ads ADD COLUMN IF NOT EXISTS target_reach INTEGER DEFAULT 0;
    ALTER TABLE ads ADD COLUMN IF NOT EXISTS location_preference TEXT DEFAULT 'country';
    ALTER TABLE ads ADD COLUMN IF NOT EXISTS pet_handler_preference TEXT[] DEFAULT ARRAY['all'];
    ALTER TABLE ads ADD COLUMN IF NOT EXISTS tokens_spent INTEGER DEFAULT 0;
  `);

  // Boost Token wallet transaction ledger (idempotent Paystack credits + campaign debits)
  await query(`
    CREATE TABLE IF NOT EXISTS token_transactions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      type TEXT NOT NULL,
      tokens DOUBLE PRECISION NOT NULL,
      amount DOUBLE PRECISION DEFAULT 0,
      currency TEXT DEFAULT 'NGN',
      reference TEXT UNIQUE,
      ad_id TEXT,
      description TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Saved Paystack card authorizations for auto-charge ad billing
  await query(`
    CREATE TABLE IF NOT EXISTS payment_cards (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      email TEXT NOT NULL,
      country_code TEXT NOT NULL DEFAULT 'NG',
      currency TEXT NOT NULL DEFAULT 'NGN',
      authorization_code TEXT NOT NULL,
      card_type TEXT,
      last4 TEXT,
      exp_month TEXT,
      exp_year TEXT,
      bank TEXT,
      reference TEXT,
      is_default BOOLEAN DEFAULT true,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Ad auto-charge billing ledger
  await query(`
    CREATE TABLE IF NOT EXISTS ad_charges (
      id TEXT PRIMARY KEY,
      ad_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      amount DOUBLE PRECISION NOT NULL,
      currency TEXT NOT NULL DEFAULT 'NGN',
      reference TEXT,
      status TEXT NOT NULL DEFAULT 'success',
      reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Media filter & moderation columns on posts, events, notifications, and users
  await query(`
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS filter_id TEXT;
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS filter_name TEXT;
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS filter_color TEXT;
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS filter_opacity NUMERIC;
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS filter_css TEXT;
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS is_suspended BOOLEAN DEFAULT false;
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS suspension_reason TEXT;
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS suspended_at TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS business_name TEXT;
    ALTER TABLE services ADD COLUMN IF NOT EXISTS provider_id TEXT;
    ALTER TABLE events ADD COLUMN IF NOT EXISTS organizer_id TEXT;
    ALTER TABLE events ADD COLUMN IF NOT EXISTS pet_type TEXT DEFAULT 'all';
    ALTER TABLE events ADD COLUMN IF NOT EXISTS is_paid BOOLEAN DEFAULT false;
    ALTER TABLE events ADD COLUMN IF NOT EXISTS ticket_price TEXT DEFAULT 'Free';
    ALTER TABLE events ADD COLUMN IF NOT EXISTS currency TEXT DEFAULT '$';
    ALTER TABLE events ADD COLUMN IF NOT EXISTS capacity INTEGER DEFAULT 100;
    ALTER TABLE events ADD COLUMN IF NOT EXISTS tickets_sold INTEGER DEFAULT 0;
    ALTER TABLE events ADD COLUMN IF NOT EXISTS escrow_status TEXT DEFAULT 'active';
    ALTER TABLE events ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'upcoming';
    ALTER TABLE notifications ADD COLUMN IF NOT EXISTS thread_id TEXT;
  `);

  // Thread metadata for direct messages
  await query(`
    CREATE TABLE IF NOT EXISTS thread_meta (
      thread_id TEXT PRIMARY KEY,
      recipient_id TEXT,
      recipient_name TEXT,
      recipient_avatar TEXT,
      title TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Admin accounts & team members
  await query(`
    CREATE TABLE IF NOT EXISTS admin_accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'Super Admin',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS team_members (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'Moderator',
      status TEXT NOT NULL DEFAULT 'pending',
      invited_at TEXT
    )
  `);

  // Platform-wide settings (e.g., admin-configured ad pricing)
  await query(`
    CREATE TABLE IF NOT EXISTS platform_settings (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  console.log("✅ Neon Postgres migrations complete.");
}
