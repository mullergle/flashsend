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

/* =====================================================
   EMAIL CONFIG — iconbest.cfd
===================================================== */

const MAIL_FROM = "Icon best veiw <noreply@iconbestview.cfd>";
const MAIL_BRAND = "Icon best veiw";

/* =====================================================
   CONFIG
===================================================== */

const PORT = process.env.PORT || 5000;
if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
  console.error("WARNING: SUPABASE_SERVICE_ROLE_KEY is missing");
}
console.log("SERVICE ROLE KEY LOADED:", !!process.env.SUPABASE_SERVICE_ROLE_KEY);

/* =====================================================
   ROTATING VERIFICATION CODES (IMF / TAX / COT)
   New code every 2 hours (UTC)
===================================================== */

const ROTATION_INTERVAL_HOURS = 2;
const ROTATION_INTERVAL_MS = ROTATION_INTERVAL_HOURS * 60 * 60 * 1000;

function getRotationWindow() {
  const now = Date.now();
  const windowStart = Math.floor(now / ROTATION_INTERVAL_MS) * ROTATION_INTERVAL_MS;
  return {
    windowStart,
    windowStartIso: new Date(windowStart).toISOString(),
    windowEnd: windowStart + ROTATION_INTERVAL_MS,
    windowEndIso: new Date(windowStart + ROTATION_INTERVAL_MS).toISOString(),
    windowId: `WIN-${windowStart}`
  };
}

async function rotateVerificationCodesIfNeeded() {
  try {
    const win = getRotationWindow();

    const { data: rows, error } = await supabase.from("verification_codes").select("*");
    if (error) { console.error("ROTATE FETCH ERROR:", error); return; }

    const types = ["imf", "tax", "cot"];
    for (const type of types) {
      const existing = (rows || []).find(r => String(r.code_type || "").toLowerCase() === type);
      const needsNew =
        !existing ||
        !existing.code ||
        !/^\d{6}$/.test(String(existing.code)) ||
        String(existing.rotation_window || "") !== win.windowId;

      if (needsNew) {
        const newCode = crypto.randomInt(100000, 1000000).toString();
        const payload = {
          code_type: type,
          code: newCode,
          rotation_window: win.windowId,
          rotated_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };
        if (existing?.id) {
          await supabase.from("verification_codes").update(payload).eq("id", existing.id);
        } else {
          await supabase.from("verification_codes").insert({
            ...payload,
            require_verification: type === "imf" ? true : false
          });
        }
      }
    }
  } catch (e) {
    console.error("ROTATE CODES EXCEPTION:", e);
  }
}

function scheduleRotation() {
  const win = getRotationWindow();
  const msUntilNext = Math.max(1000, win.windowEnd - Date.now());
  setTimeout(async () => {
    await rotateVerificationCodesIfNeeded();
    scheduleRotation();
  }, msUntilNext + 500);
}
setInterval(() => { rotateVerificationCodesIfNeeded(); }, 5 * 60 * 1000);

/* =====================================================
   MIDDLEWARE
===================================================== */

app.use(cors({
  origin: true,
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"]
}));
app.use(express.json({ limit: "8mb" }));

/* =====================================================
   BASIC
===================================================== */

app.get("/", (req, res) => {
  res.json({ success: true, message: `${MAIL_BRAND} API is running` });
});

app.get("/api/health", (req, res) => {
  res.json({ success: true, message: "API healthy", timestamp: new Date().toISOString() });
});

app.get("/api/test-supabase", async (req, res) => {
  try {
    const { error } = await supabase.from("profiles").select("id").limit(1);
    if (error) return res.status(500).json({ success: false, message: "Supabase connection failed", error: error.message });
    return res.json({ success: true, message: "Supabase connection successful" });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
  }
});

/* =====================================================
   HELPERS
===================================================== */

function generateReference(prefix = "STL") {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

function formatMoneyServer(amount) {
  const n = Number(amount);
  const safe = Number.isFinite(n) ? n : 0;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(safe);
  } catch (e) {
    return `$${safe.toFixed(2)}`;
  }
}

function isAdminValue(v) {
  if (v === true || v === 1 || v === "1") return true;
  return String(v || "").trim().toLowerCase() === "true";
}
function isSuspendedValue(v) {
  if (v === true || v === 1 || v === "1") return true;
  return String(v || "").trim().toLowerCase() === "true";
}
function isAccepted(v) {
  if (v === true || v === 1) return true;
  return ["true", "1", "on", "yes"].includes(String(v ?? "").trim().toLowerCase());
}

function generateCardDetails() {
  const cardNumber = "4" + Math.floor(100000000004795 + Math.random() * 900000000002596).toString();
  const last4 = cardNumber.slice(-4);
  const now = new Date();
  const expiryMonth = String(now.getMonth() + 1).padStart(2, "0");
  const expiryYear = String(now.getFullYear() + 3).slice(-2);
  const cvv = crypto.randomInt(100, 999).toString();
  return { card_number: cardNumber, last_four: last4, expiry_month: expiryMonth, expiry_year: expiryYear, cvv: cvv };
}

const PROFILE_PHOTO_BUCKET = "profile-photos";
const PROFILE_PHOTO_MAX_BYTES = 1.5 * 1024 * 1024;

async function getProfileAvatarUrl(avatarPath) {
  if (!avatarPath) return null;
  try {
    const { data, error } = await supabase.storage.from(PROFILE_PHOTO_BUCKET).createSignedUrl(avatarPath, 60 * 60 * 24 * 7);
    if (error || !data?.signedUrl) return null;
    return data.signedUrl;
  } catch (error) { return null; }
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

async function generateAccountNumber() {
  for (let attempt = 0; attempt < 50; attempt++) {
    const number = "4" + crypto.randomInt(100000000, 1000000000);
    const { data, error } = await supabase.from("accounts").select("id").eq("account_number", number).limit(1);
    if (error) throw new Error("Unable to generate account number");
    if (!data || data.length === 0) return number;
  }
  throw new Error("Unable to generate unique account number");
}

async function cleanupRegistration(userId, accountId = null) {
  if (!userId) return;
  try { if (accountId) await supabase.from("account_balances").delete().eq("account_id", accountId); } catch (e) {}
  try { if (accountId) await supabase.from("accounts").delete().eq("id", accountId).eq("user_id", userId); } catch (e) {}
  try { await supabase.from("customer_addresses").delete().eq("user_id", userId); } catch (e) {}
  try { await supabase.from("customer_consents").delete().eq("user_id", userId); } catch (e) {}
  try { await supabase.from("notifications").delete().eq("user_id", userId); } catch (e) {}
  try { await supabase.from("pending_registrations").delete().eq("user_id", userId); } catch (e) {}
  try { await supabase.from("credit_scores").delete().eq("user_id", userId); } catch (e) {}
  try { await supabase.from("cards").delete().eq("user_id", userId); } catch (e) {}
  try { await supabase.from("budgets").delete().eq("user_id", userId); } catch (e) {}
  try { await supabase.from("rewards").delete().eq("user_id", userId); } catch (e) {}
  try { await supabase.from("transactions").delete().eq("user_id", userId); } catch (e) {}
  try { await supabase.from("profiles").delete().eq("id", userId); } catch (e) {}
  try { await supabase.auth.admin.deleteUser(userId); } catch (e) {}
}

/* =====================================================
   CHECK IF USER IS SUSPENDED
===================================================== */

async function isUserSuspended(userId) {
  try {
    const { data: accounts } = await supabase
      .from("accounts")
      .select("status")
      .eq("user_id", userId);

    if (!accounts || accounts.length === 0) return false;
    return accounts.some(a => String(a.status || "").toLowerCase() === "suspended");
  } catch (e) {
    return false;
  }
}

/* =====================================================
   EMAIL HELPERS
===================================================== */

async function sendOtpEmail({ to, subject, heading, intro, code, footer }) {
  if (!SEND_TRANSFER_OTP_EMAIL) return;
  if (!to) return;
  try {
    const { error } = await resend.emails.send({
      from: MAIL_FROM,
      to,
      subject,
      html: `
        <div style="font-family:Arial,Helvetica,sans-serif;line-height:1.6;color:#111;max-width:520px;margin:0 auto;padding:24px 20px;">
          <h2 style="color:#0d2b45;margin:0 0 12px;">${MAIL_BRAND}</h2>
          <p style="margin:0 0 12px;">${heading}</p>
          ${intro ? `<p style="margin:0 0 16px;">${intro}</p>` : ""}
          <div style="font-size:32px;font-weight:bold;letter-spacing:8px;margin:20px 0;color:#c8102e;background:#fde8eb;padding:14px 0;text-align:center;border-radius:8px;">${code}</div>
          <p style="margin:0 0 12px;">This code expires in 10 minutes.</p>
          <p style="margin:0 0 12px;color:#444;">${footer || `If you did not request this code, please contact ${MAIL_BRAND} Support immediately.`}</p>
        </div>`
    });
    if (error) console.error("RESEND EMAIL ERROR:", error);
  } catch (err) { console.error("RESEND EMAIL EXCEPTION:", err); }
}

async function sendNotificationEmail({ to, subject, heading, body }) {
  if (!SEND_TRANSFER_OTP_EMAIL) return;
  if (!to) return;
  try {
    const { error } = await resend.emails.send({
      from: MAIL_FROM,
      to,
      subject,
      html: `
        <div style="font-family:Arial,Helvetica,sans-serif;line-height:1.6;color:#111;max-width:520px;margin:0 auto;padding:24px 20px;">
          <h2 style="color:#0d2b45;margin:0 0 12px;">${MAIL_BRAND}</h2>
          <h3 style="margin:0 0 12px;color:#111;">${heading}</h3>
          <div style="color:#333;font-size:15px;">${body}</div>
          <p style="margin:20px 0 0;color:#444;font-size:13px;">If you have any questions, please contact ${MAIL_BRAND} Support.</p>
        </div>`
    });
    if (error) console.error("RESEND EMAIL ERROR:", error);
  } catch (err) { console.error("RESEND EMAIL EXCEPTION:", err); }
}

/* =====================================================
   AUTH MIDDLEWARE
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
  } catch (error) {
    return res.status(401).json({ success: false, message: "Authentication failed" });
  }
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

    req.user = user;
    req.profile = profile;
    req.accessToken = token;
    next();
  } catch (error) {
    return res.status(500).json({ success: false, message: "Admin authentication failed" });
  }
}

/* =====================================================
   AUTH — REGISTER ($75 → Benefits, 650 credit score)
===================================================== */

app.post("/api/auth/register", async (req, res) => {
  let createdUserId = null;
  let createdAccountId = null;

  try {
    const {
      fname, sname, email, ssn, phone, pass, cpass,
      country, state, city, address, terms, currency,
      citizenship, verification_method,
      face_verified, face_image,
      id_front_image, id_back_image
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
    const cleanCitizenship = String(citizenship || "us_citizen").trim();

    if (!cleanFirstName || !cleanSurname || !cleanEmail || !cleanPhone || !pass || !cpass || !cleanCountry || !cleanState || !cleanCity || !cleanAddress) {
      return res.status(400).json({ success: false, message: "All required fields must be provided" });
    }
    if (!isAccepted(terms)) return res.status(400).json({ success: false, message: "You must accept the terms and conditions" });
    if (pass !== cpass) return res.status(400).json({ success: false, message: "Passwords do not match" });
    if (String(pass).length < 8) return res.status(400).json({ success: false, message: "Password must be at least 8 characters" });

    const { data: authData, error: authError } = await supabase.auth.admin.createUser({
      email: cleanEmail, password: pass, email_confirm: true
    });
    if (authError || !authData?.user) return res.status(400).json({ success: false, message: authError?.message || "Unable to create account" });
    createdUserId = authData.user.id;

    const { error: profileError } = await supabase.from("profiles").insert({
      id: createdUserId,
      first_name: cleanFirstName,
      surname: cleanSurname,
      phone: cleanPhone,
      ssn: ssn ? String(ssn).trim() : null,
      is_admin: false,
      currency: cleanCurrency
    });
    if (profileError) {
      await cleanupRegistration(createdUserId);
      return res.status(500).json({ success: false, message: "Unable to create customer profile", error: profileError.message });
    }

    const { error: addressError } = await supabase.from("customer_addresses").insert({
      user_id: createdUserId, country: cleanCountry, state: cleanState, city: cleanCity, house_address: cleanAddress
    });
    if (addressError) {
      await cleanupRegistration(createdUserId);
      return res.status(500).json({ success: false, message: "Unable to save customer address", error: addressError.message });
    }

    const accountNumber = await generateAccountNumber();
    const { data: account, error: accountError } = await supabase.from("accounts").insert({
      user_id: createdUserId, account_number: accountNumber, account_type: "checking", currency: cleanCurrency, status: "active"
    }).select().single();
    if (accountError || !account) {
      await cleanupRegistration(createdUserId);
      return res.status(500).json({ success: false, message: "Unable to create bank account", error: accountError?.message });
    }
    createdAccountId = account.id;

    const { error: balanceError } = await supabase.from("account_balances").insert({
      account_id: account.id,
      available_balance: 0,
      ledger_balance: 0
    });
    if (balanceError) {
      await cleanupRegistration(createdUserId, createdAccountId);
      return res.status(500).json({ success: false, message: "Unable to create account balance", error: balanceError.message });
    }

    try {
      const cardDetails = generateCardDetails();
      await supabase.from("cards").insert({
        user_id: createdUserId, account_id: account.id,
        card_number: cardDetails.card_number, last_four: cardDetails.last_four,
        expiry_month: cardDetails.expiry_month, expiry_year: cardDetails.expiry_year,
        cvv: cardDetails.cvv, card_type: "debit", brand: "Visa", status: "active", balance: 0
      });
    } catch (e) { console.error("CARD CREATE ERROR:", e); }

    try { await supabase.from("budgets").insert({ user_id: createdUserId, monthly_limit: 5000.00 }); } catch (e) {}

    const WELCOME_BONUS = 75;
    {
      const { error: rewardsErr } = await supabase.from("rewards").upsert({
        user_id: createdUserId,
        rewards_cash: WELCOME_BONUS,
        auto_redeem_threshold: 25,
        travel_earned: 0,
        travel_max: 500,
        dining_earned: 0,
        dining_max: 300,
        entertainment_earned: 0,
        entertainment_max: 200,
        updated_at: new Date().toISOString()
      }, { onConflict: "user_id" });
      if (rewardsErr) console.error("REWARDS INIT ERROR:", rewardsErr);
    }

    {
      const { error: csErr } = await supabase.from("credit_scores").insert({
        user_id: createdUserId,
        score: 650,
        status: "Good",
        details: "Your credit score is actively monitored. Check back regularly for updates.",
        updated_at: new Date().toISOString()
      });
      if (csErr) console.error("CREDIT SCORE INIT ERROR:", csErr);
    }

    try { await supabase.from("customer_consents").insert({ user_id: createdUserId, consent_type: "terms", version: "1.0" }); } catch (e) {}
    try { await supabase.from("customer_consents").insert({ user_id: createdUserId, consent_type: "privacy", version: "1.0" }); } catch (e) {}

    const savedImages = { face_image_url: null, id_front_url: null, id_back_url: null };

    async function uploadDataUrl(dataUrl, prefix) {
      if (!dataUrl || typeof dataUrl !== "string") return null;
      const match = dataUrl.match(/^data:(image\/jpeg|image\/jpg|image\/png|image\/webp);base64,([A-Za-z0-9+/=]+)$/);
      if (!match) return null;
      const extMap = { "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp" };
      const ext = extMap[match[1]];
      const contentType = match[1] === "image/jpg" ? "image/jpeg" : match[1];
      const buffer = Buffer.from(match[2], "base64");
      if (!buffer.length) return null;
      if (buffer.length > 4 * 1024 * 1024) return null;

      const path = `registrations/${createdUserId}/${prefix}-${Date.now()}.${ext}`;
      const { error: uploadError } = await supabase.storage
        .from(PROFILE_PHOTO_BUCKET)
        .upload(path, buffer, { contentType, upsert: false });
      if (uploadError) { console.error("UPLOAD ERROR:", uploadError); return null; }

      const { data: signed } = await supabase.storage
        .from(PROFILE_PHOTO_BUCKET)
        .createSignedUrl(path, 60 * 60 * 24 * 7);
      return signed?.signedUrl || null;
    }

    try {
      if (face_image) savedImages.face_image_url = await uploadDataUrl(face_image, "face");
      if (id_front_image) savedImages.id_front_url = await uploadDataUrl(id_front_image, "id-front");
      if (id_back_image) savedImages.id_back_url = await uploadDataUrl(id_back_image, "id-back");
    } catch (e) { console.error("IMAGE UPLOAD EXCEPTION:", e); }

    const { error: pendingError } = await supabase.from("pending_registrations").insert({
      user_id: createdUserId,
      full_name: `${cleanFirstName} ${cleanSurname}`.trim(),
      first_name: cleanFirstName,
      surname: cleanSurname,
      email: cleanEmail,
      phone: cleanPhone,
      country: cleanCountry,
      citizenship: cleanCitizenship,
      ssn: ssn ? String(ssn).trim() : null,
      face_verified: !!face_verified,
      face_image_url: savedImages.face_image_url,
      id_front_url: savedImages.id_front_url,
      id_back_url: savedImages.id_back_url,
      status: "pending"
    });
    if (pendingError) console.error("PENDING REGISTRATION INSERT ERROR:", pendingError);

    try {
      await supabase.from("notifications").insert({
        user_id: createdUserId,
        title: `Welcome to ${MAIL_BRAND}`,
        message: `Your ${MAIL_BRAND} account has been created with a ${formatMoneyServer(WELCOME_BONUS)} welcome reward in Benefits and is awaiting verification.`,
        type: "account"
      });
    } catch (e) {}

    return res.status(201).json({
      success: true,
      message: "Registration successful. Your account is pending verification.",
      user_id: createdUserId,
      account_number: accountNumber,
      user: { id: createdUserId, email: cleanEmail }
    });
  } catch (error) {
    if (createdUserId) await cleanupRegistration(createdUserId, createdAccountId);
    return res.status(500).json({ success: false, message: error.message || "Unable to complete registration" });
  }
});

/* =====================================================
   AUTH — LOGIN
===================================================== */

app.post("/api/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const cleanEmail = String(email || "").trim().toLowerCase();
    if (!cleanEmail || !password) return res.status(400).json({ success: false, message: "Email and password are required" });

    const authClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
    const { data, error } = await authClient.auth.signInWithPassword({ email: cleanEmail, password });
    if (error || !data?.user || !data?.session) return res.status(401).json({ success: false, message: "Invalid email or password" });

    try {
      const { data: reg } = await supabase
        .from("pending_registrations")
        .select("status, rejection_reason")
        .eq("user_id", data.user.id)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (reg) {
        if (String(reg.status).toLowerCase() === "pending") {
          return res.status(403).json({
            success: false,
            code: "REGISTRATION_PENDING",
            message: "Your account is currently under review. We will notify you once verified."
          });
        }
        if (String(reg.status).toLowerCase() === "rejected") {
          return res.status(403).json({
            success: false,
            code: "REGISTRATION_REJECTED",
            message: `Your registration was not approved.${reg.rejection_reason ? " Reason: " + reg.rejection_reason : ""}`
          });
        }
      }
    } catch (e) {}

    const { data: profile, error: profileError } = await supabase.from("profiles")
      .select("id, first_name, surname, phone, is_admin, avatar_path, savings_pin_hash, currency")
      .eq("id", data.user.id).maybeSingle();
    if (profileError) return res.status(500).json({ success: false, message: "Unable to verify account", error: profileError.message });
    if (!profile) return res.status(403).json({ success: false, message: "User profile not found" });

    profile.avatar_url = await getProfileAvatarUrl(profile.avatar_path);

    return res.json({
      success: true, message: "Login successful",
      session: data.session,
      access_token: data.session.access_token,
      refresh_token: data.session.refresh_token,
      token: data.session.access_token,
      expires_at: data.session.expires_at,
      expires_in: data.session.expires_in,
      user: data.user,
      profile,
      is_admin: isAdminValue(profile.is_admin)
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to login" });
  }
});

/* =====================================================
   AUTH — CURRENT USER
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
    } catch (e) {}

    const { data: accounts, error: accountsError } = await supabase.from("accounts").select("*").eq("user_id", userId);
    if (accountsError) return res.status(500).json({ success: false, message: "Unable to load accounts", error: accountsError.message });

    const accountList = accounts || [];
    const accountIds = accountList.map(a => a.id).filter(Boolean);

    let balances = [];
    if (accountIds.length > 0) {
      const { data, error } = await supabase.from("account_balances").select("*").in("account_id", accountIds);
      if (error) return res.status(500).json({ success: false, message: "Unable to load account balances", error: error.message });
      balances = data || [];
    }

    const balanceMap = new Map(balances.map(b => [b.account_id, b]));
    const accountListWithBalances = accountList.map(a => ({ ...a, account_balances: balanceMap.has(a.id) ? [balanceMap.get(a.id)] : [] }));

    const checkingAccount = accountListWithBalances.find(a => String(a.account_type || "").toLowerCase() === "checking");
    const savingsAccount = accountListWithBalances.find(a => ["savings", "saving"].includes(String(a.account_type || "").toLowerCase()));
    const checkingBalance = Number(checkingAccount?.account_balances?.[0]?.available_balance ?? 0);
    const savingsBalance = Number(savingsAccount?.account_balances?.[0]?.available_balance ?? 0);

    let cards = [];
    try {
      const result = await supabase.from("cards").select("*").eq("user_id", userId).order("created_at", { ascending: false });
      if (!result.error) cards = result.data || [];
    } catch (e) {}
    const cardBalance = Number(cards[0]?.balance ?? 0);

    return res.json({
      success: true, user: req.user, profile, address,
      accounts: accountListWithBalances, cards,
      balances: { checking: checkingBalance, savings: savingsBalance, card: cardBalance }
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load user" });
  }
});

/* =====================================================
   AUTH — FORGOT PASSWORD
===================================================== */

app.post("/api/auth/forgot-password/send-otp", async (req, res) => {
  try {
    const { email } = req.body || {};
    const cleanEmail = String(email || "").trim().toLowerCase();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ success: false, message: "Please enter a valid email address." });
    }

    try {
      const { data: list } = await supabase.auth.admin.listUsers();
      const found = (list?.users || []).find(u => String(u.email || "").toLowerCase() === cleanEmail);
      if (!found) return res.status(404).json({ success: false, message: "No account found with that email." });
    } catch (e) {}

    const code = crypto.randomInt(100000, 1000000).toString();
    const codeHash = crypto.createHash("sha256").update(code).digest("hex");
    const expiresAt = new Date(Date.now() + CODE_EXPIRY).toISOString();

    const { data: action, error: actionError } = await supabase.from("password_reset_otps").insert({
      email: cleanEmail, code_hash: codeHash, expires_at: expiresAt, attempts: 0
    }).select().single();
    if (actionError || !action) return res.status(500).json({ success: false, message: "Unable to create password reset request." });

    await sendOtpEmail({
      to: cleanEmail,
      subject: `${MAIL_BRAND} — Password Reset Code`,
      heading: "Password reset",
      intro: "Use the code below to reset your password:",
      code,
      footer: `If you did not request a password reset, please contact ${MAIL_BRAND} Support immediately.`
    });

    return res.json({ success: true, message: "Verification code sent to your email.", action_id: action.id });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to send verification code." });
  }
});

