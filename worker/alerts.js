// Ski Days pow alerts: Cloudflare Worker (skidays-alerts).
// Anyone using the app can subscribe from Settings → Pow alerts. Every hour in the morning (Mountain time)
// it reads the app's snow-report.json and sends a Web Push to each subscriber whose hills got enough new snow.
// Bindings: SUBS (KV), VAPID_PUBLIC (plain text, base64url raw P-256 key), VAPID_PRIVATE_JWK (secret).
// Deployed by hand through the Cloudflare API; this file is the source of truth.

const APP_ORIGIN = "https://klassen580.github.io";
const REPORT_URL = "https://klassen580.github.io/Ski-days-/snow-report.json";
const PUSH_HOST = /^(fcm\.googleapis\.com|android\.googleapis\.com|web\.push\.apple\.com|[\w-]+\.push\.apple\.com|updates\.push\.services\.mozilla\.com|[\w.-]+\.notify\.windows\.com)$/;
const enc = new TextEncoder();

// ---------- base64url + bytes ----------
export const b64u = {
  enc(buf){ let s = ""; new Uint8Array(buf).forEach(b => s += String.fromCharCode(b)); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); },
  dec(str){ const s = atob(String(str).replace(/-/g, "+").replace(/_/g, "/") + "===".slice((String(str).length + 3) % 4)); return Uint8Array.from(s, c => c.charCodeAt(0)); }
};
const concat = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let i = 0; for (const p of parts){ out.set(p, i); i += p.length; } return out; };
async function hkdf(salt, ikm, info, len){
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({name: "HKDF", hash: "SHA-256", salt, info}, key, len * 8));
}

