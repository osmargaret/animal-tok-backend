import { Resend } from "resend";
import nodemailer from "nodemailer";

export interface EmailDeliveryResult {
  sent: boolean;
  reason?:
    | "not_configured"
    | "domain_unverified"
    | "smtp_auth_failed"
    | "smtp_connection_blocked"
    | "provider_error";
  detail?: string;
}

function getResendClient(): Resend | null {
  const key = process.env.RESEND_API_KEY?.trim() || "";
  if (!key) {
    return null;
  }
  try {
    return new Resend(key);
  } catch (err) {
    console.error("Failed to initialize Resend client:", err);
    return null;
  }
}

function hasVerifiedCustomFrom(): string {
  const from = (process.env.EMAIL_FROM || "").trim();
  if (!from || /onboarding@resend\.dev/i.test(from)) return "";
  return from;
}

function getSmtpConfig() {
  const user = (process.env.SMTP_USER || process.env.GMAIL_USER || "").trim();
  const usingGmailAppPass = !process.env.SMTP_PASS && Boolean(process.env.GMAIL_APP_PASSWORD);
  const rawPass = (process.env.SMTP_PASS || process.env.GMAIL_APP_PASSWORD || "").trim();
  if (!user || !rawPass) return null;
  const host = (
    process.env.SMTP_HOST ||
    (process.env.GMAIL_USER || user.toLowerCase().endsWith("@gmail.com") ? "smtp.gmail.com" : "")
  ).trim();
  if (!host) return null;
  const pass =
    usingGmailAppPass || host === "smtp.gmail.com" ? rawPass.replace(/\s+/g, "") : rawPass;
  const port = Number(process.env.SMTP_PORT || (host === "smtp.gmail.com" ? 465 : 587));
  const secure = process.env.SMTP_SECURE ? process.env.SMTP_SECURE === "true" : port === 465;
  const customFrom = process.env.SMTP_FROM?.trim() || hasVerifiedCustomFrom();
  const from = (customFrom || `Animandler <${user}>`).trim();
  return { host, port, secure, user, pass, from };
}

export function getEmailTransportSummary(): string {
  if ((process.env.GMAIL_WEBHOOK_URL || "").trim()) {
    return "Gmail Webhook (HTTPS port 443)";
  }
  if ((process.env.BREVO_API_KEY || "").trim()) {
    return "Brevo API (HTTPS port 443)";
  }
  const resendCustomFrom = hasVerifiedCustomFrom();
  if (getResendClient() && resendCustomFrom) {
    return `Resend (${resendCustomFrom})`;
  }
  const smtp = getSmtpConfig();
  if (smtp) {
    return `SMTP (${smtp.host}:${smtp.port}, secure=${smtp.secure}, user=${smtp.user})`;
  }
  if (getResendClient()) {
    return "Resend (sandbox onboarding@resend.dev only)";
  }
  return "None configured";
}

function classifySmtpFailure(detail: string): EmailDeliveryResult["reason"] {
  if (/535|Username and Password not accepted|Invalid login|EAUTH/i.test(detail)) {
    return "smtp_auth_failed";
  }
  if (
    /ETIMEDOUT|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|Connection timeout|Greeting never received|Unexpected socket close/i.test(
      detail
    )
  ) {
    return "smtp_connection_blocked";
  }
  return "provider_error";
}

function extractEmailAddress(value: string): string {
  const match = value.match(/<([^>]+)>/);
  return (match ? match[1] : value).trim();
}