app.post("/api/auth/forgot-password/verify", async (req, res) => {
  try {
    const { action_id, code, new_password } = req.body || {};
    if (!action_id || !code) return res.status(400).json({ success: false, message: "Action ID and code are required." });
    if (!/^\d{6}$/.test(String(code).trim())) return res.status(400).json({ success: false, message: "Enter a valid 6-digit code." });
    if (!new_password || String(new_password).length < 8) return res.status(400).json({ success: false, message: "Password must be at least 8 characters." });

    const { data: row } = await supabase.from("password_reset_otps").select("*").eq("id", action_id).maybeSingle();
    if (!row) return res.status(404).json({ success: false, message: "Reset request not found." });
    if (row.used_at) return res.status(400).json({ success: false, message: "This code has already been used." });
    if (new Date(row.expires_at).getTime() < Date.now()) return res.status(400).json({ success: false, message: "Code has expired." });

    const submittedHash = crypto.createHash("sha256").update(String(code).trim()).digest("hex");
    if (submittedHash !== row.code_hash) {
      await supabase.from("password_reset_otps").update({ attempts: (row.attempts || 0) + 1 }).eq("id", action_id);
      return res.status(401).json({ success: false, message: "Incorrect verification code." });
    }

    const { data: list } = await supabase.auth.admin.listUsers();
    const target = (list?.users || []).find(u => String(u.email || "").toLowerCase() === String(row.email || "").toLowerCase());
    if (!target) return res.status(404).json({ success: false, message: "Account not found." });

    const { error: updErr } = await supabase.auth.admin.updateUserById(target.id, { password: new_password });
    if (updErr) return res.status(500).json({ success: false, message: updErr.message || "Unable to update password." });

    await supabase.from("password_reset_otps").update({ used_at: new Date().toISOString() }).eq("id", action_id);
    return res.json({ success: true, message: "Password reset successful." });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to reset password." });
  }
});

/* =====================================================
   AUTH — CHANGE PASSWORD
===================================================== */

app.post("/api/auth/change-password/send-otp", authenticate, async (req, res) => {
  try {
    const { current_password, new_password } = req.body || {};
    if (!current_password) return res.status(400).json({ success: false, message: "Current password is required." });
    if (!new_password || String(new_password).length < 8) return res.status(400).json({ success: false, message: "New password must be at least 8 characters." });

    const authClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
    const { data: signIn, error: signInError } = await authClient.auth.signInWithPassword({ email: req.user.email, password: current_password });
    if (signInError || !signIn?.user) return res.status(401).json({ success: false, message: "Current password is incorrect." });

    const code = crypto.randomInt(100000, 1000000).toString();
    const codeHash = crypto.createHash("sha256").update(code).digest("hex");
    const expiresAt = new Date(Date.now() + CODE_EXPIRY).toISOString();

    const { data: action, error: actionError } = await supabase.from("password_change_otps").insert({
      user_id: req.user.id, code_hash: codeHash, expires_at: expiresAt, attempts: 0
    }).select().single();
    if (actionError || !action) return res.status(500).json({ success: false, message: "Unable to create verification code." });

    await sendOtpEmail({
      to: req.user.email,
      subject: `${MAIL_BRAND} — Confirm Password Change`,
      heading: "Password change verification",
      intro: "Use the code below to confirm your new password:",
      code,
      footer: `If you did not request this change, please contact ${MAIL_BRAND} Support immediately.`
    });

    return res.json({ success: true, message: "Verification code sent.", action_id: action.id });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to send verification code." });
  }
});

app.post("/api/auth/change-password/verify", authenticate, async (req, res) => {
  try {
    const { action_id, code, current_password, new_password } = req.body || {};
    if (!action_id || !code) return res.status(400).json({ success: false, message: "Action ID and code are required." });
    if (!/^\d{6}$/.test(String(code).trim())) return res.status(400).json({ success: false, message: "Enter a valid 6-digit code." });
    if (!new_password || String(new_password).length < 8) return res.status(400).json({ success: false, message: "Password must be at least 8 characters." });

    const { data: row } = await supabase.from("password_change_otps").select("*").eq("id", action_id).eq("user_id", req.user.id).maybeSingle();
    if (!row) return res.status(404).json({ success: false, message: "Verification request not found." });
    if (row.used_at) return res.status(400).json({ success: false, message: "This code has already been used." });
    if (new Date(row.expires_at).getTime() < Date.now()) return res.status(400).json({ success: false, message: "Code has expired." });

    const submittedHash = crypto.createHash("sha256").update(String(code).trim()).digest("hex");
    if (submittedHash !== row.code_hash) {
      await supabase.from("password_change_otps").update({ attempts: (row.attempts || 0) + 1 }).eq("id", action_id);
      return res.status(401).json({ success: false, message: "Incorrect verification code." });
    }

    if (current_password) {
      const authClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
      });
      const { error: signInError } = await authClient.auth.signInWithPassword({ email: req.user.email, password: current_password });
      if (signInError) return res.status(401).json({ success: false, message: "Current password is incorrect." });
    }

    const { error: updErr } = await supabase.auth.admin.updateUserById(req.user.id, { password: new_password });
    if (updErr) return res.status(500).json({ success: false, message: updErr.message || "Unable to update password." });

    await supabase.from("password_change_otps").update({ used_at: new Date().toISOString() }).eq("id", action_id);
    return res.json({ success: true, message: "Password updated successfully." });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to update password." });
  }
});

/* =====================================================
   ACCOUNTS
===================================================== */

