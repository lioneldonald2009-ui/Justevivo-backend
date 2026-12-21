import crypto from "node:crypto";

const SB_URL = String(process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SB_SERVICE = String(process.env.SUPABASE_SERVICE_KEY || "");
const DEFAULT_RATE_BPS = Math.max(0, Math.min(10000, Number(process.env.JV_REFERRAL_COMMISSION_BPS || 2000)));

function headers(extra = {}) {
  const h = { apikey: SB_SERVICE, "Content-Type": "application/json", ...extra };
  if (SB_SERVICE.startsWith("eyJ")) h.Authorization = "Bearer " + SB_SERVICE;
  return h;
}
async function dbGet(table, query) {
  const response = await fetch(SB_URL + "/rest/v1/" + table + "?" + query, { headers: headers() });
  if (!response.ok) throw new Error("Supabase referral GET " + response.status);
  return response.json();
}
async function dbPost(table, row) {
  const response = await fetch(SB_URL + "/rest/v1/" + table, {
    method: "POST", headers: headers({ Prefer: "return=minimal" }), body: JSON.stringify(row)
  });
  if (!response.ok) {
    const error = new Error("Supabase referral INSERT " + response.status);
    error.status = response.status;
    throw error;
  }
}
async function dbPatch(table, query, row) {
  const response = await fetch(SB_URL + "/rest/v1/" + table + "?" + query, {
    method: "PATCH", headers: headers({ Prefer: "return=minimal" }), body: JSON.stringify(row)
  });
  if (!response.ok) throw new Error("Supabase referral PATCH " + response.status);
}
const eq = value => "eq." + encodeURIComponent(String(value));

export async function recordPaidReferral(userId, plan, amountXof, paymentReference) {
  if (!userId || !paymentReference || !Number.isFinite(Number(amountXof)) || Number(amountXof) <= 0) return;
  const referrals = await dbGet("referrals", "referred_user_id=" + eq(userId) + "&select=id,partner_user_id,status&limit=1");
  if (!referrals.length) return;
  const referral = referrals[0];
  const partners = await dbGet("referral_partners", "user_id=" + eq(referral.partner_user_id) + "&select=status,commission_rate_bps&limit=1");
  if (!partners.length || partners[0].status !== "active") return;
  const rate = Number.isInteger(partners[0].commission_rate_bps)
    ? partners[0].commission_rate_bps : DEFAULT_RATE_BPS;
  const amount = Math.round(Number(amountXof));
  const commission = Math.floor(amount * rate / 10000);
  try {
    await dbPost("referral_commissions", {
      referral_id: referral.id, partner_user_id: referral.partner_user_id,
      referred_user_id: userId, payment_reference: String(paymentReference),
      plan: String(plan), amount_xof: amount, rate_bps: rate, commission_xof: commission,
      status: "pending"
    });
  } catch (error) {
    // Une référence de paiement unique rend les webhooks/reconfirmations idempotents.
    if (error.status !== 409) throw error;
  }
  await dbPatch("referrals", "id=" + eq(referral.id), { status: "converted", converted_at: new Date().toISOString() });
}

export function registerReferralRoutes(app, requireUser, limit) {
  if (!SB_URL || !SB_SERVICE) throw new Error("Supabase service configuration missing for referrals.");

  app.post("/api/referrals/click", limit("referral-click", 60, 60 * 60 * 1000), async (req, res) => {
    const code = String(req.body?.code || "").trim().toUpperCase();
    if (!/^[A-Z0-9_-]{5,24}$/.test(code)) return res.status(400).json({ error: "Code de parrainage invalide." });
    try {
      const partners = await dbGet("referral_partners", "code=" + eq(code) + "&status=eq.active&select=user_id,code&limit=1");
      if (!partners.length) return res.status(404).json({ error: "Ce lien de parrainage n'est plus actif." });
      await dbPost("referral_clicks", { partner_user_id: partners[0].user_id, code });
      return res.json({ success: true });
    } catch (error) {
      console.error("Referral click:", error.message);
      return res.status(503).json({ error: "Suivi du lien momentanément indisponible." });
    }
  });

  app.post("/api/referrals/enroll", requireUser, async (req, res) => {
    try {
      const existing = await dbGet("referral_partners", "user_id=" + eq(req.user.id) + "&select=code,status,commission_rate_bps&limit=1");
      if (existing.length) return res.json({ success: true, partner: existing[0] });
      return res.status(402).json({ error: "Payez les frais uniques de 2 850 FCFA pour activer votre espace partenaire.", code: "REFERRAL_PAYMENT_REQUIRED" });
      let code = "";
      for (let attempt = 0; attempt < 5; attempt++) {
        code = "JV" + crypto.randomBytes(5).toString("hex").toUpperCase();
        try {
          await dbPost("referral_partners", { user_id: req.user.id, code, status: "active", commission_rate_bps: DEFAULT_RATE_BPS });
          return res.status(201).json({ success: true, partner: { code, status: "active", commission_rate_bps: DEFAULT_RATE_BPS } });
        } catch (error) {
          if (error.status !== 409) throw error;
          const concurrent = await dbGet("referral_partners", "user_id=" + eq(req.user.id) + "&select=code,status,commission_rate_bps&limit=1");
          if (concurrent.length) return res.json({ success: true, partner: concurrent[0] });
        }
      }
      throw new Error("Impossible de générer un code unique.");
    } catch (error) {
      console.error("Referral enrollment:", error.message);
      return res.status(503).json({ error: "Impossible d'activer votre espace partenaire pour le moment." });
    }
  });


  // Activation partenaire : paiement unique de 2 850 FCFA vérifié auprès de SasPay.
  app.post("/api/referrals/pay/create", requireUser, async (req, res) => {
    const apiKey = String(process.env.SASPAY_API_KEY || "").trim();
    const environment = String(process.env.SASPAY_ENVIRONMENT || "sandbox").trim().toLowerCase();
    const base = environment === "live" ? "https://api.saspay.me/api/v1" : "https://sandbox-api.saspay.me/api/v1";
    if (!apiKey || !String(process.env.SASPAY_WEBHOOK_SECRET || "").trim()) return res.status(503).json({ error: "Le paiement SasPay n'est pas configuré." });
    try {
      const existing = await dbGet("referral_partners", "user_id=" + eq(req.user.id) + "&select=code,status&limit=1");
      if (existing.length) return res.json({ success: true, alreadyActive: true, partner: existing[0] });
      const response = await fetch(base + "/checkout-sessions/", {
        method: "POST",
        headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({
          amount: "2850.00", currency: "XOF", description: "JUSTEVIVO - Activation partenaire parrainage",
          country: "BJ", customer_email: req.user.email,
          customer_name: String(req.user.email || "Partenaire JUSTEVIVO").split("@")[0],
          return_url: String(process.env.SITE_URL || "https://justevivo.pages.dev/").replace(/\\/$/, "") + "/?payment=referral-return",
          metadata: { app: "justevivo", user_id: req.user.id, campaign: "referral_partner", amount_xof: "2850" }
        })
      });
      const payload = await response.json().catch(() => ({}));
      const session = payload && payload.data && typeof payload.data === "object" ? payload.data : payload;
      if (!response.ok) throw new Error("SasPay " + response.status);
      if (!session.id || !String(session.checkout_url || "").startsWith("https://")) throw new Error("Réponse SasPay incomplète");
      return res.json({ success: true, checkoutUrl: session.checkout_url, sessionId: session.id });
    } catch (error) {
      console.error("Referral payment create:", error.message);
      return res.status(502).json({ error: "Impossible de créer le paiement partenaire. Réessayez." });
    }
  });

  app.post("/api/referrals/pay/confirm", requireUser, async (req, res) => {
    const apiKey = String(process.env.SASPAY_API_KEY || "").trim();
    const environment = String(process.env.SASPAY_ENVIRONMENT || "sandbox").trim().toLowerCase();
    const base = environment === "live" ? "https://api.saspay.me/api/v1" : "https://sandbox-api.saspay.me/api/v1";
    if (!apiKey || !String(process.env.SASPAY_WEBHOOK_SECRET || "").trim()) return res.status(503).json({ error: "Le paiement SasPay n'est pas configuré." });
    const sessionId = String(req.body?.sessionId || "").trim();
    if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return res.status(400).json({ error: "Référence de paiement invalide." });
    try {
      const response = await fetch(base + "/checkout-sessions/" + encodeURIComponent(sessionId) + "/", { headers: { Authorization: "Bearer " + apiKey }, signal: AbortSignal.timeout(15000) });
      const payload = await response.json().catch(() => ({}));
      const session = payload && payload.data && typeof payload.data === "object" ? payload.data : payload;
      const metadata = session.metadata || {};
      if (!response.ok || String(metadata.user_id || "") !== req.user.id || metadata.campaign !== "referral_partner" ||
          session.status !== "PAID" || session.currency !== "XOF" || Number(session.amount) !== 2850 || Number(metadata.amount_xof) !== 2850) {
        return res.status(402).json({ error: "Paiement non confirmé. Votre espace partenaire reste verrouillé." });
      }
      const existing = await dbGet("referral_partners", "user_id=" + eq(req.user.id) + "&select=code,status,commission_rate_bps&limit=1");
      if (existing.length) return res.json({ success: true, partner: existing[0] });
      let code = "";
      for (let attempt = 0; attempt < 5; attempt++) {
        code = "JV" + crypto.randomBytes(5).toString("hex").toUpperCase();
        try {
          await dbPost("referral_partners", { user_id: req.user.id, code, status: "active", commission_rate_bps: DEFAULT_RATE_BPS });
          return res.status(201).json({ success: true, partner: { code, status: "active", commission_rate_bps: DEFAULT_RATE_BPS } });
        } catch (error) {
          if (error.status !== 409) throw error;
          const concurrent = await dbGet("referral_partners", "user_id=" + eq(req.user.id) + "&select=code,status,commission_rate_bps&limit=1");
          if (concurrent.length) return res.json({ success: true, partner: concurrent[0] });
        }
      }
      throw new Error("Impossible de générer un code partenaire unique.");
    } catch (error) {
      console.error("Referral payment confirmation:", error.message);
      return res.status(502).json({ error: "Vérification du paiement impossible pour le moment." });
    }
  });

  app.post("/api/referrals/claim", requireUser, async (req, res) => {
    const code = String(req.body?.code || "").trim().toUpperCase();
    if (!/^[A-Z0-9_-]{5,24}$/.test(code)) return res.status(400).json({ error: "Code de parrainage invalide." });
    try {
      const partners = await dbGet("referral_partners", "code=" + eq(code) + "&status=eq.active&select=user_id,code&limit=1");
      if (!partners.length) return res.status(404).json({ error: "Code de parrainage introuvable ou inactif." });
      if (partners[0].user_id === req.user.id) return res.status(400).json({ error: "Vous ne pouvez pas utiliser votre propre lien." });
      const existing = await dbGet("referrals", "referred_user_id=" + eq(req.user.id) + "&select=id,partner_user_id&limit=1");
      if (existing.length) return res.json({ success: true, alreadyAttributed: true });
      try {
        await dbPost("referrals", {
          partner_user_id: partners[0].user_id, referred_user_id: req.user.id, code, status: "registered"
        });
      } catch (error) {
        if (error.status !== 409) throw error;
      }
      return res.json({ success: true });
    } catch (error) {
      console.error("Referral claim:", error.message);
      return res.status(503).json({ error: "Impossible d'enregistrer ce parrainage pour le moment." });
    }
  });

  app.get("/api/referrals/dashboard", requireUser, async (req, res) => {
    try {
      const partners = await dbGet("referral_partners", "user_id=" + eq(req.user.id) + "&select=code,status,commission_rate_bps,created_at&limit=1");
      if (!partners.length) return res.json({ enrolled: false });
      const partner = partners[0];
      const [clicks, referrals, commissions] = await Promise.all([
        dbGet("referral_clicks", "partner_user_id=" + eq(req.user.id) + "&select=id&limit=10000"),
        dbGet("referrals", "partner_user_id=" + eq(req.user.id) + "&select=id,status,created_at&limit=10000"),
        dbGet("referral_commissions", "partner_user_id=" + eq(req.user.id) + "&select=commission_xof,status,created_at,plan,amount_xof&limit=10000")
      ]);
      const sum = status => commissions.filter(row => row.status === status).reduce((total, row) => total + Number(row.commission_xof || 0), 0);
      return res.json({
        enrolled: true, partner, clicks: clicks.length, registrations: referrals.length,
        conversions: referrals.filter(row => row.status === "converted").length,
        commissions: { pending: sum("pending"), approved: sum("approved"), paid: sum("paid"), total: commissions.reduce((n,row)=>n+Number(row.commission_xof||0),0) }
      });
    } catch (error) {
      console.error("Referral dashboard:", error.message);
      return res.status(503).json({ error: "Impossible de charger vos statistiques de parrainage." });
    }
  });

  app.get("/api/referrals/admin", requireUser, async (req, res) => {
    if (!req.user.isAdmin) return res.status(403).json({ error: "Accès administrateur requis." });
    try {
      const [partners, referrals, commissions] = await Promise.all([
        dbGet("referral_partners", "select=user_id,code,status,commission_rate_bps,created_at&order=created_at.desc&limit=1000"),
        dbGet("referrals", "select=id,partner_user_id,referred_user_id,status,created_at&order=created_at.desc&limit=5000"),
        dbGet("referral_commissions", "select=id,partner_user_id,commission_xof,status,plan,created_at&order=created_at.desc&limit=5000")
      ]);
      return res.json({ partners, referrals, commissions });
    } catch (error) {
      console.error("Referral admin:", error.message);
      return res.status(503).json({ error: "Impossible de charger les données administrateur." });
    }
  });

  app.patch("/api/referrals/admin/commissions/:id", requireUser, async (req, res) => {
    if (!req.user.isAdmin) return res.status(403).json({ error: "Accès administrateur requis." });
    const status = String(req.body?.status || "");
    if (!["pending", "approved", "paid", "cancelled"].includes(status)) {
      return res.status(400).json({ error: "Statut de commission invalide." });
    }
    try {
      const patch = { status, paid_at: status === "paid" ? new Date().toISOString() : null };
      await dbPatch("referral_commissions", "id=" + eq(req.params.id), patch);
      return res.json({ success: true, status });
    } catch (error) {
      console.error("Referral commission update:", error.message);
      return res.status(503).json({ error: "Impossible de mettre à jour cette commission." });
    }
  });
}