async function sendViaGmailWebhook(params: {
  webhookUrl: string;
  toEmail: string;
  subject: string;
  html: string;
  contextLabel: string;
  timeoutMs: number;
}): Promise<EmailDeliveryResult> {
  const { webhookUrl, toEmail, subject, html, contextLabel, timeoutMs } = params;
  const secret = (process.env.GMAIL_WEBHOOK_SECRET || "").trim();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(timeoutMs, 10000));
  try {
    const response = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(secret ? { secret } : {}),
        to: toEmail,
        subject,
        html,
        senderName: "Animandler",
      }),
      redirect: "follow",
      signal: controller.signal,
    });
    const rawText = await response.text();
    let parsed: any = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = null;
    }
    if (response.ok && (parsed?.ok === true || parsed?.sent === true)) {
      return { sent: true };
    }
    const detail = parsed?.error
      ? String(parsed.error)
      : /<html/i.test(rawText)
        ? "Apps Script returned HTML instead of JSON. Ensure deployment access is set to Anyone."
        : `HTTP ${response.status}: ${rawText.slice(0, 200)}`;
    console.warn(`[${contextLabel}] Gmail Webhook delivery failed:`, detail);
    return { sent: false, reason: "provider_error", detail };
  } catch (err: any) {
    const detail = err?.name === "AbortError" ? "Gmail Webhook timeout" : err?.message || String(err);
    console.warn(`[${contextLabel}] Gmail Webhook exception:`, detail);
    return { sent: false, reason: "provider_error", detail };
  } finally {
    clearTimeout(timer);
  }
}

async function sendViaBrevo(params: {
  apiKey: string;
  toEmail: string;
  subject: string;
  html: string;
  contextLabel: string;
  timeoutMs: number;
}): Promise<EmailDeliveryResult> {
  const { apiKey, toEmail, subject, html, contextLabel, timeoutMs } = params;
  const senderRaw =
    process.env.BREVO_SENDER_EMAIL?.trim() ||
    hasVerifiedCustomFrom() ||
    process.env.GMAIL_USER?.trim() ||
    process.env.SMTP_USER?.trim() ||
    "";
  const senderEmail = extractEmailAddress(senderRaw);
  if (!senderEmail) {
    return { sent: false, reason: "not_configured", detail: "Missing BREVO_SENDER_EMAIL or GMAIL_USER" };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(timeoutMs, 8000));
  try {
    const response = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        sender: { name: "Animandler", email: senderEmail },
        to: [{ email: toEmail }],
        subject,
        htmlContent: html,
      }),
      signal: controller.signal,
    });
    if (response.ok) {
      return { sent: true };
    }
    const detail = `HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`;
    console.warn(`[${contextLabel}] Brevo API delivery failed:`, detail);
    return { sent: false, reason: "provider_error", detail };
  } catch (err: any) {
    const detail = err?.name === "AbortError" ? "Brevo API timeout" : err?.message || String(err);
    console.warn(`[${contextLabel}] Brevo API exception:`, detail);
    return { sent: false, reason: "provider_error", detail };
  } finally {
    clearTimeout(timer);
  }
}

async function sendViaResend(params: {
  resend: Resend;
  fromAddress: string;
  toEmail: string;
  subject: string;
  html: string;
  contextLabel: string;
  timeoutMs: number;
}): Promise<EmailDeliveryResult> {
  const { resend, fromAddress, toEmail, subject, html, contextLabel, timeoutMs } = params;
  try {
    const sendPromise = resend.emails.send({
      from: fromAddress,
      to: [toEmail],
      subject,
      html,
    });
    const timeoutPromise = new Promise<{ data: null; error: any }>((resolve) =>
      setTimeout(() => resolve({ data: null, error: { message: "Resend timeout" } }), timeoutMs)
    );
    const { error } = await Promise.race([sendPromise, timeoutPromise]);
    if (error) {
      const msg = String(error?.message || error);
      console.warn(`[${contextLabel}] Resend notice:`, msg);
      const isDomainIssue =
        /verify a domain/i.test(msg) || /only send testing emails to your own email/i.test(msg);
      return {
        sent: false,
        reason: isDomainIssue ? "domain_unverified" : "provider_error",
        detail: msg,
      };
    }
    return { sent: true };
  } catch (err: any) {
    const msg = err?.message || String(err);
    console.warn(`[${contextLabel}] exception:`, msg);
    return { sent: false, reason: "provider_error", detail: msg };
  }
}