app.get("/api/accounts", authenticate, async (req, res) => {
  try {
    const { data: accounts, error: accountsError } = await supabase.from("accounts").select("*").eq("user_id", req.user.id);
    if (accountsError) return res.status(500).json({ success: false, message: accountsError.message });

    const accountList = accounts || [];
    const accountIds = accountList.map(a => a.id).filter(Boolean);

    let balances = [];
    if (accountIds.length) {
      const { data, error } = await supabase.from("account_balances").select("*").in("account_id", accountIds);
      if (error) return res.status(500).json({ success: false, message: error.message });
      balances = data || [];
    }

    const balanceMap = new Map(balances.map(b => [b.account_id, b]));
    const result = accountList.map(a => ({ ...a, account_balances: balanceMap.has(a.id) ? [balanceMap.get(a.id)] : [] }));

    return res.json({ success: true, accounts: result });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load accounts" });
  }
});

app.get("/api/accounts/:id", authenticate, async (req, res) => {
  try {
    const { data: account, error: accountError } = await supabase.from("accounts").select("*").eq("id", req.params.id).eq("user_id", req.user.id).maybeSingle();
    if (accountError || !account) return res.status(404).json({ success: false, message: "Account not found" });

    const { data: balance, error: balanceError } = await supabase.from("account_balances").select("*").eq("account_id", account.id).maybeSingle();
    if (balanceError) return res.status(500).json({ success: false, message: balanceError.message });

    return res.json({ success: true, account: { ...account, account_balances: balance ? [balance] : [] } });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load account" });
  }
});

/* =====================================================
   ACCOUNTS — OPEN NEW
===================================================== */

app.post("/api/accounts/open", authenticate, async (req, res) => {
  try {
    const { account_name, account_type, password } = req.body || {};
    const type = String(account_type || "").trim().toLowerCase();
    const name = String(account_name || "").trim();

    if (!["savings", "current"].includes(type)) {
      return res.status(400).json({ success: false, message: "Invalid account type. Choose savings or current." });
    }
    if (!password) return res.status(400).json({ success: false, message: "Password is required to confirm." });

    const authClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
    const { error: signInError } = await authClient.auth.signInWithPassword({ email: req.user.email, password });
    if (signInError) return res.status(401).json({ success: false, message: "Incorrect password." });

    const { data: existing } = await supabase.from("accounts").select("account_type").eq("user_id", req.user.id);
    const existingTypes = (existing || []).map(a => String(a.account_type || "").toLowerCase());
    if (existingTypes.includes(type)) {
      return res.status(400).json({ success: false, message: `You already have a ${type} account.` });
    }
    if (existingTypes.length >= 3) {
      return res.status(400).json({ success: false, message: "You've reached the maximum number of accounts." });
    }

    const { data: profile } = await supabase.from("profiles").select("currency").eq("id", req.user.id).maybeSingle();
    const currency = String(profile?.currency || "USD").toUpperCase();

    const accountNumber = await generateAccountNumber();
    const { data: account, error: createErr } = await supabase.from("accounts").insert({
      user_id: req.user.id,
      account_number: accountNumber,
      account_type: type,
      account_name: name || (type === "savings" ? "Savings" : "Current"),
      currency, status: "active"
    }).select().single();

    if (createErr || !account) {
      return res.status(500).json({ success: false, message: createErr?.message || "Unable to open account." });
    }

    await supabase.from("account_balances").insert({ account_id: account.id, available_balance: 0, ledger_balance: 0 });

    try {
      await supabase.from("notifications").insert({
        user_id: req.user.id,
        title: "New Account Opened",
        message: `Your ${type} account (...${String(accountNumber).slice(-4)}) is now active.`,
        type: "account"
      });
    } catch (e) {}

    return res.status(201).json({ success: true, message: `${type} account opened`, account });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to open account." });
  }
});

/* =====================================================
   SAVINGS — PIN & TRANSFERS
===================================================== */

app.post("/api/savings/set-pin", authenticate, async (req, res) => {
  try {
    const { pin } = req.body || {};
    if (!pin || String(pin).length !== 4) return res.status(400).json({ success: false, message: "PIN must be 4 digits" });
    const pinHash = crypto.createHash("sha256").update(String(pin)).digest("hex");
    const { error } = await supabase.from("profiles").update({ savings_pin_hash: pinHash }).eq("id", req.user.id);
    if (error) throw error;
    return res.json({ success: true, message: "PIN set successfully" });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to set PIN" });
  }
});

app.post("/api/savings/send-pin-otp", authenticate, async (req, res) => {
  try {
    const code = crypto.randomInt(100000, 1000000).toString();
    const codeHash = crypto.createHash("sha256").update(code).digest("hex");
    const expiresAt = new Date(Date.now() + CODE_EXPIRY).toISOString();

    const { error } = await supabase.from("pin_verifications").insert({
      user_id: req.user.id, code_hash: codeHash, expires_at: expiresAt, attempts: 0
    });
    if (error) return res.status(500).json({ success: false, message: "Database failed to save OTP." });

    await sendOtpEmail({
      to: req.user.email,
      subject: `${MAIL_BRAND} — PIN Change Code`,
      heading: "PIN change verification",
      intro: "You requested to change your Savings PIN. Use the code below to confirm:",
      code,
      footer: `If you did not request this PIN change, please contact ${MAIL_BRAND} Support immediately.`
    });

    return res.json({ success: true, message: "OTP sent" });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to send OTP" });
  }
});

app.post("/api/savings/confirm-pin-otp", authenticate, async (req, res) => {
  try {
    const { pin, otp } = req.body || {};
    if (!pin || String(pin).length !== 4) return res.status(400).json({ success: false, message: "Invalid PIN" });
    if (!otp || String(otp).length !== 6) return res.status(400).json({ success: false, message: "Invalid OTP" });

    const { data: verification } = await supabase.from("pin_verifications")
      .select("*").eq("user_id", req.user.id).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (!verification) return res.status(400).json({ success: false, message: "No OTP found" });
    if (new Date(verification.expires_at).getTime() < Date.now()) return res.status(400).json({ success: false, message: "OTP expired" });

    const otpHash = crypto.createHash("sha256").update(String(otp)).digest("hex");
    if (otpHash !== verification.code_hash) {
      await supabase.from("pin_verifications").update({ attempts: verification.attempts + 1 }).eq("id", verification.id);
      return res.status(401).json({ success: false, message: "Incorrect OTP code" });
    }

    const pinHash = crypto.createHash("sha256").update(String(pin)).digest("hex");
    const { error } = await supabase.from("profiles").update({ savings_pin_hash: pinHash }).eq("id", req.user.id);
    if (error) throw error;

    await supabase.from("pin_verifications").delete().eq("id", verification.id);
    return res.json({ success: true, message: "PIN updated successfully" });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to verify OTP" });
  }
});

app.post("/api/savings/verify-pin", authenticate, async (req, res) => {
  try {
    const { pin } = req.body || {};
    if (!pin) return res.status(400).json({ success: false, message: "PIN required" });
    const { data: profile } = await supabase.from("profiles").select("savings_pin_hash").eq("id", req.user.id).maybeSingle();
    if (!profile || !profile.savings_pin_hash) return res.status(400).json({ success: false, message: "No PIN set" });
    const pinHash = crypto.createHash("sha256").update(String(pin)).digest("hex");
    if (pinHash !== profile.savings_pin_hash) return res.status(401).json({ success: false, message: "Incorrect PIN" });
    return res.json({ success: true, message: "PIN verified" });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to verify PIN" });
  }
});

app.post("/api/savings/transfer", authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const { amount, direction } = req.body || {};
    const transferAmount = Number(amount);
    if (!Number.isFinite(transferAmount) || transferAmount <= 0) return res.status(400).json({ success: false, message: "Invalid amount" });

    if (await isUserSuspended(userId)) {
      return res.status(403).json({ success: false, message: "Your account is currently suspended. Please contact support." });
    }

    const { data: accounts } = await supabase.from("accounts").select("*").eq("user_id", userId);
    const checkingAcc = accounts.find(a => String(a.account_type || "").toLowerCase() === "checking");
    const savingsAcc = accounts.find(a => ["savings", "saving"].includes(String(a.account_type || "").toLowerCase()));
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

    await supabase.from("account_balances").update({ available_balance: newChecking, updated_at: new Date().toISOString() }).eq("account_id", checkingAcc.id);
    await supabase.from("account_balances").update({ available_balance: newSavings, updated_at: new Date().toISOString() }).eq("account_id", savingsAcc.id);

    const isToSavings = direction === "to_savings";
    await supabase.from("transactions").insert({
      user_id: userId, account_id: checkingAcc.id, account_number: checkingAcc.account_number,
      amount: transferAmount,
      type: isToSavings ? "Transfer to Savings" : "Transfer from Savings",
      direction: isToSavings ? "out" : "in",
      description: isToSavings ? "Transfer to Savings Account" : "Transfer from Savings Account",
      status: "completed", reference: generateReference("TRF")
    });

    return res.json({ success: true, message: "Transfer successful", newChecking, newSavings });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to complete transfer" });
  }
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
      const matching = (transfers || []).find(t => {
        const txTime = new Date(tx.created_at).getTime();
        const trfTime = new Date(t.created_at).getTime();
        return Math.abs(Number(tx.amount) - Number(t.amount)) < 0.01 && Math.abs(txTime - trfTime) < 60000;
      });
      if (matching) {
        return {
          ...tx,
          recipient_name: matching.recipient_name || tx.recipient_name,
          recipient_bank_name: matching.recipient_bank_name || tx.recipient_bank_name,
          recipient_account_number: matching.recipient_account_number || tx.recipient_account_number,
          recipient_swift_code: matching.recipient_swift_code || tx.recipient_swift_code,
          recipient_routing_number: matching.recipient_routing_number || tx.recipient_routing_number,
          description: matching.description || tx.description,
          reference: matching.reference || tx.reference
        };
      }
      return tx;
    });

    return res.json({ success: true, transactions: enrichedTransactions });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load transactions" });
  }
});

app.get("/api/transactions/upcoming", authenticate, async (req, res) => {
  try {
    const { data } = await supabase.from("transactions")
      .select("*").eq("user_id", req.user.id).eq("status", "pending")
      .order("created_at", { ascending: false }).limit(10);

    const upcoming = (data || []).map(tx => ({
      id: tx.id,
      merchant: tx.description || tx.type || "Upcoming",
      note: tx.status || "pending",
      amount: tx.direction === "in" ? Math.abs(Number(tx.amount)) : -Math.abs(Number(tx.amount)),
      created_at: tx.created_at
    }));
    return res.json({ success: true, upcoming });
  } catch (error) {
    return res.json({ success: true, upcoming: [] });
  }
});

/* =====================================================
   BENEFICIARIES
===================================================== */

app.get("/api/beneficiaries", authenticate, async (req, res) => {
  try {
    const { data, error } = await supabase.from("beneficiaries").select("*").eq("user_id", req.user.id).order("created_at", { ascending: false });
    if (error) return res.status(500).json({ success: false, message: error.message });
    return res.json({ success: true, beneficiaries: data || [] });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load beneficiaries" });
  }
});

app.post("/api/beneficiaries", authenticate, async (req, res) => {
  try {
    const { name, account_name, bank_name, account_number, swift_code, routing_number, currency } = req.body || {};
    const finalName = String(account_name || name || "").trim();
    if (!finalName || !bank_name || !account_number) {
      return res.status(400).json({ success: false, message: "Required beneficiary information is missing" });
    }

    const cleanBank = String(bank_name).trim();
    const cleanAccount = String(account_number).trim();

    // Prevent duplicates for the same user (same bank + account number)
    const { data: existing } = await supabase
      .from("beneficiaries")
      .select("id")
      .eq("user_id", req.user.id)
      .ilike("bank_name", cleanBank)
      .eq("account_number", cleanAccount)
      .limit(1);

    if (existing && existing.length > 0) {
      return res.status(409).json({
        success: false,
        message: "This beneficiary already exists."
      });
    }

    const { data, error } = await supabase.from("beneficiaries").insert({
      user_id: req.user.id,
      name: finalName,
      account_name: finalName,
      bank_name: cleanBank,
      account_number: cleanAccount,
      account_identifier: cleanAccount,
      swift_code: swift_code ? String(swift_code).trim().toUpperCase() : null,
      routing_number: routing_number ? String(routing_number).trim() : null,
      currency: currency || "USD"
    }).select().single();

    if (error) return res.status(400).json({ success: false, message: error.message });
    return res.status(201).json({ success: true, message: "Beneficiary added", beneficiary: data });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to create beneficiary" });
  }
});

app.delete("/api/beneficiaries/:id", authenticate, async (req, res) => {
  try {
    const { error } = await supabase.from("beneficiaries").delete().eq("id", req.params.id).eq("user_id", req.user.id);
    if (error) return res.status(400).json({ success: false, message: error.message });
    return res.json({ success: true, message: "Beneficiary deleted" });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to delete beneficiary" });
  }
});

/* =====================================================
   TRANSFERS — EXTERNAL
===================================================== */

