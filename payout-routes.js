// Partner payout profile and withdrawal requests. Payout execution remains admin-confirmed.
const SB_URL = String(process.env.SUPABASE_URL || "").replace(/\\/+$/, "");
const SB_SERVICE = String(process.env.SUPABASE_SERVICE_KEY || "");
function h(extra = {}) {
  const headers = { apikey: SB_SERVICE, "Content-Type": "application/json", ...extra };
  if (SB_SERVICE.startsWith("eyJ")) headers.Authorization = "Bearer " + SB_SERVICE;
  return headers;
}
async function get(table, query) {
  const r = await fetch(SB_URL + "/rest/v1/" + table + "?" + query, { headers: h() });
  if (!r.ok) throw new Error("Database read failed: " + r.status);
  return r.json();
}
async function post(table, row) {
  const r = await fetch(SB_URL + "/rest/v1/" + table, { method:"POST", headers:h({Prefer:"return=representation"}), body:JSON.stringify(row) });
  if (!r.ok) { const e=new Error("Database write failed: "+r.status); e.status=r.status; throw e; }
  return r.json();
}
async function patch(table, query, row) {
  const r=await fetch(SB_URL+"/rest/v1/"+table+"?"+query,{method:"PATCH",headers:h({Prefer:"return=representation"}),body:JSON.stringify(row)});
  if(!r.ok) throw new Error("Database update failed: "+r.status);
  return r.json();
}
const eq=v=>"eq."+encodeURIComponent(String(v));
const object=v=>v&&typeof v==="object"&&!Array.isArray(v);
const methods=new Set(["mobile_money","bank_transfer","paypal"]);
export function registerPayoutRoutes(app, requireUser) {
  app.get("/api/referrals/payout",requireUser,async(req,res)=>{
    try {
      const [partner,methodsRows,withdrawals,commissions]=await Promise.all([
        get("referral_partners","user_id="+eq(req.user.id)+"&select=user_id,status&limit=1"),
        get("partner_payout_methods","partner_user_id="+eq(req.user.id)+"&select=id,country_code,method,details,is_default,created_at&order=created_at.desc"),
        get("partner_withdrawals","partner_user_id="+eq(req.user.id)+"&select=id,amount_xof,status,requested_at,processed_at,paid_at,admin_note&order=requested_at.desc&limit=100"),
        get("referral_commissions","partner_user_id="+eq(req.user.id)+"&select=commission_xof,status&limit=10000")
      ]);
      if(!partner.length) return res.status(403).json({error:"Activez d'abord votre compte partenaire."});
      const approved=commissions.filter(x=>x.status==="approved").reduce((n,x)=>n+Number(x.commission_xof||0),0);
      const reserved=withdrawals.filter(x=>["pending","approved","paid"].includes(x.status)).reduce((n,x)=>n+Number(x.amount_xof||0),0);
      return res.json({methods:methodsRows,withdrawals,available_xof:Math.max(0,approved-reserved)});
    } catch(e){console.error("Payout dashboard:",e.message);return res.status(503).json({error:"Espace de retrait indisponible."});}
  });
  app.post("/api/referrals/payout/method",requireUser,async(req,res)=>{
    const country=String(req.body?.country_code||"").trim().toUpperCase(),method=String(req.body?.method||""),details=req.body?.details;
    if(!/^[A-Z]{2}$/.test(country)||!methods.has(method)||!object(details)) return res.status(400).json({error:"Pays, moyen ou coordonnées invalides."});
    const keys=method==="mobile_money"?["phone","operator","account_holder"]:method==="bank_transfer"?["account_holder","bank_name","iban","account_number","swift"]:["email"];
    const clean={}; for(const k of keys){const v=String(details[k]||"").trim();if(v)clean[k]=v.slice(0,160);}
    const required=method==="mobile_money"?["phone","operator","account_holder"]:method==="bank_transfer"?["account_holder","bank_name"]:["email"];
    if(required.some(k=>!clean[k])||(method==="paypal"&&!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(clean.email))) return res.status(400).json({error:"Complétez les coordonnées obligatoires."});
    try{
      const p=await get("referral_partners","user_id="+eq(req.user.id)+"&select=user_id&limit=1");if(!p.length)return res.status(403).json({error:"Compte partenaire requis."});
      await patch("partner_payout_methods","partner_user_id="+eq(req.user.id)+"&is_default=eq.true",{is_default:false});
      const rows=await post("partner_payout_methods",{partner_user_id:req.user.id,country_code:country,method,details:clean,is_default:true});
      return res.status(201).json({success:true,method:rows[0]});
    }catch(e){console.error("Payout method:",e.message);return res.status(503).json({error:"Impossible d'enregistrer ce moyen de retrait."});}
  });
  app.post("/api/referrals/payout/withdraw",requireUser,async(req,res)=>{
    const amount=Number(req.body?.amount_xof);if(!Number.isSafeInteger(amount)||amount<=0)return res.status(400).json({error:"Montant de retrait invalide."});
    try{
      const [m,c,w]=await Promise.all([
        get("partner_payout_methods","partner_user_id="+eq(req.user.id)+"&is_default=eq.true&select=id,country_code,method,details&limit=1"),
        get("referral_commissions","partner_user_id="+eq(req.user.id)+"&select=commission_xof,status&limit=10000"),
        get("partner_withdrawals","partner_user_id="+eq(req.user.id)+"&select=amount_xof,status&limit=10000")
      ]);
      if(!m.length)return res.status(400).json({error:"Enregistrez d'abord un moyen de retrait."});
      const approved=c.filter(x=>x.status==="approved").reduce((n,x)=>n+Number(x.commission_xof||0),0);
      const reserved=w.filter(x=>["pending","approved","paid"].includes(x.status)).reduce((n,x)=>n+Number(x.amount_xof||0),0);
      const available=Math.max(0,approved-reserved);if(amount>available)return res.status(400).json({error:"Solde disponible insuffisant.",available_xof:available});
      const x=m[0],rows=await post("partner_withdrawals",{partner_user_id:req.user.id,payout_method_id:x.id,amount_xof:amount,payout_method_snapshot:{country_code:x.country_code,method:x.method,details:x.details},status:"pending"});
      return res.status(201).json({success:true,withdrawal:rows[0]});
    }catch(e){console.error("Withdrawal request:",e.message);return res.status(503).json({error:"Impossible d'enregistrer la demande de retrait."});}
  });
  app.get("/api/referrals/admin/withdrawals",requireUser,async(req,res)=>{
    if(!req.user.isAdmin)return res.status(403).json({error:"Accès administrateur requis."});
    try{return res.json({withdrawals:await get("partner_withdrawals","select=id,partner_user_id,amount_xof,payout_method_snapshot,status,partner_note,admin_note,payment_reference,requested_at&order=requested_at.desc&limit=1000")});}
    catch(e){console.error("Admin withdrawals:",e.message);return res.status(503).json({error:"Demandes indisponibles."});}
  });
  app.patch("/api/referrals/admin/withdrawals/:id",requireUser,async(req,res)=>{
    if(!req.user.isAdmin)return res.status(403).json({error:"Accès administrateur requis."});
    const status=String(req.body?.status||""),note=String(req.body?.admin_note||"").trim().slice(0,500),reference=String(req.body?.payment_reference||"").trim().slice(0,160);
    if(!["approved","paid","rejected"].includes(status)||(status==="paid"&&!reference))return res.status(400).json({error:"Statut invalide ou référence de versement manquante."});
    try{
      const rows=await patch("partner_withdrawals","id="+eq(req.params.id)+"&status=eq.pending",{status,admin_note:note||null,payment_reference:status==="paid"?reference:null,processed_at:new Date().toISOString(),paid_at:status==="paid"?new Date().toISOString():null});
      if(!rows.length)return res.status(409).json({error:"Demande introuvable ou déjà traitée."});
      return res.json({success:true,withdrawal:rows[0]});
    }catch(e){console.error("Admin withdrawal update:",e.message);return res.status(503).json({error:"Mise à jour impossible."});}
  });
}