async function sendTransactionalEmail(params: {
  toEmail: string;
  subject: string;
  html: string;
  contextLabel: string;
  timeoutMs?: number;
}): Promise<EmailDeliveryResult> {
  const { toEmail, subject, html, contextLabel, timeoutMs = 5000 } = params;

  // 1. HTTPS Gmail Apps Script / webhook bridge (port 443; bypasses Render Free SMTP blocks)
  const gmailWebhookUrl = (process.env.GMAIL_WEBHOOK_URL || "").trim();
  if (gmailWebhookUrl) {
    const webhookResult = await sendViaGmailWebhook({
      webhookUrl: gmailWebhookUrl,
      toEmail,
      subject,
      html,
      contextLabel,
      timeoutMs,
    });
    if (webhookResult.sent) return webhookResult;
    const hasHttpsFallback =
      Boolean((process.env.BREVO_API_KEY || "").trim()) ||
      Boolean(getResendClient() && hasVerifiedCustomFrom());
    if (!hasHttpsFallback) return webhookResult;
  }

  // 2. HTTPS Brevo transactional API (port 443)
  const brevoKey = (process.env.BREVO_API_KEY || "").trim();
  if (brevoKey) {
    const brevoResult = await sendViaBrevo({
      apiKey: brevoKey,
      toEmail,
      subject,
      html,
      contextLabel,
      timeoutMs,
    });
    if (brevoResult.sent) return brevoResult;
    if (!(getResendClient() && hasVerifiedCustomFrom())) return brevoResult;
  }

  // 3. Verified custom-domain Resend (HTTPS port 443)
  const resend = getResendClient();
  const verifiedCustomFrom = hasVerifiedCustomFrom();
  if (resend && verifiedCustomFrom) {
    return sendViaResend({
      resend,
      fromAddress: verifiedCustomFrom,
      toEmail,
      subject,
      html,
      contextLabel,
      timeoutMs,
    });
  }

  // 4. Direct SMTP (works locally and on paid Render instances where ports 465/587 are open)
  const smtp = getSmtpConfig();
  if (smtp) {
    try {
      const transporter = nodemailer.createTransport({
        host: smtp.host,
        port: smtp.port,
        secure: smtp.secure,
        auth: { user: smtp.user, pass: smtp.pass },
        connectionTimeout: timeoutMs,
        greetingTimeout: timeoutMs,
        socketTimeout: timeoutMs,
      });
      await transporter.sendMail({
        from: smtp.from,
        to: toEmail,
        subject,
        html,
      });
      return { sent: true };
    } catch (err: any) {
      const detail = err?.message || String(err);
      const reason = classifySmtpFailure(detail);
      if (reason === "smtp_connection_blocked" && smtp.host === "smtp.gmail.com") {
        console.warn(
          `[${contextLabel}] Gmail SMTP connection blocked/timed out (${smtp.host}:${smtp.port}): ${detail}. Note: Render Free web services block outbound SMTP ports 25/465/587.`
        );
      } else {
        console.warn(`[${contextLabel}] SMTP delivery failed (${reason}):`, detail);
      }
      return { sent: false, reason, detail };
    }
  }

  // 5. Sandbox Resend fallback when nothing else is configured
  if (!resend) {
    console.warn(`[${contextLabel}] Email was not sent to ${toEmail} because no mail transport is configured.`);
    return { sent: false, reason: "not_configured" };
  }

  return sendViaResend({
    resend,
    fromAddress: "Animandler <onboarding@resend.dev>",
    toEmail,
    subject,
    html,
    contextLabel,
    timeoutMs,
  });
}

export interface WelcomeEmailParams {
  toEmail: string;
  name: string;
  username: string;
  accountType?: 'handler' | 'vet' | 'business';
  petName?: string;
}