// ---------- RFC 8291 message encryption (aes128gcm) ----------
export async function encryptPayload(sub, plaintext){
  const uaPub = b64u.dec(sub.keys.p256dh), auth = b64u.dec(sub.keys.auth);
  const local = await crypto.subtle.generateKey({name: "ECDH", namedCurve: "P-256"}, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", local.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, {name: "ECDH", namedCurve: "P-256"}, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({name: "ECDH", public: uaKey}, local.privateKey, 256));
  const ikm = await hkdf(auth, shared, concat(enc.encode("WebPush: info\0"), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({name: "AES-GCM", iv: nonce}, key, concat(plaintext, new Uint8Array([2]))));
  const head = new Uint8Array(21 + asPub.length); head.set(salt, 0); new DataView(head.buffer).setUint32(16, 4096); head[20] = asPub.length; head.set(asPub, 21);
  return concat(head, ct);
}

// ---------- RFC 8292 VAPID ----------
export async function vapidHeader(endpoint, env, now = Date.now()){
  const part = o => b64u.enc(enc.encode(JSON.stringify(o)));
  const unsigned = `${part({typ: "JWT", alg: "ES256"})}.${part({aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 3000, sub: APP_ORIGIN})}`;
  const key = await crypto.subtle.importKey("jwk", JSON.parse(env.VAPID_PRIVATE_JWK), {name: "ECDSA", namedCurve: "P-256"}, false, ["sign"]);
  const sig = await crypto.subtle.sign({name: "ECDSA", hash: "SHA-256"}, key, enc.encode(unsigned));
  return `vapid t=${unsigned}.${b64u.enc(sig)}, k=${env.VAPID_PUBLIC}`;
}

export async function sendPush(sub, msg, env){
  const body = await encryptPayload(sub, enc.encode(JSON.stringify(msg)));
  const r = await fetch(sub.endpoint, {method: "POST", body, headers: {
    Authorization: await vapidHeader(sub.endpoint, env), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "21600", Urgency: "high"}});
  return r.status;
}

// ---------- which alerts are due ----------
export function dueAlerts(report, prefs, today){
  const out = [], hills = (report && report.hills) || {};
  for (const id of prefs.hills || []){
    const h = hills[id];
    if (!h || h.stale || h.closed || h.updated !== today) continue;
    const snow = Math.max(h.overnight_cm || 0, h.new24_cm || 0);
    if (snow < (prefs.min || 10)) continue;
    const name = (prefs.names && prefs.names[id]) || id;
    const kind = (h.overnight_cm || 0) >= snow ? "overnight" : "in 24h";
    out.push({hill: id, title: `❄️ Pow day at ${name}!`, body: `${snow} cm ${kind}${h.base_cm ? ` · base ${h.base_cm} cm` : ""}. Tap for the full report.`});
  }
  return out;
}
const mountainToday = (now = Date.now()) => new Date(now - 7 * 3600e3).toISOString().slice(0, 10);   // Mountain Standard Time
const subId = async endpoint => b64u.enc(await crypto.subtle.digest("SHA-256", enc.encode(endpoint))).slice(0, 32);

// ---------- HTTP API for the app ----------
const ALLOWED = [APP_ORIGIN, "https://skidays.goflywx.workers.dev"];   // the app is served from both addresses
const cors = req => ({"Access-Control-Allow-Origin": ALLOWED.includes(req.headers.get("Origin")) ? req.headers.get("Origin") : APP_ORIGIN, "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Vary": "Origin"});
const json = (req, obj, status = 200) => new Response(JSON.stringify(obj), {status, headers: {...cors(req), "Content-Type": "application/json", "Cache-Control": "no-store"}});
function cleanSub(s){
  if (!s || typeof s.endpoint !== "string" || !s.keys || typeof s.keys.p256dh !== "string" || typeof s.keys.auth !== "string") return null;
  let u; try { u = new URL(s.endpoint); } catch(e){ return null; }
  if (u.protocol !== "https:" || !PUSH_HOST.test(u.hostname) || s.endpoint.length > 1000) return null;
  if (b64u.dec(s.keys.p256dh).length !== 65 || b64u.dec(s.keys.auth).length !== 16) return null;
  return {endpoint: s.endpoint, keys: {p256dh: s.keys.p256dh, auth: s.keys.auth}};
}
async function readBody(req){ const t = await req.text(); if (t.length > 8000) throw new Error("too big"); return JSON.parse(t); }

export default {
  async fetch(req, env){
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, {status: 204, headers: cors(req)});
    try {
      if (req.method === "GET" && url.pathname === "/vapid") return json(req, {key: env.VAPID_PUBLIC});
      if (req.method === "POST" && url.pathname === "/subscribe"){
        const b = await readBody(req), sub = cleanSub(b.sub);
        if (!sub) return json(req, {ok: false, error: "That isn't a valid push subscription."}, 400);
        const ids = [...new Set((Array.isArray(b.hills) ? b.hills : []).filter(x => typeof x === "string" && /^[\w.-]{1,60}$/.test(x)))].slice(0, 20);
        if (!ids.length) return json(req, {ok: false, error: "Pick at least one hill."}, 400);
        const names = {}; ids.forEach(id => { const n = b.names && b.names[id]; if (typeof n === "string") names[id] = n.slice(0, 60); });
        const min = Math.max(1, Math.min(100, Math.round(+b.min || 10)));
        const id = await subId(sub.endpoint);
        await env.SUBS.put("sub:" + id, JSON.stringify({sub, hills: ids, min, names, at: Date.now()}));
        return json(req, {ok: true, id});
      }
      if (req.method === "POST" && (url.pathname === "/unsubscribe" || url.pathname === "/test")){
        const b = await readBody(req); if (typeof b.endpoint !== "string") return json(req, {ok: false}, 400);
        const id = await subId(b.endpoint), rec = await env.SUBS.get("sub:" + id, "json");
        if (url.pathname === "/unsubscribe"){ await env.SUBS.delete("sub:" + id); return json(req, {ok: true}); }
        if (!rec) return json(req, {ok: false, error: "This phone isn't signed up. Turn alerts on again."}, 404);
        if (await env.SUBS.get("test:" + id)) return json(req, {ok: false, error: "Test already sent. Try again in a minute."}, 429);
        await env.SUBS.put("test:" + id, "1", {expirationTtl: 60});
        const code = await sendPush(rec.sub, {title: "🔔 Ski Days test", body: `Pow alerts are on for ${rec.hills.length} hill${rec.hills.length === 1 ? "" : "s"} at ${rec.min} cm or more.`, url: APP_ORIGIN + "/Ski-days-/"}, env);
        if (code === 404 || code === 410) await env.SUBS.delete("sub:" + id);
        return json(req, {ok: code >= 200 && code < 300, code});
      }
      if (url.pathname === "/") return new Response("Ski Days pow alerts.", {headers: cors(req)});
      return json(req, {ok: false, error: "Not found"}, 404);
    } catch(e){ return json(req, {ok: false, error: "Bad request"}, 400); }
  },

  async scheduled(event, env, ctx){ ctx.waitUntil(runAlerts(env)); }
};

export async function runAlerts(env, now = Date.now()){
  const today = mountainToday(now);
  const r = await fetch(REPORT_URL + "?t=" + now, {cf: {cacheTtl: 0}}); if (!r.ok) return {error: "report " + r.status};
  const report = await r.json();
  let cursor, sent = 0, removed = 0, checked = 0;
  do {
    const page = await env.SUBS.list({prefix: "sub:", cursor}); cursor = page.list_complete ? null : page.cursor;
    for (const k of page.keys){
      const rec = await env.SUBS.get(k.name, "json"); if (!rec) continue; checked++;
      const id = k.name.slice(4);
      for (const a of dueAlerts(report, rec, today)){
        const mark = `sent:${id}:${a.hill}:${today}`;
        if (await env.SUBS.get(mark)) continue;
        const code = await sendPush(rec.sub, {title: a.title, body: a.body, url: APP_ORIGIN + "/Ski-days-/"}, env).catch(() => 0);
        if (code === 404 || code === 410){ await env.SUBS.delete(k.name); removed++; break; }
        if (code >= 200 && code < 300){ await env.SUBS.put(mark, "1", {expirationTtl: 3 * 86400}); sent++; }
      }
    }
  } while (cursor);
  return {today, checked, sent, removed};
}
