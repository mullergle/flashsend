require("dotenv").config();
const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");
const { Resend } = require("resend");
const supabase = require("./supabase");

const app = express();
const resend = new Resend(process.env.RESEND_API_KEY);

const CODE_EXPIRY = 10 * 60 * 1000;
const SEND_TRANSFER_OTP_EMAIL = true;
const MAX_ACCOUNTS_PER_USER = 3;

const MAX_FAILED_LOGINS = 5;
const LOGIN_LOCK_MINUTES = 15;

/* =====================================================
   VERIFICATION / REGISTRATION CONFIG
===================================================== */
const REGISTRATION_STATUS = {
  PENDING: "pending",
  VERIFIED: "verified",
  REJECTED: "rejected"
};

const ID_DOCUMENT_BUCKET = "id-documents";
const ID_DOCUMENT_MAX_BYTES = 8 * 1024 * 1024; // 8MB per document

/* =====================================================
   LOAN CONFIG
===================================================== */
const LOAN_MIN_AMOUNT = 500;
const LOAN_MAX_AMOUNT = 10000;
const LOAN_DEFAULT_APR = 0.0999;
const LOAN_REJECT_COOLDOWN_MS = 24 * 60 * 60 * 1000;   // 24 hours

/* =====================================================
   CONFIG
===================================================== */
const PORT = process.env.PORT || 5000;

if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
  console.error("WARNING: SUPABASE_SERVICE_ROLE_KEY is missing");
}

console.log("SERVICE ROLE KEY LOADED:", !!process.env.SUPABASE_SERVICE_ROLE_KEY);

/* =====================================================
   MIDDLEWARE
===================================================== */
app.use(cors({
  origin: true,
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"]
}));

// Raised to 12mb so base64-uploaded ID documents & face photos fit
app.use(express.json({ limit: "12mb" }));

/* =====================================================
   BASIC
===================================================== */
app.get("/", (req, res) => {
  res.json({ success: true, message: "CredMarkOne API is running" });
});

app.get("/api/health", (req, res) => {
  res.json({ success: true, message: "API healthy", timestamp: new Date().toISOString() });
});

app.get("/api/test-supabase", async (req, res) => {
  try {
    const { error } = await supabase.from("profiles").select("id").limit(1);
    if (error) {
      console.error("SUPABASE TEST ERROR:", error);
      return res.status(500).json({ success: false, message: "Supabase connection failed", error: error.message });
    }
    return res.json({ success: true, message: "Supabase connection successful" });
  } catch (error) {
    console.error("SUPABASE TEST EXCEPTION:", error);
    return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
  }
});

/* =====================================================
   HELPERS
===================================================== */
function generateReference(prefix = "CMO") {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

function getLockSecondsRemaining(lockedUntilIso) {
  if (!lockedUntilIso) return 0;
  const until = new Date(lockedUntilIso).getTime();
  if (isNaN(until)) return 0;
  const diff = until - Date.now();
  return diff > 0 ? Math.ceil(diff / 1000) : 0;
}

function formatLockRemainingHuman(seconds) {
  const s = Math.max(0, Number(seconds) || 0);
  if (s >= 3600) {
    const h = Math.floor(s / 3600);
    const m = Math.ceil((s % 3600) / 60);
    return `${h} hour${h === 1 ? '' : 's'}${m ? ` and ${m} min` : ''}`;
  }
  if (s >= 60) {
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m} min${r ? ` ${r} sec` : ''}`;
  }
  return `${s} second${s === 1 ? '' : 's'}`;
}


function formatMoneyServer(amount) {
  const n = Number(amount);
  const safe = Number.isFinite(n) ? n : 0;
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency", currency: "USD",
      minimumFractionDigits: 2, maximumFractionDigits: 2
    }).format(safe);
  } catch (e) { return `$${safe.toFixed(2)}`; }
}

function formatMoneyForCurrency(amount, currencyCode = "USD") {
  const n = Number(amount);
  const safe = Number.isFinite(n) ? n : 0;
  const code = String(currencyCode || "USD").trim().toUpperCase();
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency", currency: code,
      minimumFractionDigits: 2, maximumFractionDigits: 2
    }).format(safe);
  } catch (e) { return `${code} ${safe.toFixed(2)}`; }
}

async function getUserCurrency(userId) {
  try {
    const { data: profile } = await supabase.from("profiles").select("currency").eq("id", userId).maybeSingle();
    return String(profile?.currency || "USD").trim().toUpperCase();
  } catch (e) { return "USD"; }
}

function isAdminValue(value) {
  if (value === true || value === 1 || value === "1") return true;
  return String(value || "").trim().toLowerCase() === "true";
}

function isSuspendedValue(value) {
  if (value === true || value === 1 || value === "1") return true;
  return String(value || "").trim().toLowerCase() === "true";
}

function isAccepted(value) {
  if (value === true || value === 1) return true;
  const normalized = String(value ?? "").trim().toLowerCase();
  return ["true", "1", "on", "yes"].includes(normalized);
}

function generateCardDetails() {
  const cardNumber = "4" + Math.floor(100000000004795 + Math.random() * 900000000002596).toString();
  const last4 = cardNumber.slice(-4);
  const now = new Date();
  const expiryMonth = String(now.getMonth() + 1).padStart(2, "0");
  const expiryYear = String(now.getFullYear() + 3).slice(-2);
  const cvv = crypto.randomInt(100, 999).toString();
  return { card_number: cardNumber, last_four: last4, expiry_month: expiryMonth, expiry_year: expiryYear, cvv };
}

const PROFILE_PHOTO_BUCKET = "profile-photos";
const PROFILE_PHOTO_MAX_BYTES = 1.5 * 1024 * 1024;

async function getProfileAvatarUrl(avatarPath) {
  if (!avatarPath) return null;
  try {
    const { data, error } = await supabase.storage.from(PROFILE_PHOTO_BUCKET).createSignedUrl(avatarPath, 60 * 60 * 24 * 7);
    if (error || !data?.signedUrl) { console.error("AVATAR SIGNED URL ERROR:", error); return null; }
    return data.signedUrl;
  } catch (error) { console.error("AVATAR SIGNED URL EXCEPTION:", error); return null; }
}

async function ensurePhotoBucket() {
  try {
    const { data } = await supabase.storage.getBucket(PROFILE_PHOTO_BUCKET);
    if (!data) {
      const { error } = await supabase.storage.createBucket(PROFILE_PHOTO_BUCKET, { public: false });
      if (error) console.error("CREATE BUCKET ERROR:", error);
    }
  } catch (e) { console.error("ENSURE BUCKET ERROR:", e); }
}

/* ====== ID document bucket helpers ====== */
async function ensureIdDocumentBucket() {
  try {
    const { data } = await supabase.storage.getBucket(ID_DOCUMENT_BUCKET);
    if (!data) {
      const { error } = await supabase.storage.createBucket(ID_DOCUMENT_BUCKET, { public: false });
      if (error) console.error("CREATE ID BUCKET ERROR:", error);
    }
  } catch (e) { console.error("ENSURE ID BUCKET ERROR:", e); }
}

async function getIdDocumentSignedUrl(path) {
  if (!path) return null;
  try {
    const { data, error } = await supabase.storage.from(ID_DOCUMENT_BUCKET).createSignedUrl(path, 60 * 60);
    if (error || !data?.signedUrl) { console.error("ID SIGNED URL ERROR:", error); return null; }
    return data.signedUrl;
  } catch (error) { console.error("ID SIGNED URL EXCEPTION:", error); return null; }
}

async function uploadIdDocument(userId, side, dataUrl) {
  if (!dataUrl || !String(dataUrl).startsWith("data:")) return null;

  const match = String(dataUrl).match(/^data:([^;]+);base64,(.+)$/);
  if (!match) throw new Error("Invalid document data");

  const mimeType = match[1].toLowerCase();
  const buffer = Buffer.from(match[2], "base64");

  if (buffer.length > ID_DOCUMENT_MAX_BYTES) {
    throw new Error(`Document is too large (${(buffer.length / 1024 / 1024).toFixed(1)} MB). Max ${ID_DOCUMENT_MAX_BYTES / 1024 / 1024} MB.`);
  }

  const extMap = { "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp", "application/pdf": "pdf" };
  const ext = extMap[mimeType] || "bin";
  const fileName = `${userId}/${side}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.${ext}`;
  const contentType = mimeType === "image/jpg" ? "image/jpeg" : mimeType;

  const { error: uploadError } = await supabase.storage
    .from(ID_DOCUMENT_BUCKET)
    .upload(fileName, buffer, { contentType, cacheControl: "31536000", upsert: false });

  if (uploadError) {
    console.error("ID UPLOAD ERROR:", uploadError);
    throw new Error("Unable to upload document: " + uploadError.message);
  }

  return fileName;
}

async function removeUploadedDocs(paths) {
  if (!paths || !paths.length) return;
  try { await supabase.storage.from(ID_DOCUMENT_BUCKET).remove(paths); } catch (e) { console.error("REMOVE DOCS ERROR:", e); }
}

/* ====== Existing: account number generator ====== */
async function generateAccountNumber() {
  for (let attempt = 0; attempt < 50; attempt++) {
    const number = "4" + crypto.randomInt(100000000, 1000000000);
    const { data, error } = await supabase.from("accounts").select("id").eq("account_number", number).limit(1);
    if (error) { console.error("ACCOUNT NUMBER CHECK ERROR:", error); throw new Error("Unable to generate account number"); }
    if (!data || data.length === 0) return number;
  }
  throw new Error("Unable to generate unique account number");
}

async function cleanupRegistration(userId, accountId = null) {
  if (!userId) return;
  try { if (accountId) await supabase.from("account_balances").delete().eq("account_id", accountId); } catch (error) { console.error(error); }
  try { if (accountId) await supabase.from("accounts").delete().eq("id", accountId).eq("user_id", userId); } catch (error) { console.error(error); }
  try { await supabase.from("customer_addresses").delete().eq("user_id", userId); } catch (error) { console.error(error); }
  try { await supabase.from("customer_consents").delete().eq("user_id", userId); } catch (error) { console.error(error); }
  try { await supabase.from("notifications").delete().eq("user_id", userId); } catch (error) { console.error(error); }
  try { await supabase.from("profiles").delete().eq("id", userId); } catch (error) { console.error(error); }
  try { await supabase.auth.admin.deleteUser(userId); } catch (error) { console.error(error); }
}

function hashPin(pin) {
  return crypto.createHash("sha256").update(String(pin)).digest("hex");
}

/* =====================================================
   LOAN HELPERS
===================================================== */
function calculateLoanTerms(principal, months, apr = LOAN_DEFAULT_APR) {
  const p = Number(principal);
  const m = Number(months);
  const monthlyRate = apr / 12;
  if (!Number.isFinite(p) || p <= 0) throw new Error("Invalid loan amount");
  if (!Number.isFinite(m) || m <= 0) throw new Error("Invalid loan term");
  const factor = Math.pow(1 + monthlyRate, m);
  const monthlyPayment = p * monthlyRate * factor / (factor - 1);
  const totalRepay = monthlyPayment * m;
  const totalInterest = totalRepay - p;
  return {
    monthly_payment: Number(monthlyPayment.toFixed(2)),
    total_repay: Number(totalRepay.toFixed(2)),
    total_interest: Number(totalInterest.toFixed(2))
  };
}

async function getUserLoanCooldown(userId) {
  try {
    const { data: lastRejected, error } = await supabase
      .from("loans").select("rejected_at, rejection_reason")
      .eq("user_id", userId).eq("status", "rejected")
      .not("rejected_at", "is", null)
      .order("rejected_at", { ascending: false }).limit(1).maybeSingle();
    if (error || !lastRejected || !lastRejected.rejected_at) {
      return { active: false, until: null, reason: null, rejected_at: null };
    }
    const rejectedAt = new Date(lastRejected.rejected_at).getTime();
    const until = rejectedAt + LOAN_REJECT_COOLDOWN_MS;
    const isActive = Date.now() < until;
    return {
      active: isActive,
      until: isActive ? new Date(until).toISOString() : null,
      reason: isActive ? (lastRejected.rejection_reason || null) : null,
      rejected_at: lastRejected.rejected_at
    };
  } catch (e) { console.error("LOAN COOLDOWN CHECK ERROR:", e); return { active: false, until: null, reason: null, rejected_at: null }; }
}

async function getUserLoanLimitInfo(userId) {
  try {
    const { data: approved, error } = await supabase.from("loans").select("amount").eq("user_id", userId).eq("status", "approved");
    if (error) { console.error("LOAN LIMIT QUERY ERROR:", error); return { max: LOAN_MAX_AMOUNT, used: 0, remaining: LOAN_MAX_AMOUNT }; }
    const used = (approved || []).reduce((sum, l) => sum + Number(l.amount || 0), 0);
    const remaining = Math.max(0, Number((LOAN_MAX_AMOUNT - used).toFixed(2)));
    return { max: LOAN_MAX_AMOUNT, used: Number(used.toFixed(2)), remaining };
  } catch (e) { console.error("LOAN LIMIT EXCEPTION:", e); return { max: LOAN_MAX_AMOUNT, used: 0, remaining: LOAN_MAX_AMOUNT }; }
}

function shapeLoan(l) {
  return {
    id: l.id, reference: l.reference, amount: Number(l.amount), currency: l.currency,
    term_months: l.term_months, apr: Number(l.apr), monthly_payment: Number(l.monthly_payment),
    total_repay: Number(l.total_repay), total_interest: Number(l.total_interest),
    purpose: l.purpose, monthly_income: l.monthly_income != null ? Number(l.monthly_income) : null,
    employment_status: l.employment_status, account_id: l.account_id, status: l.status,
    approved_at: l.approved_at, rejected_at: l.rejected_at, rejection_reason: l.rejection_reason,
    cancelled_at: l.cancelled_at, disbursed_at: l.disbursed_at, failure_reason: l.failure_reason,
    created_at: l.created_at, updated_at: l.updated_at
  };
}

async function approveAndDisburseLoan(loan, adminUserId) {
  if (!loan || loan.status !== "pending") throw new Error("Loan is not pending");
  if (!loan.account_id) throw new Error("Loan has no disbursement account");

  const { data: account, error: accErr } = await supabase.from("accounts").select("*").eq("id", loan.account_id).eq("user_id", loan.user_id).maybeSingle();
  if (accErr || !account) throw new Error("Disbursement account not found");
  if (isSuspendedValue(account.status)) throw new Error("Disbursement account is suspended");

  const { data: balance } = await supabase.from("account_balances").select("*").eq("account_id", account.id).maybeSingle();
  const currentBalance = Number(balance?.available_balance || 0);
  const loanAmount = Number(loan.amount);
  const newBalance = Number((currentBalance + loanAmount).toFixed(2));

  if (balance) {
    const { error: balErr } = await supabase.from("account_balances").update({ available_balance: newBalance, ledger_balance: newBalance, updated_at: new Date().toISOString() }).eq("account_id", account.id);
    if (balErr) throw new Error("Unable to update balance");
  } else {
    const { error: insErr } = await supabase.from("account_balances").insert({ account_id: account.id, available_balance: newBalance, ledger_balance: newBalance });
    if (insErr) throw new Error("Unable to create balance");
  }

  await supabase.from("transactions").insert({
    user_id: loan.user_id, account_id: account.id, account_number: account.account_number,
    amount: loanAmount, type: "Loan Disbursement", direction: "in",
    description: `Loan disbursement — ${loan.reference}`, status: "completed", reference: loan.reference
  });

  const nowIso = new Date().toISOString();
  await supabase.from("loans").update({
    status: "approved", approved_at: nowIso, approved_by: adminUserId || null,
    disbursed_at: nowIso, updated_at: nowIso
  }).eq("id", loan.id);

  try {
    await supabase.from("notifications").insert({
      user_id: loan.user_id,
      title: "Loan Approved",
      message: `Your loan of ${formatMoneyForCurrency(loanAmount, loan.currency)} has been approved and deposited into your ${account.account_name || account.account_type} account. Ref: ${loan.reference}`,
      type: "loan"
    });
  } catch (e) { console.error("LOAN APPROVE NOTIFICATION ERROR:", e); }

  return { loan_id: loan.id, new_balance: newBalance };
}

/* =====================================================
   REWARDS / CASH BACK HELPERS
===================================================== */
async function addRewardsCash(userId, amount, title, subtitle = "Rewards") {
  const reward = Number(Number(amount).toFixed(2));
  if (!Number.isFinite(reward) || reward <= 0) return 0;
  try {
    const { data: profile, error } = await supabase.from("profiles").select("rewards_cash").eq("id", userId).maybeSingle();
    if (error || !profile) return 0;
    const current = Number(profile.rewards_cash || 0);
    const updated = Number((current + reward).toFixed(2));
    const { error: updateError } = await supabase.from("profiles").update({ rewards_cash: updated }).eq("id", userId);
    if (updateError) { console.error("REWARDS UPDATE ERROR:", updateError); return 0; }
    try {
      await supabase.from("rewards_activity").insert({ user_id: userId, title, subtitle, amount: reward, type: "earn" });
    } catch (e) { console.error("REWARDS ACTIVITY LOG ERROR:", e); }
    return reward;
  } catch (e) { console.error("ADD REWARDS EXCEPTION:", e); return 0; }
}

async function creditExternalTransferCashback(userId, transferAmount) {
  const amt = Number(transferAmount);
  const MIN_TRANSFER = 1000;
  const RATE = 0.05;
  if (!Number.isFinite(amt) || amt < MIN_TRANSFER) return 0;
  const cashback = Number((amt * RATE).toFixed(2));
  return await addRewardsCash(userId, cashback, `Cash back — ${formatMoneyServer(amt)} external transfer`, "External Transfer • 5%");
}

async function creditNewAccountBonus(userId) {
  const BONUS = 12.92;
  const { data: existing } = await supabase.from("rewards_activity").select("id").eq("user_id", userId).eq("title", "New Account Bonus").limit(1);
  if (existing && existing.length > 0) return 0;
  return await addRewardsCash(userId, BONUS, "New Account Bonus", "Account Opening Bonus");
}

/* =====================================================
   AUTHENTICATION
===================================================== */
async function authenticate(req, res, next) {
  try {
    const authorization = req.headers.authorization || "";
    if (!authorization.startsWith("Bearer ")) return res.status(401).json({ success: false, message: "Authentication required" });
    const token = authorization.substring(7).trim();
    if (!token) return res.status(401).json({ success: false, message: "Authentication token missing" });
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) return res.status(401).json({ success: false, message: "Invalid or expired session" });
    req.user = data.user;
    req.accessToken = token;
    next();
  } catch (error) { return res.status(401).json({ success: false, message: "Authentication failed" }); }
}

async function authenticateAdmin(req, res, next) {
  try {
    const authorization = req.headers.authorization || "";
    if (!authorization.startsWith("Bearer ")) return res.status(401).json({ success: false, message: "Authentication required" });
    const token = authorization.substring(7).trim();
    if (!token) return res.status(401).json({ success: false, message: "Authentication token missing" });
    const { data: authData, error: authError } = await supabase.auth.getUser(token);
    if (authError || !authData?.user) return res.status(401).json({ success: false, message: "Invalid or expired session" });
    const user = authData.user;
    const { data: profile, error: profileError } = await supabase.from("profiles").select("*").eq("id", user.id).maybeSingle();
    if (profileError || !profile) return res.status(403).json({ success: false, message: "Administrator profile not found" });
    if (!isAdminValue(profile.is_admin)) return res.status(403).json({ success: false, message: "Administrator access required" });
    if (isSuspendedValue(profile.is_suspended)) return res.status(403).json({ success: false, message: "Administrator account is suspended" });
    req.user = user; req.profile = profile; req.accessToken = token;
    next();
  } catch (error) { return res.status(500).json({ success: false, message: "Admin authentication failed" }); }
}

/* =====================================================
   UNIFIED OTP SYSTEM
===================================================== */
async function sendOtpEmail(toEmail, code, subject, bodyHtml) {
  if (!SEND_TRANSFER_OTP_EMAIL) return;
  try {
    await resend.emails.send({
      from: "CredMarkOne <onboarding@resend.dev>",
      to: toEmail, subject,
      html: bodyHtml || `
        <div style="font-family:Arial,sans-serif;line-height:1.6;">
          <h2>CredMarkOne</h2>
          <p>Your verification code is:</p>
          <div style="font-size:32px;font-weight:bold;letter-spacing:8px;margin:20px 0;">${code}</div>
          <p>This code expires in 10 minutes.</p>
        </div>`
    });
  } catch (err) { console.error("OTP EMAIL ERROR:", err); }
}

async function sendRegistrationStatusEmail(toEmail, approved, reason = null, firstName = "") {
  if (!SEND_TRANSFER_OTP_EMAIL) return;
  try {
    const name = firstName || "there";
    if (approved) {
      await resend.emails.send({
        from: "CredMarkOne <onboarding@resend.dev>",
        to: toEmail,
        subject: "CredMarkOne — Your account has been verified",
        html: `<div style="font-family:Arial,sans-serif;line-height:1.6;">
          <h2 style="color:#0d2b45;">Welcome to CredMarkOne, ${name}!</h2>
          <p>Your identity has been verified and your account is now active.</p>
          <p>You can log in to your dashboard right away and start banking with us.</p>
          <p style="margin-top:24px;">
            <a href="https://credmarkone.com/login" style="display:inline-block;background:#c8102e;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:600;">Log in to your account</a>
          </p>
          <p style="color:#666;font-size:12px;margin-top:30px;">If you did not create this account, please contact support immediately.</p>
        </div>`
      });
    } else {
      await resend.emails.send({
        from: "CredMarkOne <onboarding@resend.dev>",
        to: toEmail,
        subject: "CredMarkOne — Action needed on your registration",
        html: `<div style="font-family:Arial,sans-serif;line-height:1.6;">
          <h2 style="color:#0d2b45;">Hi ${name},</h2>
          <p>We were unable to verify your identity documents at this time.</p>
          ${reason ? `<p><strong>Reason:</strong> ${String(reason).replace(/[<>&]/g, c => ({'<':'&lt;','>':'&gt;','&':'&amp;'}[c]))}</p>` : ""}
          <p>Please contact <a href="mailto:support@credmarkone.com">support@credmarkone.com</a> to resolve this so you can complete your registration.</p>
        </div>`
      });
    }
  } catch (err) { console.error("REG STATUS EMAIL ERROR:", err); }
}

app.post("/api/otp/send", authenticate, async (req, res) => {
  try {
    const { action_type, payload, description } = req.body || {};
    const validTypes = ["bill_pay", "zelle", "internal_transfer", "check_deposit"];
    if (!validTypes.includes(action_type)) return res.status(400).json({ success: false, message: "Invalid action type" });
    if (!payload || typeof payload !== "object") return res.status(400).json({ success: false, message: "Missing action payload" });

    const code = crypto.randomInt(100000, 1000000).toString();
    const codeHash = crypto.createHash("sha256").update(code).digest("hex");
    const expiresAt = new Date(Date.now() + CODE_EXPIRY).toISOString();

    const { data: pending, error: insertErr } = await supabase.from("pending_actions").insert({
      user_id: req.user.id, action_type, payload, description: description || "",
      code_hash: codeHash, expires_at: expiresAt, attempts: 0, status: "pending"
    }).select().single();

    if (insertErr || !pending) { console.error("PENDING ACTION INSERT ERROR:", insertErr); return res.status(500).json({ success: false, message: "Unable to create verification" }); }

    const labelMap = { bill_pay: "bill payment", zelle: "Zelle transfer", internal_transfer: "internal transfer", check_deposit: "check deposit" };
    await sendOtpEmail(req.user.email, code, `CredMarkOne — Verify your ${labelMap[action_type]}`,
      `<div style="font-family:Arial,sans-serif;line-height:1.6;">
        <h2>CredMarkOne</h2>
        <p>You're about to authorize a ${labelMap[action_type]}. Enter this 6-digit code:</p>
        <div style="font-size:32px;font-weight:bold;letter-spacing:8px;margin:20px 0;">${code}</div>
        <p>This code expires in 10 minutes. If you did not request this, contact support immediately.</p>
      </div>`
    );

    return res.status(201).json({ success: true, message: "OTP sent", action_id: pending.id, expires_at: expiresAt, action_type });
  } catch (error) { console.error("OTP SEND ERROR:", error); return res.status(500).json({ success: false, message: "Unable to send verification code" }); }
});

app.post("/api/otp/verify", authenticate, async (req, res) => {
  try {
    const { action_id, code } = req.body || {};
    if (!action_id || !code) return res.status(400).json({ success: false, message: "Action ID and code are required" });
    const cleanCode = String(code).trim();
    if (!/^\d{6}$/.test(cleanCode)) return res.status(400).json({ success: false, message: "Code must be 6 digits" });

    const { data: pending, error: fetchErr } = await supabase.from("pending_actions").select("*").eq("id", action_id).eq("user_id", req.user.id).maybeSingle();
    if (fetchErr || !pending) return res.status(404).json({ success: false, message: "Verification not found" });
    if (pending.status === "completed") return res.status(400).json({ success: false, message: "This action has already been completed" });
    if (pending.status === "failed") return res.status(400).json({ success: false, message: "This action has already failed" });
    if (Number(pending.attempts) >= 5) return res.status(429).json({ success: false, message: "Too many attempts. Please request a new code." });
    if (Date.now() > new Date(pending.expires_at).getTime()) return res.status(400).json({ success: false, message: "Verification code has expired" });

    const submittedHash = crypto.createHash("sha256").update(cleanCode).digest("hex");
    if (submittedHash !== pending.code_hash) {
      await supabase.from("pending_actions").update({ attempts: Number(pending.attempts) + 1 }).eq("id", pending.id);
      return res.status(400).json({ success: false, message: "Incorrect verification code" });
    }

    let result = { success: true };
    try {
      if (pending.action_type === "bill_pay") result = await executeBillPay(pending.user_id, pending.payload);
      else if (pending.action_type === "zelle") result = await executeZelle(pending.user_id, pending.payload);
      else if (pending.action_type === "internal_transfer") result = await executeInternalTransfer(pending.user_id, pending.payload);
      else if (pending.action_type === "check_deposit") result = await executeCheckDeposit(pending.user_id, pending.payload);
      else throw new Error("Unknown action type");
    } catch (execErr) {
      await supabase.from("pending_actions").update({ status: "failed" }).eq("id", pending.id);
      return res.status(400).json({ success: false, message: execErr.message || "Unable to complete action" });
    }

    await supabase.from("pending_actions").update({ status: "completed", completed_at: new Date().toISOString() }).eq("id", pending.id);
    return res.json({ success: true, message: "Verified and completed", action_type: pending.action_type, ...result });
  } catch (error) { console.error("OTP VERIFY ERROR:", error); return res.status(500).json({ success: false, message: "Unable to verify" }); }
});

/* =====================================================
   INTERNAL ACTION EXECUTORS
===================================================== */
async function executeBillPay(userId, payload) {
  const { account_id, biller, amount } = payload;
  const billAmount = Number(amount);
  if (!account_id || !biller) throw new Error("Account and biller required");
  if (!Number.isFinite(billAmount) || billAmount <= 0) throw new Error("Invalid bill amount");

  const { data: account } = await supabase.from("accounts").select("*").eq("id", account_id).eq("user_id", userId).maybeSingle();
  if (!account) throw new Error("Account not found");
  if (isSuspendedValue(account.status)) throw new Error("Account suspended");

  const { data: balance } = await supabase.from("account_balances").select("*").eq("account_id", account.id).maybeSingle();
  const currentBalance = Number(balance?.available_balance || 0);
  if (currentBalance < billAmount) throw new Error("Insufficient funds");

  const newBalance = currentBalance - billAmount;
  const reference = generateReference("BILL");

  await supabase.from("account_balances").update({ available_balance: newBalance, ledger_balance: newBalance }).eq("account_id", account.id);
  await supabase.from("transactions").insert({
    user_id: userId, account_id: account.id, account_number: account.account_number,
    amount: billAmount, type: "Bill Payment", direction: "out",
    description: `Bill payment to ${biller}`, status: "completed", reference, recipient_name: biller
  });

  try {
    await supabase.from("notifications").insert({
      user_id: userId, title: "Bill Paid",
      message: `${formatMoneyServer(billAmount)} paid to ${biller}. Ref: ${reference}`, type: "transaction"
    });
  } catch (e) { console.error(e); }

  return {
    reference, new_balance: newBalance, amount: billAmount, biller, account_id: account.id,
    receipt: { reference, amount: billAmount, currency: account.currency || "USD", status: "completed", created_at: new Date().toISOString(), description: `Bill payment to ${biller}`, recipient_name: biller, recipient_bank_name: biller, recipient_account_number: "", from_account_id: account.id }
  };
}

async function executeZelle(userId, payload) {
  const { account_id, recipient, amount, note } = payload;
  const sendAmount = Number(amount);
  if (!account_id || !recipient) throw new Error("Account and recipient required");
  if (!Number.isFinite(sendAmount) || sendAmount <= 0) throw new Error("Invalid amount");

  const { data: account } = await supabase.from("accounts").select("*").eq("id", account_id).eq("user_id", userId).maybeSingle();
  if (!account) throw new Error("Account not found");

  const { data: balance } = await supabase.from("account_balances").select("*").eq("account_id", account.id).maybeSingle();
  const currentBalance = Number(balance?.available_balance || 0);
  if (currentBalance < sendAmount) throw new Error("Insufficient funds");

  const newBalance = currentBalance - sendAmount;
  const reference = generateReference("ZEL");

  await supabase.from("account_balances").update({ available_balance: newBalance, ledger_balance: newBalance }).eq("account_id", account.id);
  await supabase.from("transactions").insert({
    user_id: userId, account_id: account.id, account_number: account.account_number,
    amount: sendAmount, type: "Zelle Transfer", direction: "out",
    description: note || `Sent to ${recipient} via Zelle®`, status: "completed", reference, recipient_name: recipient
  });

  return {
    reference, new_balance: newBalance, amount: sendAmount, recipient, account_id: account.id,
    receipt: { reference, amount: sendAmount, currency: account.currency || "USD", status: "completed", created_at: new Date().toISOString(), description: note || `Zelle transfer to ${recipient}`, recipient_name: recipient, recipient_bank_name: "Zelle®", recipient_account_number: recipient, from_account_id: account.id }
  };
}

async function executeInternalTransfer(userId, payload) {
  const { from_account_id, to_account_id, amount, memo } = payload;
  const transferAmount = Number(amount);
  if (!from_account_id || !to_account_id) throw new Error("Both accounts required");
  if (from_account_id === to_account_id) throw new Error("Accounts must be different");
  if (!Number.isFinite(transferAmount) || transferAmount <= 0) throw new Error("Invalid amount");

  const { data: accounts, error: accErr } = await supabase.from("accounts").select("*").eq("user_id", userId).in("id", [from_account_id, to_account_id]);
  if (accErr || !accounts || accounts.length < 2) throw new Error("Accounts not found");

  const fromAcc = accounts.find(a => a.id === from_account_id);
  const toAcc = accounts.find(a => a.id === to_account_id);
  if (isSuspendedValue(fromAcc.status)) throw new Error("Source account suspended");

  const { data: balances } = await supabase.from("account_balances").select("*").in("account_id", [fromAcc.id, toAcc.id]);
  const fromBal = balances.find(b => b.account_id === fromAcc.id);
  const toBal = balances.find(b => b.account_id === toAcc.id);
  const currentFrom = Number(fromBal?.available_balance || 0);
  const currentTo = Number(toBal?.available_balance || 0);
  if (currentFrom < transferAmount) throw new Error("Insufficient funds");

  const newFrom = currentFrom - transferAmount;
  const newTo = currentTo + transferAmount;
  const reference = generateReference("INT");

  await supabase.from("account_balances").update({ available_balance: newFrom, ledger_balance: newFrom }).eq("account_id", fromAcc.id);
  await supabase.from("account_balances").update({ available_balance: newTo, ledger_balance: newTo }).eq("account_id", toAcc.id);

  await supabase.from("transactions").insert({
    user_id: userId, account_id: fromAcc.id, account_number: fromAcc.account_number,
    amount: transferAmount, type: "Internal Transfer", direction: "out",
    description: memo || `Transfer to ${toAcc.account_name || toAcc.account_type} •••• ${String(toAcc.account_number).slice(-4)}`,
    status: "completed", reference
  });

  return {
    reference, from_balance: newFrom, to_balance: newTo, amount: transferAmount, account_id: fromAcc.id,
    receipt: { reference, amount: transferAmount, currency: fromAcc.currency || "USD", status: "completed", created_at: new Date().toISOString(), description: memo || `Transfer to ${toAcc.account_name || toAcc.account_type}`, recipient_name: toAcc.account_name || toAcc.account_type, recipient_bank_name: "CredMarkOne", recipient_account_number: toAcc.account_number, from_account_id: fromAcc.id }
  };
}

async function executeCheckDeposit(userId, payload) {
  const { account_id, check_number, amount } = payload;
  const depositAmount = Number(amount);
  if (!account_id || !check_number) throw new Error("Account and check number required");
  if (!Number.isFinite(depositAmount) || depositAmount <= 0) throw new Error("Invalid check amount");

  const { data: account } = await supabase.from("accounts").select("*").eq("id", account_id).eq("user_id", userId).maybeSingle();
  if (!account) throw new Error("Account not found");

  const { data: balance } = await supabase.from("account_balances").select("*").eq("account_id", account.id).maybeSingle();
  const currentBalance = Number(balance?.available_balance || 0);
  const newBalance = currentBalance + depositAmount;
  const reference = generateReference("DEP");

  await supabase.from("account_balances").update({ available_balance: newBalance, ledger_balance: newBalance }).eq("account_id", account.id);
  await supabase.from("transactions").insert({
    user_id: userId, account_id: account.id, account_number: account.account_number,
    amount: depositAmount, type: "Mobile Check Deposit", direction: "in",
    description: `Mobile check deposit #${check_number}`, status: "completed", reference
  });

  return {
    reference, new_balance: newBalance, amount: depositAmount, account_id: account.id,
    receipt: { reference, amount: depositAmount, currency: account.currency || "USD", status: "completed", created_at: new Date().toISOString(), description: `Mobile check deposit #${check_number}`, recipient_name: "Mobile Check Deposit", recipient_bank_name: "CredMarkOne", recipient_account_number: check_number, from_account_id: account.id }
  };
}