export async function sendWelcomeEmail(params: WelcomeEmailParams): Promise<boolean> {
  const { toEmail, name, username, accountType, petName } = params;
  const roleLabel = accountType === 'vet' 
    ? 'Verified Veterinarian' 
    : accountType === 'business' 
      ? 'Pet Business & Care Partner' 
      : 'Pet Handler & Parent';
  const petMention = petName ? ` & ${petName}` : '';

  const html = `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Welcome to Animandler</title>
        </head>
        <body style="margin: 0; padding: 0; background-color: #080c14; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #f0f6fc;">
          <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color: #080c14; padding: 40px 16px;">
            <tr>
              <td align="center">
                <table width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width: 580px; background-color: #0d131f; border-radius: 16px; border: 1px solid rgba(255,255,255,0.08); overflow: hidden; box-shadow: 0 10px 30px rgba(0,0,0,0.5);">
                  
                  <!-- Header -->
                  <tr>
                    <td style="padding: 36px 32px 24px 32px; background: linear-gradient(135deg, rgba(2, 122, 105, 0.25), rgba(6, 182, 212, 0.15)); border-bottom: 1px solid rgba(255,255,255,0.06); text-align: center;">
                      <div style="display: inline-block; width: 56px; height: 56px; line-height: 56px; border-radius: 50%; background: linear-gradient(135deg, #027A69, #06b6d4); font-size: 28px; box-shadow: 0 4px 16px rgba(6, 182, 212, 0.4); margin-bottom: 12px;">🐾</div>
                      <h1 style="margin: 0; font-size: 28px; font-weight: 800; color: #ffffff; letter-spacing: -0.5px;">Anim<span style="color: #06b6d4;">andler</span></h1>
                      <p style="margin: 6px 0 0 0; font-size: 13px; color: #94a3b8; text-transform: uppercase; letter-spacing: 1.5px; font-weight: 600;">Official Membership Welcome</p>
                    </td>
                  </tr>

                  <!-- Main Content -->
                  <tr>
                    <td style="padding: 32px 32px 20px 32px;">
                      <h2 style="margin: 0 0 16px 0; font-size: 22px; font-weight: 700; color: #f1f5f9;">Welcome to the family, ${name}${petMention}! 🐶🐱</h2>
                      <p style="margin: 0 0 16px 0; font-size: 15px; line-height: 1.6; color: #cbd5e1;">
                        We are thrilled to welcome you to <strong>Animandler</strong> — the global social and care platform celebrating companion animals, pet parents, and veterinary professionals.
                      </p>
                      <p style="margin: 0 0 24px 0; font-size: 15px; line-height: 1.6; color: #cbd5e1;">
                        Whether you are sharing your pet's funniest moments, searching for trusted care services, or connecting with fellow pet lovers, your journey begins right now.
                      </p>

                      <!-- Membership Card -->
                      <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background: rgba(255,255,255,0.03); border: 1px solid rgba(6, 182, 212, 0.25); border-radius: 12px; margin-bottom: 28px;">
                        <tr>
                          <td style="padding: 18px 20px;">
                            <div style="font-size: 11px; text-transform: uppercase; color: #06b6d4; font-weight: 700; letter-spacing: 1px; margin-bottom: 8px;">Your Membership Details</div>
                            <div style="font-size: 15px; font-weight: 600; color: #ffffff; margin-bottom: 4px;">Handle: <span style="color: #38bdf8;">${username}</span></div>
                            <div style="font-size: 14px; color: #94a3b8; margin-bottom: 4px;">Tier: <span style="color: #f1f5f9; font-weight: 600;">${roleLabel}</span></div>
                            <div style="font-size: 14px; color: #94a3b8;">Community Hub: <span style="color: #f1f5f9;">Animandler.com • Lagos, Nigeria &amp; Worldwide</span></div>
                          </td>
                        </tr>
                      </table>

                      <!-- Quick Start Highlights -->
                      <div style="font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 1px; color: #94a3b8; margin-bottom: 14px;">What you can do on Animandler:</div>
                      
                      <table width="100%" border="0" cellspacing="0" cellpadding="0" style="margin-bottom: 12px;">
                        <tr>
                          <td width="32" valign="top" style="font-size: 18px; line-height: 24px;">🎥</td>
                          <td style="padding-left: 10px; font-size: 14px; line-height: 20px; color: #e2e8f0;">
                            <strong>Short Video Feed:</strong> Share short pet clips, viral pet dances, and training wins with custom trending sounds.
                          </td>
                        </tr>
                      </table>

                      <table width="100%" border="0" cellspacing="0" cellpadding="0" style="margin-bottom: 12px;">
                        <tr>
                          <td width="32" valign="top" style="font-size: 18px; line-height: 24px;">🐾</td>
                          <td style="padding-left: 10px; font-size: 14px; line-height: 20px; color: #e2e8f0;">
                            <strong>Dedicated Pet Profiles:</strong> Showcase your pet's photos, breed, age, and personality with verified badges.
                          </td>
                        </tr>
                      </table>

                      <table width="100%" border="0" cellspacing="0" cellpadding="0" style="margin-bottom: 12px;">
                        <tr>
                          <td width="32" valign="top" style="font-size: 18px; line-height: 24px;">🛍️</td>
                          <td style="padding-left: 10px; font-size: 14px; line-height: 20px; color: #e2e8f0;">
                            <strong>Care &amp; Marketplace:</strong> Discover grooming, dog walking, boarding, healthy treats, and accessories.
                          </td>
                        </tr>
                      </table>

                      <table width="100%" border="0" cellspacing="0" cellpadding="0" style="margin-bottom: 24px;">
                        <tr>
                          <td width="32" valign="top" style="font-size: 18px; line-height: 24px;">🩺</td>
                          <td style="padding-left: 10px; font-size: 14px; line-height: 20px; color: #e2e8f0;">
                            <strong>Vet Hub:</strong> Connect with licensed veterinarians for guidance, clinic check-ins, and emergency advice.
                          </td>
                        </tr>
                      </table>

                      <!-- Call to Action Button -->
                      <div style="text-align: center; margin: 32px 0 24px 0;">
                        <a href="https://animandler.com" target="_blank" style="display: inline-block; background: linear-gradient(135deg, #027A69, #06b6d4); color: #ffffff; text-decoration: none; padding: 14px 32px; border-radius: 28px; font-weight: 700; font-size: 15px; box-shadow: 0 4px 18px rgba(6, 182, 212, 0.4); letter-spacing: 0.3px;">
                          Start Exploring Animandler ➔
                        </a>
                      </div>

                      <p style="margin: 24px 0 0 0; font-size: 14px; line-height: 1.6; color: #94a3b8; text-align: center;">
                        Need assistance or have feedback? Reach us anytime at <a href="mailto:support@animandler.com" style="color: #06b6d4; text-decoration: none;">support@animandler.com</a>.
                      </p>
                    </td>
                  </tr>

                  <!-- Footer -->
                  <tr>
                    <td style="padding: 24px 32px; background-color: #0a0e17; border-top: 1px solid rgba(255,255,255,0.06); text-align: center;">
                      <p style="margin: 0 0 6px 0; font-size: 12px; color: #64748b;">
                        Animandler.com • Lagos, Nigeria &amp; Global Pet Community
                      </p>
                      <p style="margin: 0; font-size: 11px; color: #475569;">
                        &copy; 2026 Animandler. All rights reserved.
                      </p>
                    </td>
                  </tr>

                </table>
              </td>
            </tr>
          </table>
        </body>
        </html>
      `;

  const res = await sendTransactionalEmail({
    toEmail,
    subject: `Welcome to Animandler, ${name}! 🐾 Your Pet Community Awaits`,
    html,
    contextLabel: "WELCOME EMAIL",
    timeoutMs: 6000,
  });
  return res.sent;
}