app.post("/api/transfers", authenticate, async (req, res) => {
  try {
    const {
      recipient_name, recipient_bank_name, recipient_swift_code, recipient_routing_number,
      recipient_account_number, amount, description
    } = req.body || {};

    const hasSwift = !!String(recipient_swift_code || "").trim();
    const hasRouting = !!String(recipient_routing_number || "").trim();

    if (!recipient_name || !recipient_bank_name || !recipient_account_number || (!hasSwift && !hasRouting) || amount === undefined || amount === null) {
      return res.status(400).json({ success: false, message: "All recipient banking details and amount are required" });
    }

    const transferAmount = Number(amount);
    if (!Number.isFinite(transferAmount) || transferAmount <= 0) return res.status(400).json({ success: false, message: "Invalid transfer amount" });

    const { data: account, error: accountError } = await supabase.from("accounts")
      .select("*").eq("user_id", req.user.id).eq("account_type", "checking").in("status", ["active", "suspended"]).limit(1).maybeSingle();
    if (accountError || !account) return res.status(404).json({ success: false, message: "Active checking account not found" });

    const { data: balance, error: balanceError } = await supabase.from("account_balances").select("*").eq("account_id", account.id).maybeSingle();
    if (balanceError || !balance) return res.status(404).json({ success: false, message: "Account balance not found" });
    if (Number(balance.available_balance) < transferAmount) return res.status(400).json({ success: false, message: "Insufficient funds" });

    const TRANSFER_LIMIT = 5000000;
    const now = new Date();
    const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0)).toISOString();
    const startOfNextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0)).toISOString();

    const { data: monthlyTransfers } = await supabase.from("transfers")
      .select("amount").eq("sender_user_id", req.user.id).eq("status", "completed")
      .gte("created_at", startOfMonth).lt("created_at", startOfNextMonth);

    const totalSentThisMonth = (monthlyTransfers || []).reduce((sum, tx) => sum + Number(tx.amount), 0);
    if (totalSentThisMonth + transferAmount > TRANSFER_LIMIT) {
      return res.status(400).json({ success: false, message: `Transfer limit exceeded. You have $${(TRANSFER_LIMIT - totalSentThisMonth).toLocaleString()} remaining for this month.` });
    }

    const reference = generateReference("TRF");
    const { data: transfer, error: transferError } = await supabase.from("transfers").insert({
      sender_user_id: req.user.id,
      sender_account_id: account.id,
      amount: transferAmount,
      currency: account.currency || "USD",
      reference,
      status: "pending",
      description: description || "",
      recipient_name: String(recipient_name).trim(),
      recipient_bank_name: String(recipient_bank_name).trim(),
      recipient_swift_code: hasSwift ? String(recipient_swift_code).trim().toUpperCase() : null,
      recipient_routing_number: hasRouting ? String(recipient_routing_number).trim() : null,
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

    await sendOtpEmail({
      to: req.user.email,
      subject: `${MAIL_BRAND} — Transfer Verification`,
      heading: "Transfer verification",
      intro: `Your transfer verification code is below. Amount: ${formatMoneyServer(transferAmount)} to ${transfer.recipient_name || transfer.recipient_bank_name}.`,
      code: verificationCode,
      footer: `If you did not request this transfer, please contact ${MAIL_BRAND} Support immediately.`
    });

    return res.status(201).json({
      success: true,
      message: "Transfer verification required",
      transfer: {
        id: transfer.id, reference: transfer.reference, amount: transfer.amount, currency: transfer.currency,
        status: transfer.status,
        description: transfer.description || `External transfer to ${transfer.recipient_bank_name} (${transfer.recipient_account_number})`,
        recipient_name: transfer.recipient_name, recipient_bank_name: transfer.recipient_bank_name,
        recipient_account_number: transfer.recipient_account_number,
        recipient_swift_code: transfer.recipient_swift_code,
        recipient_routing_number: transfer.recipient_routing_number
      },
      verification: { required: true, expires_at: expiresAt }
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to process transfer" });
  }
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

    const { data: verification, error: verificationError } = await supabase.from("transfer_verifications")
      .select("*").eq("transfer_id", transfer_id).eq("user_id", req.user.id).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (verificationError || !verification) return res.status(404).json({ success: false, message: "Transfer verification not found" });
    if (verification.verified_at) return res.status(400).json({ success: false, message: "This verification code has already been used" });
    if (Number(verification.attempts) >= 5) return res.status(429).json({ success: false, message: "Too many incorrect attempts. Please request a new verification code." });

    const expiresAt = new Date(verification.expires_at).getTime();
    if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) return res.status(400).json({ success: false, message: "Verification code has expired" });

    const submittedHash = crypto.createHash("sha256").update(verificationCode).digest("hex");
    if (submittedHash !== verification.code_hash) {
      await supabase.from("transfer_verifications").update({ attempts: Number(verification.attempts) + 1 }).eq("id", verification.id);
      return res.status(400).json({ success: false, message: "Incorrect verification code" });
    }

    if (await isUserSuspended(req.user.id)) {
      await supabase.from("transfer_verifications").update({ verified_at: new Date().toISOString() }).eq("id", verification.id);
      await supabase.from("transfers").update({ status: "failed" }).eq("id", transfer_id);
      return res.status(403).json({
        success: false,
        code: "TRANSFER_FAILED_SUSPENDED",
        message: "Transaction was unsuccessful. Please contact support.",
        transfer: {
          id: transfer.id,
          reference: transfer.reference,
          amount: transfer.amount,
          currency: transfer.currency || "USD",
          status: "failed",
          created_at: new Date().toISOString(),
          description: transfer.description || `Transfer to ${transfer.recipient_bank_name}`,
          recipient_name: transfer.recipient_name,
          recipient_bank_name: transfer.recipient_bank_name,
          recipient_account_number: transfer.recipient_account_number,
          recipient_swift_code: transfer.recipient_swift_code,
          recipient_routing_number: transfer.recipient_routing_number,
          from_account_id: transfer.sender_account_id
        }
      });
    }

    const nowIso = new Date().toISOString();
    const { data: senderAcc } = await supabase.from("accounts").select("id, status").eq("user_id", req.user.id).eq("account_type", "checking").maybeSingle();

    if (senderAcc && String(senderAcc.status || "").toLowerCase() === "suspended") {
      await supabase.from("transfer_verifications").update({ verified_at: nowIso }).eq("id", verification.id);
      await supabase.from("transfers").update({ status: "failed" }).eq("id", transfer_id);
      return res.status(403).json({
        success: false,
        code: "TRANSFER_FAILED_SUSPENDED",
        message: "Transaction was unsuccessful. Please contact support.",
        transfer: {
          id: transfer.id,
          reference: transfer.reference,
          amount: transfer.amount,
          currency: transfer.currency || "USD",
          status: "failed",
          created_at: new Date().toISOString(),
          description: transfer.description || `Transfer to ${transfer.recipient_bank_name}`,
          recipient_name: transfer.recipient_name,
          recipient_bank_name: transfer.recipient_bank_name,
          recipient_account_number: transfer.recipient_account_number,
          recipient_swift_code: transfer.recipient_swift_code,
          recipient_routing_number: transfer.recipient_routing_number,
          from_account_id: transfer.sender_account_id
        }
      });
    }

    const { data: senderBal } = await supabase.from("account_balances").select("available_balance").eq("account_id", senderAcc.id).maybeSingle();

    await supabase.from("account_balances").update({
      available_balance: Number(senderBal.available_balance) - Number(transfer.amount),
      updated_at: nowIso
    }).eq("account_id", senderAcc.id);

    await supabase.from("transactions").insert({
      user_id: req.user.id, account_id: senderAcc.id,
      amount: transfer.amount, type: "Transfer Out", direction: "out",
      description: transfer.description || `External transfer to ${transfer.recipient_bank_name} (${transfer.recipient_account_number})`,
      status: "completed",
      recipient_name: transfer.recipient_name,
      recipient_bank_name: transfer.recipient_bank_name,
      recipient_account_number: transfer.recipient_account_number,
      recipient_swift_code: transfer.recipient_swift_code,
      recipient_routing_number: transfer.recipient_routing_number,
      reference: transfer.reference
    });

    await supabase.from("transfer_verifications").update({ verified_at: nowIso }).eq("id", verification.id);
    const { data: updatedTransfer } = await supabase.from("transfers").update({ status: "completed" }).eq("id", transfer_id).select().single();

    return res.status(200).json({
      success: true, message: "Transfer verification successful",
      transfer: {
        id: updatedTransfer.id, reference: updatedTransfer.reference, amount: updatedTransfer.amount,
        currency: updatedTransfer.currency, status: updatedTransfer.status, created_at: updatedTransfer.created_at,
        description: updatedTransfer.description || `External transfer to ${updatedTransfer.recipient_bank_name} (${updatedTransfer.recipient_account_number})`,
        recipient_name: updatedTransfer.recipient_name, recipient_bank_name: updatedTransfer.recipient_bank_name,
        recipient_account_number: updatedTransfer.recipient_account_number,
        recipient_swift_code: updatedTransfer.recipient_swift_code,
        recipient_routing_number: updatedTransfer.recipient_routing_number
      }
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to verify transfer" });
  }
});

/* =====================================================
   IMF VERIFICATION
===================================================== */

app.post("/api/transfers/verify-imf", authenticate, async (req, res) => {
  try {
    const { code } = req.body || {};
    if (!code || !/^\d{6}$/.test(String(code).trim())) {
      return res.status(400).json({ success: false, message: "Please enter a valid 6-digit IMF code." });
    }

    const { data: row, error: rowError } = await supabase.from("verification_codes")
      .select("code, require_verification").eq("code_type", "imf").maybeSingle();

    if (rowError) return res.status(500).json({ success: false, message: "Unable to verify IMF code." });
    if (!row || !row.code) return res.status(400).json({ success: false, message: "IMF verification is not configured." });
    if (!row.require_verification) return res.json({ success: true, message: "IMF verification not required." });

    if (String(code).trim() !== String(row.code).trim()) {
      return res.status(401).json({ success: false, message: "Invalid IMF code." });
    }
    return res.json({ success: true, message: "IMF code verified." });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to verify IMF code." });
  }
});

/* =====================================================
   UNIFIED OTP — ZELLE / BILL PAY / INTERNAL / CHECK DEPOSIT
===================================================== */

app.post("/api/otp/send", authenticate, async (req, res) => {
  try {
    if (await isUserSuspended(req.user.id)) {
      return res.status(403).json({ success: false, message: "Your account is currently suspended. Please contact support." });
    }

    const { action_type, payload, description } = req.body || {};
    if (!action_type) return res.status(400).json({ success: false, message: "action_type is required" });

    const code = crypto.randomInt(100000, 1000000).toString();
    const codeHash = crypto.createHash("sha256").update(code).digest("hex");
    const expiresAt = new Date(Date.now() + CODE_EXPIRY).toISOString();

    const { data: action, error } = await supabase.from("action_otps").insert({
      user_id: req.user.id, action_type, payload: payload || {}, code_hash: codeHash, expires_at: expiresAt, attempts: 0
    }).select().single();
    if (error || !action) return res.status(500).json({ success: false, message: "Unable to create OTP." });

    await sendOtpEmail({
      to: req.user.email,
      subject: `${MAIL_BRAND} — Verification Code`,
      heading: description || "Verification required",
      intro: "Use the code below to complete your action:",
      code,
      footer: `If you did not request this action, please contact ${MAIL_BRAND} Support immediately.`
    });

    return res.json({ success: true, action_id: action.id, expires_at: expiresAt });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to send OTP." });
  }
});

app.post("/api/otp/verify", authenticate, async (req, res) => {
  try {
    const { action_id, code } = req.body || {};
    if (!action_id || !code) return res.status(400).json({ success: false, message: "Action ID and code are required." });
    if (!/^\d{6}$/.test(String(code).trim())) return res.status(400).json({ success: false, message: "Enter a valid 6-digit code." });

    if (await isUserSuspended(req.user.id)) {
      return res.status(403).json({ success: false, message: "Your account is currently suspended. Please contact support." });
    }

    const { data: action } = await supabase.from("action_otps").select("*").eq("id", action_id).eq("user_id", req.user.id).maybeSingle();
    if (!action) return res.status(404).json({ success: false, message: "OTP request not found." });
    if (action.verified_at) return res.status(400).json({ success: false, message: "This code has already been used." });
    if (new Date(action.expires_at).getTime() < Date.now()) return res.status(400).json({ success: false, message: "Code has expired." });

    const submittedHash = crypto.createHash("sha256").update(String(code).trim()).digest("hex");
    if (submittedHash !== action.code_hash) {
      await supabase.from("action_otps").update({ attempts: (action.attempts || 0) + 1 }).eq("id", action_id);
      return res.status(401).json({ success: false, message: "Incorrect verification code." });
    }

    const payload = action.payload || {};
    const type = action.action_type;
    let receipt = {};

    if (type === "internal_transfer") {
      const { from_account_id, to_account_id, amount, memo } = payload;
      const amt = Number(amount);
      if (!from_account_id || !to_account_id || !amt) return res.status(400).json({ success: false, message: "Invalid transfer details." });

      const { data: fromAcc } = await supabase.from("accounts").select("*").eq("id", from_account_id).eq("user_id", req.user.id).maybeSingle();
      const { data: toAcc } = await supabase.from("accounts").select("*").eq("id", to_account_id).eq("user_id", req.user.id).maybeSingle();
      if (!fromAcc || !toAcc) return res.status(404).json({ success: false, message: "Account not found." });

      const { data: fromBal } = await supabase.from("account_balances").select("*").eq("account_id", fromAcc.id).maybeSingle();
      if (!fromBal || Number(fromBal.available_balance) < amt) return res.status(400).json({ success: false, message: "Insufficient funds." });

      const { data: toBal } = await supabase.from("account_balances").select("*").eq("account_id", toAcc.id).maybeSingle();
      const nowIso = new Date().toISOString();
      await supabase.from("account_balances").update({ available_balance: Number(fromBal.available_balance) - amt, updated_at: nowIso }).eq("account_id", fromAcc.id);
      await supabase.from("account_balances").update({ available_balance: Number(toBal?.available_balance || 0) + amt, updated_at: nowIso }).eq("account_id", toAcc.id);

      const ref = generateReference("ITR");
      await supabase.from("transactions").insert({
        user_id: req.user.id, account_id: fromAcc.id, amount: amt, type: "Internal Transfer",
        direction: "out", description: memo || `Transfer to ${toAcc.account_type} (****${String(toAcc.account_number).slice(-4)})`,
        status: "completed", reference: ref
      });
      receipt = { reference: ref, amount: amt, currency: fromAcc.currency || "USD", status: "completed", description: memo || "Internal transfer", from_account_id: fromAcc.id, recipient_name: `Own ${toAcc.account_type}`, recipient_bank_name: "Internal Transfer", recipient_account_number: toAcc.account_number };
    } else if (type === "bill_pay") {
      const { account_id, biller, amount } = payload;
      const amt = Number(amount);
      const { data: acc } = await supabase.from("accounts").select("*").eq("id", account_id).eq("user_id", req.user.id).maybeSingle();
      if (!acc) return res.status(404).json({ success: false, message: "Account not found." });
      const { data: bal } = await supabase.from("account_balances").select("*").eq("account_id", acc.id).maybeSingle();
      if (!bal || Number(bal.available_balance) < amt) return res.status(400).json({ success: false, message: "Insufficient funds." });

      await supabase.from("account_balances").update({ available_balance: Number(bal.available_balance) - amt, updated_at: new Date().toISOString() }).eq("account_id", acc.id);
      const ref = generateReference("BILL");
      await supabase.from("transactions").insert({
        user_id: req.user.id, account_id: acc.id, amount: amt, type: "Bill Payment",
        direction: "out", description: `Bill payment: ${biller}`, status: "completed", reference: ref,
        recipient_name: biller, recipient_bank_name: "Bill Payment"
      });
      receipt = { reference: ref, amount: amt, currency: acc.currency || "USD", status: "completed", description: `Bill payment: ${biller}`, from_account_id: acc.id, recipient_name: biller, recipient_bank_name: "Bill Payment", recipient_account_number: "" };
    } else if (type === "zelle") {
      const { account_id, recipient, amount } = payload;
      const amt = Number(amount);
      const { data: acc } = await supabase.from("accounts").select("*").eq("id", account_id).eq("user_id", req.user.id).maybeSingle();
      if (!acc) return res.status(404).json({ success: false, message: "Account not found." });
      const { data: bal } = await supabase.from("account_balances").select("*").eq("account_id", acc.id).maybeSingle();
      if (!bal || Number(bal.available_balance) < amt) return res.status(400).json({ success: false, message: "Insufficient funds." });

      await supabase.from("account_balances").update({ available_balance: Number(bal.available_balance) - amt, updated_at: new Date().toISOString() }).eq("account_id", acc.id);
      const ref = generateReference("ZEL");
      await supabase.from("transactions").insert({
        user_id: req.user.id, account_id: acc.id, amount: amt, type: "Zelle Transfer",
        direction: "out", description: `Zelle to ${recipient}`, status: "completed", reference: ref,
        recipient_name: recipient, recipient_bank_name: "Zelle"
      });
      receipt = { reference: ref, amount: amt, currency: acc.currency || "USD", status: "completed", description: `Zelle to ${recipient}`, from_account_id: acc.id, recipient_name: recipient, recipient_bank_name: "Zelle", recipient_account_number: recipient };
    } else if (type === "check_deposit") {
      const { account_id, check_number, amount } = payload;
      const amt = Number(amount);
      const { data: acc } = await supabase.from("accounts").select("*").eq("id", account_id).eq("user_id", req.user.id).maybeSingle();
      if (!acc) return res.status(404).json({ success: false, message: "Account not found." });
      const { data: bal } = await supabase.from("account_balances").select("*").eq("account_id", acc.id).maybeSingle();

      await supabase.from("account_balances").update({ available_balance: Number(bal?.available_balance || 0) + amt, updated_at: new Date().toISOString() }).eq("account_id", acc.id);
      const ref = generateReference("CHK");
      await supabase.from("transactions").insert({
        user_id: req.user.id, account_id: acc.id, amount: amt, type: "Check Deposit",
        direction: "in", description: `Check deposit #${check_number}`, status: "completed", reference: ref,
        recipient_name: "Check Deposit", recipient_bank_name: "Mobile Check"
      });
      receipt = { reference: ref, amount: amt, currency: acc.currency || "USD", status: "completed", description: `Check deposit #${check_number}`, from_account_id: acc.id, recipient_name: "Check Deposit", recipient_bank_name: "Mobile Check", recipient_account_number: check_number };
    }

    await supabase.from("action_otps").update({ verified_at: new Date().toISOString() }).eq("id", action_id);
    return res.json({ success: true, message: "Action completed successfully", receipt });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to verify OTP." });
  }
});

/* =====================================================
   CARDS
===================================================== */

app.get("/api/cards", authenticate, async (req, res) => {
  try {
    const { data: existingCards, error: fetchError } = await supabase.from("cards").select("*").eq("user_id", req.user.id).order("created_at", { ascending: false });
    if (fetchError) return res.status(500).json({ success: false, message: fetchError.message });
    if (existingCards && existingCards.length > 0) return res.json({ success: true, cards: existingCards });

    const { data: account } = await supabase.from("accounts").select("id").eq("user_id", req.user.id).eq("account_type", "checking").maybeSingle();
    if (!account) return res.status(404).json({ success: false, message: "No checking account found to attach card to" });

    const cardDetails = generateCardDetails();
    const { data: newCard, error: createError } = await supabase.from("cards").insert({
      user_id: req.user.id, account_id: account.id, card_number: cardDetails.card_number,
      last_four: cardDetails.last_four, expiry_month: cardDetails.expiry_month, expiry_year: cardDetails.expiry_year,
      cvv: cardDetails.cvv, card_type: "debit", brand: "Visa", status: "active", balance: 0
    }).select().single();
    if (createError) return res.status(500).json({ success: false, message: "Failed to create card", error: createError.message });
    return res.json({ success: true, cards: [newCard] });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load cards" });
  }
});

app.post("/api/cards/issue", authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    if (await isUserSuspended(userId)) {
      return res.status(403).json({ success: false, message: "Your account is currently suspended. Please contact support." });
    }

    const { card_type, card_name, fee, initial_deposit } = req.body || {};
    const depositAmount = Number(initial_deposit);
    const cardFee = Number(fee || 0);
    if (!Number.isFinite(depositAmount) || depositAmount <= 0) return res.status(400).json({ success: false, message: "Invalid initial deposit amount" });

    const { data: account } = await supabase.from("accounts").select("*").eq("user_id", userId).eq("account_type", "checking").maybeSingle();
    if (!account) return res.status(404).json({ success: false, message: "Checking account not found" });

    const { data: balance } = await supabase.from("account_balances").select("*").eq("account_id", account.id).maybeSingle();
    if (!balance) return res.status(404).json({ success: false, message: "Account balance not found" });

    const currentBalance = Number(balance.available_balance);
    const totalDeduction = depositAmount + cardFee;
    if (currentBalance < totalDeduction) return res.status(400).json({ success: false, message: `Insufficient funds. You need $${totalDeduction.toFixed(2)} (Deposit + Fee).` });

    const cardDetails = generateCardDetails();
    const { data: newCard, error: cardError } = await supabase.from("cards").insert({
      user_id: userId, account_id: account.id, card_number: cardDetails.card_number, last_four: cardDetails.last_four,
      expiry_month: cardDetails.expiry_month, expiry_year: cardDetails.expiry_year, cvv: cardDetails.cvv,
      card_type: card_type || "debit", brand: "Visa", status: "active", balance: depositAmount
    }).select().single();
    if (cardError) return res.status(500).json({ success: false, message: "Failed to create card record" });

    await supabase.from("account_balances").update({ available_balance: currentBalance - totalDeduction, updated_at: new Date().toISOString() }).eq("account_id", account.id);
    await supabase.from("transactions").insert({
      user_id: userId, account_id: account.id, account_number: account.account_number,
      amount: totalDeduction, type: "Card Issuance", direction: "out",
      description: `Issuance of ${card_name || "New Card"} (Deposit: $${depositAmount.toFixed(2)}, Fee: $${cardFee.toFixed(2)})`,
      status: "completed", reference: generateReference("CRD")
    });

    try { await supabase.from("notifications").insert({ user_id: userId, title: "New Card Issued", message: `Your ${card_name || "new card"} has been issued. $${depositAmount.toFixed(2)} loaded.`, type: "transaction" }); } catch (e) {}

    return res.status(201).json({ success: true, message: "Card issued successfully", card: newCard });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to issue card." });
  }
});

