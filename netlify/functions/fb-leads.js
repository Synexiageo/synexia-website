// Facebook Lead Ads → Supabase, Make.com-ის გარეშე.
//
// Meta webhook მხოლოდ `leadgen_id`-ს გვაგზავნის; პასუხებს Graph API-დან ვიღებთ.
// ყოველი ლიდის ნედლი JSON ჯერ `fb_leads_raw`-ში ჩაიწერება და მხოლოდ მერე ვარჩევთ —
// ასე ფორმულირების ცვლილებამ პასუხები ვეღარ დაგვაკარგვინოს (იხ. 2026-08-18/19).
//
// ENV: FB_APP_SECRET, FB_PAGE_TOKEN, FB_VERIFY_TOKEN, SUPABASE_SERVICE_KEY
//      FB_GRAPH_VERSION (არასავალდებულო, ნაგულისხმევი v21.0)

const crypto = require("crypto");

const SB_URL = "https://tsfzuyujfcacultjexsy.supabase.co";
const GRAPH_V = process.env.FB_GRAPH_VERSION || "v27.0";
const GRAPH = `https://graph.facebook.com/${GRAPH_V}`;

/* ─── ველების გარჩევა ──────────────────────────────────────────────────────
   Make კითხვის ზუსტი ტექსტით კითხულობდა ველებს და ერთი უხილავი ჰარი
   ყველაფერს შლიდა. აქ ჯერ გასაღებში საკვანძო სიტყვას ვეძებთ, და თუ ვერ
   ვიპოვეთ — რიგითობით ვიღებთ. ორივე რომ ავცდეთ, ნედლი JSON მაინც გვრჩება. */

const STD = new Set(["full_name", "first_name", "last_name", "phone_number", "email"]);

// რიგითობა ფორმაში: სფერო, სამუშაო, დასაქმება, ქალაქი, ტელეფონი
const ORDER = ["sphere", "job", "employment", "city", "phone_model"];

const KEYWORDS = {
  sphere:      ["სფერო", "sfero", "industry"],
  job:         ["დეტალურად", "სამუშაო", "samushao", "job_title"],
  employment:  ["კომპანია", "დასაქმებულ", "თვითდასაქმებულ", "employ"],
  city:        ["ქალაქ", "qalaq", "city"],
  phone_model: ["მობილურ", "ბრენდი", "მოდელი", "brand", "model", "device"],
};

function parseFields(fieldData) {
  const out = {};
  // რამდენიმე არჩევანიანი კითხვა („Select up to 6") ყველა პასუხს values-ში აგზავნის
  // არჩევანის პასუხი გასაღებად მოდის („_ჭურჭლის_რეცხვა_…") — ჰარებს ვაბრუნებთ
  const clean = (v) => {
    const s = String(v).trim();
    return !/\s/.test(s) && s.includes("_") ? s.replace(/_+/g, " ").trim() : s;
  };
  const get = (f) => (Array.isArray(f.values)
    ? f.values.map(clean).filter(Boolean).join(", ")
    : "");

  for (const f of fieldData || []) {
    const key = String(f.name || "").toLowerCase();
    if (key === "full_name") out.name = get(f);
    else if (key === "phone_number") out.phone = get(f);
    else if (key === "email") out.email = get(f);
  }
  // First/Last-ზე აწყობილი ფორმის სათადარიგო გზა (იხ. meta-form-fullname-rule)
  if (!out.name) {
    const fn = (fieldData || []).find((f) => String(f.name).toLowerCase() === "first_name");
    const ln = (fieldData || []).find((f) => String(f.name).toLowerCase() === "last_name");
    out.name = [fn && get(fn), ln && get(ln)].filter(Boolean).join(" ").trim();
  }

  const custom = (fieldData || []).filter((f) => !STD.has(String(f.name).toLowerCase()));
  const taken = new Set();

  // 1. საკვანძო სიტყვით
  for (const slot of ORDER) {
    const hit = custom.find((f, i) => {
      if (taken.has(i)) return false;
      const k = String(f.name || "").toLowerCase();
      return KEYWORDS[slot].some((w) => k.includes(w.toLowerCase()));
    });
    if (hit) {
      taken.add(custom.indexOf(hit));
      out[slot] = get(hit);
    }
  }
  // 2. დარჩენილები რიგითობით
  const leftover = custom.filter((_, i) => !taken.has(i));
  let li = 0;
  for (const slot of ORDER) {
    if (out[slot] === undefined && li < leftover.length) out[slot] = get(leftover[li++]);
  }
  return out;
}

function normPhone(raw) {
  const d = String(raw || "").replace(/\D/g, "");
  if (d.length < 9) return null;
  return "+995" + d.slice(-9);
}

function buildNote(f, origin) {
  return [
    `სფერო: ${f.sphere || ""}`,
    `სამუშაო: ${f.job || ""}`,
    `დასაქ: ${f.employment || ""}`,
    `მობ: ${f.phone_model || ""}`,
    origin ? `წყარო: Facebook Ads (${origin})` : "წყარო: Facebook Ads",
  ].join(" | ");
}