export async function sendRegistrationOtpEmailDetailed(
  toEmail: string,
  name: string,
  otpCode: string
): Promise<EmailDeliveryResult> {
  const html = `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Verify Your Email</title>
        </head>
        <body style="margin: 0; padding: 0; background-color: #080c14; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #f0f6fc;">
          <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color: #080c14; padding: 40px 16px;">
            <tr>
              <td align="center">
                <table width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width: 520px; background-color: #0d131f; border-radius: 16px; border: 1px solid rgba(255,255,255,0.08); overflow: hidden; box-shadow: 0 10px 30px rgba(0,0,0,0.5);">
                  <tr>
                    <td style="padding: 32px 32px 20px 32px; background: linear-gradient(135deg, rgba(2, 122, 105, 0.25), rgba(6, 182, 212, 0.15)); border-bottom: 1px solid rgba(255,255,255,0.06); text-align: center;">
                      <div style="display: inline-block; width: 52px; height: 52px; line-height: 52px; border-radius: 50%; background: linear-gradient(135deg, #027A69, #06b6d4); font-size: 26px; box-shadow: 0 4px 16px rgba(6, 182, 212, 0.4); margin-bottom: 10px;">🐾</div>
                      <h1 style="margin: 0; font-size: 26px; font-weight: 800; color: #ffffff;">Anim<span style="color: #06b6d4;">andler</span></h1>
                      <p style="margin: 4px 0 0 0; font-size: 13px; color: #94a3b8; font-weight: 600;">Email Address Verification</p>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding: 32px 32px 24px 32px;">
                      <h2 style="margin: 0 0 12px 0; font-size: 20px; font-weight: 700; color: #f1f5f9;">Hello ${name},</h2>
                      <p style="margin: 0 0 20px 0; font-size: 15px; line-height: 1.6; color: #cbd5e1;">
                        Thank you for joining <strong>Animandler</strong>! Please verify your email address to complete your registration and activate your account.
                      </p>
                      
                      <p style="margin: 0 0 8px 0; font-size: 13px; font-weight: 600; text-transform: uppercase; letter-spacing: 1px; color: #94a3b8; text-align: center;">Your 6-Digit Verification Code</p>
                      <div style="text-align: center; margin: 12px 0 24px 0;">
                        <span style="display: inline-block; font-size: 34px; font-weight: 800; letter-spacing: 10px; color: #ffffff; background: #162032; padding: 14px 28px; border-radius: 12px; border: 2px solid #06b6d4; box-shadow: 0 0 20px rgba(6, 182, 212, 0.25);">${otpCode}</span>
                      </div>

                      <p style="margin: 0 0 16px 0; font-size: 13px; line-height: 1.5; color: #94a3b8; text-align: center;">
                        This code will expire in <strong>15 minutes</strong>. Enter it in the Animandler app to finish creating your account.
                      </p>

                      <p style="margin: 20px 0 0 0; font-size: 12px; line-height: 1.5; color: #64748b; text-align: center; border-top: 1px solid rgba(255,255,255,0.06); padding-top: 16px;">
                        If you did not attempt to sign up for Animandler, you can safely ignore this email.
                      </p>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding: 16px 32px; background-color: #0a0e17; border-top: 1px solid rgba(255,255,255,0.06); text-align: center;">
                      <p style="margin: 0; font-size: 11px; color: #475569;">
                        Animandler.com • Lagos, Nigeria &amp; Worldwide Pet Community
                      </p>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
          </table>
        </body>
        </html>
      `;

  return sendTransactionalEmail({
    toEmail,
    subject: `Animandler Email Verification Code: ${otpCode} 🐾`,
    html,
    contextLabel: "REGISTRATION OTP",
    timeoutMs: 5000,
  });
}