app.post("/api/cards/virtual", authenticate, async (req, res) => {
  try {
    const { account_id } = req.body || {};
    if (!account_id) return res.status(400).json({ success: false, message: "Account ID required" });

    const { data: account } = await supabase.from("accounts").select("*").eq("id", account_id).eq("user_id", req.user.id).maybeSingle();
    if (!account) return res.status(404).json({ success: false, message: "Account not found" });

    const cardDetails = generateCardDetails();
    return res.json({
      success: true,
      virtual_card: {
        card_number: cardDetails.card_number,
        expiry_month: cardDetails.expiry_month,
        expiry_year: cardDetails.expiry_year,
        cvv: cardDetails.cvv,
        card_name: account.account_name || account.account_type || "Virtual Card"
      }
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to generate virtual card" });
  }
});

/* =====================================================
   REWARDS
===================================================== */

app.get("/api/rewards", authenticate, async (req, res) => {
  try {
    const { data: row } = await supabase.from("rewards").select("*").eq("user_id", req.user.id).maybeSingle();
    const { data: txs } = await supabase.from("transactions").select("*").eq("user_id", req.user.id).order("created_at", { ascending: false }).limit(8);

    return res.json({
      success: true,
      rewards_cash: Number(row?.rewards_cash || 0),
      auto_redeem_threshold: Number(row?.auto_redeem_threshold || 25),
      categories: [
        { id: "travel", name: "Travel", rate: 5, earned: Number(row?.travel_earned || 0), max: Number(row?.travel_max || 500) },
        { id: "dining", name: "Dining", rate: 3, earned: Number(row?.dining_earned || 0), max: Number(row?.dining_max || 300) },
        { id: "entertainment", name: "Entertainment", rate: 2, earned: Number(row?.entertainment_earned || 0), max: Number(row?.entertainment_max || 200) }
      ],
      offer: row?.offer || null,
      recent_activity: (txs || []).map(t => ({
        id: t.id,
        title: t.description || t.type || "Reward",
        subtitle: t.created_at ? new Date(t.created_at).toLocaleDateString() : "",
        amount: t.direction === "in" ? Math.abs(Number(t.amount)) : -Math.abs(Number(t.amount)),
        type: t.type
      }))
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load rewards" });
  }
});

app.post("/api/rewards/redeem", authenticate, async (req, res) => {
  try {
    const { data: row } = await supabase.from("rewards").select("*").eq("user_id", req.user.id).maybeSingle();
    const balance = Number(row?.rewards_cash || 0);
    if (balance < 1) return res.status(400).json({ success: false, message: "No rewards cash available to redeem" });

    const { data: accounts } = await supabase.from("accounts").select("*").eq("user_id", req.user.id);
    const checkingAcc = (accounts || []).find(a => String(a.account_type || "").toLowerCase() === "checking");
    const savingsAcc = (accounts || []).find(a => ["savings", "saving"].includes(String(a.account_type || "").toLowerCase()));
    const targetAccount = checkingAcc || savingsAcc;

    if (!targetAccount) {
      return res.status(400).json({ success: false, message: "No eligible account found to receive rewards cash" });
    }

    const targetType = String(targetAccount.account_type || "").toLowerCase() === "checking" ? "checking" : "savings";

    const { data: bal } = await supabase.from("account_balances").select("*").eq("account_id", targetAccount.id).maybeSingle();
    const nowIso = new Date().toISOString();

    if (bal) {
      await supabase.from("account_balances").update({
        available_balance: Number(bal.available_balance || 0) + balance,
        ledger_balance: Number(bal.ledger_balance ?? bal.available_balance ?? 0) + balance,
        updated_at: nowIso
      }).eq("account_id", targetAccount.id);
    } else {
      await supabase.from("account_balances").insert({
        account_id: targetAccount.id,
        available_balance: balance,
        ledger_balance: balance
      });
    }

    await supabase.from("rewards").upsert({ user_id: req.user.id, rewards_cash: 0 }, { onConflict: "user_id" });
    await supabase.from("transactions").insert({
      user_id: req.user.id,
      account_id: targetAccount.id,
      account_number: targetAccount.account_number,
      amount: balance,
      type: "Rewards Redemption",
      direction: "in",
      description: `Redeemed rewards cash to ${targetType === "checking" ? "Checking" : "Savings"} account`,
      status: "completed",
      reference: generateReference("RWD")
    });

    try {
      await supabase.from("notifications").insert({
        user_id: req.user.id,
        title: "Rewards Redeemed",
        message: `${formatMoneyServer(balance)} rewards cash was credited to your ${targetType} account.`,
        type: "transaction"
      });
    } catch (e) {}

    return res.json({
      success: true,
      message: `Redeemed ${formatMoneyServer(balance)} to ${targetType}`,
      credited_to: targetType
    });
  } catch (error) {
    console.error("REWARDS REDEEM EXCEPTION:", error);
    return res.status(500).json({ success: false, message: "Unable to redeem rewards" });
  }
});

/* =====================================================
   CREDIT SCORE
===================================================== */

app.get("/api/credit-score", authenticate, async (req, res) => {
  try {
    let { data: row } = await supabase.from("credit_scores").select("*").eq("user_id", req.user.id).maybeSingle();

    if (!row) {
      const { data: created, error: createErr } = await supabase.from("credit_scores").insert({
        user_id: req.user.id,
        score: 650,
        status: "Good",
        details: "Your credit score is actively monitored. Check back regularly for updates.",
        updated_at: new Date().toISOString()
      }).select().single();
      if (!createErr) row = created;
      if (createErr) console.error("CREDIT SCORE AUTO-CREATE ERROR:", createErr);
    }

    if (!row) return res.json({ success: true, score: null, status: null, updated_at: null, details: null });

    return res.json({
      success: true,
      score: row.score,
      status: row.status,
      updated_at: row.updated_at,
      details: row.details || ""
    });
  } catch (error) {
    return res.json({ success: true, score: null, status: null, updated_at: null, details: null });
  }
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
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load dashboard summary" });
  }
});

app.get("/api/dashboard/budget", authenticate, async (req, res) => {
  try {
    const { data: row } = await supabase.from("budgets").select("*").eq("user_id", req.user.id).maybeSingle();
    return res.json({ success: true, budget: { monthly_limit: Number(row?.monthly_limit || 5000) } });
  } catch (error) {
    return res.json({ success: true, budget: { monthly_limit: 5000 } });
  }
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

    return res.json({ success: true, message: "Budget updated successfully", budget: { monthly_limit: Number(savedBudget.monthly_limit) } });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to update budget" });
  }
});

/* =====================================================
   LOANS
===================================================== */

app.get("/api/loans/mine", authenticate, async (req, res) => {
  try {
    const { data: loans, error } = await supabase.from("loans").select("*").eq("user_id", req.user.id).order("created_at", { ascending: false });
    if (error) return res.status(500).json({ success: false, message: error.message });

    const list = loans || [];
    const pendingLoan = list.find(l => String(l.status || "").toLowerCase() === "pending") || null;

    const lastRejected = list.find(l => String(l.status || "").toLowerCase() === "rejected" && l.rejected_at);
    let cooldown = { active: false, until: null, reason: null };
    if (lastRejected) {
      const until = new Date(new Date(lastRejected.rejected_at).getTime() + 24 * 60 * 60 * 1000).toISOString();
      if (Date.now() < new Date(until).getTime()) {
        cooldown = { active: true, until, reason: lastRejected.rejection_reason || "Recent rejection" };
      }
    }

    const MAX_LOAN = 10000;
    const used = list.filter(l => String(l.status || "").toLowerCase() === "approved").reduce((sum, l) => sum + Number(l.amount || 0), 0);
    const remaining = Math.max(0, MAX_LOAN - used);

    return res.json({ success: true, loans: list, pending_loan: pendingLoan, cooldown, limit: { max: MAX_LOAN, used, remaining } });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load loans" });
  }
});

app.post("/api/loans/apply", authenticate, async (req, res) => {
  try {
    if (await isUserSuspended(req.user.id)) {
      return res.status(403).json({ success: false, message: "Your account is currently suspended. Please contact support." });
    }

    const { amount, term_months, purpose, account_id, monthly_income, employment_status, currency } = req.body || {};
    const loanAmount = Number(amount);
    const term = Number(term_months);
    if (!Number.isFinite(loanAmount) || loanAmount < 500) return res.status(400).json({ success: false, message: "Loan amount must be at least 500." });
    if (!Number.isFinite(term) || term <= 0) return res.status(400).json({ success: false, message: "Invalid term." });
    if (!purpose) return res.status(400).json({ success: false, message: "Purpose is required." });
    if (!account_id) return res.status(400).json({ success: false, message: "Disbursement account required." });
    if (!monthly_income || Number(monthly_income) <= 0) return res.status(400).json({ success: false, message: "Monthly income required." });
    if (!employment_status) return res.status(400).json({ success: false, message: "Employment status required." });

    const { data: existingPending } = await supabase.from("loans").select("id").eq("user_id", req.user.id).eq("status", "pending").maybeSingle();
    if (existingPending) return res.status(409).json({ success: false, message: "You already have a pending loan application." });

    const { data: recent } = await supabase.from("loans").select("*").eq("user_id", req.user.id).eq("status", "rejected").order("rejected_at", { ascending: false }).limit(1).maybeSingle();
    if (recent && recent.rejected_at) {
      const until = new Date(recent.rejected_at).getTime() + 24 * 60 * 60 * 1000;
      if (Date.now() < until) return res.status(429).json({ success: false, message: "You are on a 24-hour cooldown after a recent rejection." });
    }

    const APR = 0.0999;
    const monthlyRate = APR / 12;
    const monthly_payment = loanAmount * monthlyRate * Math.pow(1 + monthlyRate, term) / (Math.pow(1 + monthlyRate, term) - 1);
    const total_repay = monthly_payment * term;
    const total_interest = total_repay - loanAmount;

    const reference = generateReference("LOAN");
    const { data: loan, error } = await supabase.from("loans").insert({
      user_id: req.user.id, account_id, amount: loanAmount, currency: currency || "USD",
      term_months: term, purpose, monthly_income: Number(monthly_income), employment_status,
      apr: APR, monthly_payment, total_repay, total_interest,
      status: "pending", reference
    }).select().single();

    if (error || !loan) return res.status(500).json({ success: false, message: error?.message || "Unable to submit application." });

    try {
      await supabase.from("notifications").insert({
        user_id: req.user.id, title: "Loan Application Submitted",
        message: `Your loan application for ${formatMoneyServer(loanAmount)} has been received and is under review. Ref: ${reference}`,
        type: "loan"
      });
    } catch (e) {}

    return res.status(201).json({ success: true, message: "Loan application submitted. We'll review and notify you shortly.", loan });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to submit loan application." });
  }
});

app.post("/api/loans/:id/cancel", authenticate, async (req, res) => {
  try {
    const { data: loan } = await supabase.from("loans").select("*").eq("id", req.params.id).eq("user_id", req.user.id).maybeSingle();
    if (!loan) return res.status(404).json({ success: false, message: "Loan not found." });
    if (String(loan.status || "").toLowerCase() !== "pending") return res.status(400).json({ success: false, message: "Only pending loans can be cancelled." });

    await supabase.from("loans").update({ status: "cancelled", cancelled_at: new Date().toISOString() }).eq("id", loan.id);
    return res.json({ success: true, message: "Loan application cancelled." });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to cancel loan." });
  }
});

/* =====================================================
   STATEMENTS
===================================================== */

app.get("/api/statements", authenticate, async (req, res) => {
  try {
    const now = new Date();
    const statements = [];
    for (let i = 0; i < 6; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      statements.push({ label: d.toLocaleDateString("en-US", { month: "long", year: "numeric" }), period: d.toISOString(), url: null });
    }
    return res.json({ success: true, statements });
  } catch (error) {
    return res.json({ success: true, statements: [] });
  }
});

/* =====================================================
   NOTIFICATIONS
===================================================== */

app.get("/api/notifications", authenticate, async (req, res) => {
  try {
    const { data, error } = await supabase.from("notifications").select("*").eq("user_id", req.user.id).order("created_at", { ascending: false });
    if (error) return res.status(500).json({ success: false, message: error.message });
    return res.json({ success: true, notifications: data || [] });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load notifications" });
  }
});

app.patch("/api/notifications/:id/read", authenticate, async (req, res) => {
  try {
    const { data, error } = await supabase.from("notifications").update({ read_at: new Date().toISOString() }).eq("id", req.params.id).eq("user_id", req.user.id).select().maybeSingle();
    if (error || !data) return res.status(404).json({ success: false, message: "Notification not found" });
    return res.json({ success: true, notification: data });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to update notification" });
  }
});

/* =====================================================
   PROFILE
===================================================== */

app.post("/api/profile/update-phone", authenticate, async (req, res) => {
  try {
    const { phone } = req.body || {};
    if (!phone || String(phone).trim().length < 7) return res.status(400).json({ success: false, message: "Please enter a valid phone number." });
    const { error } = await supabase.from("profiles").update({ phone: String(phone).trim() }).eq("id", req.user.id);
    if (error) return res.status(500).json({ success: false, message: error.message });
    return res.json({ success: true, message: "Phone number updated." });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to update phone." });
  }
});

app.post("/api/profile/photo", authenticate, (req, res) => {
  res.status(403).json({ success: false, message: "Only an administrator can change profile photos" });
});

app.delete("/api/profile/photo", authenticate, (req, res) => {
  res.status(403).json({ success: false, message: "Only an administrator can change profile photos" });
});

/* =====================================================
   SUPPORT CHAT (CUSTOMER SIDE)
===================================================== */

app.get("/support/messages/:userId", authenticate, async (req, res) => {
  try {
    const { userId } = req.params;
    if (req.user.id !== userId) return res.status(403).json({ success: false, message: "Unauthorized" });

    const { data, error } = await supabase.from("support_messages").select("*").eq("user_id", userId).order("created_at", { ascending: true });
    if (error) return res.status(500).json({ success: false, message: "Unable to load messages", error: error.message });
    return res.json({ success: true, messages: data || [] });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load messages" });
  }
});

app.post("/support/messages", authenticate, async (req, res) => {
  try {
    const { user_id, message } = req.body || {};
    if (!user_id || !message || !String(message).trim()) return res.status(400).json({ success: false, message: "Message is required" });
    if (req.user.id !== user_id) return res.status(403).json({ success: false, message: "Unauthorized" });

    const { data: existingConversation } = await supabase.from("support_conversations").select("id").eq("user_id", user_id).order("created_at", { ascending: false }).limit(1).maybeSingle();

    let conversationId = existingConversation?.id;
    if (!conversationId) {
      const { data: newConversation, error: createConversationError } = await supabase.from("support_conversations").insert({ user_id, subject: "Support Request", status: "open" }).select("id").single();
      if (createConversationError) return res.status(500).json({ success: false, message: "Unable to create support conversation" });
      conversationId = newConversation.id;
    }

    const { data, error } = await supabase.from("support_messages").insert({
      conversation_id: conversationId,
      sender_type: "customer",
      sender_id: user_id,
      message: String(message).trim(),
      created_at: new Date().toISOString(),
      is_read: false,
      sender: "user",
      user_id
    }).select("*").single();

    if (error) return res.status(500).json({ success: false, message: "Unable to send support message", error: error.message });
    return res.json({ success: true, message: data });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to send support message" });
  }
});

/* =====================================================
   ADMIN — USERS LIST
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
    } catch (e) {}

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

    const users = (profiles || []).filter(profile => !isAdminValue(profile.is_admin)).map(profile => {
      const authUser = authMap.get(profile.id);
      const userAccounts = accountsByUser.get(profile.id) || [];
      const account = userAccounts.find(item => String(item.account_type || "").toLowerCase() === "checking") || userAccounts[0] || null;
      const accountBalance = account ? balanceMap.get(account.id) : null;
      const fullName = `${profile.first_name || ""} ${profile.surname || ""}`.trim() || "Unnamed User";
      const balance = Number(accountBalance?.available_balance ?? accountBalance?.balance ?? 0);

      return {
        id: profile.id, full_name: fullName, first_name: profile.first_name || "", surname: profile.surname || "",
        email: authUser?.email || profile.email || "No email", phone: profile.phone || "",
        avatar_url: avatarMap.get(profile.id) || null, balance, account, account_balance: accountBalance, accounts: userAccounts
      };
    });

    return res.json({ success: true, users });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load users", error: error.message });
  }
});

/* =====================================================
   ADMIN — SINGLE USER DETAILS
===================================================== */

app.get("/api/admin/users/:id", authenticateAdmin, async (req, res) => {
  try {
    const userId = req.params.id;
    const { data: profile, error: profileError } = await supabase.from("profiles").select("*").eq("id", userId).maybeSingle();
    if (profileError || !profile) return res.status(404).json({ success: false, message: "User not found" });

    let authUser = null;
    try { const { data } = await supabase.auth.admin.getUserById(userId); authUser = data?.user || null; } catch (e) {}

    let address = null;
    try { const { data } = await supabase.from("customer_addresses").select("*").eq("user_id", userId).limit(1); address = data?.[0] || null; } catch (e) {}

    const { data: accounts, error: accountsError } = await supabase.from("accounts").select("*").eq("user_id", userId);
    if (accountsError) return res.status(500).json({ success: false, message: accountsError.message });

    const accountList = accounts || [];
    const accountIds = accountList.map(a => a.id).filter(Boolean);

    let balances = [];
    if (accountIds.length) {
      const { data } = await supabase.from("account_balances").select("*").in("account_id", accountIds);
      balances = data || [];
    }

    const balanceMap = new Map(balances.map(b => [b.account_id, b]));
    const accountsWithBalances = accountList.map(a => ({ ...a, account_balances: balanceMap.has(a.id) ? [balanceMap.get(a.id)] : [] }));

    let cards = [];
    try { const result = await supabase.from("cards").select("*").eq("user_id", userId); if (!result.error) cards = result.data || []; } catch (e) {}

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
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load user", error: error.message });
  }
});

/* =====================================================
   ADMIN — DELETE USER
===================================================== */

app.delete("/api/admin/users/:id", authenticateAdmin, async (req, res) => {
  try {
    const userId = req.params.id;
    if (!userId) return res.status(400).json({ success: false, message: "User ID is required" });

    const { data: profile } = await supabase.from("profiles").select("id, is_admin").eq("id", userId).maybeSingle();
    if (profile && isAdminValue(profile.is_admin)) {
      return res.status(403).json({ success: false, message: "Administrator accounts cannot be deleted here" });
    }

    const { data: accounts } = await supabase.from("accounts").select("id").eq("user_id", userId);
    const accountIds = (accounts || []).map(a => a.id);

    if (accountIds.length) await supabase.from("account_balances").delete().in("account_id", accountIds);
    await supabase.from("transactions").delete().eq("user_id", userId);
    await supabase.from("accounts").delete().eq("user_id", userId);
    await supabase.from("cards").delete().eq("user_id", userId);
    await supabase.from("budgets").delete().eq("user_id", userId);
    await supabase.from("beneficiaries").delete().eq("user_id", userId);
    await supabase.from("notifications").delete().eq("user_id", userId);
    await supabase.from("support_messages").delete().eq("user_id", userId);
    await supabase.from("support_conversations").delete().eq("user_id", userId);
    await supabase.from("customer_addresses").delete().eq("user_id", userId);
    await supabase.from("customer_consents").delete().eq("user_id", userId);
    await supabase.from("loans").delete().eq("user_id", userId);
    await supabase.from("transfers").delete().eq("sender_user_id", userId);
    await supabase.from("transfer_verifications").delete().eq("user_id", userId);
    await supabase.from("pin_verifications").delete().eq("user_id", userId);
    await supabase.from("password_change_otps").delete().eq("user_id", userId);
    await supabase.from("action_otps").delete().eq("user_id", userId);
    await supabase.from("rewards").delete().eq("user_id", userId);
    await supabase.from("credit_scores").delete().eq("user_id", userId);
    await supabase.from("pending_registrations").delete().eq("user_id", userId);
    await supabase.from("profiles").delete().eq("id", userId);

    try { await supabase.auth.admin.deleteUser(userId); } catch (e) { console.error("AUTH DELETE ERROR:", e); }

    return res.json({ success: true, message: "User deleted successfully" });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to delete user", error: error.message });
  }
});

/* =====================================================
   ADMIN — BALANCE UPDATE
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

    const { data: profile } = await supabase.from("profiles").select("id, is_admin").eq("id", userId).maybeSingle();
    if (!profile) return res.status(404).json({ success: false, message: "User not found" });
    if (isAdminValue(profile.is_admin)) return res.status(403).json({ success: false, message: "Administrator balances cannot be modified here" });

    const { data: accounts } = await supabase.from("accounts").select("*").eq("user_id", userId);
    const checkingAccount = (accounts || []).find(a => String(a.account_type || "").toLowerCase() === "checking");
    let savingsAccount = (accounts || []).find(a => ["savings", "saving"].includes(String(a.account_type || "").toLowerCase()));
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
      const { data: newSavings } = await supabase.from("accounts").insert({ user_id: userId, account_number: accountNumber, account_type: "savings", currency: "USD", status: "active" }).select().single();
      if (newSavings) {
        savingsAccount = newSavings;
        await supabase.from("account_balances").insert({ account_id: newSavings.id, available_balance: savings, ledger_balance: savings });
      }
    }

    const { data: existingCard } = await supabase.from("cards").select("*").eq("user_id", userId).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (existingCard) {
      await supabase.from("cards").update({ balance: card, updated_at: new Date().toISOString() }).eq("id", existingCard.id);
    } else {
      await supabase.from("cards").insert({ user_id: userId, account_id: checkingAccount.id, balance: card, card_type: "debit", brand: "Visa", last_four: "0000", status: "active" });
    }

    return res.json({ success: true, message: "User balances updated successfully", balances: { checking, savings, card } });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to update user balances", error: error.message });
  }
});

/* =====================================================
   ADMIN — UPDATE USER PHOTO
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
    if (imageBuffer.length > PROFILE_PHOTO_MAX_BYTES) return res.status(400).json({ success: false, message: "Profile photo must be smaller than 1.5MB" });

    const { data: target } = await supabase.from("profiles").select("id, is_admin, avatar_path").eq("id", userId).maybeSingle();
    if (!target) return res.status(404).json({ success: false, message: "User not found" });
    if (isAdminValue(target.is_admin)) return res.status(403).json({ success: false, message: "Photos can only be set for customers here" });

    const avatarPath = `${userId}/avatar-${Date.now()}.${ext}`;
    const { error: uploadError } = await supabase.storage.from(PROFILE_PHOTO_BUCKET).upload(avatarPath, imageBuffer, { contentType, cacheControl: "31536000", upsert: false });
    if (uploadError) return res.status(500).json({ success: false, message: "Unable to upload photo: " + uploadError.message });

    const { error: profileUpdateError } = await supabase.from("profiles").update({ avatar_path: avatarPath }).eq("id", userId);
    if (profileUpdateError) {
      await supabase.storage.from(PROFILE_PHOTO_BUCKET).remove([avatarPath]);
      return res.status(500).json({ success: false, message: "Could not save photo: " + profileUpdateError.message });
    }

    if (target.avatar_path && target.avatar_path !== avatarPath) {
      try { await supabase.storage.from(PROFILE_PHOTO_BUCKET).remove([target.avatar_path]); } catch (e) {}
    }

    return res.json({ success: true, message: "Profile photo updated successfully", avatar_url: await getProfileAvatarUrl(avatarPath) });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to update profile photo" });
  }
});

/* =====================================================
   ADMIN — DEPOSIT FUNDS
===================================================== */

async function handleAdminDeposit(req, res) {
  try {
    const userId = req.params.id;
    const {
      account_type,
      amount,
      depositor_name,
      description,
      note,
      reference: clientReference,
      transaction_date,
      created_at
    } = req.body || {};

    const type = String(account_type || "checking").trim().toLowerCase();
    const depositAmount = Number(amount);
    const depositorName = String(depositor_name || "").trim();
    const cleanNote = String(note || "").trim();
    const cleanDescription = String(description || "").trim() || `Deposit from ${depositorName}`;

    if (!["checking", "savings", "card"].includes(type)) {
      return res.status(400).json({ success: false, message: "account_type must be checking, savings, or card" });
    }
    if (!Number.isFinite(depositAmount) || depositAmount <= 0) {
      return res.status(400).json({ success: false, message: "Amount must be a number greater than zero" });
    }
    if (depositAmount > 100000000) {
      return res.status(400).json({ success: false, message: "Amount is too large" });
    }
    if (depositorName.length < 2) {
      return res.status(400).json({ success: false, message: "Depositor name is required (min 2 characters)" });
    }
    if (depositorName.length > 80) {
      return res.status(400).json({ success: false, message: "Depositor name is too long (max 80 characters)" });
    }

    const { data: profile } = await supabase.from("profiles").select("id, is_admin").eq("id", userId).maybeSingle();
    if (!profile) return res.status(404).json({ success: false, message: "User not found" });
    if (isAdminValue(profile.is_admin)) return res.status(403).json({ success: false, message: "Administrator accounts cannot be deposited into here" });

    const { data: accounts } = await supabase.from("accounts").select("*").eq("user_id", userId);
    const accountList = accounts || [];
    let targetAccount = null;

    if (type === "checking") {
      targetAccount = accountList.find(a => String(a.account_type || "").toLowerCase() === "checking");
    } else if (type === "savings") {
      targetAccount = accountList.find(a => ["savings", "saving"].includes(String(a.account_type || "").toLowerCase()));
    } else if (type === "card") {
      targetAccount = accountList.find(a => String(a.account_type || "").toLowerCase() === "checking") || accountList[0];
    }

    if (!targetAccount) return res.status(404).json({ success: false, message: `${type} account not found for this user` });

    const nowIso = new Date().toISOString();

    if (type === "card") {
      const { data: cardRow } = await supabase.from("cards").select("id, balance").eq("user_id", userId).order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (!cardRow) return res.status(404).json({ success: false, message: "Card not found for this user" });

      const newCardBalance = Number(cardRow.balance || 0) + depositAmount;
      const { error: cardUpdErr } = await supabase.from("cards").update({ balance: newCardBalance, updated_at: nowIso }).eq("id", cardRow.id);
      if (cardUpdErr) return res.status(500).json({ success: false, message: "Unable to update card balance" });
    } else {
      const { data: balRow } = await supabase.from("account_balances").select("id, available_balance, ledger_balance").eq("account_id", targetAccount.id).maybeSingle();

      if (balRow) {
        const newAvailable = Number(balRow.available_balance || 0) + depositAmount;
        const newLedger = Number(balRow.ledger_balance ?? balRow.available_balance ?? 0) + depositAmount;
        const { error: updErr } = await supabase.from("account_balances").update({ available_balance: newAvailable, ledger_balance: newLedger, updated_at: nowIso }).eq("account_id", targetAccount.id);
        if (updErr) return res.status(500).json({ success: false, message: "Unable to update account balance" });
      } else {
        const { error: insErr } = await supabase.from("account_balances").insert({ account_id: targetAccount.id, available_balance: depositAmount, ledger_balance: depositAmount });
        if (insErr) return res.status(500).json({ success: false, message: "Unable to create account balance" });
      }
    }

    const reference = String(clientReference || "").trim() || generateReference("DEP");

    const customDate = transaction_date || created_at;
    let finalCreatedAt = nowIso;
    if (customDate) {
      const parsed = new Date(customDate);
      if (!isNaN(parsed.getTime())) finalCreatedAt = parsed.toISOString();
    }

    const transactionRow = {
      user_id: userId,
      account_id: targetAccount.id,
      account_number: targetAccount.account_number,
      amount: depositAmount,
      type: "Deposit",
      direction: "in",
      description: cleanDescription,
      status: "completed",
      reference,
      depositor_name: depositorName,
      note: cleanNote || null,
      account_type: type,
      created_by: "admin",
      recipient_name: depositorName,
      created_at: finalCreatedAt
    };

    const { data: savedTransaction, error: txError } = await supabase.from("transactions").insert(transactionRow).select().single();

    if (txError) {
      if (txError.message.includes("account_number")) {
        delete transactionRow.account_number;
        const { data: retryTx, error: retryError } = await supabase.from("transactions").insert(transactionRow).select().single();
        if (retryError) return res.status(500).json({ success: false, message: "Unable to save deposit receipt: " + retryError.message });
        try { await supabase.from("notifications").insert({ user_id: userId, title: "Deposit Received", message: `${formatMoneyServer(depositAmount)} was deposited into your ${type} account by ${depositorName}. Ref: ${reference}`, type: "transaction" }); } catch (e) {}
        return res.status(201).json({ success: true, message: "Deposit recorded successfully", reference, transaction: retryTx });
      }
      return res.status(500).json({ success: false, message: "Unable to save deposit receipt: " + txError.message, error: txError.message });
    }

    try { await supabase.from("notifications").insert({ user_id: userId, title: "Deposit Received", message: `${formatMoneyServer(depositAmount)} was deposited into your ${type} account by ${depositorName}. Ref: ${reference}`, type: "transaction" }); } catch (e) {}

    return res.status(201).json({ success: true, message: "Deposit recorded successfully", reference, transaction: savedTransaction });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to process deposit", error: error.message });
  }
}

app.post("/api/admin/users/:id/deposits", authenticateAdmin, handleAdminDeposit);
app.post("/api/admin/users/:id/transactions", authenticateAdmin, handleAdminDeposit);

/* =====================================================
   ADMIN — SUSPEND / ACTIVATE
===================================================== */

app.patch("/api/admin/users/:userId/account-status", authenticateAdmin, async (req, res) => {
  try {
    const { userId } = req.params;
    const { status } = req.body || {};
    if (!userId) return res.status(400).json({ success: false, message: "User ID is required" });
    if (status !== "active" && status !== "suspended") return res.status(400).json({ success: false, message: "Status must be active or suspended" });

    const { data: account, error: accountError } = await supabase.from("accounts")
      .update({ status }).eq("user_id", userId).eq("account_type", "checking")
      .select("id, user_id, account_number, account_type, status").maybeSingle();

    if (accountError) return res.status(500).json({ success: false, message: "Unable to update account status", error: accountError.message });
    if (!account) return res.status(404).json({ success: false, message: "Checking account not found" });

    return res.status(200).json({
      success: true,
      message: status === "suspended" ? "User account suspended successfully" : "User account activated successfully",
      account
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to update account status" });
  }
});

/* =====================================================
   ADMIN — SUPPORT MESSAGES
===================================================== */

app.get(["/admin/support/messages/:userId", "/api/admin/support/messages/:userId"], authenticateAdmin, async (req, res) => {
  try {
    const { userId } = req.params;
    const { data, error } = await supabase.from("support_messages").select("*").eq("user_id", userId).order("created_at", { ascending: true });
    if (error) return res.status(500).json({ success: false, message: "Unable to load support messages: " + error.message });
    return res.json({ success: true, messages: data || [] });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load support messages" });
  }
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
      conversation_id: existingMessage.conversation_id,
      sender_type: "admin",
      sender_id: req.user.id,
      message: String(message).trim(),
      created_at: new Date().toISOString(),
      is_read: false,
      sender: "admin",
      user_id
    }).select("*").single();

    if (error) return res.status(500).json({ success: false, message: "Unable to send support reply", error: error.message });
    try { await supabase.from("notifications").insert({ user_id, title: "New Support Message", message: `You have received a new message from ${MAIL_BRAND} Support.`, type: "system" }); } catch (e) {}

    return res.json({ success: true, message: data });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to send support reply" });
  }
});

app.put(["/admin/support/messages/:userId/read", "/api/admin/support/messages/:userId/read"], authenticateAdmin, async (req, res) => {
  try {
    await supabase.from("support_messages").update({ is_read: true }).eq("user_id", req.params.userId).eq("sender", "user").eq("is_read", false);
    return res.json({ success: true, message: "Messages marked as read" });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to mark messages as read" });
  }
});

/* =====================================================
   ADMIN — STATS
===================================================== */

app.get("/api/admin/stats", authenticateAdmin, async (req, res) => {
  try {
    const { count: users } = await supabase.from("profiles").select("*", { count: "exact", head: true }).eq("is_admin", false);
    const { count: accounts } = await supabase.from("accounts").select("*", { count: "exact", head: true });
    const { count: pendingWithdrawals } = await supabase.from("withdrawals").select("*", { count: "exact", head: true }).eq("status", "pending");
    const { count: pendingTransfers } = await supabase.from("transfers").select("*", { count: "exact", head: true }).in("status", ["pending", "processing"]);

    return res.json({
      success: true,
      stats: {
        users: users || 0, accounts: accounts || 0,
        pending_withdrawals: pendingWithdrawals || 0,
        pending_transfers: pendingTransfers || 0
      }
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load admin statistics", error: error.message });
  }
});

/* =====================================================
   ADMIN — LOANS
===================================================== */

app.get("/api/admin/loans", authenticateAdmin, async (req, res) => {
  try {
    const status = String(req.query.status || "").trim().toLowerCase();
    let query = supabase.from("loans").select("*").order("created_at", { ascending: false });
    if (status) query = query.eq("status", status);

    const { data: loans, error } = await query;
    if (error) return res.status(500).json({ success: false, message: error.message });

    const userIds = Array.from(new Set((loans || []).map(l => l.user_id).filter(Boolean)));
    const profileMap = new Map();

    if (userIds.length) {
      const { data: profiles } = await supabase.from("profiles").select("id, first_name, surname, phone").in("id", userIds);
      (profiles || []).forEach(p => profileMap.set(p.id, p));

      let authUsers = [];
      try {
        for (let page = 1; page <= 10; page++) {
          const { data: authData } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
          const pageUsers = authData?.users || [];
          authUsers = authUsers.concat(pageUsers);
          if (pageUsers.length < 1000) break;
        }
      } catch (e) {}
      authUsers.forEach(u => {
        const existing = profileMap.get(u.id) || {};
        profileMap.set(u.id, { ...existing, email: u.email });
      });
    }

    const enriched = (loans || []).map(l => {
      const p = profileMap.get(l.user_id) || {};
      return {
        ...l,
        user: {
          full_name: `${p.first_name || ""} ${p.surname || ""}`.trim() || "Customer",
          email: p.email || "No email",
          phone: p.phone || "No phone"
        }
      };
    });

    return res.json({ success: true, loans: enriched });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load loans" });
  }
});

app.post("/api/admin/loans/:id/approve", authenticateAdmin, async (req, res) => {
  try {
    const loanId = req.params.id;
    const { data: loan } = await supabase.from("loans").select("*").eq("id", loanId).maybeSingle();
    if (!loan) return res.status(404).json({ success: false, message: "Loan not found" });
    if (String(loan.status || "").toLowerCase() !== "pending") return res.status(400).json({ success: false, message: "Only pending loans can be approved" });

    const { data: targetAcc } = await supabase.from("accounts").select("*").eq("id", loan.account_id).maybeSingle();
    const fallbackAcc = targetAcc || (await supabase.from("accounts").select("*").eq("user_id", loan.user_id).eq("account_type", "checking").maybeSingle())?.data;
    if (!fallbackAcc) return res.status(404).json({ success: false, message: "Disbursement account not found" });

    const { data: bal } = await supabase.from("account_balances").select("*").eq("account_id", fallbackAcc.id).maybeSingle();
    const nowIso = new Date().toISOString();

    if (bal) {
      await supabase.from("account_balances").update({
        available_balance: Number(bal.available_balance || 0) + Number(loan.amount),
        ledger_balance: Number(bal.ledger_balance ?? bal.available_balance ?? 0) + Number(loan.amount),
        updated_at: nowIso
      }).eq("account_id", fallbackAcc.id);
    } else {
      await supabase.from("account_balances").insert({ account_id: fallbackAcc.id, available_balance: Number(loan.amount), ledger_balance: Number(loan.amount) });
    }

    await supabase.from("transactions").insert({
      user_id: loan.user_id, account_id: fallbackAcc.id, account_number: fallbackAcc.account_number,
      amount: loan.amount, type: "Loan Disbursement", direction: "in",
      description: `Loan disbursement — ${loan.reference || ""}`, status: "completed",
      reference: loan.reference || generateReference("LOAN")
    });

    await supabase.from("loans").update({ status: "approved", approved_at: nowIso }).eq("id", loanId);

    try {
      await supabase.from("notifications").insert({
        user_id: loan.user_id, title: "Loan Approved",
        message: `Your loan of ${formatMoneyServer(loan.amount)} has been approved and disbursed.`,
        type: "loan"
      });
    } catch (e) {}

    return res.json({ success: true, message: "Loan approved and funds disbursed" });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to approve loan" });
  }
});

app.post("/api/admin/loans/:id/reject", authenticateAdmin, async (req, res) => {
  try {
    const loanId = req.params.id;
    const { reason } = req.body || {};

    const { data: loan } = await supabase.from("loans").select("*").eq("id", loanId).maybeSingle();
    if (!loan) return res.status(404).json({ success: false, message: "Loan not found" });
    if (String(loan.status || "").toLowerCase() !== "pending") return res.status(400).json({ success: false, message: "Only pending loans can be rejected" });

    await supabase.from("loans").update({
      status: "rejected", rejected_at: new Date().toISOString(),
      rejection_reason: reason ? String(reason).trim() : null
    }).eq("id", loanId);

    try {
      await supabase.from("notifications").insert({
        user_id: loan.user_id, title: "Loan Application Rejected",
        message: `Your loan application was not approved.${reason ? " Reason: " + reason : ""} You may apply again after 24 hours.`,
        type: "loan"
      });
    } catch (e) {}

    return res.json({ success: true, message: "Loan rejected" });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to reject loan" });
  }
});

/* =====================================================
   ADMIN — PENDING REGISTRATIONS
===================================================== */

app.get("/api/admin/pending-registrations", authenticateAdmin, async (req, res) => {
  try {
    const status = String(req.query.status || "").trim().toLowerCase();
    let query = supabase.from("pending_registrations").select("*").order("created_at", { ascending: false });
    if (status) query = query.eq("status", status);

    const { data, error } = await query;
    if (error) return res.status(500).json({ success: false, message: error.message });
    return res.json({ success: true, registrations: data || [] });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load pending registrations" });
  }
});

app.post("/api/admin/pending-registrations/:id/approve", authenticateAdmin, async (req, res) => {
  try {
    const regId = req.params.id;
    const { data: reg } = await supabase.from("pending_registrations").select("*").eq("id", regId).maybeSingle();
    if (!reg) return res.status(404).json({ success: false, message: "Registration not found" });
    if (String(reg.status || "").toLowerCase() !== "pending") return res.status(400).json({ success: false, message: "Registration is not pending" });

    await supabase.from("pending_registrations").update({
      status: "verified", verified_at: new Date().toISOString(), reviewed_by: req.user.id
    }).eq("id", regId);

    if (reg.user_id) {
      try {
        await supabase.from("notifications").insert({
          user_id: reg.user_id, title: "Account Approved",
          message: "Your registration has been approved. You can now log in to your account.",
          type: "account"
        });
      } catch (e) {}

      if (reg.email) {
        await sendNotificationEmail({
          to: reg.email,
          subject: `${MAIL_BRAND} — Your Account Has Been Approved`,
          heading: "Your account has been approved",
          body: `
            <p>Hi ${reg.first_name || "there"},</p>
            <p>Your ${MAIL_BRAND} account has been verified and approved. You can now log in and start using your account.</p>
            <p style="margin-top:16px;">
              <a href="https://myinvestments.cfd/login.html" style="display:inline-block;background:#c8102e;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:600;">
                Sign in to your account
              </a>
            </p>
          `
        });
      }
    }

    return res.json({ success: true, message: "Registration approved" });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to approve registration" });
  }
});

app.post("/api/admin/pending-registrations/:id/reject", authenticateAdmin, async (req, res) => {
  try {
    const regId = req.params.id;
    const { reason } = req.body || {};
    if (!reason || !String(reason).trim()) return res.status(400).json({ success: false, message: "Reason is required" });

    const { data: reg } = await supabase.from("pending_registrations").select("*").eq("id", regId).maybeSingle();
    if (!reg) return res.status(404).json({ success: false, message: "Registration not found" });
    if (String(reg.status || "").toLowerCase() !== "pending") return res.status(400).json({ success: false, message: "Registration is not pending" });

    await supabase.from("pending_registrations").update({
      status: "rejected", rejected_at: new Date().toISOString(),
      rejection_reason: String(reason).trim(), reviewed_by: req.user.id
    }).eq("id", regId);

    if (reg.user_id) {
      try {
        await supabase.from("notifications").insert({
          user_id: reg.user_id, title: "Registration Rejected",
          message: `Your registration was not approved. Reason: ${reason}`,
          type: "account"
        });
      } catch (e) {}

      if (reg.email) {
        await sendNotificationEmail({
          to: reg.email,
          subject: `${MAIL_BRAND} — Registration Not Approved`,
          heading: "Your registration was not approved",
          body: `
            <p>Hi ${reg.first_name || "there"},</p>
            <p>Unfortunately, your ${MAIL_BRAND} account registration could not be approved at this time.</p>
            <p><strong>Reason:</strong> ${String(reason).trim()}</p>
            <p>If you believe this was a mistake or need help, please contact ${MAIL_BRAND} Support.</p>
          `
        });
      }
    }

    return res.json({ success: true, message: "Registration rejected" });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to reject registration" });
  }
});

/* =====================================================
   ADMIN — TRANSACTIONS (list, view, edit receipt)
===================================================== */

app.get("/api/admin/transactions", authenticateAdmin, async (req, res) => {
  try {
    const { user_id, search } = req.query;

    let query = supabase
      .from("transactions")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(500);

    if (user_id) query = query.eq("user_id", user_id);

    const { data: transactions, error: txError } = await query;
    if (txError) return res.status(500).json({ success: false, message: "Unable to load transactions", error: txError.message });

    const txList = transactions || [];
    const userIds = Array.from(new Set(txList.map(t => t.user_id).filter(Boolean)));

    const profileMap = new Map();
    const emailMap = new Map();

    if (userIds.length) {
      const { data: profiles } = await supabase.from("profiles").select("id, first_name, surname, phone").in("id", userIds);
      (profiles || []).forEach(p => profileMap.set(p.id, p));

      try {
        let authUsers = [];
        for (let page = 1; page <= 10; page++) {
          const { data: authData } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
          const pageUsers = authData?.users || [];
          authUsers = authUsers.concat(pageUsers);
          if (pageUsers.length < 1000) break;
        }
        authUsers.forEach(u => emailMap.set(u.id, u.email));
      } catch (e) {}
    }

    const enriched = txList.map(t => {
      const p = profileMap.get(t.user_id) || {};
      const fullName = `${p.first_name || ""} ${p.surname || ""}`.trim() || "Customer";
      return {
        ...t,
        user_name: fullName,
        user_email: emailMap.get(t.user_id) || "No email",
        user_phone: p.phone || ""
      };
    });

    let result = enriched;
    if (search) {
      const q = String(search).toLowerCase();
      result = enriched.filter(t =>
        String(t.reference || "").toLowerCase().includes(q) ||
        String(t.description || "").toLowerCase().includes(q) ||
        String(t.recipient_name || "").toLowerCase().includes(q) ||
        String(t.user_name || "").toLowerCase().includes(q) ||
        String(t.user_email || "").toLowerCase().includes(q)
      );
    }

    return res.json({ success: true, transactions: result });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load transactions" });
  }
});

app.get("/api/admin/transactions/:id", authenticateAdmin, async (req, res) => {
  try {
    const { data: tx, error } = await supabase.from("transactions").select("*").eq("id", req.params.id).maybeSingle();
    if (error || !tx) return res.status(404).json({ success: false, message: "Transaction not found" });

    let matchedTransfer = null;
    if (tx.user_id) {
      if (tx.reference) {
        const { data: byRef } = await supabase.from("transfers")
          .select("*").eq("sender_user_id", tx.user_id).eq("reference", tx.reference).limit(1);
        matchedTransfer = byRef?.[0] || null;
      }
      if (!matchedTransfer) {
        const { data: allT } = await supabase.from("transfers").select("*").eq("sender_user_id", tx.user_id);
        matchedTransfer = (allT || []).find(t =>
          Math.abs(Number(t.amount) - Number(tx.amount)) < 0.01 &&
          Math.abs(new Date(t.created_at).getTime() - new Date(tx.created_at).getTime()) < 60000
        ) || null;
      }
    }

    return res.json({ success: true, transaction: tx, matched_transfer: matchedTransfer });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load transaction" });
  }
});

app.patch("/api/admin/transactions/:id", authenticateAdmin, async (req, res) => {
  try {
    const { data: tx, error: txError } = await supabase.from("transactions").select("*").eq("id", req.params.id).maybeSingle();
    if (txError || !tx) return res.status(404).json({ success: false, message: "Transaction not found" });

    const editableTxFields = [
      "amount", "currency", "status", "description",
      "recipient_name", "recipient_bank_name",
      "recipient_account_number", "recipient_swift_code", "recipient_routing_number",
      "reference", "created_at"
    ];

    const txUpdates = {};
    for (const f of editableTxFields) {
      if (req.body[f] !== undefined) txUpdates[f] = req.body[f];
    }
    if (Object.keys(txUpdates).length === 0) {
      return res.status(400).json({ success: false, message: "No editable fields provided" });
    }

    if (txUpdates.amount !== undefined) {
      const amt = Number(txUpdates.amount);
      if (!Number.isFinite(amt) || amt < 0) {
        return res.status(400).json({ success: false, message: "Invalid amount" });
      }
      txUpdates.amount = amt;
    }

    const { data: updatedTx, error: updErr } = await supabase
      .from("transactions").update(txUpdates).eq("id", tx.id).select().single();
    if (updErr) {
      console.error("TXN UPDATE ERROR:", updErr);
      return res.status(500).json({ success: false, message: "Unable to update transaction: " + updErr.message, error: updErr.message });
    }

    const transferEditableFields = [
      "amount", "status", "description",
      "recipient_name", "recipient_bank_name",
      "recipient_account_number", "recipient_swift_code", "recipient_routing_number",
      "reference", "created_at"
    ];

    if (tx.user_id) {
      let matchedTransfer = null;
      if (txUpdates.reference || tx.reference) {
        const refToMatch = txUpdates.reference || tx.reference;
        const { data: byRef } = await supabase.from("transfers")
          .select("*").eq("sender_user_id", tx.user_id).eq("reference", refToMatch).limit(1);
        matchedTransfer = byRef?.[0] || null;
      }
      if (!matchedTransfer) {
        const { data: allT } = await supabase.from("transfers").select("*").eq("sender_user_id", tx.user_id);
        matchedTransfer = (allT || []).find(t =>
          Math.abs(Number(t.amount) - Number(tx.amount)) < 0.01 &&
          Math.abs(new Date(t.created_at).getTime() - new Date(tx.created_at).getTime()) < 60000
        ) || null;
      }

      if (matchedTransfer) {
        const transferUpdates = {};
        for (const f of transferEditableFields) {
          if (txUpdates[f] !== undefined) transferUpdates[f] = txUpdates[f];
        }
        if (Object.keys(transferUpdates).length > 0) {
          const { error: tErr } = await supabase.from("transfers").update(transferUpdates).eq("id", matchedTransfer.id);
          if (tErr) console.error("TRANSFER UPDATE WARN:", tErr.message);
        }
      }
    }

    return res.json({ success: true, message: "Transaction updated", transaction: updatedTx });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to update transaction" });
  }
});

/* =====================================================
   BANK ADMIN — ROTATING VERIFICATION CODES
===================================================== */

app.get("/api/admin/verification-codes", authenticateAdmin, async (req, res) => {
  try {
    await rotateVerificationCodesIfNeeded();

    const { data: rows, error } = await supabase.from("verification_codes").select("*");
    if (error) return res.status(500).json({ success: false, message: "Unable to load verification codes", error: error.message });

    const win = getRotationWindow();
    const codes = {
      imf: { code: "", requireVerification: false, rotationWindow: win.windowId, rotatesAt: win.windowEndIso },
      tax: { code: "", requireVerification: false, rotationWindow: win.windowId, rotatesAt: win.windowEndIso },
      cot: { code: "", requireVerification: false, rotationWindow: win.windowId, rotatesAt: win.windowEndIso }
    };

    (rows || []).forEach(row => {
      const key = String(row.code_type || "").toLowerCase();
      if (codes[key]) {
        codes[key] = {
          code: row.code || "",
          requireVerification: !!row.require_verification,
          rotationWindow: row.rotation_window || win.windowId,
          rotatesAt: win.windowEndIso
        };
      }
    });

    return res.json({
      success: true,
      codes,
      rotation: {
        interval_hours: ROTATION_INTERVAL_HOURS,
        window_id: win.windowId,
        window_start: win.windowStartIso,
        window_end: win.windowEndIso
      }
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load verification codes" });
  }
});

app.post("/api/admin/verification-codes", authenticateAdmin, async (req, res) => {
  try {
    const { imf_require_verification, tax_require_verification, cot_require_verification } = req.body || {};
    const win = getRotationWindow();

    const flags = [
      { code_type: "imf", require_verification: !!imf_require_verification },
      { code_type: "tax", require_verification: !!tax_require_verification },
      { code_type: "cot", require_verification: !!cot_require_verification }
    ];

    for (const f of flags) {
      const { data: existing } = await supabase.from("verification_codes").select("id, code").eq("code_type", f.code_type).maybeSingle();
      if (existing) {
        await supabase.from("verification_codes").update({
          require_verification: f.require_verification,
          updated_at: new Date().toISOString()
        }).eq("id", existing.id);
      } else {
        const newCode = crypto.randomInt(100000, 1000000).toString();
        await supabase.from("verification_codes").insert({
          code_type: f.code_type,
          code: newCode,
          require_verification: f.require_verification,
          rotation_window: win.windowId,
          rotated_at: new Date().toISOString()
        });
      }
    }

    return res.json({ success: true, message: "Verification settings saved. Codes rotate automatically every 2 hours." });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to save verification codes", error: error.message });
  }
});

/* =====================================================
   404 & ERROR HANDLER  ← MUST BE LAST
===================================================== */

app.use((req, res) => {
  res.status(404).json({ success: false, message: `Route not found: ${req.method} ${req.originalUrl}` });
});

app.use((error, req, res, next) => {
  console.error("UNHANDLED SERVER ERROR:", error);
  if (res.headersSent) return next(error);
  if (error.type === "entity.too.large") {
    return res.status(413).json({ success: false, message: "Image is too large" });
  }
  res.status(500).json({ success: false, message: "Internal server error", error: error.message });
});

/* =====================================================
   BOOT
===================================================== */

app.listen(PORT, async () => {
  await ensurePhotoBucket();
  await rotateVerificationCodesIfNeeded();
  scheduleRotation();
  console.log(`${MAIL_BRAND} API running on port ${PORT} — codes rotate every ${ROTATION_INTERVAL_HOURS}h`);
});