/* =====================================================
   ADMIN — SUSPEND / ACTIVATE USER ACCOUNT
===================================================== */
app.patch("/api/admin/users/:userId/account-status", authenticateAdmin, async (req, res) => {
  try {
    const { userId } = req.params;
    const { status } = req.body || {};
    if (!userId) return res.status(400).json({ success: false, message: "User ID is required" });
    if (status !== "active" && status !== "suspended") return res.status(400).json({ success: false, message: "Status must be active or suspended" });

    const { data: account, error: accountError } = await supabase.from("accounts").update({ status: status }).eq("user_id", userId).eq("account_type", "checking").select("id, user_id, account_number, account_type, status").maybeSingle();
    if (accountError) return res.status(500).json({ success: false, message: "Unable to update account status", error: accountError.message });
    if (!account) return res.status(404).json({ success: false, message: "Checking account not found" });

    return res.status(200).json({ success: true, message: status === "suspended" ? "User account suspended successfully" : "User account activated successfully", account });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to update account status" }); }
});

/* =====================================================
   CUSTOMER SUPPORT CHAT
===================================================== */
app.get("/support/messages/:userId", authenticate, async (req, res) => {
  try {
    const { userId } = req.params;
    if (req.user.id !== userId) return res.status(403).json({ success: false, message: "Unauthorized" });
    const { data, error } = await supabase.from("support_messages").select("*").eq("user_id", userId).order("created_at", { ascending: true });
    if (error) return res.status(500).json({ success: false, message: "Unable to load messages", error: error.message });
    return res.json({ success: true, messages: data || [] });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to load messages" }); }
});

app.post("/support/messages", authenticate, async (req, res) => {
  try {
    const { user_id, message } = req.body || {};
    if (!user_id || !message || !String(message).trim()) return res.status(400).json({ success: false, message: "Message is required" });
    if (req.user.id !== user_id) return res.status(403).json({ success: false, message: "Unauthorized" });

    const { data: existingConversation, error: conversationError } = await supabase.from("support_conversations").select("id").eq("user_id", user_id).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (conversationError) return res.status(500).json({ success: false, message: "Unable to find support conversation", error: conversationError.message });

    let conversationId = existingConversation?.id;
    if (!conversationId) {
      const { data: newConversation, error: createConversationError } = await supabase.from("support_conversations").insert({ user_id: user_id, subject: "Support Request", status: "open" }).select("id").single();
      if (createConversationError) return res.status(500).json({ success: false, message: "Unable to create support conversation", error: createConversationError.message });
      conversationId = newConversation.id;
    }

    const { data, error } = await supabase.from("support_messages").insert({
      conversation_id: conversationId, sender_type: "customer", sender_id: user_id,
      message: String(message).trim(), created_at: new Date().toISOString(),
      is_read: false, sender: "user", user_id: user_id
    }).select("*").single();

    if (error) return res.status(500).json({ success: false, message: "Unable to send support message", error: error.message });
    return res.json({ success: true, message: data });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to send support message" }); }
});

/* =====================================================
   ADMIN SUPPORT
===================================================== */
app.get(["/admin/users", "/api/admin/users"], authenticateAdmin, async (req, res) => {
  try {
    const { data: profiles, error: profilesError } = await supabase.from("profiles").select("*");
    if (profilesError) return res.status(500).json({ success: false, message: "Unable to load user profiles", error: profilesError.message });

    const { data: accounts, error: accountsError } = await supabase.from("accounts").select("*");
    if (accountsError) return res.status(500).json({ success: false, message: "Unable to load accounts", error: accountsError.message });

    const { data: balances, error: balancesError } = await supabase.from("account_balances").select("*");
    if (balancesError) return res.status(500).json({ success: false, message: "Unable to load account balances", error: balancesError.message });

    let authUsers = [];
    try {
      for (let page = 1; page <= 20; page++) {
        const { data: authData, error: authError } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
        if (authError) break;
        const pageUsers = authData?.users || [];
        authUsers = authUsers.concat(pageUsers);
        if (pageUsers.length < 1000) break;
      }
    } catch (error) { console.error(error); }

    const authMap = new Map(authUsers.map(u => [u.id, u]));
    const accountsByUser = new Map();
    (accounts || []).forEach(account => {
      if (!account.user_id) return;
      if (!accountsByUser.has(account.user_id)) accountsByUser.set(account.user_id, []);
      accountsByUser.get(account.user_id).push(account);
    });

    const balanceMap = new Map((balances || []).map(b => [b.account_id, b]));

    const avatarMap = new Map();
    await Promise.all((profiles || []).filter(p => p.avatar_path).map(async p => {
      avatarMap.set(p.id, await getProfileAvatarUrl(p.avatar_path));
    }));

    const users = (profiles || [])
      .filter(profile => !isAdminValue(profile.is_admin))
      .filter(profile => String(profile.registration_status || "verified").toLowerCase() === "verified")
      .map(profile => {
        const authUser = authMap.get(profile.id);
        const userAccounts = accountsByUser.get(profile.id) || [];
        const account = userAccounts.find(item => String(item.account_type || "").toLowerCase() === "checking") || userAccounts[0] || null;
        const accountBalance = account ? balanceMap.get(account.id) : null;
        const fullName = `${profile.first_name || ""} ${profile.surname || ""}`.trim() || "Unnamed User";
        const balance = Number(accountBalance?.available_balance ?? accountBalance?.balance ?? 0);

        return {
          id: profile.id, full_name: fullName,
          first_name: profile.first_name || "", surname: profile.surname || "",
          email: authUser?.email || profile.email || "No email",
          phone: profile.phone || "", currency: profile.currency || "USD",
          avatar_url: avatarMap.get(profile.id) || null, balance,
          account, account_balance: accountBalance, accounts: userAccounts
        };
      });

    return res.json({ success: true, users });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to load users", error: error.message }); }
});

app.get(["/admin/support/messages/:userId", "/api/admin/support/messages/:userId"], authenticateAdmin, async (req, res) => {
  try {
    const { userId } = req.params;
    const { data, error } = await supabase.from("support_messages").select("*").eq("user_id", userId).order("created_at", { ascending: true });
    if (error) return res.status(500).json({ success: false, message: "Unable to load support messages: " + error.message });
    return res.json({ success: true, messages: data || [] });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to load support messages" }); }
});

app.post(["/admin/support/messages", "/api/admin/support/messages"], authenticateAdmin, async (req, res) => {
  try {
    const { user_id, message } = req.body || {};
    if (!user_id || !message || !String(message).trim()) return res.status(400).json({ success: false, message: "Message is required" });

    const { data: customer } = await supabase.from("profiles").select("id, is_admin").eq("id", user_id).maybeSingle();
    if (!customer) return res.status(404).json({ success: false, message: "Customer not found" });
    if (isAdminValue(customer.is_admin)) return res.status(400).json({ success: false, message: "Invalid support customer" });

    const { data: existingMessage } = await supabase.from("support_messages").select("conversation_id").eq("user_id", user_id).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (!existingMessage?.conversation_id) return res.status(404).json({ success: false, message: "No support conversation exists for this customer" });

    const { data, error } = await supabase.from("support_messages").insert({
      conversation_id: existingMessage.conversation_id, sender_type: "admin",
      sender_id: req.user.id, message: String(message).trim(),
      created_at: new Date().toISOString(), is_read: false, sender: "admin", user_id: user_id
    }).select("*").single();

    if (error) return res.status(500).json({ success: false, message: "Unable to send support reply", error: error.message });

    try {
      await supabase.from("notifications").insert({
        user_id: user_id, title: "New Support Message",
        message: "You have received a new message from CredMarkOne Support.", type: "system"
      });
    } catch (error) { console.error(error); }

    return res.json({ success: true, message: data });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to send support reply" }); }
});

app.put(["/admin/support/messages/:userId/read", "/api/admin/support/messages/:userId/read"], authenticateAdmin, async (req, res) => {
  try {
    await supabase.from("support_messages").update({ is_read: true }).eq("user_id", req.params.userId).eq("sender", "user").eq("is_read", false);
    return res.json({ success: true, message: "Messages marked as read" });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to mark messages as read" }); }
});

/* =====================================================
   REGISTER — WITH VERIFICATION FLOW
===================================================== */
app.post("/api/auth/register", async (req, res) => {
  let createdUserId = null;
  let createdAccountId = null;
  const uploadedPaths = [];
  let frontPath = null;
  let backPath = null;
  let facePath = null;

  try {
    const {
      fname, sname, email, ssn, phone, pass, cpass,
      country, state, city, address, terms, currency,
      citizenship, verification_method, face_verified,
      id_front_image, id_back_image, face_image
    } = req.body || {};

    const cleanEmail = String(email || "").trim().toLowerCase();
    const cleanFirstName = String(fname || "").trim();
    const cleanSurname = String(sname || "").trim();
    const cleanPhone = String(phone || "").trim();
    const cleanCountry = String(country || "").trim();
    const cleanState = String(state || "").trim();
    const cleanCity = String(city || "").trim();
    const cleanAddress = String(address || "").trim();
    const cleanCurrency = String(currency || "USD").trim().toUpperCase();
    const cleanCitizenship = String(citizenship || "").trim().toLowerCase();
    const cleanMethod = String(verification_method || "").trim().toLowerCase();

    if (!cleanFirstName || !cleanSurname || !cleanEmail || !cleanPhone || !pass || !cpass || !cleanCountry || !cleanState || !cleanCity || !cleanAddress) {
      return res.status(400).json({ success: false, message: "All required fields must be provided" });
    }
    if (!isAccepted(terms)) return res.status(400).json({ success: false, message: "You must accept the terms and conditions" });
    if (pass !== cpass) return res.status(400).json({ success: false, message: "Passwords do not match" });
    if (String(pass).length < 8) return res.status(400).json({ success: false, message: "Password must be at least 8 characters" });

    if (!["us_citizen", "non_us_citizen"].includes(cleanCitizenship)) {
      return res.status(400).json({ success: false, message: "Citizenship status is required" });
    }

    if (cleanCitizenship === "us_citizen") {
      if (!ssn || !/^\d{3}-\d{2}-\d{4}$/.test(String(ssn).trim())) {
        return res.status(400).json({ success: false, message: "A valid SSN (XXX-XX-XXXX) is required for U.S. citizens" });
      }
      if (face_verified !== true && face_verified !== "true") {
        return res.status(400).json({ success: false, message: "Face verification is required for U.S. citizens" });
      }
      if (!face_image || !String(face_image).startsWith("data:")) {
        return res.status(400).json({ success: false, message: "Face verification photo is required for U.S. citizens" });
      }
    } else {
      if (!id_front_image || !String(id_front_image).startsWith("data:")) {
        return res.status(400).json({ success: false, message: "Front of government ID is required" });
      }
      if (!id_back_image || !String(id_back_image).startsWith("data:")) {
        return res.status(400).json({ success: false, message: "Back of government ID is required" });
      }
    }

    const { data: authData, error: authError } = await supabase.auth.admin.createUser({
      email: cleanEmail, password: pass, email_confirm: true
    });
    if (authError || !authData?.user) return res.status(400).json({ success: false, message: authError?.message || "Unable to create account" });
    createdUserId = authData.user.id;

    // Upload face photo for U.S. citizen
    if (cleanCitizenship === "us_citizen" && face_image && String(face_image).startsWith("data:")) {
      try {
        facePath = await uploadIdDocument(createdUserId, "face", face_image);
        if (facePath) uploadedPaths.push(facePath);
      } catch (uploadErr) {
        console.error("FACE UPLOAD FAILED:", uploadErr);
        await cleanupRegistration(createdUserId);
        await removeUploadedDocs(uploadedPaths);
        return res.status(400).json({ success: false, message: uploadErr.message || "Unable to upload face verification photo" });
      }
    }

    // Upload ID documents for non-citizen
    if (cleanCitizenship === "non_us_citizen") {
      try {
        frontPath = await uploadIdDocument(createdUserId, "front", id_front_image);
        if (frontPath) uploadedPaths.push(frontPath);
        backPath = await uploadIdDocument(createdUserId, "back", id_back_image);
        if (backPath) uploadedPaths.push(backPath);
      } catch (uploadErr) {
        console.error("ID UPLOAD FAILED:", uploadErr);
        await cleanupRegistration(createdUserId);
        await removeUploadedDocs(uploadedPaths);
        return res.status(400).json({ success: false, message: uploadErr.message || "Unable to upload identity documents" });
      }
    }

    const { error: profileError } = await supabase.from("profiles").insert({
      id: createdUserId,
      first_name: cleanFirstName,
      surname: cleanSurname,
      phone: cleanPhone,
      ssn: ssn ? String(ssn).trim() : null,
      is_admin: false,
      currency: cleanCurrency,
      citizenship: cleanCitizenship,
      verification_method: cleanMethod || (cleanCitizenship === "us_citizen" ? "ssn_face" : "government_id"),
      face_verified: cleanCitizenship === "us_citizen" && (face_verified === true || face_verified === "true"),
      id_front_path: frontPath,
      id_back_path: backPath,
      face_image_path: facePath,
      registration_status: REGISTRATION_STATUS.PENDING,
      registration_submitted_at: new Date().toISOString()
    });

    if (profileError) {
      console.error("PROFILE CREATION FAILED:", profileError);
      await cleanupRegistration(createdUserId);
      await removeUploadedDocs(uploadedPaths);
      return res.status(500).json({ success: false, message: "Unable to create customer profile" });
    }

    const { error: addressError } = await supabase.from("customer_addresses").insert({
      user_id: createdUserId, country: cleanCountry, state: cleanState, city: cleanCity, house_address: cleanAddress
    });
    if (addressError) {
      await cleanupRegistration(createdUserId);
      await removeUploadedDocs(uploadedPaths);
      return res.status(500).json({ success: false, message: "Unable to save customer address", error: addressError.message });
    }

    const accountNumber = await generateAccountNumber();
    const { data: account, error: accountError } = await supabase.from("accounts").insert({
      user_id: createdUserId, account_number: accountNumber, account_type: "checking",
      account_name: "Checking", currency: cleanCurrency, status: "active"
    }).select().single();

    if (accountError || !account) {
      await cleanupRegistration(createdUserId);
      await removeUploadedDocs(uploadedPaths);
      return res.status(500).json({ success: false, message: "Unable to create bank account", error: accountError?.message });
    }
    createdAccountId = account.id;

    const { error: balanceError } = await supabase.from("account_balances").insert({ account_id: account.id, available_balance: 0, ledger_balance: 0 });
    if (balanceError) {
      await cleanupRegistration(createdUserId, createdAccountId);
      await removeUploadedDocs(uploadedPaths);
      return res.status(500).json({ success: false, message: "Unable to create account balance", error: balanceError.message });
    }

    try {
      const cardDetails = generateCardDetails();
      const { error: cardError } = await supabase.from("cards").insert({
        user_id: createdUserId, account_id: account.id,
        last_four: cardDetails.last_four, expiry_month: cardDetails.expiry_month,
        expiry_year: cardDetails.expiry_year, card_type: "debit",
        brand: "Visa", status: "active", balance: 0
      });
      if (cardError) throw new Error(`Database failed to create card: ${cardError.message}`);
    } catch (cardException) { throw cardException; }

    try { await supabase.from("budgets").insert({ user_id: createdUserId, monthly_limit: 5000.00 }); } catch (error) { console.error(error); }
    try { await supabase.from("customer_consents").insert({ user_id: createdUserId, consent_type: "terms", version: "1.0" }); } catch (error) { console.error(error); }
    try { await supabase.from("customer_consents").insert({ user_id: createdUserId, consent_type: "privacy", version: "1.0" }); } catch (error) { console.error(error); }

    try {
      await supabase.from("notifications").insert({
        user_id: createdUserId,
        title: "Welcome to CredMarkOne",
        message: "Your application has been received and is under review. We'll notify you once your identity is verified — usually within 1–2 business days.",
        type: "account"
      });
    } catch (error) { console.error(error); }

    return res.status(201).json({
      success: true,
      message: "Registration submitted. Your account is under review.",
      status: REGISTRATION_STATUS.PENDING,
      user_id: createdUserId,
      account_number: accountNumber,
      user: { id: createdUserId, email: cleanEmail }
    });
  } catch (error) {
    if (createdUserId) await cleanupRegistration(createdUserId, createdAccountId);
    await removeUploadedDocs(uploadedPaths);
    console.error("REGISTER EXCEPTION:", error);
    return res.status(500).json({ success: false, message: error.message || "Unable to complete registration" });
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const cleanEmail = String(email || "").trim().toLowerCase();
    if (!cleanEmail || !password) {
      return res.status(400).json({ success: false, message: "Email and password are required" });
    }

    const authClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });

    const { data, error } = await authClient.auth.signInWithPassword({ email: cleanEmail, password });
    if (error || !data?.user || !data?.session) {
      console.error("LOGIN AUTH ERROR:", error?.message);

      let targetUser = null;
      try {
        for (let page = 1; page <= 20; page++) {
          const { data: pageData, error: listErr } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
          if (listErr) break;
          const users = pageData?.users || [];
          const found = users.find(u => String(u.email || "").toLowerCase() === cleanEmail);
          if (found) { targetUser = found; break; }
          if (users.length < 1000) break;
        }
      } catch (e) { console.error("LOGIN USER LOOKUP ERROR:", e); }

      if (!targetUser) {
        return res.status(401).json({ success: false, message: "Invalid email or password" });
      }

      const { data: prof } = await supabase
        .from("profiles")
        .select("id, failed_login_attempts, login_locked_until, is_admin")
        .eq("id", targetUser.id)
        .maybeSingle();

      const now = Date.now();
      const lockSeconds = getLockSecondsRemaining(prof?.login_locked_until);

      if (lockSeconds > 0) {
        return res.status(429).json({
          success: false,
          code: "ACCOUNT_LOCKED",
          message: `Your account is temporarily locked due to too many failed login attempts. Try again in ${formatLockRemainingHuman(lockSeconds)} or contact support.`,
          retry_after_seconds: lockSeconds
        });
      }

      const currentAttempts = Number(prof?.failed_login_attempts || 0) + 1;

      if (currentAttempts >= MAX_FAILED_LOGINS) {
        const lockedUntil = new Date(now + LOGIN_LOCK_MINUTES * 60 * 1000).toISOString();
        await supabase
          .from("profiles")
          .update({ failed_login_attempts: currentAttempts, login_locked_until: lockedUntil })
          .eq("id", targetUser.id);

        return res.status(429).json({
          success: false,
          code: "ACCOUNT_LOCKED",
          message: `Your account has been temporarily locked due to ${MAX_FAILED_LOGINS} failed login attempts. Try again in ${LOGIN_LOCK_MINUTES} minutes or contact support.`,
          retry_after_seconds: LOGIN_LOCK_MINUTES * 60
        });
      }

      await supabase
        .from("profiles")
        .update({ failed_login_attempts: currentAttempts })
        .eq("id", targetUser.id);

      return res.status(401).json({
        success: false,
        message: "Invalid email or password",
        attempts_remaining: MAX_FAILED_LOGINS - currentAttempts
      });
    }

    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select(`
        id, first_name, surname, phone, is_admin, avatar_path,
        savings_pin_hash, ftd_pin_hash, currency,
        registration_status, rejection_reason, citizenship,
        failed_login_attempts, login_locked_until
      `)
      .eq("id", data.user.id)
      .maybeSingle();

    if (profileError) {
      console.error("PROFILE FETCH ERROR:", profileError);
      return res.status(500).json({ success: false, message: "Unable to verify account" });
    }
    if (!profile) return res.status(403).json({ success: false, message: "User profile not found" });

    profile.avatar_url = await getProfileAvatarUrl(profile.avatar_path);
    const isAdmin = isAdminValue(profile.is_admin);

    const lockSeconds = getLockSecondsRemaining(profile.login_locked_until);
    if (lockSeconds > 0) {
      return res.status(429).json({
        success: false,
        code: "ACCOUNT_LOCKED",
        message: `Your account is temporarily locked. Try again in ${formatLockRemainingHuman(lockSeconds)} or contact support.`,
        retry_after_seconds: lockSeconds
      });
    }

    if (Number(profile.failed_login_attempts || 0) > 0 || profile.login_locked_until) {
      await supabase
        .from("profiles")
        .update({ failed_login_attempts: 0, login_locked_until: null })
        .eq("id", data.user.id);
    }

    if (!isAdmin) {
      const regStatus = String(profile.registration_status || REGISTRATION_STATUS.VERIFIED).toLowerCase();
      if (regStatus === REGISTRATION_STATUS.PENDING) {
        return res.status(403).json({
          success: false,
          message: "Your account is currently under review. We'll notify you by email once your identity has been verified.",
          code: "REGISTRATION_PENDING",
          status: REGISTRATION_STATUS.PENDING
        });
      }
      if (regStatus === REGISTRATION_STATUS.REJECTED) {
        return res.status(403).json({
          success: false,
          message: profile.rejection_reason
            ? `Your registration was not approved. Reason: ${profile.rejection_reason}. Please contact support.`
            : "Your registration was not approved. Please contact support.",
          code: "REGISTRATION_REJECTED",
          status: REGISTRATION_STATUS.REJECTED
        });
      }
    }

    return res.json({
      success: true,
      message: "Login successful",
      session: data.session,
      access_token: data.session.access_token,
      refresh_token: data.session.refresh_token,
      token: data.session.access_token,
      expires_at: data.session.expires_at,
      expires_in: data.session.expires_in,
      user: data.user,
      profile: profile,
      is_admin: isAdmin
    });
  } catch (error) {
    console.error("LOGIN SERVER ERROR:", error?.message, error?.stack);
    return res.status(500).json({ success: false, message: "Unable to login" });
  }
});

/* =====================================================
   CURRENT USER
===================================================== */
app.get("/api/auth/me", authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const { data: profile, error: profileError } = await supabase.from("profiles").select("*").eq("id", userId).maybeSingle();
    if (profileError) return res.status(500).json({ success: false, message: "Unable to load profile", error: profileError.message });
    if (!profile) return res.status(404).json({ success: false, message: "Profile not found" });

    profile.avatar_url = await getProfileAvatarUrl(profile.avatar_path);

    let address = null;
    try {
      const result = await supabase.from("customer_addresses").select("*").eq("user_id", userId).limit(1);
      if (!result.error) address = result.data?.[0] || null;
    } catch (error) { console.error(error); }

    const { data: accounts, error: accountsError } = await supabase.from("accounts").select("*").eq("user_id", userId);
    if (accountsError) return res.status(500).json({ success: false, message: "Unable to load accounts", error: accountsError.message });

    const accountList = accounts || [];
    const accountIds = accountList.map(account => account.id).filter(Boolean);

    let balances = [];
    if (accountIds.length > 0) {
      const { data, error } = await supabase.from("account_balances").select("*").in("account_id", accountIds);
      if (error) return res.status(500).json({ success: false, message: "Unable to load account balances", error: error.message });
      balances = data || [];
    }

    const balanceMap = new Map(balances.map(b => [b.account_id, b]));
    const accountListWithBalances = accountList.map(account => ({
      ...account,
      account_balances: balanceMap.has(account.id) ? [balanceMap.get(account.id)] : []
    }));

    const checkingAccount = accountListWithBalances.find(a => String(a.account_type || "").toLowerCase() === "checking");
    const savingsAccount = accountListWithBalances.find(a => ["savings", "saving"].includes(String(a.account_type || "").toLowerCase()));
    const checkingBalance = Number(checkingAccount?.account_balances?.[0]?.available_balance ?? 0);
    const savingsBalance = Number(savingsAccount?.account_balances?.[0]?.available_balance ?? 0);

    let cards = [];
    try {
      const result = await supabase.from("cards").select("*").eq("user_id", userId).order("created_at", { ascending: false });
      if (!result.error) cards = result.data || [];
    } catch (error) { console.error(error); }

    const cardBalance = Number(cards[0]?.balance ?? 0);

    return res.json({
      success: true, user: req.user, profile, address,
      accounts: accountListWithBalances, cards,
      balances: { checking: checkingBalance, savings: savingsBalance, card: cardBalance },
      account_limit: MAX_ACCOUNTS_PER_USER
    });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to load user" }); }
});

/* =====================================================
   ADMIN — PENDING REGISTRATIONS
===================================================== */
app.get("/api/admin/pending-registrations", authenticateAdmin, async (req, res) => {
  try {
    const { status } = req.query || {};
    const statusFilter = String(status || "").trim().toLowerCase();
    const allowed = ["pending", "verified", "rejected"];

    let query = supabase
      .from("profiles")
      .select("*")
      .eq("is_admin", false)
      .order("registration_submitted_at", { ascending: false })
      .limit(300);

    if (statusFilter && allowed.includes(statusFilter)) {
      query = query.eq("registration_status", statusFilter);
    }

    const { data: profiles, error } = await query;
    if (error) {
      console.error("ADMIN REGISTRATIONS ERROR:", error);
      return res.status(500).json({ success: false, message: "Unable to load registrations" });
    }

    const userIds = (profiles || []).map(p => p.id).filter(Boolean);
    const emailMap = new Map();

    if (userIds.length) {
      try {
        for (const uid of userIds) {
          const { data: authData } = await supabase.auth.admin.getUserById(uid);
          if (authData?.user?.email) emailMap.set(uid, authData.user.email);
        }
      } catch (e) { console.error("ADMIN REG EMAIL LOOKUP ERROR:", e); }
    }

    const registrations = await Promise.all((profiles || []).map(async p => {
      const fullName = `${p.first_name || ""} ${p.surname || ""}`.trim() || "Unnamed User";
      const frontUrl = p.id_front_path ? await getIdDocumentSignedUrl(p.id_front_path) : null;
      const backUrl = p.id_back_path ? await getIdDocumentSignedUrl(p.id_back_path) : null;
      const faceUrl = p.face_image_path ? await getIdDocumentSignedUrl(p.face_image_path) : null;

      return {
        id: p.id,
        user_id: p.id,
        full_name: fullName,
        first_name: p.first_name || "",
        surname: p.surname || "",
        email: emailMap.get(p.id) || p.email || "No email",
        phone: p.phone || "",
        country: p.country || null,
        citizenship: p.citizenship || null,
        verification_method: p.verification_method || null,
        face_verified: !!p.face_verified,
        ssn: p.ssn || null,
        id_front_url: frontUrl,
        id_back_url: backUrl,
        face_image_url: faceUrl,
        status: p.registration_status || "pending",
        rejection_reason: p.rejection_reason || null,
        created_at: p.registration_submitted_at || p.created_at,
        verified_at: p.verified_at || null
      };
    }));

    const counts = { pending: 0, verified: 0, rejected: 0 };
    (profiles || []).forEach(p => {
      const s = String(p.registration_status || "pending").toLowerCase();
      if (counts[s] !== undefined) counts[s]++;
    });

    return res.json({ success: true, registrations, counts });
  } catch (error) {
    console.error("ADMIN REGISTRATIONS EXCEPTION:", error);
    return res.status(500).json({ success: false, message: "Unable to load registrations" });
  }
});

app.post("/api/admin/pending-registrations/:id/approve", authenticateAdmin, async (req, res) => {
  try {
    const userId = req.params.id;
    if (!userId) return res.status(400).json({ success: false, message: "User ID is required" });

    const { data: profile, error } = await supabase.from("profiles").select("*").eq("id", userId).maybeSingle();
    if (error || !profile) return res.status(404).json({ success: false, message: "User not found" });
    if (isAdminValue(profile.is_admin)) return res.status(400).json({ success: false, message: "Cannot approve admin accounts" });
    if (String(profile.registration_status || "").toLowerCase() !== "pending") {
      return res.status(400).json({ success: false, message: `Registration is already ${profile.registration_status}` });
    }

    const nowIso = new Date().toISOString();
    const { error: updateErr } = await supabase.from("profiles").update({
      registration_status: REGISTRATION_STATUS.VERIFIED,
      verified_at: nowIso,
      verified_by: req.user.id,
      rejection_reason: null
    }).eq("id", userId);

    if (updateErr) {
      console.error("APPROVE REG ERROR:", updateErr);
      return res.status(500).json({ success: false, message: "Unable to approve registration" });
    }

    try {
      await supabase.from("notifications").insert({
        user_id: userId,
        title: "Account Verified",
        message: "Your identity has been verified. You can now log in to your CredMarkOne account.",
        type: "account"
      });
    } catch (e) { console.error("APPROVE NOTIFICATION ERROR:", e); }

    let email = null;
    try {
      const { data: authData } = await supabase.auth.admin.getUserById(userId);
      email = authData?.user?.email || null;
    } catch (e) { console.error(e); }
    if (email) {
      await sendRegistrationStatusEmail(email, true, null, profile.first_name || "");
    }

    return res.json({ success: true, message: "Registration approved. Customer notified." });
  } catch (error) {
    console.error("APPROVE REG EXCEPTION:", error);
    return res.status(500).json({ success: false, message: "Unable to approve registration" });
  }
});

app.post("/api/admin/pending-registrations/:id/reject", authenticateAdmin, async (req, res) => {
  try {
    const userId = req.params.id;
    const { reason } = req.body || {};
    const cleanReason = String(reason || "").trim();

    if (!userId) return res.status(400).json({ success: false, message: "User ID is required" });
    if (!cleanReason) return res.status(400).json({ success: false, message: "A rejection reason is required" });

    const { data: profile, error } = await supabase.from("profiles").select("*").eq("id", userId).maybeSingle();
    if (error || !profile) return res.status(404).json({ success: false, message: "User not found" });
    if (isAdminValue(profile.is_admin)) return res.status(400).json({ success: false, message: "Cannot reject admin accounts" });
    if (String(profile.registration_status || "").toLowerCase() !== "pending") {
      return res.status(400).json({ success: false, message: `Registration is already ${profile.registration_status}` });
    }

    const { error: updateErr } = await supabase.from("profiles").update({
      registration_status: REGISTRATION_STATUS.REJECTED,
      rejection_reason: cleanReason,
      verified_at: null,
      verified_by: req.user.id
    }).eq("id", userId);

    if (updateErr) {
      console.error("REJECT REG ERROR:", updateErr);
      return res.status(500).json({ success: false, message: "Unable to reject registration" });
    }

    try {
      await supabase.from("notifications").insert({
        user_id: userId,
        title: "Registration Not Approved",
        message: `Your registration was not approved. Reason: ${cleanReason}. Please contact support.`,
        type: "account"
      });
    } catch (e) { console.error("REJECT NOTIFICATION ERROR:", e); }

    let email = null;
    try {
      const { data: authData } = await supabase.auth.admin.getUserById(userId);
      email = authData?.user?.email || null;
    } catch (e) { console.error(e); }
    if (email) {
      await sendRegistrationStatusEmail(email, false, cleanReason, profile.first_name || "");
    }

    return res.json({ success: true, message: "Registration rejected. Customer notified." });
  } catch (error) {
    console.error("REJECT REG EXCEPTION:", error);
    return res.status(500).json({ success: false, message: "Unable to reject registration" });
  }
});

/* =====================================================
   FTD PIN
===================================================== */
app.post("/api/ftd/set-pin", authenticate, async (req, res) => {
  try {
    const { pin } = req.body || {};
    if (!/^\d{4}$/.test(String(pin || ""))) return res.status(400).json({ success: false, message: "FTD PIN must be exactly 4 digits" });
    const pinHash = hashPin(pin);
    const { error } = await supabase.from("profiles").update({ ftd_pin_hash: pinHash }).eq("id", req.user.id);
    if (error) throw error;
    return res.json({ success: true, message: "FTD PIN set successfully" });
  } catch (error) { console.error("FTD SET PIN ERROR:", error); return res.status(500).json({ success: false, message: "Unable to set FTD PIN" }); }
});

app.post("/api/ftd/verify-pin", authenticate, async (req, res) => {
  try {
    const { pin } = req.body || {};
    if (!/^\d{4}$/.test(String(pin || ""))) return res.status(400).json({ success: false, message: "FTD PIN must be 4 digits" });
    const { data: profile } = await supabase.from("profiles").select("ftd_pin_hash").eq("id", req.user.id).maybeSingle();
    if (!profile || !profile.ftd_pin_hash) return res.status(400).json({ success: false, message: "No FTD PIN set" });
    const submittedHash = hashPin(pin);
    if (submittedHash !== profile.ftd_pin_hash) return res.status(401).json({ success: false, message: "Incorrect FTD PIN" });
    return res.json({ success: true, message: "FTD PIN verified" });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to verify FTD PIN" }); }
});

/* =====================================================
   SAVINGS
===================================================== */
app.post("/api/savings/set-pin", authenticate, async (req, res) => {
  try {
    const { pin } = req.body || {};
    if (!pin || String(pin).length !== 4) return res.status(400).json({ success: false, message: "PIN must be 4 digits" });
    const pinHash = hashPin(pin);
    const { error } = await supabase.from("profiles").update({ savings_pin_hash: pinHash }).eq("id", req.user.id);
    if (error) throw error;
    return res.json({ success: true, message: "PIN set successfully" });
  } catch (error) { console.error("SET PIN ERROR:", error); return res.status(500).json({ success: false, message: "Unable to set PIN" }); }
});

app.post("/api/savings/send-pin-otp", authenticate, async (req, res) => {
  try {
    const code = crypto.randomInt(100000, 1000000).toString();
    const codeHash = crypto.createHash("sha256").update(code).digest("hex");
    const expiresAt = new Date(Date.now() + CODE_EXPIRY).toISOString();
    const { error } = await supabase.from("pin_verifications").insert({ user_id: req.user.id, code_hash: codeHash, expires_at: expiresAt, attempts: 0 });
    if (error) { console.error("DB ERROR SAVING OTP:", error); return res.status(500).json({ success: false, message: "Database failed to save OTP." }); }
    await sendOtpEmail(req.user.email, code, "CredMarkOne — PIN Change Code",
      `<div style="font-family:Arial,sans-serif;line-height:1.6;">
        <h2>CredMarkOne</h2>
        <p>You requested to change your Savings PIN. Use this code to confirm:</p>
        <div style="font-size:32px;font-weight:bold;letter-spacing:8px;margin:20px 0;">${code}</div>
        <p>This code expires in 10 minutes.</p>
      </div>`
    );
    return res.json({ success: true, message: "OTP sent" });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to send OTP" }); }
});

app.post("/api/savings/confirm-pin-otp", authenticate, async (req, res) => {
  try {
    const { pin, otp } = req.body || {};
    if (!pin || String(pin).length !== 4) return res.status(400).json({ success: false, message: "Invalid PIN" });
    if (!otp || String(otp).length !== 6) return res.status(400).json({ success: false, message: "Invalid OTP" });
    const { data: verification } = await supabase.from("pin_verifications").select("*").eq("user_id", req.user.id).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (!verification) return res.status(400).json({ success: false, message: "No OTP found" });
    if (new Date(verification.expires_at).getTime() < Date.now()) return res.status(400).json({ success: false, message: "OTP expired" });
    const otpHash = crypto.createHash("sha256").update(String(otp)).digest("hex");
    if (otpHash !== verification.code_hash) {
      await supabase.from("pin_verifications").update({ attempts: verification.attempts + 1 }).eq("id", verification.id);
      return res.status(401).json({ success: false, message: "Incorrect OTP code" });
    }
    const pinHash = hashPin(pin);
    const { error } = await supabase.from("profiles").update({ savings_pin_hash: pinHash }).eq("id", req.user.id);
    if (error) throw error;
    await supabase.from("pin_verifications").delete().eq("id", verification.id);
    return res.json({ success: true, message: "PIN updated successfully" });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to verify OTP" }); }
});

app.post("/api/savings/verify-pin", authenticate, async (req, res) => {
  try {
    const { pin } = req.body || {};
    if (!pin) return res.status(400).json({ success: false, message: "PIN required" });
    const { data: profile } = await supabase.from("profiles").select("savings_pin_hash").eq("id", req.user.id).maybeSingle();
    if (!profile || !profile.savings_pin_hash) return res.status(400).json({ success: false, message: "No PIN set" });
    const pinHash = hashPin(pin);
    if (pinHash !== profile.savings_pin_hash) return res.status(401).json({ success: false, message: "Incorrect PIN" });
    return res.json({ success: true, message: "PIN verified" });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to verify PIN" }); }
});

app.post("/api/savings/transfer", authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const { amount, direction } = req.body || {};
    const transferAmount = Number(amount);
    if (!Number.isFinite(transferAmount) || transferAmount <= 0) return res.status(400).json({ success: false, message: "Invalid amount" });

    const { data: accounts } = await supabase.from("accounts").select("*").eq("user_id", userId);
    const checkingAcc = accounts.find(a => a.account_type === "checking");
    const savingsAcc = accounts.find(a => a.account_type === "savings");
    if (!checkingAcc || !savingsAcc) return res.status(404).json({ success: false, message: "Account not found" });

    const { data: balances } = await supabase.from("account_balances").select("*").in("account_id", [checkingAcc.id, savingsAcc.id]);
    const checkingBal = balances.find(b => b.account_id === checkingAcc.id);
    const savingsBal = balances.find(b => b.account_id === savingsAcc.id);
    const currentChecking = Number(checkingBal?.available_balance || 0);
    const currentSavings = Number(savingsBal?.available_balance || 0);
    if (direction === "to_savings" && currentChecking < transferAmount) return res.status(400).json({ success: false, message: "Insufficient checking balance" });
    if (direction === "to_checking" && currentSavings < transferAmount) return res.status(400).json({ success: false, message: "Insufficient savings balance" });

    const newChecking = direction === "to_savings" ? currentChecking - transferAmount : currentChecking + transferAmount;
    const newSavings = direction === "to_savings" ? currentSavings + transferAmount : currentSavings - transferAmount;

    await supabase.from("account_balances").update({ available_balance: newChecking }).eq("account_id", checkingAcc.id);
    await supabase.from("account_balances").update({ available_balance: newSavings }).eq("account_id", savingsAcc.id);

    const isToSavings = direction === "to_savings";
    await supabase.from("transactions").insert({
      user_id: userId, account_id: checkingAcc.id, account_number: checkingAcc.account_number,
      amount: transferAmount, type: isToSavings ? "Transfer to Savings" : "Transfer from Savings",
      direction: isToSavings ? "out" : "in",
      description: isToSavings ? "Transfer to Savings Account" : "Transfer from Savings Account",
      status: "completed", reference: generateReference("TRF")
    });

    return res.json({ success: true, message: "Transfer successful", newChecking, newSavings });
  } catch (error) { console.error("SAVINGS TRANSFER ERROR:", error); return res.status(500).json({ success: false, message: "Unable to complete transfer" }); }
});

/* =====================================================
   INTERNAL TRANSFER (LEGACY)
===================================================== */
app.post("/api/accounts/transfer", authenticate, async (req, res) => {
  return res.status(400).json({ success: false, message: "This endpoint now requires OTP verification. Use /api/otp/send with action_type: 'internal_transfer'." });
});

/* =====================================================
   OPEN NEW ACCOUNT
===================================================== */
app.post("/api/accounts/open", authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const { account_name, account_type, password } = req.body || {};
    const cleanPassword = String(password || "");
    const requestedType = String(account_type || "").trim().toLowerCase();

    if (!["savings", "current"].includes(requestedType)) return res.status(400).json({ success: false, message: "Account type must be savings or current" });
    if (!cleanPassword) return res.status(400).json({ success: false, message: "Password is required to confirm" });

    const defaultName = requestedType === "savings" ? "Savings" : "Current";
    const cleanName = String(account_name || "").trim() || defaultName;
    if (cleanName.length > 40) return res.status(400).json({ success: false, message: "Account name must be 40 characters or less" });

    const { data: existingAccounts, error: countError } = await supabase.from("accounts").select("id, account_type").eq("user_id", userId);
    if (countError) { console.error("ACCOUNT COUNT ERROR:", countError); return res.status(500).json({ success: false, message: "Unable to verify account limit" }); }

    const currentAccounts = existingAccounts || [];
    if (currentAccounts.length >= MAX_ACCOUNTS_PER_USER) {
      return res.status(403).json({ success: false, message: `You can only have ${MAX_ACCOUNTS_PER_USER} accounts. You already have ${currentAccounts.length}.` });
    }
    const alreadyHasType = currentAccounts.some(a => String(a.account_type || "").toLowerCase() === requestedType);
    if (alreadyHasType) return res.status(400).json({ success: false, message: `You already have a ${requestedType} account.` });

    const email = req.user.email;
    if (!email) return res.status(400).json({ success: false, message: "Unable to confirm your identity" });

    const authClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
    const { data: signInData, error: signInError } = await authClient.auth.signInWithPassword({ email, password: cleanPassword });
    if (signInError || !signInData?.user) return res.status(401).json({ success: false, message: "Incorrect password. Account not created." });

    const accountNumber = await generateAccountNumber();
    const userCurrency = await getUserCurrency(userId);

    let newAccount = null;
    let insertError = null;
    const baseRow = { user_id: userId, account_number: accountNumber, account_type: requestedType, currency: userCurrency, status: "active" };

    {
      const { data, error } = await supabase.from("accounts").insert({ ...baseRow, account_name: cleanName }).select().single();
      newAccount = data; insertError = error;
    }
    if (insertError && /account_name/i.test(insertError.message || "")) {
      const { data, error } = await supabase.from("accounts").insert(baseRow).select().single();
      newAccount = data; insertError = error;
    }
    if (insertError || !newAccount) { console.error("OPEN ACCOUNT INSERT ERROR:", insertError); return res.status(500).json({ success: false, message: "Unable to open account", error: insertError?.message }); }

    const { error: balanceError } = await supabase.from("account_balances").insert({ account_id: newAccount.id, available_balance: 0, ledger_balance: 0 });
    if (balanceError) {
      await supabase.from("accounts").delete().eq("id", newAccount.id).eq("user_id", userId);
      return res.status(500).json({ success: false, message: "Unable to initialize account balance" });
    }

    const bonusEarned = await creditNewAccountBonus(userId);

    try {
      await supabase.from("notifications").insert({
        user_id: userId, title: "New Account Opened",
        message: `Your new ${defaultName} account (•••• ${String(accountNumber).slice(-4)}) is ready. You also earned a ${formatMoneyForCurrency(bonusEarned, userCurrency)} cash bonus!`,
        type: "account"
      });
    } catch (e) { console.error(e); }

    return res.status(201).json({
      success: true,
      message: `${defaultName} account opened successfully. You earned ${formatMoneyForCurrency(bonusEarned, userCurrency)} cash bonus!`,
      bonus_earned: bonusEarned,
      account: { ...newAccount, account_balances: [{ available_balance: 0, ledger_balance: 0 }] }
    });
  } catch (error) { console.error("OPEN ACCOUNT ERROR:", error); return res.status(500).json({ success: false, message: "Unable to open account" }); }
});

/* =====================================================
   PAY BILLS / ZELLE / CHECK DEPOSIT (LEGACY OTP-GATED)
===================================================== */
app.post("/api/bills/pay", authenticate, async (req, res) => {
  return res.status(400).json({ success: false, message: "This endpoint now requires OTP verification. Use /api/otp/send with action_type: 'bill_pay'." });
});
app.post("/api/zelle/send", authenticate, async (req, res) => {
  return res.status(400).json({ success: false, message: "This endpoint now requires OTP verification. Use /api/otp/send with action_type: 'zelle'." });
});
app.post("/api/deposits/check", authenticate, async (req, res) => {
  return res.status(400).json({ success: false, message: "This endpoint now requires OTP verification. Use /api/otp/send with action_type: 'check_deposit'." });
});

/* =====================================================
   UPDATE PHONE
===================================================== */
app.post("/api/profile/update-phone", authenticate, async (req, res) => {
  try {
    const { phone } = req.body || {};
    const cleanPhone = String(phone || "").trim();
    if (cleanPhone.length < 7) return res.status(400).json({ success: false, message: "Enter a valid phone number" });
    const { error } = await supabase.from("profiles").update({ phone: cleanPhone }).eq("id", req.user.id);
    if (error) throw error;
    return res.json({ success: true, message: "Phone number updated successfully", phone: cleanPhone });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to update phone number" }); }
});

/* =====================================================
   FORGOT PASSWORD (email OTP + reset)
===================================================== */
app.post("/api/auth/forgot-password/send-otp", async (req, res) => {
  try {
    const { email } = req.body || {};
    const cleanEmail = String(email || "").trim().toLowerCase();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) return res.status(400).json({ success: false, message: "Please enter a valid email address." });

    let targetUser = null;
    try {
      for (let page = 1; page <= 20; page++) {
        const { data: pageData, error: listErr } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
        if (listErr) break;
        const users = pageData?.users || [];
        const found = users.find(u => String(u.email || "").toLowerCase() === cleanEmail);
        if (found) { targetUser = found; break; }
        if (users.length < 1000) break;
      }
    } catch (e) { console.error("FORGOT PASSWORD USER LOOKUP ERROR:", e); }

    if (!targetUser) return res.status(404).json({ success: false, message: "No account found with that email." });

    const code = crypto.randomInt(100000, 1000000).toString();
    const codeHash = crypto.createHash("sha256").update(code).digest("hex");
    const expiresAt = new Date(Date.now() + CODE_EXPIRY).toISOString();

    const { data: pending, error: insertErr } = await supabase.from("pending_actions").insert({
      user_id: targetUser.id, action_type: "password_reset", payload: { email: cleanEmail },
      description: "Forgot password reset", code_hash: codeHash, expires_at: expiresAt, attempts: 0, status: "pending"
    }).select().single();

    if (insertErr || !pending) { console.error("FORGOT PASSWORD OTP INSERT ERROR:", insertErr); return res.status(500).json({ success: false, message: "Unable to create reset verification." }); }

    await sendOtpEmail(cleanEmail, code, "CredMarkOne — Reset your password",
      `<div style="font-family:Arial,sans-serif;line-height:1.6;">
        <h2>CredMarkOne</h2>
        <p>You requested a password reset. Enter this 6-digit code to confirm and choose a new password:</p>
        <div style="font-size:32px;font-weight:bold;letter-spacing:8px;margin:20px 0;">${code}</div>
        <p>This code expires in 10 minutes. If you did not request this, you can ignore this email.</p>
      </div>`
    );

    return res.status(201).json({ success: true, message: "Verification code sent to your email.", action_id: pending.id, expires_at: expiresAt });
  } catch (error) { console.error("FORGOT PASSWORD SEND ERROR:", error); return res.status(500).json({ success: false, message: "Unable to send verification code." }); }
});

app.post("/api/auth/forgot-password/verify", async (req, res) => {
  try {
    const { action_id, code, new_password } = req.body || {};
    if (!action_id || !code) return res.status(400).json({ success: false, message: "Action ID and verification code are required." });
    const cleanCode = String(code).trim();
    if (!/^\d{6}$/.test(cleanCode)) return res.status(400).json({ success: false, message: "Code must be 6 digits." });
    const cleanNew = String(new_password || "");
    if (cleanNew.length < 8) return res.status(400).json({ success: false, message: "New password must be at least 8 characters." });

    const { data: pending, error: fetchErr } = await supabase.from("pending_actions").select("*").eq("id", action_id).eq("action_type", "password_reset").maybeSingle();
    if (fetchErr || !pending) return res.status(404).json({ success: false, message: "Verification not found." });
    if (pending.status === "completed") return res.status(400).json({ success: false, message: "This verification has already been completed." });
    if (pending.status === "failed") return res.status(400).json({ success: false, message: "This verification has already failed." });
    if (Number(pending.attempts) >= 5) return res.status(429).json({ success: false, message: "Too many attempts. Please request a new code." });
    if (Date.now() > new Date(pending.expires_at).getTime()) return res.status(400).json({ success: false, message: "Verification code has expired." });

    const submittedHash = crypto.createHash("sha256").update(cleanCode).digest("hex");
    if (submittedHash !== pending.code_hash) {
      await supabase.from("pending_actions").update({ attempts: Number(pending.attempts) + 1 }).eq("id", pending.id);
      return res.status(400).json({ success: false, message: "Incorrect verification code." });
    }

    const { error: updateErr } = await supabase.auth.admin.updateUserById(pending.user_id, { password: cleanNew });
    if (updateErr) {
      console.error("FORGOT PASSWORD UPDATE ERROR:", updateErr);
      await supabase.from("pending_actions").update({ status: "failed" }).eq("id", pending.id);
      return res.status(500).json({ success: false, message: "Unable to update password." });
    }

    await supabase.from("pending_actions").update({ status: "completed", completed_at: new Date().toISOString() }).eq("id", pending.id);

    try {
      await supabase.from("notifications").insert({
        user_id: pending.user_id, title: "Password Reset",
        message: "Your CredMarkOne password was reset successfully.", type: "security"
      });
    } catch (e) { console.error(e); }

    return res.json({ success: true, message: "Password reset successfully." });
  } catch (error) { console.error("FORGOT PASSWORD VERIFY ERROR:", error); return res.status(500).json({ success: false, message: "Unable to reset password." }); }
});

/* =====================================================
   CHANGE LOGIN PASSWORD (with email OTP)
===================================================== */
app.post("/api/auth/change-password/send-otp", authenticate, async (req, res) => {
  try {
    const { current_password, new_password } = req.body || {};
    const cleanCurrent = String(current_password || "");
    const cleanNew = String(new_password || "");
    if (!cleanCurrent) return res.status(400).json({ success: false, message: "Current password is required." });
    if (cleanNew.length < 8) return res.status(400).json({ success: false, message: "New password must be at least 8 characters." });
    if (cleanCurrent === cleanNew) return res.status(400).json({ success: false, message: "New password must be different from current password." });

    const email = req.user.email;
    if (!email) return res.status(400).json({ success: false, message: "Unable to identify your email." });

    const authClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
    const { data: signInData, error: signInError } = await authClient.auth.signInWithPassword({ email, password: cleanCurrent });
    if (signInError || !signInData?.user) return res.status(401).json({ success: false, message: "Current password is incorrect." });

    const code = crypto.randomInt(100000, 1000000).toString();
    const codeHash = crypto.createHash("sha256").update(code).digest("hex");
    const expiresAt = new Date(Date.now() + CODE_EXPIRY).toISOString();

    const { data: pending, error: insertErr } = await supabase.from("pending_actions").insert({
      user_id: req.user.id, action_type: "password_change", payload: { new_password: cleanNew },
      description: "Change login password", code_hash: codeHash, expires_at: expiresAt, attempts: 0, status: "pending"
    }).select().single();

    if (insertErr || !pending) { console.error("PASSWORD OTP INSERT ERROR:", insertErr); return res.status(500).json({ success: false, message: "Unable to create password verification." }); }

    await sendOtpEmail(email, code, "CredMarkOne — Confirm your password change",
      `<div style="font-family:Arial,sans-serif;line-height:1.6;">
        <h2>CredMarkOne</h2>
        <p>You requested to change your login password. Enter this 6-digit code to confirm:</p>
        <div style="font-size:32px;font-weight:bold;letter-spacing:8px;margin:20px 0;">${code}</div>
        <p>This code expires in 10 minutes. If you did not request this, please contact support immediately.</p>
      </div>`
    );

    return res.status(201).json({ success: true, message: "Verification code sent to your email.", action_id: pending.id, expires_at: expiresAt });
  } catch (error) { console.error("PASSWORD OTP SEND ERROR:", error); return res.status(500).json({ success: false, message: "Unable to send verification code." }); }
});

app.post("/api/auth/change-password/verify", authenticate, async (req, res) => {
  try {
    const { action_id, code, current_password, new_password } = req.body || {};
    if (!action_id || !code) return res.status(400).json({ success: false, message: "Action ID and verification code are required." });
    const cleanCode = String(code).trim();
    if (!/^\d{6}$/.test(cleanCode)) return res.status(400).json({ success: false, message: "Code must be 6 digits." });

    const { data: pending, error: fetchErr } = await supabase.from("pending_actions").select("*").eq("id", action_id).eq("user_id", req.user.id).eq("action_type", "password_change").maybeSingle();
    if (fetchErr || !pending) return res.status(404).json({ success: false, message: "Verification not found." });
    if (pending.status === "completed") return res.status(400).json({ success: false, message: "This verification has already been completed." });
    if (pending.status === "failed") return res.status(400).json({ success: false, message: "This verification has already failed." });
    if (Number(pending.attempts) >= 5) return res.status(429).json({ success: false, message: "Too many attempts. Please request a new code." });
    if (Date.now() > new Date(pending.expires_at).getTime()) return res.status(400).json({ success: false, message: "Verification code has expired." });

    const submittedHash = crypto.createHash("sha256").update(cleanCode).digest("hex");
    if (submittedHash !== pending.code_hash) {
      await supabase.from("pending_actions").update({ attempts: Number(pending.attempts) + 1 }).eq("id", pending.id);
      return res.status(400).json({ success: false, message: "Incorrect verification code." });
    }

    const email = req.user.email;
    const authClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
    if (current_password) {
      const { data: checkSignIn, error: checkSignInErr } = await authClient.auth.signInWithPassword({ email, password: String(current_password) });
      if (checkSignInErr || !checkSignIn?.user) return res.status(401).json({ success: false, message: "Current password is incorrect." });
    }

    const finalNewPassword = String(new_password || pending.payload?.new_password || "");
    if (finalNewPassword.length < 8) return res.status(400).json({ success: false, message: "New password must be at least 8 characters." });

    const { error: updateErr } = await supabase.auth.admin.updateUserById(req.user.id, { password: finalNewPassword });
    if (updateErr) {
      console.error("PASSWORD UPDATE ERROR:", updateErr);
      await supabase.from("pending_actions").update({ status: "failed" }).eq("id", pending.id);
      return res.status(500).json({ success: false, message: "Unable to update password. Please try again." });
    }

    await supabase.from("pending_actions").update({ status: "completed", completed_at: new Date().toISOString() }).eq("id", pending.id);

    try {
      await supabase.from("notifications").insert({
        user_id: req.user.id, title: "Password Changed",
        message: "Your CredMarkOne login password was updated successfully.", type: "security"
      });
    } catch (e) { console.error(e); }

    return res.json({ success: true, message: "Password updated successfully." });
  } catch (error) { console.error("PASSWORD OTP VERIFY ERROR:", error); return res.status(500).json({ success: false, message: "Unable to update password." }); }
});

/* =====================================================
   STATEMENTS
===================================================== */
app.get("/api/statements", authenticate, async (req, res) => {
  try {
    const now = new Date();
    const statements = [];
    for (let i = 0; i < 3; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const label = d.toLocaleString("en-US", { month: "long", year: "numeric" });
      statements.push({
        id: `stmt-${d.getFullYear()}-${d.getMonth() + 1}`,
        label: `${label} Statement`,
        created_at: d.toISOString(),
        url: `/api/statements/${d.getFullYear()}/${d.getMonth() + 1}/download`
      });
    }
    return res.json({ success: true, statements });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to load statements" }); }
});

/* =====================================================
   REWARDS
===================================================== */
app.get("/api/rewards", authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const now = new Date();
    const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    const { data: profile } = await supabase.from("profiles").select("rewards_cash").eq("id", userId).maybeSingle();
    const { data: activity } = await supabase.from("rewards_activity").select("*").eq("user_id", userId).order("created_at", { ascending: false }).limit(30);
    const monthly = (activity || []).filter(a => new Date(a.created_at) >= new Date(startOfMonth));
    const totals = { travel: 0, dining: 0, entertainment: 0 };
    monthly.forEach(a => {
      const text = `${a.subtitle || ""} ${a.title || ""}`.toLowerCase();
      if (text.includes("transfer") || text.includes("travel")) totals.travel += Number(a.amount || 0);
      else if (text.includes("dining")) totals.dining += Number(a.amount || 0);
      else if (text.includes("entertainment")) totals.entertainment += Number(a.amount || 0);
    });
    const makeCat = (id, name, rate, max) => {
      const earned = Number((totals[id] || 0).toFixed(2));
      return { id, name, rate, earned, max, progress: max > 0 ? Math.min(100, Math.round((earned / max) * 100)) : 0 };
    };
    return res.json({
      success: true, rewards_cash: Number(profile?.rewards_cash ?? 0), auto_redeem_threshold: 25.00,
      categories: [makeCat("travel", "Travel", 5, 500), makeCat("dining", "Dining", 3, 300), makeCat("entertainment", "Entertainment", 2, 200)],
      offer: null,
      recent_activity: (activity || []).map(a => ({ title: a.title, subtitle: a.subtitle, amount: Number(a.amount || 0), created_at: a.created_at, type: a.type }))
    });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to load rewards" }); }
});

app.post("/api/rewards/redeem", authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const { data: profile } = await supabase.from("profiles").select("rewards_cash").eq("id", userId).maybeSingle();
    const rewardsCash = Number(profile?.rewards_cash ?? 0);
    if (rewardsCash < 1) return res.status(400).json({ success: false, message: "No rewards cash available to redeem" });

    const { data: account } = await supabase.from("accounts").select("*").eq("user_id", userId).eq("account_type", "savings").maybeSingle();
    if (!account) return res.status(404).json({ success: false, message: "Savings account not found" });

    const { data: balance } = await supabase.from("account_balances").select("*").eq("account_id", account.id).maybeSingle();
    const newBalance = Number(balance?.available_balance || 0) + rewardsCash;

    await supabase.from("account_balances").update({ available_balance: newBalance, ledger_balance: newBalance }).eq("account_id", account.id);
    await supabase.from("profiles").update({ rewards_cash: 0 }).eq("id", userId);

    const reference = generateReference("RWD");
    await supabase.from("transactions").insert({
      user_id: userId, account_id: account.id, account_number: account.account_number,
      amount: rewardsCash, type: "Rewards Redemption", direction: "in",
      description: "Rewards cash redeemed to savings", status: "completed", reference
    });

    try {
      await supabase.from("rewards_activity").insert({ user_id: userId, title: "Cash redemption", subtitle: "Statement credit", amount: -rewardsCash, type: "redeem" });
    } catch (e) { console.error("REWARDS REDEEM LOG ERROR:", e); }

    return res.json({ success: true, message: `Redeemed ${formatMoneyServer(rewardsCash)} to savings`, redeemed: rewardsCash, new_balance: newBalance });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to redeem rewards" }); }
});

/* =====================================================
   CREDIT SCORE
===================================================== */
app.get("/api/credit-score", authenticate, async (req, res) => {
  try {
    const { data: profile } = await supabase.from("profiles").select("credit_score, credit_score_updated_at").eq("id", req.user.id).maybeSingle();
    if (!profile || profile.credit_score === null || profile.credit_score === undefined) {
      return res.json({ success: true, score: null, status: "Not available", updated_at: null, details: "Your credit score will appear here once available." });
    }
    const score = Number(profile.credit_score);
    const status = score >= 750 ? "Very Good" : score >= 700 ? "Good" : score >= 650 ? "Fair" : "Needs Improvement";
    return res.json({
      success: true, score, status,
      updated_at: profile.credit_score_updated_at || null,
      details: score >= 750
        ? "Your score is in the Very Good range. Keep credit utilization under 30% and make on-time payments."
        : "Keep credit utilization under 30% and make on-time payments to improve your score."
    });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to load credit score" }); }
});

/* =====================================================
   VIRTUAL CARD
===================================================== */
app.post("/api/cards/virtual", authenticate, async (req, res) => {
  try {
    const { account_id } = req.body || {};
    const { data: account } = await supabase.from("accounts").select("*").eq("user_id", req.user.id).eq("id", account_id).maybeSingle();
    if (!account) return res.status(404).json({ success: false, message: "Account not found" });
    const cardDetails = generateCardDetails();
    return res.json({
      success: true,
      virtual_card: {
        card_number: cardDetails.card_number, last_four: cardDetails.last_four,
        expiry_month: cardDetails.expiry_month, expiry_year: cardDetails.expiry_year,
        cvv: cardDetails.cvv, brand: "Visa",
        account_label: account.account_name || account.account_type
      }
    });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to generate virtual card" }); }
});

/* =====================================================
   ACCOUNTS
===================================================== */
app.get("/api/accounts", authenticate, async (req, res) => {
  try {
    const { data: accounts, error: accountsError } = await supabase.from("accounts").select("*").eq("user_id", req.user.id);
    if (accountsError) return res.status(500).json({ success: false, message: accountsError.message });
    const accountList = accounts || [];
    const accountIds = accountList.map(account => account.id).filter(Boolean);
    let balances = [];
    if (accountIds.length) {
      const { data, error } = await supabase.from("account_balances").select("*").in("account_id", accountIds);
      if (error) return res.status(500).json({ success: false, message: error.message });
      balances = data || [];
    }
    const balanceMap = new Map(balances.map(b => [b.account_id, b]));
    const result = accountList.map(account => ({
      ...account,
      account_balances: balanceMap.has(account.id) ? [balanceMap.get(account.id)] : []
    }));
    return res.json({ success: true, accounts: result, account_limit: MAX_ACCOUNTS_PER_USER });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to load accounts" }); }
});

app.get("/api/accounts/:id", authenticate, async (req, res) => {
  try {
    const { data: account, error: accountError } = await supabase.from("accounts").select("*").eq("id", req.params.id).eq("user_id", req.user.id).maybeSingle();
    if (accountError || !account) return res.status(404).json({ success: false, message: "Account not found" });
    const { data: balance, error: balanceError } = await supabase.from("account_balances").select("*").eq("account_id", account.id).maybeSingle();
    if (balanceError) return res.status(500).json({ success: false, message: balanceError.message });
    return res.json({ success: true, account: { ...account, account_balances: balance ? [balance] : [] } });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to load account" }); }
});

/* =====================================================
   TRANSACTIONS
===================================================== */
app.get("/api/transactions", authenticate, async (req, res) => {
  try {
    const { data, error } = await supabase.from("transactions").select("*").eq("user_id", req.user.id).order("created_at", { ascending: false });
    if (error) return res.status(500).json({ success: false, message: error.message });

    const { data: transfers } = await supabase.from("transfers")
      .select("id, reference, amount, recipient_name, recipient_bank_name, recipient_account_number, recipient_swift_code, recipient_routing_number, description, created_at, status")
      .eq("sender_user_id", req.user.id);

    const enrichedTransactions = (data || []).map(tx => {
      const matchingTransfer = (transfers || []).find(t => {
        const txTime = new Date(tx.created_at).getTime();
        const trfTime = new Date(t.created_at).getTime();
        const timeDiff = Math.abs(txTime - trfTime);
        const sameAmount = Math.abs(Number(tx.amount) - Number(t.amount)) < 0.01;
        return sameAmount && timeDiff < 60000;
      });
      if (matchingTransfer) {
        return {
          ...tx,
          recipient_name: matchingTransfer.recipient_name || tx.recipient_name,
          recipient_bank_name: matchingTransfer.recipient_bank_name || tx.recipient_bank_name,
          recipient_account_number: matchingTransfer.recipient_account_number || tx.recipient_account_number,
          recipient_swift_code: matchingTransfer.recipient_swift_code || tx.recipient_swift_code,
          recipient_routing_number: matchingTransfer.recipient_routing_number || tx.recipient_routing_number,
          description: matchingTransfer.description || tx.description,
          reference: matchingTransfer.reference || tx.reference
        };
      }
      return tx;
    });

    return res.json({ success: true, transactions: enrichedTransactions });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to load transactions" }); }
});

app.get("/api/transactions/upcoming", authenticate, async (req, res) => {
  try { return res.json({ success: true, count: 0, upcoming: [] }); }
  catch (error) { return res.status(500).json({ success: false, message: "Unable to load upcoming transactions" }); }
});

/* =====================================================
   BENEFICIARIES
===================================================== */
function normalizeBeneficiaryKey(b) {
  const bank = String(b.bank_name || "").trim().toLowerCase();
  const acct = String(b.account_number || b.account_identifier || "").trim().toLowerCase();
  const name = String(b.account_name || b.name || "").trim().toLowerCase();
  return { bank, acct, name };
}

app.get("/api/beneficiaries", authenticate, async (req, res) => {
  try {
    const { data, error } = await supabase.from("beneficiaries").select("*").eq("user_id", req.user.id).order("created_at", { ascending: false });
    if (error) return res.status(500).json({ success: false, message: error.message });
    return res.json({ success: true, beneficiaries: data || [] });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to load beneficiaries" }); }
});

app.post("/api/beneficiaries", authenticate, async (req, res) => {
  try {
    const { name, account_name, bank_name, account_number, account_identifier, swift_code, routing_number, account_type, currency } = req.body || {};
    const recipientName = String(name || account_name || "").trim();
    const bankName = String(bank_name || "").trim();
    const accountNumber = String(account_number || account_identifier || "").trim();
    const swift = String(swift_code || "").trim().toUpperCase();
    const routing = String(routing_number || "").trim();

    if (!recipientName || !bankName || !accountNumber) return res.status(400).json({ success: false, message: "Recipient name, bank name, and account number are required" });

    const { data: existingList, error: existingErr } = await supabase.from("beneficiaries").select("*").eq("user_id", req.user.id);

    if (!existingErr && Array.isArray(existingList)) {
      const incomingKey = { bank: bankName.toLowerCase(), acct: accountNumber.toLowerCase(), name: recipientName.toLowerCase() };
      const duplicate = existingList.find(b => {
        const k = normalizeBeneficiaryKey(b);
        const sameAcctAndBank = k.bank === incomingKey.bank && k.acct === incomingKey.acct;
        const sameAcctAndName = k.acct === incomingKey.acct && k.name === incomingKey.name;
        return sameAcctAndBank || sameAcctAndName;
      });

      if (duplicate) {
        const updates = {
          name: recipientName, account_name: recipientName, bank_name: bankName,
          account_identifier: accountNumber, account_number: accountNumber,
          swift_code: swift || duplicate.swift_code || null,
          routing_number: routing || duplicate.routing_number || null
        };
        let updated = null;
        let updateErr = null;
        {
          const r = await supabase.from("beneficiaries").update(updates).eq("id", duplicate.id).eq("user_id", req.user.id).select().maybeSingle();
          updated = r.data; updateErr = r.error;
        }
        if (updateErr && /column|schema/i.test(updateErr.message || "")) {
          const basicUpdates = {
            name: recipientName, bank_name: bankName, account_identifier: accountNumber,
            account_type: account_type || duplicate.account_type || "checking"
          };
          const r2 = await supabase.from("beneficiaries").update(basicUpdates).eq("id", duplicate.id).eq("user_id", req.user.id).select().maybeSingle();
          updated = r2.data;
        }
        return res.status(200).json({ success: true, already_exists: true, message: "Beneficiary already exists — updated", beneficiary: updated || duplicate });
      }
    }

    let finalCurrency = currency;
    if (!finalCurrency) finalCurrency = await getUserCurrency(req.user.id);

    const payload = {
      user_id: req.user.id, name: recipientName, bank_name: bankName,
      account_identifier: accountNumber, account_type: account_type || "checking",
      currency: String(finalCurrency).toUpperCase(), account_name: recipientName,
      account_number: accountNumber, swift_code: swift || null, routing_number: routing || null
    };

    let { data, error } = await supabase.from("beneficiaries").insert(payload).select().single();
    if (error && /column|schema/i.test(error.message || "")) {
      const basicPayload = {
        user_id: req.user.id, name: recipientName, bank_name: bankName,
        account_identifier: accountNumber, account_type: account_type || "checking"
      };
      const retry = await supabase.from("beneficiaries").insert(basicPayload).select().single();
      data = retry.data; error = retry.error;
    }
    if (error) return res.status(400).json({ success: false, message: error.message });

    return res.status(201).json({ success: true, message: "Beneficiary added successfully", beneficiary: data });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to create beneficiary" }); }
});

app.put("/api/beneficiaries/:id", authenticate, async (req, res) => {
  try {
    const { id } = req.params;
    const { name, account_name, bank_name, account_number, account_identifier, swift_code, routing_number, account_type } = req.body || {};
    const updates = {};
    if (name || account_name) {
      updates.name = String(name || account_name).trim();
      updates.account_name = String(name || account_name).trim();
    }
    if (bank_name) updates.bank_name = String(bank_name).trim();
    if (account_number || account_identifier) {
      const acct = String(account_number || account_identifier).trim();
      updates.account_identifier = acct;
      updates.account_number = acct;
    }
    if (account_type) updates.account_type = account_type;
    if (swift_code !== undefined) updates.swift_code = String(swift_code || "").trim().toUpperCase() || null;
    if (routing_number !== undefined) updates.routing_number = String(routing_number || "").trim() || null;

    if (Object.keys(updates).length === 0) return res.status(400).json({ success: false, message: "No fields to update" });

    let { data, error } = await supabase.from("beneficiaries").update(updates).eq("id", id).eq("user_id", req.user.id).select().maybeSingle();
    if (error && /column|schema/i.test(error.message || "")) {
      const basic = { name: updates.name, bank_name: updates.bank_name, account_identifier: updates.account_identifier, account_type: updates.account_type };
      Object.keys(basic).forEach(k => basic[k] === undefined && delete basic[k]);
      const retry = await supabase.from("beneficiaries").update(basic).eq("id", id).eq("user_id", req.user.id).select().maybeSingle();
      data = retry.data; error = retry.error;
    }
    if (error) return res.status(400).json({ success: false, message: error.message });
    if (!data) return res.status(404).json({ success: false, message: "Beneficiary not found" });
    return res.json({ success: true, message: "Beneficiary updated", beneficiary: data });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to update beneficiary" }); }
});

app.delete("/api/beneficiaries/:id", authenticate, async (req, res) => {
  try {
    const { error } = await supabase.from("beneficiaries").delete().eq("id", req.params.id).eq("user_id", req.user.id);
    if (error) return res.status(400).json({ success: false, message: error.message });
    return res.json({ success: true, message: "Beneficiary deleted" });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to delete beneficiary" }); }
});

/* =====================================================
   IMF CODE VALIDATION
===================================================== */
app.post("/api/transfers/verify-imf", authenticate, async (req, res) => {
  try {
    const { code } = req.body || {};
    const submitted = String(code || "").trim();
    if (!/^\d{6}$/.test(submitted)) return res.status(400).json({ success: false, message: "Please enter a valid 6-digit IMF code." });
    await ensureGlobalVerificationCodes();
    const { data: row } = await supabase.from("verification_codes").select("code").eq("code_type", "imf").is("user_id", null).maybeSingle();
    if (!row || !row.code) return res.status(400).json({ success: false, message: "IMF code is not configured." });
    if (submitted !== String(row.code).trim()) return res.status(403).json({ success: false, message: "Incorrect IMF code. Please try again." });
    return res.json({ success: true, valid: true, message: "IMF code verified" });
  } catch (error) { console.error("VERIFY IMF ERROR:", error); return res.status(500).json({ success: false, message: "Unable to verify IMF code" }); }
});

/* =====================================================
   EXTERNAL TRANSFER
===================================================== */
app.post("/api/transfers", authenticate, async (req, res) => {
  try {
    const { recipient_name, recipient_bank_name, recipient_swift_code, recipient_routing_number, recipient_account_number, amount, description, from_account_id } = req.body || {};
    if (!recipient_name || !recipient_bank_name || !recipient_account_number || amount === undefined || amount === null) {
      return res.status(400).json({ success: false, message: "Recipient name, bank, account number and amount are required" });
    }
    const cleanSwift = recipient_swift_code ? String(recipient_swift_code).trim().toUpperCase() : null;
    const cleanRouting = recipient_routing_number ? String(recipient_routing_number).trim() : null;
    if (!cleanSwift && !cleanRouting) return res.status(400).json({ success: false, message: "Either SWIFT or routing number required" });

    const transferAmount = Number(amount);
    if (!Number.isFinite(transferAmount) || transferAmount <= 0) return res.status(400).json({ success: false, message: "Invalid transfer amount" });

    const { data: userAccounts, error: accountsError } = await supabase.from("accounts").select("*").eq("user_id", req.user.id);
    if (accountsError || !userAccounts || userAccounts.length === 0) return res.status(404).json({ success: false, message: "No accounts found" });

    let account = null;
    if (from_account_id) {
      account = userAccounts.find(a => a.id === from_account_id);
      if (!account) return res.status(404).json({ success: false, message: "Selected source account not found" });
    } else {
      const checkingAcc = userAccounts.find(a => String(a.account_type || "").toLowerCase() === "checking");
      if (checkingAcc) {
        const { data: chkBal } = await supabase.from("account_balances").select("available_balance").eq("account_id", checkingAcc.id).maybeSingle();
        if (Number(chkBal?.available_balance || 0) >= transferAmount) account = checkingAcc;
      }
      if (!account) {
        for (const candidate of userAccounts) {
          const { data: cBal } = await supabase.from("account_balances").select("available_balance").eq("account_id", candidate.id).maybeSingle();
          if (Number(cBal?.available_balance || 0) >= transferAmount) { account = candidate; break; }
        }
      }
      if (!account) account = checkingAcc || userAccounts[0];
    }

    if (isSuspendedValue(account.status)) return res.status(403).json({ success: false, message: "Transfer failed, pls contact support service." });

    const { data: balance, error: balanceError } = await supabase.from("account_balances").select("*").eq("account_id", account.id).maybeSingle();
    if (balanceError || !balance) return res.status(404).json({ success: false, message: "Account balance not found" });

    const availableBalance = Number(balance.available_balance || 0);
    if (availableBalance < transferAmount) {
      return res.status(400).json({ success: false, message: `Insufficient funds. Available: ${formatMoneyForCurrency(availableBalance, account.currency || "USD")}` });
    }

    const TRANSFER_LIMIT = 5000000;
    const now = new Date();
    const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0)).toISOString();
    const startOfNextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0)).toISOString();

    const { data: monthlyTransfers } = await supabase.from("transfers").select("amount").eq("sender_user_id", req.user.id).eq("status", "completed").gte("created_at", startOfMonth).lt("created_at", startOfNextMonth);
    const totalSentThisMonth = (monthlyTransfers || []).reduce((sum, tx) => sum + Number(tx.amount), 0);
    if (totalSentThisMonth + transferAmount > TRANSFER_LIMIT) {
      const remaining = TRANSFER_LIMIT - totalSentThisMonth;
      return res.status(400).json({ success: false, message: `Transfer limit exceeded. You have ${formatMoneyForCurrency(remaining, account.currency || "USD")} remaining.` });
    }

    const reference = generateReference("TRF");
    const { data: transfer, error: transferError } = await supabase.from("transfers").insert({
      sender_user_id: req.user.id, sender_account_id: account.id, amount: transferAmount,
      currency: account.currency || "USD", reference, status: "pending", description: description || "",
      recipient_name: String(recipient_name).trim(), recipient_bank_name: String(recipient_bank_name).trim(),
      recipient_swift_code: cleanSwift, recipient_routing_number: cleanRouting,
      recipient_account_number: String(recipient_account_number).trim()
    }).select().single();

    if (transferError) return res.status(400).json({ success: false, message: "Unable to initiate transfer" });

    const verificationCode = crypto.randomInt(100000, 1000000).toString();
    const codeHash = crypto.createHash("sha256").update(verificationCode).digest("hex");
    const expiresAt = new Date(Date.now() + CODE_EXPIRY).toISOString();

    const { error: verificationError } = await supabase.from("transfer_verifications").insert({
      user_id: req.user.id, transfer_id: transfer.id, code_hash: codeHash, expires_at: expiresAt, attempts: 0
    });
    if (verificationError) {
      await supabase.from("transfers").delete().eq("id", transfer.id);
      return res.status(500).json({ success: false, message: "Unable to create transfer verification" });
    }

    await sendOtpEmail(req.user.email, verificationCode, "CredMarkOne Transfer Verification");

    return res.status(201).json({
      success: true, message: "Transfer verification required",
      transfer: {
        id: transfer.id, reference: transfer.reference, amount: transfer.amount,
        currency: transfer.currency, status: transfer.status,
        sender_account_id: account.id, sender_account_label: account.account_name || account.account_type,
        description: transfer.description || `External transfer to ${transfer.recipient_bank_name}`,
        recipient_name: transfer.recipient_name, recipient_bank_name: transfer.recipient_bank_name,
        recipient_account_number: transfer.recipient_account_number,
        recipient_swift_code: transfer.recipient_swift_code,
        recipient_routing_number: transfer.recipient_routing_number
      },
      verification: { required: true, expires_at: expiresAt }
    });
  } catch (error) { console.error("TRANSFER ERROR:", error); return res.status(500).json({ success: false, message: "Unable to process transfer" }); }
});

app.post("/api/transfers/verify", authenticate, async (req, res) => {
  try {
    const { transfer_id, code } = req.body || {};
    if (!transfer_id || !code) return res.status(400).json({ success: false, message: "Transfer ID and verification code are required" });
    const verificationCode = String(code).trim();
    if (!/^\d{6}$/.test(verificationCode)) return res.status(400).json({ success: false, message: "Verification code must be 6 digits" });

    const { data: transfer, error: transferError } = await supabase.from("transfers").select("*").eq("id", transfer_id).eq("sender_user_id", req.user.id).maybeSingle();
    if (transferError || !transfer) return res.status(404).json({ success: false, message: "Transfer not found" });
    if (transfer.status !== "pending") return res.status(400).json({ success: false, message: "This transfer is no longer awaiting verification" });

    const { data: verification, error: verificationError } = await supabase.from("transfer_verifications").select("*").eq("transfer_id", transfer_id).eq("user_id", req.user.id).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (verificationError || !verification) return res.status(404).json({ success: false, message: "Transfer verification not found" });
    if (verification.verified_at) return res.status(400).json({ success: false, message: "Already used" });
    if (Number(verification.attempts) >= 5) return res.status(429).json({ success: false, message: "Too many attempts" });
    if (Date.now() > new Date(verification.expires_at).getTime()) return res.status(400).json({ success: false, message: "Code expired" });

    const submittedHash = crypto.createHash("sha256").update(verificationCode).digest("hex");
    const codeMatches = crypto.timingSafeEqual(Buffer.from(submittedHash, "utf8"), Buffer.from(verification.code_hash, "utf8"));
    if (!codeMatches) {
      await supabase.from("transfer_verifications").update({ attempts: Number(verification.attempts) + 1 }).eq("id", verification.id);
      return res.status(400).json({ success: false, message: "Incorrect verification code" });
    }

    const now = new Date().toISOString();
    let senderAcc = null;
    if (transfer.sender_account_id) {
      const { data: acc } = await supabase.from("accounts").select("id, account_name, account_type").eq("id", transfer.sender_account_id).eq("user_id", req.user.id).maybeSingle();
      senderAcc = acc;
    }
    if (!senderAcc) {
      const { data: acc } = await supabase.from("accounts").select("id, account_name, account_type").eq("user_id", req.user.id).eq("account_type", "checking").maybeSingle();
      senderAcc = acc;
    }
    if (!senderAcc) return res.status(404).json({ success: false, message: "Source account not found" });

    const { data: senderBal } = await supabase.from("account_balances").select("available_balance").eq("account_id", senderAcc.id).maybeSingle();
    const currentBal = Number(senderBal?.available_balance || 0);
    if (currentBal < Number(transfer.amount)) return res.status(400).json({ success: false, message: "Insufficient funds" });

    const newBalance = Number((currentBal - Number(transfer.amount)).toFixed(2));

    await supabase.from("account_balances").update({ available_balance: newBalance, ledger_balance: newBalance, updated_at: now }).eq("account_id", senderAcc.id);

    await supabase.from("transactions").insert({
      user_id: req.user.id, account_id: senderAcc.id, amount: transfer.amount,
      type: "Transfer Out", direction: "out",
      description: transfer.description || `External transfer to ${transfer.recipient_bank_name}`,
      status: "completed", reference: transfer.reference,
      recipient_name: transfer.recipient_name, recipient_bank_name: transfer.recipient_bank_name,
      recipient_account_number: transfer.recipient_account_number,
      recipient_swift_code: transfer.recipient_swift_code,
      recipient_routing_number: transfer.recipient_routing_number
    });

    await supabase.from("transfer_verifications").update({ verified_at: now }).eq("id", verification.id);
    const { data: updatedTransfer } = await supabase.from("transfers").update({ status: "completed" }).eq("id", transfer_id).select().single();
    const rewardEarned = await creditExternalTransferCashback(req.user.id, transfer.amount);

    return res.status(200).json({
      success: true, message: "Transfer verification successful", reward_earned: rewardEarned,
      transfer: {
        id: updatedTransfer.id, reference: updatedTransfer.reference, amount: updatedTransfer.amount,
        currency: updatedTransfer.currency, status: updatedTransfer.status,
        created_at: updatedTransfer.created_at,
        description: updatedTransfer.description || `External transfer to ${updatedTransfer.recipient_bank_name}`,
        recipient_name: updatedTransfer.recipient_name,
        recipient_bank_name: updatedTransfer.recipient_bank_name,
        recipient_account_number: updatedTransfer.recipient_account_number,
        recipient_swift_code: updatedTransfer.recipient_swift_code,
        recipient_routing_number: updatedTransfer.recipient_routing_number
      }
    });
  } catch (error) { console.error("TRANSFER VERIFY ERROR:", error); return res.status(500).json({ success: false, message: "Unable to verify transfer" }); }
});

/* =====================================================
   CARDS
===================================================== */
app.post("/api/cards/issue", authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const { card_type, card_name, fee, initial_deposit } = req.body || {};
    const depositAmount = Number(initial_deposit);
    const cardFee = Number(fee);

    if (!Number.isFinite(depositAmount) || depositAmount <= 0) return res.status(400).json({ success: false, message: "Invalid initial deposit amount" });

    const { data: account, error: accountError } = await supabase.from("accounts").select("*").eq("user_id", userId).eq("account_type", "checking").maybeSingle();
    if (accountError || !account) return res.status(404).json({ success: false, message: "Checking account not found" });

    const { data: balance, error: balanceError } = await supabase.from("account_balances").select("*").eq("account_id", account.id).maybeSingle();
    if (balanceError || !balance) return res.status(404).json({ success: false, message: "Account balance not found" });

    const currentBalance = Number(balance.available_balance);
    const totalDeduction = depositAmount + cardFee;
    const userCurrency = account.currency || (await getUserCurrency(userId));

    if (currentBalance < totalDeduction) {
      return res.status(400).json({ success: false, message: `Insufficient funds. Need ${formatMoneyForCurrency(totalDeduction, userCurrency)}.` });
    }

    const cardDetails = generateCardDetails();
    const { data: newCard, error: cardError } = await supabase.from("cards").insert({
      user_id: userId, account_id: account.id, card_number: cardDetails.card_number,
      last_four: cardDetails.last_four, expiry_month: cardDetails.expiry_month,
      expiry_year: cardDetails.expiry_year, cvv: cardDetails.cvv,
      card_type: card_type || "debit", brand: "Visa", status: "active", balance: depositAmount
    }).select().single();

    if (cardError) { console.error("CARD ISSUE ERROR:", cardError); return res.status(500).json({ success: false, message: "Failed to create card record" }); }

    await supabase.from("account_balances").update({ available_balance: currentBalance - totalDeduction, updated_at: new Date().toISOString() }).eq("account_id", account.id);

    await supabase.from("transactions").insert({
      user_id: userId, account_id: account.id, account_number: account.account_number,
      amount: totalDeduction, type: "Card Issuance", direction: "out",
      description: `Issuance of ${card_name || "New Card"}`, status: "completed", reference: generateReference("CRD")
    });

    return res.status(201).json({ success: true, message: "Card issued successfully", card: newCard });
  } catch (error) { console.error("CARD ISSUE EXCEPTION:", error); return res.status(500).json({ success: false, message: "Unable to issue card" }); }
});

app.get("/api/cards", authenticate, async (req, res) => {
  try {
    const { data: existingCards, error: fetchError } = await supabase.from("cards").select("*").eq("user_id", req.user.id).order("created_at", { ascending: false });
    if (fetchError) return res.status(500).json({ success: false, message: fetchError.message });
    if (existingCards && existingCards.length > 0) return res.json({ success: true, cards: existingCards });

    const { data: account } = await supabase.from("accounts").select("id").eq("user_id", req.user.id).eq("account_type", "checking").maybeSingle();
    if (!account) return res.status(404).json({ success: false, message: "No checking account found" });

    const cardDetails = generateCardDetails();
    const { data: newCard, error: createError } = await supabase.from("cards").insert({
      user_id: req.user.id, account_id: account.id, card_number: cardDetails.card_number,
      last_four: cardDetails.last_four, expiry_month: cardDetails.expiry_month,
      expiry_year: cardDetails.expiry_year, cvv: cardDetails.cvv,
      card_type: "debit", brand: "Visa", status: "active", balance: 0
    }).select().single();

    if (createError) return res.status(500).json({ success: false, message: "Failed to create card" });
    return res.json({ success: true, cards: [newCard] });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to load cards" }); }
});

/* =====================================================
   NOTIFICATIONS
===================================================== */
app.get("/api/notifications", authenticate, async (req, res) => {
  try {
    const { data, error } = await supabase.from("notifications").select("*").eq("user_id", req.user.id).order("created_at", { ascending: false });
    if (error) return res.status(500).json({ success: false, message: error.message });
    return res.json({ success: true, notifications: data || [] });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to load notifications" }); }
});

app.patch("/api/notifications/:id/read", authenticate, async (req, res) => {
  try {
    const { data, error } = await supabase.from("notifications").update({ read_at: new Date().toISOString() }).eq("id", req.params.id).eq("user_id", req.user.id).select().maybeSingle();
    if (error || !data) return res.status(404).json({ success: false, message: "Notification not found" });
    return res.json({ success: true, notification: data });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to update notification" }); }
});

/* =====================================================
   ADMIN STATS
===================================================== */
app.get("/api/admin/stats", authenticateAdmin, async (req, res) => {
  try {
    const { count: users } = await supabase
      .from("profiles")
      .select("*", { count: "exact", head: true })
      .eq("is_admin", false)
      .eq("registration_status", "verified");

    const { count: accounts } = await supabase.from("accounts").select("*", { count: "exact", head: true });
    const { count: pendingWithdrawals } = await supabase.from("withdrawals").select("*", { count: "exact", head: true }).eq("status", "pending");
    const { count: pendingTransfers } = await supabase.from("transfers").select("*", { count: "exact", head: true }).in("status", ["pending", "processing"]);
    const { count: pendingLoans } = await supabase.from("loans").select("*", { count: "exact", head: true }).eq("status", "pending");
    const { count: pendingRegistrations } = await supabase.from("profiles").select("*", { count: "exact", head: true }).eq("is_admin", false).eq("registration_status", "pending");

    return res.json({
      success: true,
      stats: {
        users: users || 0,
        accounts: accounts || 0,
        pending_withdrawals: pendingWithdrawals || 0,
        pending_transfers: pendingTransfers || 0,
        pending_loans: pendingLoans || 0,
        pending_registrations: pendingRegistrations || 0
      }
    });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to load admin statistics", error: error.message }); }
});

/* =====================================================
   ADMIN SINGLE USER
===================================================== */
app.get("/api/admin/users/:id", authenticateAdmin, async (req, res) => {
  try {
    const userId = req.params.id;
    const { data: profile, error: profileError } = await supabase.from("profiles").select("*").eq("id", userId).maybeSingle();
    if (profileError || !profile) return res.status(404).json({ success: false, message: "User not found" });

    let authUser = null;
    try { const { data } = await supabase.auth.admin.getUserById(userId); authUser = data?.user || null; } catch (error) { console.error(error); }

    let address = null;
    try { const { data } = await supabase.from("customer_addresses").select("*").eq("user_id", userId).limit(1); address = data?.[0] || null; } catch (error) { console.error(error); }

    const { data: accounts, error: accountsError } = await supabase.from("accounts").select("*").eq("user_id", userId);
    if (accountsError) return res.status(500).json({ success: false, message: accountsError.message });

    const accountList = accounts || [];
    const accountIds = accountList.map(account => account.id).filter(Boolean);
    let balances = [];
    if (accountIds.length) {
      const { data } = await supabase.from("account_balances").select("*").in("account_id", accountIds);
      balances = data || [];
    }

    const balanceMap = new Map(balances.map(b => [b.account_id, b]));
    const accountsWithBalances = accountList.map(account => ({
      ...account,
      account_balances: balanceMap.has(account.id) ? [balanceMap.get(account.id)] : []
    }));

    let cards = [];
    try { const result = await supabase.from("cards").select("*").eq("user_id", userId); if (!result.error) cards = result.data || []; } catch (error) { console.error(error); }

    const checkingAccount = accountsWithBalances.find(a => String(a.account_type || "").toLowerCase() === "checking");
    const savingsAccount = accountsWithBalances.find(a => ["savings", "saving"].includes(String(a.account_type || "").toLowerCase()));
    const checkingBalance = Number(checkingAccount?.account_balances?.[0]?.available_balance ?? 0);
    const savingsBalance = Number(savingsAccount?.account_balances?.[0]?.available_balance ?? 0);
    const cardBalance = Number(cards[0]?.balance ?? 0);
    const fullName = [profile.first_name, profile.surname].filter(Boolean).join(" ").trim();

    return res.json({
      success: true,
      profile: { ...profile, avatar_url: await getProfileAvatarUrl(profile.avatar_path), full_name: fullName || "Unnamed User", email: authUser?.email || profile.email || "No email" },
      address, accounts: accountsWithBalances, cards,
      balances: { checking: checkingBalance, savings: savingsBalance, card: cardBalance }
    });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to load user", error: error.message }); }
});

/* =====================================================
   ADMIN BALANCE UPDATE
===================================================== */
app.put("/api/admin/users/:id/balances", authenticateAdmin, async (req, res) => {
  try {
    const userId = req.params.id;
    const { checking_balance, savings_balance, card_balance } = req.body || {};
    const checking = Number(checking_balance);
    const savings = Number(savings_balance);
    const card = Number(card_balance);

    if (!Number.isFinite(checking) || !Number.isFinite(savings) || !Number.isFinite(card)) return res.status(400).json({ success: false, message: "Invalid balance amount" });
    if (checking < 0 || savings < 0 || card < 0) return res.status(400).json({ success: false, message: "Balance cannot be negative" });

    const { data: profile, error: profileError } = await supabase.from("profiles").select("id, is_admin").eq("id", userId).maybeSingle();
    if (profileError || !profile) return res.status(404).json({ success: false, message: "User not found" });
    if (isAdminValue(profile.is_admin)) return res.status(403).json({ success: false, message: "Admin balances cannot be modified here" });

    const { data: accounts, error: accountsError } = await supabase.from("accounts").select("*").eq("user_id", userId);
    if (accountsError) return res.status(500).json({ success: false, message: accountsError.message });

    const checkingAccount = (accounts || []).find(account => String(account.account_type || "").toLowerCase() === "checking");
    let savingsAccount = (accounts || []).find(account => ["savings", "saving"].includes(String(account.account_type || "").toLowerCase()));
    if (!checkingAccount) return res.status(400).json({ success: false, message: "Checking account not found" });

    const { data: existingCheckingBalance } = await supabase.from("account_balances").select("*").eq("account_id", checkingAccount.id).maybeSingle();
    if (existingCheckingBalance) {
      await supabase.from("account_balances").update({ available_balance: checking, ledger_balance: checking, updated_at: new Date().toISOString() }).eq("account_id", checkingAccount.id);
    } else {
      await supabase.from("account_balances").insert({ account_id: checkingAccount.id, available_balance: checking, ledger_balance: checking });
    }

    if (savingsAccount) {
      const { data: existingSavingsBalance } = await supabase.from("account_balances").select("*").eq("account_id", savingsAccount.id).maybeSingle();
      if (existingSavingsBalance) {
        await supabase.from("account_balances").update({ available_balance: savings, ledger_balance: savings, updated_at: new Date().toISOString() }).eq("account_id", savingsAccount.id);
      } else {
        await supabase.from("account_balances").insert({ account_id: savingsAccount.id, available_balance: savings, ledger_balance: savings });
      }
    } else {
      const accountNumber = await generateAccountNumber();
      const { data: newSavings, error: savingsAccountError } = await supabase.from("accounts").insert({
        user_id: userId, account_number: accountNumber, account_type: "savings", currency: "USD", status: "active"
      }).select().single();
      if (savingsAccountError || !newSavings) return res.status(500).json({ success: false, message: savingsAccountError?.message || "Unable to create savings" });
      savingsAccount = newSavings;
      await supabase.from("account_balances").insert({ account_id: newSavings.id, available_balance: savings, ledger_balance: savings });
    }

    const { data: existingCard } = await supabase.from("cards").select("*").eq("user_id", userId).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (existingCard) {
      await supabase.from("cards").update({ balance: card, updated_at: new Date().toISOString() }).eq("id", existingCard.id);
    } else {
      await supabase.from("cards").insert({ user_id: userId, account_id: checkingAccount.id, balance: card, card_type: "debit", brand: "Visa", last_four: "0000", status: "active" });
    }

    return res.json({ success: true, message: "User balances updated successfully", balances: { checking, savings, card } });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to update user balances", error: error.message }); }
});

/* =====================================================
   ADMIN PHOTO UPDATE
===================================================== */
app.post("/api/admin/users/:id/photo", authenticateAdmin, async (req, res) => {
  try {
    const userId = req.params.id;
    const { image } = req.body || {};
    if (!image || typeof image !== "string") return res.status(400).json({ success: false, message: "Profile photo is required" });

    const match = image.match(/^data:(image\/jpeg|image\/jpg|image\/png|image\/webp);base64,([A-Za-z0-9+/=]+)$/);
    if (!match) return res.status(400).json({ success: false, message: "Invalid profile photo format" });

    const extMap = { "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp" };
    const ext = extMap[match[1]];
    const contentType = match[1] === "image/jpg" ? "image/jpeg" : match[1];
    const imageBuffer = Buffer.from(match[2], "base64");

    if (!imageBuffer.length) return res.status(400).json({ success: false, message: "Profile photo is empty" });
    if (imageBuffer.length > PROFILE_PHOTO_MAX_BYTES) return res.status(400).json({ success: false, message: "Photo must be smaller than 1.5MB" });

    const { data: target, error: targetError } = await supabase.from("profiles").select("id, is_admin, avatar_path").eq("id", userId).maybeSingle();
    if (targetError || !target) return res.status(404).json({ success: false, message: "User not found" });
    if (isAdminValue(target.is_admin)) return res.status(403).json({ success: false, message: "Photos can only be set for customers" });

    const avatarPath = `${userId}/avatar-${Date.now()}.${ext}`;
    const { error: uploadError } = await supabase.storage.from(PROFILE_PHOTO_BUCKET).upload(avatarPath, imageBuffer, { contentType, cacheControl: "31536000", upsert: false });
    if (uploadError) { console.error("ADMIN PHOTO UPLOAD ERROR:", uploadError); return res.status(500).json({ success: false, message: "Unable to upload photo: " + uploadError.message }); }

    const { error: profileUpdateError } = await supabase.from("profiles").update({ avatar_path: avatarPath }).eq("id", userId);
    if (profileUpdateError) {
      await supabase.storage.from(PROFILE_PHOTO_BUCKET).remove([avatarPath]);
      return res.status(500).json({ success: false, message: "Could not save photo" });
    }

    if (target.avatar_path && target.avatar_path !== avatarPath) {
      try { await supabase.storage.from(PROFILE_PHOTO_BUCKET).remove([target.avatar_path]); } catch (e) { console.error(e); }
    }

    return res.json({ success: true, message: "Profile photo updated", avatar_url: await getProfileAvatarUrl(avatarPath) });
  } catch (error) { console.error("ADMIN PHOTO EXCEPTION:", error); return res.status(500).json({ success: false, message: "Unable to update profile photo" }); }
});

/* =====================================================
   ADMIN DEPOSIT FUNDS
===================================================== */
async function handleAdminDeposit(req, res) {
  try {
    const userId = req.params.id;
    const { account_type, amount, depositor_name, description, narration, note, reference: clientReference, transaction_date, bank_region, bank_name, routing_number, swift_code } = req.body || {};

    const type = String(account_type || "checking").trim().toLowerCase();
    const depositAmount = Number(amount);
    const depositorName = String(depositor_name || "").trim();
    const cleanNote = String(note || "").trim();
    const cleanDescription = String(narration || "").trim() || String(description || "").trim() || `Deposit from ${depositorName}`;

    if (!["checking", "savings", "card"].includes(type)) return res.status(400).json({ success: false, message: "Invalid account_type" });
    if (!Number.isFinite(depositAmount) || depositAmount <= 0) return res.status(400).json({ success: false, message: "Amount must be greater than zero" });
    if (depositorName.length < 2) return res.status(400).json({ success: false, message: "Depositor name required" });

    const cleanRegion = String(bank_region || "us").trim().toLowerCase();
    const cleanBankName = String(bank_name || "").trim() || null;
    const cleanRouting = cleanRegion === "us" ? (String(routing_number || "").trim() || null) : null;
    const cleanSwift = cleanRegion === "intl" ? (String(swift_code || "").trim().toUpperCase() || null) : null;

    if (cleanRouting && !/^\d{9}$/.test(cleanRouting)) return res.status(400).json({ success: false, message: "Routing number must be 9 digits" });
    if (cleanSwift && !/^[A-Z0-9]{8,11}$/.test(cleanSwift)) return res.status(400).json({ success: false, message: "SWIFT / BIC must be 8–11 characters" });

    let cleanCreatedAt = null;
    if (transaction_date) {
      const d = new Date(transaction_date);
      if (!isNaN(d.getTime())) cleanCreatedAt = d.toISOString();
    }

    const { data: profile, error: profileError } = await supabase.from("profiles").select("id, is_admin").eq("id", userId).maybeSingle();
    if (profileError || !profile) return res.status(404).json({ success: false, message: "User not found" });
    if (isAdminValue(profile.is_admin)) return res.status(403).json({ success: false, message: "Cannot deposit into admin accounts" });

    const { data: accounts, error: accountsError } = await supabase.from("accounts").select("*").eq("user_id", userId);
    if (accountsError) return res.status(500).json({ success: false, message: accountsError.message });

    const accountList = accounts || [];
    let targetAccount = null;
    if (type === "checking") targetAccount = accountList.find(a => String(a.account_type || "").toLowerCase() === "checking");
    else if (type === "savings") targetAccount = accountList.find(a => ["savings", "saving"].includes(String(a.account_type || "").toLowerCase()));
    else if (type === "card") targetAccount = accountList.find(a => String(a.account_type || "").toLowerCase() === "checking");

    if (!targetAccount) return res.status(404).json({ success: false, message: `${type} account not found` });

    const { data: existingBalance } = await supabase.from("account_balances").select("*").eq("account_id", targetAccount.id).maybeSingle();
    const currentBalance = Number(existingBalance?.available_balance || 0);
    const newBalance = Number((currentBalance + depositAmount).toFixed(2));

    if (existingBalance) {
      const { error: balUpdateError } = await supabase.from("account_balances").update({ available_balance: newBalance, ledger_balance: newBalance, updated_at: new Date().toISOString() }).eq("account_id", targetAccount.id);
      if (balUpdateError) return res.status(500).json({ success: false, message: "Unable to update balance" });
    } else {
      const { error: balInsertError } = await supabase.from("account_balances").insert({ account_id: targetAccount.id, available_balance: newBalance, ledger_balance: newBalance });
      if (balInsertError) return res.status(500).json({ success: false, message: "Unable to create balance" });
    }

    const reference = String(clientReference || "").trim() || generateReference("DEP");

    const transactionRow = {
      user_id: userId, account_id: targetAccount.id, account_number: targetAccount.account_number,
      amount: depositAmount, type: "Deposit", direction: "in",
      description: cleanDescription, status: "completed", reference,
      depositor_name: depositorName, bank_name: cleanBankName,
      routing_number: cleanRouting, swift_code: cleanSwift,
      bank_region: cleanRegion, note: cleanNote || null,
      account_type: type, created_by: "admin", recipient_name: depositorName
    };
    if (cleanCreatedAt) transactionRow.created_at = cleanCreatedAt;

    let { data: savedTransaction, error: txError } = await supabase.from("transactions").insert(transactionRow).select().single();

    if (txError && /column|schema|account_number/i.test(txError.message || "")) {
      const fallbackRow = {
        user_id: userId, account_id: targetAccount.id, amount: depositAmount,
        type: "Deposit", direction: "in", description: cleanDescription,
        status: "completed", reference, depositor_name: depositorName,
        note: cleanNote || null, account_type: type,
        created_by: "admin", recipient_name: depositorName
      };
      if (cleanCreatedAt) fallbackRow.created_at = cleanCreatedAt;
      const retry = await supabase.from("transactions").insert(fallbackRow).select().single();
      savedTransaction = retry.data; txError = retry.error;
    }

    if (txError) return res.status(500).json({ success: false, message: "Unable to save deposit receipt" });

    try {
      await supabase.from("notifications").insert({
        user_id: userId, title: "Deposit Received",
        message: `${formatMoneyServer(depositAmount)} deposited by ${depositorName}. ${cleanDescription ? cleanDescription + ". " : ""}Ref: ${reference}`,
        type: "transaction"
      });
    } catch (notifyError) { console.error("ADMIN DEPOSIT NOTIFICATION ERROR:", notifyError); }

    return res.status(201).json({ success: true, message: "Deposit recorded successfully", reference, new_balance: newBalance, transaction: savedTransaction });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to process deposit", error: error.message }); }
}

app.post("/api/admin/users/:id/deposits", authenticateAdmin, handleAdminDeposit);
app.post("/api/admin/users/:id/transactions", authenticateAdmin, handleAdminDeposit);

/* =====================================================
   PROFILE PHOTO — CUSTOMERS CANNOT CHANGE
===================================================== */
app.post("/api/profile/photo", authenticate, (req, res) => {
  res.status(403).json({ success: false, message: "Only an administrator can change profile photos" });
});
app.delete("/api/profile/photo", authenticate, (req, res) => {
  res.status(403).json({ success: false, message: "Only an administrator can change profile photos" });
});

/* =====================================================
   DASHBOARD SUMMARY & BUDGET
===================================================== */
app.get("/api/dashboard/summary", authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const now = new Date();
    const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0)).toISOString();
    const startOfNextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0)).toISOString();

    const { data: currentTransactions } = await supabase.from("transactions").select("amount, type, direction").eq("user_id", userId).gte("created_at", startOfMonth).lt("created_at", startOfNextMonth);

    function isDebit(tx) {
      const direction = String(tx?.direction || "").toLowerCase();
      if (["in", "incoming", "credit"].includes(direction)) return false;
      if (["out", "outgoing", "debit"].includes(direction)) return true;
      const type = String(tx?.type || "").toLowerCase();
      if (type.includes("deposit") || type.includes("credit") || type.includes("received")) return false;
      return true;
    }

    const spendingThisMonth = (currentTransactions || []).reduce((total, tx) => !isDebit(tx) ? total : total + Math.abs(Number(tx.amount) || 0), 0);
    return res.json({
      success: true,
      spending: { this_month: Number(spendingThisMonth.toFixed(2)) },
      period: { month_label: now.toLocaleDateString("en-US", { month: "long" }) }
    });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to load dashboard summary" }); }
});

app.patch("/api/dashboard/budget", authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const { monthly_limit } = req.body || {};
    const parsed = Number(monthly_limit);
    if (!Number.isFinite(parsed) || parsed < 0) return res.status(400).json({ success: false, message: "monthly_limit must be a non-negative number" });

    const { data: existing } = await supabase.from("budgets").select("id").eq("user_id", userId).maybeSingle();
    let savedBudget = null;
    if (existing) {
      const { data } = await supabase.from("budgets").update({ monthly_limit: parsed, updated_at: new Date().toISOString() }).eq("id", existing.id).select().single();
      savedBudget = data;
    } else {
      const { data } = await supabase.from("budgets").insert({ user_id: userId, monthly_limit: parsed }).select().single();
      savedBudget = data;
    }
    return res.json({ success: true, message: "Budget updated", budget: { monthly_limit: Number(savedBudget.monthly_limit) } });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to update budget" }); }
});

app.get("/api/dashboard/budget", authenticate, async (req, res) => {
  try {
    const { data: existing } = await supabase.from("budgets").select("monthly_limit").eq("user_id", req.user.id).maybeSingle();
    return res.json({ success: true, budget: { monthly_limit: Number(existing?.monthly_limit || 5000) } });
  } catch (error) { return res.status(500).json({ success: false, message: "Unable to load budget" }); }
});

/* =====================================================
   VERIFICATION CODES — GLOBAL
===================================================== */
const CODE_TYPES = ["imf", "tax", "cot"];
function generateVerificationCode() { return String(crypto.randomInt(100000, 1000000)); }

async function ensureGlobalVerificationCodes() {
  try {
    for (const type of CODE_TYPES) {
      const { data: existing } = await supabase.from("verification_codes").select("id, code, generated_at").eq("code_type", type).is("user_id", null).maybeSingle();
      if (!existing || !existing.code) {
        const code = generateVerificationCode();
        if (existing) {
          await supabase.from("verification_codes").update({ code, generated_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("id", existing.id);
        } else {
          await supabase.from("verification_codes").insert({ user_id: null, code_type: type, code, require_verification: false, generated_at: new Date().toISOString(), updated_at: new Date().toISOString() });
        }
      }
    }
  } catch (e) { console.error("ENSURE GLOBAL VC ERROR:", e); }
}

ensureGlobalVerificationCodes();

app.get("/api/admin/verification-codes", authenticate, async (req, res) => {
  try {
    await ensureGlobalVerificationCodes();
    const { data: rows, error } = await supabase.from("verification_codes").select("code_type, code, require_verification, generated_at, updated_at").is("user_id", null);
    if (error) return res.status(500).json({ success: false, message: "Unable to load verification codes" });

    const map = {};
    (rows || []).forEach(r => { map[r.code_type] = r; });
    const codes = {};
    CODE_TYPES.forEach(t => {
      const r = map[t] || {};
      codes[t] = {
        code: r.code || generateVerificationCode(),
        requireVerification: !!r.require_verification,
        generatedAt: r.generated_at ? new Date(r.generated_at).getTime() : Date.now()
      };
    });
    return res.json({
      success: true, codes,
      repositories: CODE_TYPES.map(t => ({
        label: t === "imf" ? "IMF Code" : t === "tax" ? "Tax Code" : "COT Code",
        code: codes[t].code
      }))
    });
  } catch (error) { console.error("VC GET EXCEPTION:", error); return res.status(500).json({ success: false, message: "Unable to load verification codes" }); }
});

app.post("/api/admin/verification-codes", authenticate, async (req, res) => {
  try {
    const { imf_require_verification, tax_require_verification, cot_require_verification, imf_code, tax_code, cot_code } = req.body || {};
    const nowIso = new Date().toISOString();
    const updates = [];
    const buildUpdate = (type, requireVal, manualCode) => {
      const patch = { updated_at: nowIso };
      if (typeof requireVal === "boolean") patch.require_verification = requireVal;
      if (manualCode && /^\d{4,8}$/.test(String(manualCode).trim())) {
        patch.code = String(manualCode).trim();
        patch.generated_at = nowIso;
      }
      if (Object.keys(patch).length > 1) updates.push(supabase.from("verification_codes").update(patch).eq("code_type", type).is("user_id", null));
    };
    buildUpdate("imf", imf_require_verification, imf_code);
    buildUpdate("tax", tax_require_verification, tax_code);
    buildUpdate("cot", cot_require_verification, cot_code);
    if (updates.length) await Promise.all(updates);

    await ensureGlobalVerificationCodes();
    const { data: rows } = await supabase.from("verification_codes").select("code_type, code, require_verification, generated_at").is("user_id", null);
    const map = {};
    (rows || []).forEach(r => { map[r.code_type] = r; });
    const codes = {};
    CODE_TYPES.forEach(t => {
      const r = map[t] || {};
      codes[t] = { code: r.code || "", requireVerification: !!r.require_verification, generatedAt: r.generated_at ? new Date(r.generated_at).getTime() : Date.now() };
    });
    return res.json({ success: true, message: "Global verification codes saved", codes });
  } catch (error) { console.error("VC POST EXCEPTION:", error); return res.status(500).json({ success: false, message: "Unable to save verification codes" }); }
});

/* =====================================================
   LOANS — USER ENDPOINTS
===================================================== */
app.post("/api/loans/apply", authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const { amount, term_months, purpose, account_id, monthly_income, employment_status, currency } = req.body || {};
    const loanAmount = Number(amount);
    const months = Number(term_months);

    if (!Number.isFinite(loanAmount) || loanAmount < LOAN_MIN_AMOUNT) return res.status(400).json({ success: false, message: `Loan amount must be at least ${LOAN_MIN_AMOUNT}.` });
    if (!Number.isFinite(months) || months <= 0) return res.status(400).json({ success: false, message: "Invalid loan term." });
    if (!account_id) return res.status(400).json({ success: false, message: "Disbursement account is required." });

    const { data: account, error: accErr } = await supabase.from("accounts").select("*").eq("id", account_id).eq("user_id", userId).maybeSingle();
    if (accErr || !account) return res.status(404).json({ success: false, message: "Disbursement account not found." });
    if (isSuspendedValue(account.status)) return res.status(403).json({ success: false, message: "Disbursement account is suspended." });

    const { data: existingPending } = await supabase.from("loans").select("id, reference, amount, status").eq("user_id", userId).eq("status", "pending").maybeSingle();
    if (existingPending) {
      return res.status(409).json({
        success: false,
        message: "You already have a loan application being processed. Please hold on.",
        pending_loan: { id: existingPending.id, reference: existingPending.reference, amount: Number(existingPending.amount) }
      });
    }

    const cooldown = await getUserLoanCooldown(userId);
    if (cooldown.active) {
      const hoursLeft = Math.ceil((new Date(cooldown.until).getTime() - Date.now()) / (60 * 60 * 1000));
      return res.status(429).json({ success: false, message: `Your previous loan application was rejected. You can apply again in about ${hoursLeft} hour${hoursLeft === 1 ? "" : "s"}.`, cooldown });
    }

    const limitInfo = await getUserLoanLimitInfo(userId);
    if (limitInfo.remaining <= 0) return res.status(403).json({ success: false, message: `You have reached your total borrowing limit of ${formatMoneyForCurrency(LOAN_MAX_AMOUNT, "USD")}. Repay existing loans to borrow again.`, limit: limitInfo });
    if (loanAmount > limitInfo.remaining) return res.status(400).json({ success: false, message: `Your remaining loan limit is ${formatMoneyForCurrency(limitInfo.remaining, "USD")}. You cannot borrow more than that.`, limit: limitInfo });

    const terms = calculateLoanTerms(loanAmount, months, LOAN_DEFAULT_APR);
    const reference = generateReference("LOAN");
    const finalCurrency = String(currency || account.currency || "USD").trim().toUpperCase();

    const { data: loan, error: insertErr } = await supabase.from("loans").insert({
      user_id: userId, reference, amount: loanAmount, currency: finalCurrency,
      term_months: months, apr: LOAN_DEFAULT_APR,
      monthly_payment: terms.monthly_payment, total_repay: terms.total_repay,
      total_interest: terms.total_interest,
      purpose: String(purpose || "").trim() || null,
      monthly_income: Number.isFinite(Number(monthly_income)) ? Number(monthly_income) : null,
      employment_status: String(employment_status || "").trim() || null,
      account_id: account.id, status: "pending"
    }).select().single();

    if (insertErr || !loan) {
      console.error("LOAN INSERT ERROR:", insertErr);
      if (insertErr && /one_pending_per_user/i.test(insertErr.message || "")) return res.status(409).json({ success: false, message: "You already have a loan application being processed." });
      return res.status(500).json({ success: false, message: "Unable to submit loan application." });
    }

    try {
      await supabase.from("notifications").insert({
        user_id: userId, title: "Loan Application Received",
        message: `Your loan application for ${formatMoneyForCurrency(loanAmount, finalCurrency)} is being processed. Please hold on.`,
        type: "loan"
      });
    } catch (e) { console.error(e); }

    return res.status(201).json({
      success: true,
      message: `Your loan application for ${formatMoneyForCurrency(loanAmount, finalCurrency)} is being processed. Please hold on.`,
      loan: shapeLoan(loan), limit: limitInfo
    });
  } catch (error) { console.error("LOAN APPLY ERROR:", error); return res.status(500).json({ success: false, message: "Unable to submit loan application." }); }
});

app.get("/api/loans/mine", authenticate, async (req, res) => {
  try {
    const { data: loans, error } = await supabase.from("loans").select("*").eq("user_id", req.user.id).order("created_at", { ascending: false }).limit(25);
    if (error) return res.status(500).json({ success: false, message: "Unable to load loans." });
    const shaped = (loans || []).map(shapeLoan);
    const pending = shaped.find(l => l.status === "pending") || null;
    const cooldown = await getUserLoanCooldown(req.user.id);
    const limit = await getUserLoanLimitInfo(req.user.id);
    return res.json({ success: true, loans: shaped, pending_loan: pending, cooldown, limit });
  } catch (error) { console.error("LOAN MINE ERROR:", error); return res.status(500).json({ success: false, message: "Unable to load loans." }); }
});

app.get("/api/loans/:id", authenticate, async (req, res) => {
  try {
    const { data: loan, error } = await supabase.from("loans").select("*").eq("id", req.params.id).eq("user_id", req.user.id).maybeSingle();
    if (error || !loan) return res.status(404).json({ success: false, message: "Loan not found." });
    return res.json({ success: true, loan: shapeLoan(loan) });
  } catch (error) { console.error("LOAN GET ERROR:", error); return res.status(500).json({ success: false, message: "Unable to load loan." }); }
});

app.post("/api/loans/:id/cancel", authenticate, async (req, res) => {
  try {
    const { data: loan } = await supabase.from("loans").select("id, status").eq("id", req.params.id).eq("user_id", req.user.id).maybeSingle();
    if (!loan) return res.status(404).json({ success: false, message: "Loan not found." });
    if (loan.status !== "pending") return res.status(400).json({ success: false, message: "Only pending loans can be cancelled." });

    await supabase.from("loans").update({ status: "cancelled", cancelled_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("id", loan.id);
    return res.json({ success: true, message: "Loan application cancelled." });
  } catch (error) { console.error("LOAN CANCEL ERROR:", error); return res.status(500).json({ success: false, message: "Unable to cancel loan." }); }
});

/* =====================================================
   LOANS — ADMIN ENDPOINTS
===================================================== */
app.get("/api/admin/loans", authenticateAdmin, async (req, res) => {
  try {
    const { status } = req.query || {};
    const statusFilter = String(status || "").trim().toLowerCase();
    const allowed = ["pending", "approved", "rejected", "cancelled"];

    let query = supabase.from("loans").select("*").order("created_at", { ascending: false }).limit(200);
    if (statusFilter && allowed.includes(statusFilter)) query = query.eq("status", statusFilter);

    const { data: loans, error } = await query;
    if (error) return res.status(500).json({ success: false, message: "Unable to load loans." });

    const userIds = [...new Set((loans || []).map(l => l.user_id).filter(Boolean))];
    const userMap = new Map();

    if (userIds.length) {
      const { data: profiles } = await supabase.from("profiles").select("id, first_name, surname, phone, currency").in("id", userIds);
      (profiles || []).forEach(p => userMap.set(p.id, p));
      try {
        for (const uid of userIds) {
          const { data: authData } = await supabase.auth.admin.getUserById(uid);
          if (authData?.user) {
            const existing = userMap.get(uid) || {};
            userMap.set(uid, { ...existing, email: authData.user.email });
          }
        }
      } catch (e) { console.error("ADMIN LOANS EMAIL LOOKUP ERROR:", e); }
    }

    const shaped = (loans || []).map(l => {
      const u = userMap.get(l.user_id) || {};
      const fullName = `${u.first_name || ""} ${u.surname || ""}`.trim() || "Unnamed User";
      return {
        ...shapeLoan(l),
        user: {
          id: l.user_id, full_name: fullName,
          first_name: u.first_name || "", surname: u.surname || "",
          email: u.email || "No email", phone: u.phone || ""
        }
      };
    });

    const pendingCount = shaped.filter(l => l.status === "pending").length;
    return res.json({ success: true, loans: shaped, pending_count: pendingCount });
  } catch (error) { console.error("ADMIN LOANS LIST ERROR:", error); return res.status(500).json({ success: false, message: "Unable to load loans." }); }
});

app.get("/api/admin/loans/pending", authenticateAdmin, async (req, res) => {
  try {
    const { data: loans, error } = await supabase.from("loans").select("*").eq("status", "pending").order("created_at", { ascending: true }).limit(200);
    if (error) return res.status(500).json({ success: false, message: "Unable to load pending loans." });

    const userIds = [...new Set((loans || []).map(l => l.user_id).filter(Boolean))];
    const userMap = new Map();
    if (userIds.length) {
      const { data: profiles } = await supabase.from("profiles").select("id, first_name, surname, phone, currency").in("id", userIds);
      (profiles || []).forEach(p => userMap.set(p.id, p));
      try {
        for (const uid of userIds) {
          const { data: authData } = await supabase.auth.admin.getUserById(uid);
          if (authData?.user) {
            const existing = userMap.get(uid) || {};
            userMap.set(uid, { ...existing, email: authData.user.email });
          }
        }
      } catch (e) { console.error(e); }
    }

    const shaped = (loans || []).map(l => {
      const u = userMap.get(l.user_id) || {};
      const fullName = `${u.first_name || ""} ${u.surname || ""}`.trim() || "Unnamed User";
      return {
        ...shapeLoan(l),
        user: {
          id: l.user_id, full_name: fullName,
          first_name: u.first_name || "", surname: u.surname || "",
          email: u.email || "No email", phone: u.phone || ""
        }
      };
    });
    return res.json({ success: true, loans: shaped, pending_count: shaped.length });
  } catch (error) { console.error("ADMIN LOANS PENDING ERROR:", error); return res.status(500).json({ success: false, message: "Unable to load pending loans." }); }
});

app.post("/api/admin/loans/:id/approve", authenticateAdmin, async (req, res) => {
  try {
    const loanId = req.params.id;
    const { data: loan, error } = await supabase.from("loans").select("*").eq("id", loanId).maybeSingle();
    if (error || !loan) return res.status(404).json({ success: false, message: "Loan not found." });
    if (loan.status !== "pending") return res.status(400).json({ success: false, message: `Loan cannot be approved — current status is "${loan.status}".` });

    const result = await approveAndDisburseLoan(loan, req.user.id);
    return res.json({ success: true, message: "Loan approved and funds disbursed.", loan_id: loanId, new_balance: result.new_balance });
  } catch (error) { console.error("ADMIN LOAN APPROVE ERROR:", error); return res.status(500).json({ success: false, message: error.message || "Unable to approve loan." }); }
});

app.post("/api/admin/loans/:id/reject", authenticateAdmin, async (req, res) => {
  try {
    const loanId = req.params.id;
    const { reason } = req.body || {};
    const cleanReason = String(reason || "").trim() || null;

    const { data: loan, error } = await supabase.from("loans").select("*").eq("id", loanId).maybeSingle();
    if (error || !loan) return res.status(404).json({ success: false, message: "Loan not found." });
    if (loan.status !== "pending") return res.status(400).json({ success: false, message: `Loan cannot be rejected — current status is "${loan.status}".` });

    const nowIso = new Date().toISOString();
    await supabase.from("loans").update({
      status: "rejected", rejected_at: nowIso, rejected_by: req.user.id,
      rejection_reason: cleanReason, updated_at: nowIso
    }).eq("id", loan.id);

    try {
      await supabase.from("notifications").insert({
        user_id: loan.user_id, title: "Loan Application Rejected",
        message: cleanReason
          ? `Your loan application was rejected: ${cleanReason}. You can apply again in 24 hours.`
          : `Your loan application was rejected. You can apply again in 24 hours.`,
        type: "loan"
      });
    } catch (e) { console.error("LOAN REJECT NOTIFICATION ERROR:", e); }

    return res.json({ success: true, message: "Loan rejected. User is now in a 24-hour cooldown.", loan_id: loanId });
  } catch (error) { console.error("ADMIN LOAN REJECT ERROR:", error); return res.status(500).json({ success: false, message: "Unable to reject loan." }); }
});

app.post("/api/admin/users/:id/unlock-login", authenticateAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { error } = await supabase
      .from("profiles")
      .update({ failed_login_attempts: 0, login_locked_until: null })
      .eq("id", id);
    if (error) return res.status(500).json({ success: false, message: "Unable to unlock user" });
    return res.json({ success: true, message: "User login unlocked" });
  } catch (e) {
    return res.status(500).json({ success: false, message: "Unable to unlock user" });
  }
});


/* =====================================================
   404 & ERROR HANDLER
===================================================== */
app.use((req, res) => {
  res.status(404).json({ success: false, message: `Route not found: ${req.method} ${req.originalUrl}` });
});

app.use((error, req, res, next) => {
  console.error("UNHANDLED SERVER ERROR:", error);
  if (res.headersSent) return next(error);
  if (error.type === "entity.too.large") return res.status(413).json({ success: false, message: "Image is too large" });
  res.status(500).json({ success: false, message: "Internal server error", error: error.message });
});

app.listen(PORT, async () => {
  await ensurePhotoBucket();
  await ensureIdDocumentBucket();
  console.log(`CredMarkOne API running on port ${PORT}`);
});