/* ─── Supabase ─────────────────────────────────────────────────────────── */

async function sb(path, body, extraPrefer) {
  const key = process.env.SUPABASE_SERVICE_KEY;
  const res = await fetch(`${SB_URL}/rest/v1/${path}`, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      Prefer: extraPrefer || "return=minimal",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Supabase ${path} → ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res;
}

async function logFailure(leadgenId, formId, stage, message, raw) {
  try {
    await sb("fb_leads_raw", {
      leadgen_id: String(leadgenId || `unknown-${Date.now()}`),
      form_id: formId ? String(formId) : null,
      raw: raw || null,
      status: "error",
      error: `${stage}: ${String(message).slice(0, 500)}`,
    }, "return=minimal,resolution=merge-duplicates");
  } catch (e) {
    console.error("ჟურნალშიც ვერ ჩაიწერა:", e.message);
  }
}

/* ─── ერთი ლიდი ────────────────────────────────────────────────────────── */

async function handleLead(value) {
  const leadgenId = value.leadgen_id;
  const formId = value.form_id ? String(value.form_id) : null;
  const pageId = value.page_id ? String(value.page_id) : PAGE_ID;
  const other = pageId !== PAGE_ID ? otherPage(pageId) : null;
  let raw = null;

  try {
    const fetchLead = async (t) => {
      const res = await fetch(`${GRAPH}/${encodeURIComponent(leadgenId)}` +
        `?fields=id,created_time,ad_id,form_id,field_data&access_token=${encodeURIComponent(t)}`);
      return { res, body: await res.json() };
    };
    let { res, body } = await fetchLead(await tokenFor(pageId));
    // ტოკენი შეიძლება ხელახლა შეერთებისას შეიცვალა — ქეში ვყრით და ერთხელ ვცდით თავიდან
    if (body.error && body.error.code === 190) {
      forgetTokens();
      ({ res, body } = await fetchLead(await tokenFor(pageId)));
    }
    raw = body;
    if (!res.ok || raw.error) {
      throw new Error(raw.error ? `${raw.error.code} ${raw.error.message}` : `HTTP ${res.status}`);
    }
  } catch (e) {
    await logFailure(leadgenId, formId, "graph", e.message, raw);
    return { leadgenId, ok: false, stage: "graph", error: e.message };
  }

  // ნედლი ჯერ ინახება — გარჩევა მერე
  try {
    await sb("fb_leads_raw", {
      leadgen_id: String(leadgenId),
      form_id: raw.form_id ? String(raw.form_id) : formId,
      raw,
      status: "fetched",
    }, "return=minimal,resolution=merge-duplicates");
  } catch (e) {
    console.error("ნედლის შენახვა ჩაფლავდა:", e.message);
  }

  try {
    const f = parseFields(raw.field_data);
    const phone = normPhone(f.phone);
    if (!phone) throw new Error("ტელეფონი ვერ გაირჩა");

    const lead = {
      id: `FB-${leadgenId}`,
      name: f.name || null,
      phone,
      ref_code: "Facebook Lead",
      reg_date: raw.created_time || new Date().toISOString(),
      note: buildNote(f, other && other.name),
      city: f.city || null,
      phone_model: f.phone_model || null,
      form_id: raw.form_id ? String(raw.form_id) : formId,
    };
    // სხვა პორტფოლიოს გვერდის ლიდი — ცალკე წყაროთი, რომ ჩვენს კამპანიებში არ აირიოს
    if (other) lead.source = other.source;

    // Make-ის იდენტური ქცევა: დუბლიკატი ჩუმად გამოტოვდეს
    // ჩასმული სტრიქონი ბრუნდება, გამოტოვებული (ნაცნობი ნომერი) — არა
    const ins = await sb("leads?on_conflict=phone&select=id", lead,
      "return=representation,resolution=ignore-duplicates");
    const landed = ((await ins.json().catch(() => [])) || []).length > 0;
    await sb("fb_leads_raw", {
      leadgen_id: String(leadgenId),
      form_id: lead.form_id,
      raw,
      status: landed ? "inserted" : "duplicate",
      error: landed ? null : "ნომერი CRM-ში უკვე არის",
    }, "return=minimal,resolution=merge-duplicates");

    // ნაცნობი ნომერი ხელახლა შემოვიდა: დახურული ლიდი minute-ში ბრუნდება, სხვას შენიშვნა
    // ემატება (73-ე SQL, fb_dup_reapply). ჩავარდნა ლიდს არ აკარგვინებს — ნედლი უკვე შენახულია.
    let reapply = null;
    if (!landed) {
      try {
        const rr = await sb("rpc/fb_dup_reapply", { p_leadgen_id: String(leadgenId) }, "return=representation");
        reapply = await rr.json().catch(() => null);
      } catch (e) { console.error("fb_dup_reapply:", e.message); }
    }

    return { leadgenId, ok: true, duplicate: !landed, reapply };
  } catch (e) {
    await logFailure(leadgenId, formId, "insert", e.message, raw);
    return { leadgenId, ok: false, stage: "insert", error: e.message };
  }
}

/* ─── ხელმოწერა ────────────────────────────────────────────────────────── */

function validSignature(event, rawBody) {
  const secret = process.env.FB_APP_SECRET;
  if (!secret) return false;
  const h = event.headers["x-hub-signature-256"] || event.headers["X-Hub-Signature-256"];
  if (!h || !h.startsWith("sha256=")) return false;
  const expected = "sha256=" + crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  const a = Buffer.from(h), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ─── სამსახურებრივი შესამოწმებელი ─────────────────────────────────────── */
// დაცულია FB_VERIFY_TOKEN-ით. ტოკენებს არასდროს აბრუნებს — მხოლოდ იმას,
// მუშაობს თუ არა. საჭიროა, რადგან სეკრეტები Netlify-შია და აქედან ვერ ვკითხულობ.

const PAGE_ID = "964973310043012"; // Synexia

// ─── ტოკენი ───────────────────────────────────────────────────────────────
// მიზანი: ტოკენს ადამიანი ერთხელ ჩასვამს და აღარასდროს შეეხება.
//
// Explorer მოკლევადიან ტოკენს იძლევა (რამდენიმე საათი), და „new Pages
// experience"-ში გვერდის ზოგი ენდპოინტი პირად ტოკენს საერთოდ არ იღებს.
// ამიტომ რასაც არ უნდა ჩასვა — პირადს თუ გვერდისას, მოკლეს თუ გრძელს —
// ჯაჭვს თვითონ ვატარებთ:
//   მოკლევადიანი → გრძელვადიანი (60 დღე) → გვერდის ტოკენი (უვადო)
// და მიღებულს `fb_config`-ში ვინახავთ, რომ 60 დღეში ჩუმად არ გაწყდეს.
//
// გვერდს ყოველთვის ID-ით ვარჩევთ, არა რიგითობით — ანგარიშზე სხვა გვერდებიც
// რომ იყოს, ვერასდროს აირჩევა არასწორი.

const APP_ID = process.env.FB_APP_ID || "2203525220564556";
let PAGE_TOKEN_CACHE = null;

const fbJson = (url) => fetch(url).then((r) => r.json()).catch((e) => ({ error: { message: e.message } }));
const tok = (t) => `access_token=${encodeURIComponent(t || "")}`;

async function cfgGet(key) {
  const k = process.env.SUPABASE_SERVICE_KEY;
  const r = await fetch(`${SB_URL}/rest/v1/fb_config?key=eq.${key}&select=value`, {
    headers: { apikey: k, Authorization: `Bearer ${k}` },
  });
  if (!r.ok) return null;
  const d = await r.json();
  return Array.isArray(d) && d.length ? d[0].value : null;
}

async function cfgSet(key, value) {
  const k = process.env.SUPABASE_SERVICE_KEY;
  await fetch(`${SB_URL}/rest/v1/fb_config?on_conflict=key`, {
    method: "POST",
    headers: {
      apikey: k, Authorization: `Bearer ${k}`,
      "Content-Type": "application/json",
      Prefer: "return=minimal,resolution=merge-duplicates",
    },
    body: JSON.stringify({ key, value }),
  });
}

async function isPageToken(t) {
  if (!t) return false;
  const me = await fbJson(`${GRAPH}/me?fields=id&${tok(t)}`);
  return me && String(me.id) === PAGE_ID;
}

async function derivePageToken(envToken) {
  // 1. უკვე გვერდის ტოკენია?
  if (await isPageToken(envToken)) return { token: envToken, how: "env უკვე გვერდის ტოკენი იყო" };

  // 2. პირადი ტოკენი — ჯერ გრძელვადიანად ვაქციოთ, რომ მიღებული
  //    გვერდის ტოკენი უვადო გამოვიდეს (მოკლედან მოკლე გამოდის).
  let userToken = envToken;
  const ex = await fbJson(
    `${GRAPH}/oauth/access_token?grant_type=fb_exchange_token` +
    `&client_id=${encodeURIComponent(APP_ID)}` +
    `&client_secret=${encodeURIComponent(process.env.FB_APP_SECRET || "")}` +
    `&fb_exchange_token=${encodeURIComponent(envToken || "")}`
  );
  const extended = !!(ex && ex.access_token);
  if (extended) userToken = ex.access_token;

  const suffix = extended ? " (გრძელვადიანიდან — უვადო)" : " (მოკლევადიანიდან)";

  // 3. პირდაპირ გვერდიდან. ბიზნესის საკუთრებაში მყოფი გვერდი `/me/accounts`-ში
  //    არ ჩანს, ამიტომ ეს ვარიანტი პირველია — სწორედ ჩვენი შემთხვევაა.
  const direct = await fbJson(`${GRAPH}/${PAGE_ID}?fields=access_token&${tok(userToken)}`);
  if (direct && direct.access_token) {
    return { token: direct.access_token, how: "გვერდიდან პირდაპირ" + suffix };
  }

  // 4. სათადარიგო — მომხმარებლის გვერდების სია, ID-ით და არა რიგითობით
  const acc = await fbJson(`${GRAPH}/me/accounts?fields=id,access_token&limit=200&${tok(userToken)}`);
  const p = (acc.data || []).find((x) => String(x.id) === PAGE_ID);
  if (p && p.access_token) {
    return { token: p.access_token, how: "/me/accounts-იდან" + suffix };
  }

  return {
    token: null,
    how: "ვერ მოიძებნა",
    pages: (acc.data || []).map((x) => x.id),
    error: direct.error || acc.error || ex.error || null,
  };
}

async function pageToken() {
  if (PAGE_TOKEN_CACHE) return PAGE_TOKEN_CACHE;
  try {
    const stored = await cfgGet("page_token");
    if (stored && (await isPageToken(stored))) return (PAGE_TOKEN_CACHE = stored);
    const got = await derivePageToken(process.env.FB_PAGE_TOKEN);
    if (got.token) {
      await cfgSet("page_token", got.token);
      await cfgSet("page_token_note", got.how);
      return (PAGE_TOKEN_CACHE = got.token);
    }
    console.error("გვერდის ტოკენი ვერ მივიღე:", JSON.stringify(got));
  } catch (e) {
    console.error("ტოკენის მოძიება ჩავარდა:", e.message);
  }
  return process.env.FB_PAGE_TOKEN || "";
}

// ─── სხვა პორტფოლიოს გვერდები ─────────────────────────────────────────────
// Synexia-ს ტოკენი სხვა ბიზნესის გვერდს ვერ წვდება. ასეთ გვერდს თავისი
// უვადო ტოკენი აქვს `fb_config`-ში (`page_token:<id>`), რომელიც ერთხელ
// ჩაიწერება „შეერთების" ბმულით (action=connect, ქვემოთ). Synexia-ს გზას
// ეს არ ეხება — ლიდი, რომელსაც page_id არ აქვს ან Synexia-საა, ძველებურად მიდის.

const OTHER_PAGES = {
  // MicroAGI HQ — Microagi-ს პორტფოლიო, ფორმა „Home Users 30 Nov"
  "1417378468131771": { name: "Shift Georgia", source: "hq_home_users" },
};
const otherPage = (id) => OTHER_PAGES[id] || { name: `page ${id}`, source: `fb_page_${id}` };

const OTHER_TOKEN_CACHE = new Map();

function forgetTokens() {
  PAGE_TOKEN_CACHE = null;
  OTHER_TOKEN_CACHE.clear();
}

async function tokenFor(pageId) {
  if (!pageId || pageId === PAGE_ID) return pageToken();
  if (OTHER_TOKEN_CACHE.has(pageId)) return OTHER_TOKEN_CACHE.get(pageId);
  const t = await cfgGet(`page_token:${pageId}`);
  if (!t) throw new Error(`გვერდი ${pageId} შეერთებული არ არის (action=connect)`);
  OTHER_TOKEN_CACHE.set(pageId, t);
  return t;
}

// ─── შეერთება: ფეისბუქის შესვლის ფანჯარა → უვადო გვერდის ტოკენები ─────────
// Explorer-ს აღარ ვიყენებთ (ის მოქმედ ტოკენს კლავს). ადამიანი ხსნის
// `?admin=…&action=connect`-ს, ფეისბუქში ირჩევს გვერდებს, და ფეისბუქი აქვე
// აბრუნებს `?code=…`-ით. ის, რასაც ფეისბუქში მონიშნავს, ერთიანად ახლდება —
// Synexia-ც, თუ მონიშნულია, ამიტომ მისი ტოკენიც იქვე თავიდან იწერება.

const SELF_URL = process.env.FB_SELF_URL ||
  "https://rad-bublanina-6786ba.netlify.app/.netlify/functions/fb-leads";
const CONNECT_SCOPES = [
  "pages_show_list", "pages_read_engagement", "pages_manage_metadata",
  "pages_manage_ads", "leads_retrieval", "business_management",
].join(",");

function connectState() {
  const ts = String(Date.now());
  const sig = crypto.createHmac("sha256", process.env.FB_APP_SECRET || "").update("connect:" + ts).digest("hex").slice(0, 32);
  return `${ts}.${sig}`;
}
function validState(s) {
  const [ts, sig] = String(s || "").split(".");
  if (!ts || !sig || Date.now() - Number(ts) > 30 * 60 * 1000) return false;
  const good = crypto.createHmac("sha256", process.env.FB_APP_SECRET || "").update("connect:" + ts).digest("hex").slice(0, 32);
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
}

function connectUrl() {
  const u = new URL(`https://www.facebook.com/${GRAPH_V}/dialog/oauth`);
  u.searchParams.set("client_id", APP_ID);
  u.searchParams.set("redirect_uri", SELF_URL);
  u.searchParams.set("scope", CONNECT_SCOPES);
  u.searchParams.set("state", connectState());
  u.searchParams.set("auth_type", "rerequest");
  return u.toString();
}

async function connectCallback(code) {
  const out = { pages: [] };
  const secret = process.env.FB_APP_SECRET || "";
  const short = await fbJson(`${GRAPH}/oauth/access_token?client_id=${APP_ID}` +
    `&redirect_uri=${encodeURIComponent(SELF_URL)}&client_secret=${encodeURIComponent(secret)}` +
    `&code=${encodeURIComponent(code)}`);
  if (!short.access_token) return { error: short.error || short };
  const long = await fbJson(`${GRAPH}/oauth/access_token?grant_type=fb_exchange_token&client_id=${APP_ID}` +
    `&client_secret=${encodeURIComponent(secret)}&fb_exchange_token=${encodeURIComponent(short.access_token)}`);
  const user = long.access_token || short.access_token;

  // რომელი გვერდები მონიშნა — debug_token-ის granular_scopes ზუსტად ამას გვეუბნება
  const dbg = await fbJson(`${GRAPH}/debug_token?input_token=${encodeURIComponent(user)}` +
    `&access_token=${encodeURIComponent(APP_ID + "|" + secret)}`);
  const d = dbg.data || {};
  out.user = d.user_id || null;
  out.scopes = d.scopes || [];
  const ids = new Set();
  for (const g of d.granular_scopes || []) for (const t of g.target_ids || []) ids.add(String(t));
  for (const id of Object.keys(OTHER_PAGES)) ids.add(id);
  ids.add(PAGE_ID);

  for (const id of ids) {
    const p = await fbJson(`${GRAPH}/${id}?fields=id,name,access_token&${tok(user)}`);
    const row = { id, name: p.name || (OTHER_PAGES[id] && OTHER_PAGES[id].name) || null };
    if (!p.access_token) { row.ok = false; row.error = p.error ? p.error.message : "ტოკენი არ მოვიდა"; out.pages.push(row); continue; }
    const me = await fbJson(`${GRAPH}/me?fields=id&${tok(p.access_token)}`);
    if (String(me.id) !== id) { row.ok = false; row.error = "ტოკენი სხვა გვერდისაა"; out.pages.push(row); continue; }

    if (id === PAGE_ID) {
      // Synexia: ახალს ვწერთ მხოლოდ მაშინ, თუ მართლა მუშაობს — ძველი რომ ამ შესვლამ მოკლა, ესეც შეცვლის
      await cfgSet("page_token", p.access_token);
      await cfgSet("page_token_note", "შეერთების ბმულიდან " + new Date().toISOString().slice(0, 10));
      row.ok = true; row.role = "Synexia (ძველი გზა)";
    } else {
      await cfgSet(`page_token:${id}`, p.access_token);
      const sub = await fetch(`${GRAPH}/${id}/subscribed_apps?subscribed_fields=leadgen&${tok(p.access_token)}`, { method: "POST" })
        .then((r) => r.json()).catch((e) => ({ error: { message: e.message } }));
      row.ok = !!sub.success;
      row.subscribed = sub.success ? "leadgen ✓" : (sub.error ? sub.error.message : JSON.stringify(sub));
      row.source = otherPage(id).source;
      row.known = !!OTHER_PAGES[id];
    }
    out.pages.push(row);
  }
  forgetTokens();
  return out;
}

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function connectPage(res) {
  const rows = (res.pages || []).map((p) =>
    `<tr><td>${esc(p.name)}</td><td>${esc(p.id)}</td><td>${p.ok ? "✅" : "❌"}</td>` +
    `<td>${esc(p.role || p.subscribed || "")}${p.error ? " — " + esc(p.error) : ""}${p.source ? "<br>source: " + esc(p.source) : ""}</td></tr>`).join("");
  const body = res.error
    ? `<p>❌ ${esc(JSON.stringify(res.error))}</p>`
    : `<table border="1" cellpadding="6" style="border-collapse:collapse">` +
      `<tr><th>გვერდი</th><th>ID</th><th></th><th>შედეგი</th></tr>${rows}</table>` +
      `<p>უფლებები: ${esc((res.scopes || []).join(", "))}</p>`;
  return {
    statusCode: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
    body: `<!doctype html><meta charset="utf-8"><title>Synexia — გვერდების შეერთება</title>` +
      `<body style="font-family:system-ui;padding:24px"><h2>გვერდების შეერთება</h2>${body}` +
      `<p>ეს გვერდი შეგიძლია დახურო.</p></body>`,
  };
}

async function fbGet(path, params) {
  const u = new URL(`${GRAPH}/${path}`);
  for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
  u.searchParams.set("access_token", await pageToken());
  const res = await fetch(u);
  return res.json();
}

// ─── ძველი ლიდების იმპორტი (გვერდის შეერთებამდე შევსებული ფორმები) ─────────
// ?admin=…&action=backfill&page=<page_id>[&before=ISO][&go=1][&max=60]
// go-ს გარეშე მხოლოდ ითვლის (არაფერს წერს). go=1 — max ცალს შემოიტანს; რამდენჯერმე
// გახსენი, სანამ remaining 0 არ გახდება. Meta ბოლო ~90 დღის ლიდებს აბრუნებს.
// ავტომატური SMS ამ ლიდებზე არ იგზავნება: რიგი მაშინვე „გამოტოვებულად" ინიშნება
// (ავტო-SMS 10 წუთის მერე და მხოლოდ 10:00–21:00 იგზავნება — დრო გვაქვს).
async function sbGetJson(path) {
  const key = process.env.SUPABASE_SERVICE_KEY;
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  if (!r.ok) throw new Error(`Supabase ${path.split("?")[0]} → ${r.status}`);
  return r.json();
}
async function sbPatch(path, body) {
  const key = process.env.SUPABASE_SERVICE_KEY;
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, {
    method: "PATCH",
    headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`Supabase PATCH ${path.split("?")[0]} → ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

async function backfill(q) {
  const page = String(q.page || "");
  if (!page) return { error: "page=<page_id> საჭიროა" };
  const before = q.before ? new Date(q.before) : null;
  const max = Math.min(Number(q.max) || 60, 100);
  const t = await tokenFor(page);

  const forms = await fbJson(`${GRAPH}/${page}/leadgen_forms?fields=id,name&limit=100&${tok(t)}`);
  if (forms.error) return { error: forms.error.message };
  const all = [];
  for (const f of forms.data || []) {
    let url = `${GRAPH}/${f.id}/leads?fields=id,created_time&limit=500&${tok(t)}`;
    for (let i = 0; url && i < 20; i++) {
      const j = await fbJson(url);
      if (j.error) return { error: `${f.name}: ${j.error.message}` };
      for (const l of j.data || []) {
        if (before && new Date(l.created_time) >= before) continue;
        all.push({ id: String(l.id), form_id: String(f.id), form: f.name, created: l.created_time });
      }
      url = j.paging && j.paging.next;
    }
  }

  // უკვე ნანახი (fb_leads_raw) — მეორედ არ ვიღებთ
  const seen = new Set();
  for (let i = 0; i < all.length; i += 150) {
    const ids = all.slice(i, i + 150).map((x) => `"${x.id}"`).join(",");
    for (const r of await sbGetJson(`fb_leads_raw?select=leadgen_id&leadgen_id=in.(${ids})`)) seen.add(String(r.leadgen_id));
  }
  const todo = all.filter((x) => !seen.has(x.id)).sort((a, b) => a.created.localeCompare(b.created));
  const byForm = {};
  for (const x of todo) byForm[x.form] = (byForm[x.form] || 0) + 1;
  const out = {
    page, before: before ? before.toISOString() : null,
    on_meta: all.length, already_in_crm_pipeline: all.length - todo.length, to_import: todo.length,
    by_form: byForm, oldest: todo[0] ? todo[0].created : null, newest: todo.length ? todo[todo.length - 1].created : null,
  };
  if (!q.go) return { ...out, note: "მხოლოდ დათვლა. შემოსატანად დაამატე &go=1" };

  const batch = todo.slice(0, max);
  const results = [];
  for (let i = 0; i < batch.length; i += 6) {
    results.push(...await Promise.all(batch.slice(i, i + 6).map((x) =>
      handleLead({ leadgen_id: x.id, form_id: x.form_id, page_id: page }))));
  }
  const inserted = results.filter((r) => r.ok && !r.duplicate).map((r) => `"FB-${r.leadgenId}"`);
  let sms_skipped = 0;
  if (inserted.length) {
    await sbPatch(`sms_queue?lead_id=in.(${inserted.join(",")})&sent_at=is.null&skipped=is.null`,
      { skipped: "ძველი ლიდის იმპორტი — SMS არ იგზავნება" });
    sms_skipped = inserted.length;
  }
  return {
    ...out,
    imported: inserted.length,
    duplicate_phone: results.filter((r) => r.ok && r.duplicate).length,
    failed: results.filter((r) => !r.ok).map((r) => ({ id: r.leadgenId, stage: r.stage, error: r.error })),
    sms_skipped, remaining: todo.length - batch.length,
  };
}

async function adminAction(q) {
  if (q.action === "backfill") return backfill(q);
  const out = {
    env: {
      FB_VERIFY_TOKEN: !!process.env.FB_VERIFY_TOKEN,
      FB_APP_SECRET: !!process.env.FB_APP_SECRET,
      FB_PAGE_TOKEN: !!process.env.FB_PAGE_TOKEN,
      SUPABASE_SERVICE_KEY: !!process.env.SUPABASE_SERVICE_KEY,
    },
    graph_version: GRAPH_V,
  };

  if (q.action === "subscribe") {
    const u = new URL(`${GRAPH}/${PAGE_ID}/subscribed_apps`);
    u.searchParams.set("subscribed_fields", "leadgen");
    u.searchParams.set("access_token", await pageToken());
    const res = await fetch(u, { method: "POST" });
    out.subscribe = await res.json();
  }

  if (q.action === "recent") {
    const k = process.env.SUPABASE_SERVICE_KEY;
    const r = await fetch(
      `${SB_URL}/rest/v1/fb_leads_raw?select=leadgen_id,form_id,status,error,created_at&order=created_at.desc&limit=10`,
      { headers: { apikey: k, Authorization: `Bearer ${k}` } }
    );
    out.recent = r.ok ? await r.json() : { status: r.status, body: (await r.text()).slice(0, 200) };
    out.last_post = await cfgGet("last_post");
    out.last_bad_signature = await cfgGet("last_bad_signature");
    out.last_post_shape = await cfgGet("last_post_shape");
  }

  // რამდენი ლიდი მოვიდა და რამდენი ჩაჯდა. სხვაობა თითქმის ყოველთვის
  // დუბლიკატია: `on_conflict=phone` ნაცნობ ნომერს ჩუმად აგდებს, მეტა კი
  // მას ახალ ლიდად ითვლის — სწორედ აქედან ჩანს, სად „იკარგება" ლიდები.
  if (q.action === "stats") {
    const k = process.env.SUPABASE_SERVICE_KEY;
    const day = q.day || new Date(Date.now() + 4 * 3600 * 1000).toISOString().slice(0, 10);
    const from = `${day}T00:00:00%2B04:00`, to = `${day}T23:59:59%2B04:00`;
    const r = await fetch(
      `${SB_URL}/rest/v1/fb_leads_raw?created_at=gte.${from}&created_at=lte.${to}` +
      `&select=leadgen_id,status,error&limit=2000`,
      { headers: { apikey: k, Authorization: `Bearer ${k}` } }
    );
    const rows = r.ok ? await r.json() : [];
    const by = {}, why = {};
    for (const x of rows) {
      by[x.status] = (by[x.status] || 0) + 1;
      if (x.status !== "inserted" && x.error) why[x.error] = (why[x.error] || 0) + 1;
    }
    // რამდენი FB ლიდი დაჯდა `leads`-ში იმავე დღეს (Make-ისაც ჩათვლით)
    const lr = await fetch(
      `${SB_URL}/rest/v1/leads?created_at=gte.${from}&created_at=lte.${to}&id=like.FB-*&select=id`,
      { headers: { apikey: k, Authorization: `Bearer ${k}`, Prefer: "count=exact", Range: "0-0" } }
    );
    out.stats = {
      day,
      webhook_mighho: rows.length,           // ჩვენს webhook-ს რამდენი მოუვიდა
      webhook_statusebi: by,
      mizezebi: why,
      leads_shi_chajda: Number((lr.headers.get("content-range") || "/0").split("/")[1]) || 0,
    };
  }

  if (q.action === "raw" && q.id) {
    const k = process.env.SUPABASE_SERVICE_KEY;
    const r = await fetch(
      `${SB_URL}/rest/v1/fb_leads_raw?leadgen_id=eq.${encodeURIComponent(q.id)}&select=raw`,
      { headers: { apikey: k, Authorization: `Bearer ${k}` } }
    );
    const d = r.ok ? await r.json() : [];
    const raw = d.length ? d[0].raw : null;
    out.raw = raw;
    if (raw && raw.field_data) out.parsed = parseFields(raw.field_data);
  }

  if (q.action === "lead" && q.id) {
    out.lead = await handleLead({ leadgen_id: q.id, form_id: q.form_id || null });
  }

  out.token = await fbGet("me", { fields: "id,name" });
  out.page_token_derived = !!PAGE_TOKEN_CACHE && PAGE_TOKEN_CACHE !== process.env.FB_PAGE_TOKEN;
  out.page_token_note = await cfgGet("page_token_note");

  if (q.diag) {
    const raw = encodeURIComponent(process.env.FB_PAGE_TOKEN || "");
    const j = (p) => fetch(`${GRAPH}/${p}&access_token=${raw}`).then((r) => r.json()).catch((e) => ({ error: e.message }));
    const acc = await j("me/accounts?fields=id,name,tasks&limit=100");
    out.diag = {
      // ტოკენები არ ბრუნდება — მხოლოდ რა გვერდებს წვდება და რა უფლებებით
      accounts: acc.error ? acc : (acc.data || []).map((p) => ({ id: p.id, name: p.name, tasks: p.tasks })),
      permissions: await j("me/permissions?"),
      // ამ ორით ვარჩევთ, გრანტის პრობლემაა თუ გვერდზე როლის
      page_direct: await j(`${PAGE_ID}?fields=id,name`),
      derive: await (async () => { const g = await derivePageToken(process.env.FB_PAGE_TOKEN); delete g.token; return g; })(),
      businesses: await j("me/businesses?fields=id,name"),
    };
    if (q.revoke) {
      // უფლებების მოხსნა — შემდეგ ჯერზე ფეისბუქი თავიდან იკითხავს გვერდებს
      out.diag.revoked = await fetch(`${GRAPH}/me/permissions?access_token=${raw}`, { method: "DELETE" })
        .then((r) => r.json()).catch((e) => ({ error: e.message }));
    }
  }
  out.subscribed_apps = await fbGet(`${PAGE_ID}/subscribed_apps`, { fields: "id,name,subscribed_fields" });
  // privacy_policy აქ იმიტომაა, რომ „Non-Functional Landing Page"-ის უარის დროს
  // სწორედ ფორმაში ჩაწერილი ბმულია საეჭვო — რეკლამას სხვა გვერდი არ აქვს.
  if (q.forms) {
    const f = "id,name,status,leads_count,privacy_policy,legal_content_id";
    out.forms = q.form_id
      ? await fbGet(String(q.form_id), { fields: f })
      : await fbGet(`${PAGE_ID}/leadgen_forms`, { fields: f, limit: "25" });
  }

  // სხვა პორტფოლიოს გვერდი: ტოკენი, გამოწერა, ფორმები კითხვებით
  if (q.page && q.page !== PAGE_ID) {
    const pid = String(q.page);
    let t = null;
    try { t = await tokenFor(pid); } catch (e) { out.other = { page: pid, error: e.message }; }
    if (t) {
      const g = (p) => fbJson(`${GRAPH}/${p}${p.includes("?") ? "&" : "?"}${tok(t)}`);
      out.other = {
        page: pid,
        meta: otherPage(pid),
        me: await g("me?fields=id,name"),
        subscribed_apps: await g(`${pid}/subscribed_apps?fields=id,name,subscribed_fields`),
        forms: await g(`${pid}/leadgen_forms?fields=id,name,status,leads_count,created_time,` +
          `questions{key,label,type,options}&limit=25`),
      };
      if (q.action === "subscribe") {
        out.other.subscribe = await fetch(`${GRAPH}/${pid}/subscribed_apps?subscribed_fields=leadgen&${tok(t)}`,
          { method: "POST" }).then((r) => r.json());
      }
    }
  }

  try {
    const key = process.env.SUPABASE_SERVICE_KEY;
    const r = await fetch(`${SB_URL}/rest/v1/fb_leads_raw?select=leadgen_id`, {
      headers: { apikey: key, Authorization: `Bearer ${key}`, Prefer: "count=exact", Range: "0-0" },
    });
    out.supabase = { ok: r.ok, status: r.status, count: r.headers.get("content-range") };
    if (!r.ok) out.supabase.body = (await r.text()).slice(0, 200);
  } catch (e) {
    out.supabase = { ok: false, error: e.message };
  }
  return out;
}

/* ─── შესასვლელი ───────────────────────────────────────────────────────── */

exports.handler = async (event) => {
  // Meta-ს ვერიფიკაცია
  if (event.httpMethod === "GET") {
    const q = event.queryStringParameters || {};
    if (q["hub.mode"] === "subscribe" && q["hub.verify_token"] === process.env.FB_VERIFY_TOKEN) {
      return { statusCode: 200, headers: { "Content-Type": "text/plain" }, body: q["hub.challenge"] || "" };
    }
    // ფეისბუქის შესვლის ფანჯრიდან დაბრუნება
    if (q.code && q.state) {
      if (!validState(q.state)) return { statusCode: 403, body: "ბმული ვადაგასულია — თავიდან გახსენი action=connect" };
      return connectPage(await connectCallback(q.code));
    }
    if (q.error && q.state) return connectPage({ error: { message: q.error_description || q.error } });

    const vt = process.env.FB_VERIFY_TOKEN || "";
    if (q.admin && vt && q.admin.length === vt.length &&
        crypto.timingSafeEqual(Buffer.from(q.admin), Buffer.from(vt))) {
      if (q.action === "connect") return { statusCode: 302, headers: { Location: connectUrl() }, body: "" };
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(await adminAction(q), null, 1),
      };
    }
    return { statusCode: 403, body: "Forbidden" };
  }

  if (event.httpMethod !== "POST") return { statusCode: 405, body: "Method Not Allowed" };

  const rawBody = event.isBase64Encoded
    ? Buffer.from(event.body || "", "base64").toString("utf8")
    : (event.body || "");

  await cfgSet("last_post", new Date().toISOString()).catch(() => {});
  if (!validSignature(event, rawBody)) {
    console.error("ხელმოწერა არ ემთხვევა — მოთხოვნა უარყოფილია");
    await cfgSet("last_bad_signature", new Date().toISOString()).catch(() => {});
    return { statusCode: 401, body: "Bad signature" };
  }

  let payload;
  try { payload = JSON.parse(rawBody); }
  catch { return { statusCode: 200, body: "ok" }; } // Meta-ს 200 სჭირდება, თორემ ხელახლა აგზავნის

  await cfgSet("last_post_shape", JSON.stringify(payload).slice(0, 400)).catch(() => {});

  const jobs = [];
  for (const entry of payload.entry || []) {
    for (const ch of entry.changes || []) {
      if (ch.field === "leadgen" && ch.value && ch.value.leadgen_id) {
        jobs.push(handleLead({ page_id: entry.id, ...ch.value }));
      }
    }
  }

  const results = await Promise.all(jobs);
  const failed = results.filter((r) => !r.ok);
  if (failed.length) console.error("ჩავარდნილი ლიდები:", JSON.stringify(failed));
  else if (results.length) console.log(`✅ ${results.length} ლიდი ჩაიწერა`);

  // ყოველთვის 200 — თორემ Meta იმავეს ხელახლა აგზავნის და ჟურნალს ავავსებთ.
  // ჩავარდნილები `fb_leads_raw`-ში status='error'-ით ზის და ხელახლა გაშვებადია.
  return { statusCode: 200, body: "ok" };
};