export async function sendRegistrationOtpEmail(toEmail: string, name: string, otpCode: string): Promise<boolean> {
  const res = await sendRegistrationOtpEmailDetailed(toEmail, name, otpCode);
  return res.sent;
}

export async function sendOtpEmailDetailed(toEmail: string, otpCode: string): Promise<EmailDeliveryResult> {
  const html = `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; background: #0d1117; color: #f0f6fc; border-radius: 12px; border: 1px solid #30363d;">
          <div style="text-align: center; margin-bottom: 20px;">
            <h1 style="color: #027A69; margin: 0; font-size: 28px;">🐾 Animandler</h1>
            <p style="color: #8b949e; font-size: 14px; margin-top: 4px;">Password Reset Verification</p>
          </div>
          <p style="font-size: 15px; color: #c9d1d9;">Hello,</p>
          <p style="font-size: 15px; color: #c9d1d9;">You requested to reset your password on Animandler. Use the 6-digit verification code below to proceed:</p>
          <div style="text-align: center; margin: 28px 0;">
            <span style="display: inline-block; font-size: 32px; font-weight: bold; letter-spacing: 8px; color: #ffffff; background: #161b22; padding: 14px 28px; border-radius: 8px; border: 1px solid #027A69;">${otpCode}</span>
          </div>
          <p style="font-size: 13px; color: #8b949e; text-align: center;">This code will expire in <strong>10 minutes</strong>. If you did not request this, you can safely ignore this email.</p>
        </div>
      `;

  return sendTransactionalEmail({
    toEmail,
    subject: `Animandler Password Reset Code: ${otpCode}`,
    html,
    contextLabel: "PASSWORD RESET",
    timeoutMs: 4000,
  });
}

export async function sendOtpEmail(toEmail: string, otpCode: string): Promise<boolean> {
  const res = await sendOtpEmailDetailed(toEmail, otpCode);
  return res.sent;
}
