/**
 * GSync Teams — Stripe sales + automatic license issuing (Cloudflare Worker).
 *
 * Flow:  "Buy" button → POST /api/checkout → Stripe Checkout (hosted; cards, Apple Pay, Google Pay, Link)
 *        → Stripe redirects to /success?session_id=… → worker re-reads the session from Stripe,
 *        verifies it's paid and is this product → Ed25519-signed key shown on screen + emailed + stored in KV.
 * Backup: Stripe webhook (checkout.session.completed / async_payment_succeeded) issues + emails the key
 *         if the buyer closed the tab or paid with a delayed method. charge.refunded marks the license refunded.
 * Devices: each key allows DEVICES_PER_USER devices per user. The plugin activates a device once
 *          (POST /api/activate) and gets a signed, device-bound activation that works offline.
 * Trial:   POST /api/trial gives a signed, device-bound trial that ends TRIAL_DAYS after the first trial
 *          for that Google account or that device, so reinstalling or clearing data doesn't restart it.
 */
import nacl from "tweetnacl";
import { landingPage, successPage } from "./page.js";
import { DEVICES_PER_USER, MAX_USERS, MIN_USERS, priceFor, TRIAL_DAYS } from "./pricing.js";

// ---------- helpers ----------
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "content-type,authorization" };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...CORS } });
const html = (body, status = 200) => new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const enc = new TextEncoder();
const normEmail = (e) => String(e || "").trim().toLowerCase();
const PRODUCT_TAG = "gsync-teams";
const priceCents = (users) => (priceFor(users) ?? 0) * 100;
const DAY = 24 * 60 * 60 * 1000;
/** An activation works offline this long; the plugin refreshes it monthly while online. */
const ACTIVATION_DAYS = 120;

/** Stripe REST call (form-encoded, as Stripe's API expects). */
async function stripe(env, method, path, params) {
	const body = params ? new URLSearchParams(params).toString() : undefined;
	const res = await fetch(`${env.STRIPE_API_BASE || "https://api.stripe.com"}${path}`, {
		method,
		headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
		body,
	});
	const data = await res.json().catch(() => ({}));
	return { ok: res.ok, status: res.status, data };
}

function secretKey(env) {
	const sk = unb64u(String(env.LICENSE_PRIVATE_KEY || "").trim());
	if (sk.length !== 64) throw new Error("LICENSE_PRIVATE_KEY is not a 64-byte tweetnacl secret key");
	return sk;
}

/** `<prefix><b64url payload>.<b64url ed25519 signature over the payload string>` */
function sign(env, prefix, data) {
	const payload = b64u(enc.encode(JSON.stringify(data)));
	return `${prefix}${payload}.${b64u(nacl.sign.detached(enc.encode(payload), secretKey(env)))}`;
}

/** License key: GST-… with name, tier, issue date, id and number of users. */
function signLicense(env, name, users) {
	const id = b64u(crypto.getRandomValues(new Uint8Array(6)));
	return { id, key: sign(env, "GST-", { n: name, t: "teams", i: new Date().toISOString().slice(0, 10), id, s: users }) };
}

/** Read a license key this worker signed. Returns its payload, or null. */
function readLicense(env, key) {
	const m = String(key || "").trim().match(/^GST-([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/);
	if (!m) return null;
	try {
		const pk = nacl.sign.keyPair.fromSecretKey(secretKey(env)).publicKey;
		if (!nacl.sign.detached.verify(enc.encode(m[1]), unb64u(m[2]), pk)) return null;
		const p = JSON.parse(new TextDecoder().decode(unb64u(m[1])));
		if (p.t !== "teams" || typeof p.id !== "string") return null;
		const users = Number.isInteger(p.s) && p.s > 0 ? p.s : MIN_USERS;
		return { id: p.id, name: p.n, users, devices: users * DEVICES_PER_USER };
	} catch { return null; }
}

/** Issue once per Checkout Session (idempotent): verify, sign, store, email. */
async function issueForSession(env, s, source) {
	const existing = await env.LICENSES.get(`order:${s.id}`, "json");
	if (existing) return existing;

	if (s.metadata?.product !== PRODUCT_TAG) throw new Error("This payment isn't for GSync Teams.");
	if (s.status !== "complete") return { incomplete: true };
	if (!["paid", "no_payment_required"].includes(s.payment_status)) {
		return { pending: true, status: s.payment_status };
	}
	const users = Number(s.metadata?.users);
	if (priceFor(users) === null) throw new Error("This payment doesn't say how many users it's for.");
	// Promo codes may lower the amount; it can never be more than the list price or a different currency.
	if (String(s.currency).toUpperCase() !== String(env.CURRENCY).toUpperCase() || s.amount_total > priceCents(users)) {
		console.log("Amount/currency mismatch", s.id, s.amount_total, s.currency);
		throw new Error("Payment details don't match this product.");
	}

	const email = normEmail(s.customer_details?.email || s.customer_email);
	const name = (s.customer_details?.name || "").trim() || email.split("@")[0] || "Customer";
	const lic = signLicense(env, email ? `${name} <${email}>` : name, users);
	const record = {
		key: lic.key,
		licenseId: lic.id,
		users,
		devices: users * DEVICES_PER_USER,
		name, email,
		orderId: s.id,
		paymentIntent: typeof s.payment_intent === "string" ? s.payment_intent : s.payment_intent?.id || null,
		amount: `${(s.amount_total / 100).toFixed(2)} ${String(s.currency).toUpperCase()}`,
		issued: new Date().toISOString(),
		source,
	};
	await env.LICENSES.put(`order:${s.id}`, JSON.stringify(record));
	await env.LICENSES.put(`lic:${lic.id}`, s.id);
	if (record.paymentIntent) await env.LICENSES.put(`pi:${record.paymentIntent}`, s.id);
	if (email) {
		const list = (await env.LICENSES.get(`email:${email}`, "json")) || [];
		if (!list.includes(s.id)) list.push(s.id);
		await env.LICENSES.put(`email:${email}`, JSON.stringify(list));
	}
	record.emailed = await sendKeyEmail(env, record);
	await env.LICENSES.put(`order:${s.id}`, JSON.stringify(record));
	return record;
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** The license email as HTML, in idcomm.tech's colors. Table layout and inline styles so it renders in every mail app. */
export function keyEmailHtml(env, rec) {
	const SANS = "'Space Grotesk',-apple-system,'Segoe UI',Helvetica,Arial,sans-serif";
	const MONO = "'JetBrains Mono',Consolas,Menlo,'Courier New',monospace";
	const INK = "#0E0D0B", PAPER = "#FBF8F2", CREAM = "#F4EFE6", ACCENT = "#E6532D", MUTED = "#6B645A", LINE = "#E4DDD1";
	const first = String(rec.name || "").replace(/<.*>/, "").trim().split(/\s+/)[0];
	const hello = first && !/^test$/i.test(first) && !first.includes("@") ? `Hi ${esc(first)},` : "Hi,";
	const amount = rec.amount === "comp" ? "Complimentary" : esc(rec.amount);
	const step = (n, title, body) => `
<tr><td style="padding:0 0 14px 0;vertical-align:top;width:34px">
  <div style="width:24px;height:24px;line-height:24px;border-radius:12px;background:${ACCENT};color:#fff;font:700 13px ${SANS};text-align:center">${n}</div>
</td><td style="padding:2px 0 14px 0;font:15px/1.5 ${SANS};color:${INK}"><b>${title}</b><br><span style="color:${MUTED}">${body}</span></td></tr>`;
	const fact = (label, value) => `
<td valign="top" style="vertical-align:top;padding:12px 14px;border:1px solid ${LINE};border-radius:8px;background:#fff">
  <div style="font:700 10px ${MONO};letter-spacing:.12em;text-transform:uppercase;color:${MUTED}">${label}</div>
  <div style="font:600 17px ${SANS};color:${INK};padding-top:2px">${value}</div>
</td>`;
	return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light">
<title>Your ${esc(env.PRODUCT_NAME)} license key</title></head>
<body style="margin:0;padding:0;background:#EDE7DC">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">Your license key for ${rec.users} users (${rec.devices} devices), and how to activate it.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EDE7DC"><tr><td align="center" style="padding:28px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:${PAPER};border-radius:14px;overflow:hidden">

<tr><td style="background:${INK};padding:26px 28px 24px">
  <div style="font:700 11px ${MONO};letter-spacing:.18em;text-transform:uppercase;color:${ACCENT}">ID Communications</div>
  <div style="font:700 28px/1.15 ${SANS};color:${CREAM};padding-top:8px">${esc(env.PRODUCT_NAME)}</div>
  <div style="font:15px/1.4 ${SANS};color:#B9B1A4;padding-top:4px">Shared Drives and access control for GSync</div>
  <div style="height:3px;width:44px;background:${ACCENT};margin-top:16px;line-height:3px;font-size:0">&nbsp;</div>
</td></tr>

<tr><td style="padding:28px 28px 6px;font:16px/1.55 ${SANS};color:${INK}">
  <p style="margin:0 0 12px">${hello}</p>
  <p style="margin:0 0 20px">Thanks for buying ${esc(env.PRODUCT_NAME)}. Here's your license key. Keep this email: you'll paste the key on each device.</p>

  <div style="font:700 10px ${MONO};letter-spacing:.14em;text-transform:uppercase;color:${MUTED};padding-bottom:6px">Your license key</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
    <td style="background:${INK};border-left:4px solid ${ACCENT};border-radius:6px;padding:16px 18px;font:500 14px/1.55 ${MONO};color:${CREAM};word-break:break-all">${esc(rec.key)}</td>
  </tr></table>
  <div style="font:13px ${SANS};color:${MUTED};padding-top:6px">Copy the whole key, from <span style="font-family:${MONO}">GST-</span> to the last character.</div>

  <table role="presentation" width="100%" cellpadding="0" cellspacing="6" style="margin:18px -6px 4px"><tr>
    ${fact("Users", rec.users)}${fact("Devices", `${rec.devices} <span style="font-size:13px;color:${MUTED};font-weight:400">(2 per user)</span>`)}${fact("Paid", amount)}
  </tr></table>
</td></tr>

<tr><td style="padding:14px 28px 4px">
  <div style="font:700 19px ${SANS};color:${INK};padding-bottom:14px">Activate on each device</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
    ${step(1, "Install both plugins", "In Obsidian, open Settings → Community plugins and install <b>GSync</b> (free) and <b>GSync Teams</b>.")}
    ${step(2, "Paste the key", "Open Settings → GSync Teams and paste the key under <b>License key</b>.")}
    ${step(3, "Tap Activate", "It needs internet once. After that GSync Teams works offline.")}
  </table>
  <table role="presentation" cellpadding="0" cellspacing="0" style="margin:6px 0 22px"><tr>
    <td style="background:${ACCENT};border-radius:8px"><a href="${esc(env.SITE_URL || "https://idcomm.tech/gsync-teams")}" style="display:inline-block;padding:13px 22px;font:700 15px ${SANS};color:#fff;text-decoration:none">Setup guide</a></td>
    <td style="padding-left:16px"><a href="${esc(env.DIRECTORY_URL)}" style="font:600 15px ${SANS};color:${ACCENT};text-decoration:none">Plugin page →</a></td>
  </tr></table>
</td></tr>

<tr><td style="padding:0 28px 24px">
  <div style="background:#fff;border:1px solid ${LINE};border-radius:10px;padding:14px 16px;font:14px/1.5 ${SANS};color:${MUTED}">
    <b style="color:${INK}">New phone or laptop?</b> Free the old device's slot under Settings → GSync Teams → <b>Show devices</b> → Remove. Share the key only with people in your business.
  </div>
</td></tr>

<tr><td style="border-top:1px solid ${LINE};padding:18px 28px 24px;font:13px/1.6 ${SANS};color:${MUTED}">
  Questions? Just reply to this email, or write <a href="mailto:${esc(env.SUPPORT_EMAIL)}" style="color:${ACCENT};text-decoration:none">${esc(env.SUPPORT_EMAIL)}</a>.<br>
  <span style="font-family:${MONO};font-size:11px">Order ${esc(rec.orderId)}</span><br>
  ${esc(env.SELLER_NAME)} · <a href="https://idcomm.tech" style="color:${MUTED}">idcomm.tech</a>
</td></tr>

</table>
</td></tr></table>
</body></html>`;
}

async function sendKeyEmail(env, rec) {
	if (!env.RESEND_API_KEY || !rec.email) return false;
	const text = `Thanks for buying ${env.PRODUCT_NAME}!

Your license key:

${rec.key}

This key is for ${rec.users} users, on up to ${rec.devices} devices (2 per user).

To activate, on each device:
1. Install GSync and GSync Teams from Obsidian's Community plugins.
2. Open Settings → GSync Teams and paste the key under License key.
3. Tap Activate. (Activation needs an internet connection once; after that GSync Teams works offline.)

Share the key only with people in your business. To move a device's slot to a new device,
use "Remove" next to the old device in Settings → GSync Teams.
Install / update the plugin: ${env.DIRECTORY_URL}
Order: ${rec.orderId} · ${rec.amount}

Questions? Reply to this email or write ${env.SUPPORT_EMAIL}.
— ${env.SELLER_NAME}`;
	try {
		const res = await fetch("https://api.resend.com/emails", {
			method: "POST",
			headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
			body: JSON.stringify({ from: env.EMAIL_FROM, to: [rec.email], reply_to: env.SUPPORT_EMAIL, subject: `Your ${env.PRODUCT_NAME} license key`, text, html: keyEmailHtml(env, rec) }),
		});
		if (!res.ok) console.log("resend failed", res.status, await res.text().catch(() => ""));
		return res.ok;
	} catch (e) { console.log("resend error", e && e.message); return false; }
}

/** Verify Stripe-Signature header (HMAC-SHA256 of "t.payload", 5-minute tolerance). */
async function verifyStripeSignature(env, header, payload) {
	if (!header || !env.STRIPE_WEBHOOK_SECRET) return false;
	let t = null; const v1 = [];
	for (const kv of header.split(",")) {
		const [k, v] = kv.split("=");
		if (k === "t") t = v; else if (k === "v1") v1.push(v);
	}
	if (!t || !v1.length || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
	const key = await crypto.subtle.importKey("raw", enc.encode(env.STRIPE_WEBHOOK_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${t}.${payload}`)));
	const hex = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
	// constant-time compare
	return v1.some((sig) => sig.length === hex.length && [...sig].reduce((acc, c, i) => acc | (c.charCodeAt(0) ^ hex.charCodeAt(i)), 0) === 0);
}

// ---------- routes ----------
/** Start a Stripe Checkout for `users` users. Returns { url } or { error, status }. */
async function startCheckout(env, origin, users) {
	const n = Number(users);
	if (priceFor(n) === null) return { error: `Choose between ${MIN_USERS} and ${MAX_USERS} users.`, status: 400 };
	const params = {
		mode: "payment",
		"line_items[0][quantity]": "1",
		"line_items[0][price_data][currency]": env.CURRENCY.toLowerCase(),
		"line_items[0][price_data][unit_amount]": String(priceCents(n)), // price is set HERE, never by the browser
		"line_items[0][price_data][product_data][name]": `${env.PRODUCT_NAME}: ${n} users`,
		"line_items[0][price_data][product_data][description]": `One-time license for ${n} users, up to ${n * DEVICES_PER_USER} devices (2 per user): Shared Drives and managing folder access with GSync for Obsidian.`,
		"metadata[product]": PRODUCT_TAG,
		"metadata[users]": String(n),
		"payment_intent_data[metadata][product]": PRODUCT_TAG,
		"payment_intent_data[metadata][users]": String(n),
		success_url: `${origin}/success?session_id={CHECKOUT_SESSION_ID}`,
		// Back to the page the buyer came from: your own site (SITE_URL) or this worker's page.
		cancel_url: env.SITE_URL || `${origin}/#buy`,
		allow_promotion_codes: "true",
		"custom_text[submit][message]": "Your license key appears on the next page and is emailed to you.",
	};
	if (env.STRIPE_AUTOMATIC_TAX === "true") params["automatic_tax[enabled]"] = "true";
	const r = await stripe(env, "POST", "/v1/checkout/sessions", params);
	if (!r.ok || !r.data.url) { console.log("checkout create failed", r.status, JSON.stringify(r.data)); return { error: "Couldn't start checkout. Please try again.", status: 502 }; }
	return { url: r.data.url };
}

/** POST /api/checkout {users}: used by this worker's own page. */
async function createCheckout(env, origin, request) {
	const { users } = await request.json().catch(() => ({}));
	const r = await startCheckout(env, origin, users);
	return r.url ? json({ url: r.url }) : json({ error: r.error }, r.status);
}

/**
 * GET /buy?users=N: a plain link for buttons on another website (e.g. idcomm.tech).
 * Starts Stripe Checkout and redirects straight to it.
 */
async function buyLink(env, origin, url) {
	const r = await startCheckout(env, origin, url.searchParams.get("users") || MIN_USERS);
	if (r.url) return Response.redirect(r.url, 303);
	const back = env.SITE_URL || `${origin}/#buy`;
	return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>GSync Teams</title><body style="font-family:system-ui,sans-serif;max-width:520px;margin:60px auto;padding:0 16px"><h1>Checkout didn't start</h1><p>${r.error}</p><p><a href="${back}">Go back</a></p>`, { status: r.status, headers: { "content-type": "text/html; charset=utf-8" } });
}

async function success(env, sessionId) {
	if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId || "")) return html(successPage(env, { error: "Missing or invalid checkout session." }), 400);
	const existing = await env.LICENSES.get(`order:${sessionId}`, "json");
	if (existing) return html(successPage(env, { rec: existing }));
	const r = await stripe(env, "GET", `/v1/checkout/sessions/${encodeURIComponent(sessionId)}`);
	if (!r.ok) return html(successPage(env, { error: "We couldn't find that checkout session." }), 404);
	try {
		const rec = await issueForSession(env, r.data, "checkout");
		if (rec.incomplete) return html(successPage(env, { error: "Checkout wasn't completed, so you haven't been charged." }));
		if (rec.pending) return html(successPage(env, { pending: true }));
		return html(successPage(env, { rec }));
	} catch (e) {
		return html(successPage(env, { error: `${e.message} If you were charged, email ${env.SUPPORT_EMAIL} with order ${sessionId}.` }), 400);
	}
}

async function webhook(env, request) {
	const payload = await request.text();
	if (!(await verifyStripeSignature(env, request.headers.get("stripe-signature"), payload))) return json({ error: "bad signature" }, 400);
	const event = JSON.parse(payload);
	const obj = event.data?.object || {};
	try {
		if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
			if (obj.metadata?.product === PRODUCT_TAG) await issueForSession(env, obj, "webhook");
		} else if (event.type === "charge.refunded" || event.type === "charge.dispute.created") {
			const pi = obj.payment_intent;
			const sid = pi && (await env.LICENSES.get(`pi:${pi}`));
			const rec = sid && (await env.LICENSES.get(`order:${sid}`, "json"));
			if (rec) { rec.refunded = event.type; await env.LICENSES.put(`order:${sid}`, JSON.stringify(rec)); }
		}
	} catch (e) { console.log("webhook handling failed", event.type, e.message); }
	return json({ received: true }); // always 200 once verified, so Stripe doesn't retry forever
}

/** "Lost my key" — only ever emails the key to the purchase address; never reveals it on screen. */
async function resend(env, request) {
	const { email } = await request.json().catch(() => ({}));
	const e = normEmail(email);
	const generic = json({ message: "If that email matches a purchase, the key is on its way. Check spam, or contact support." });
	if (!e || !e.includes("@")) return generic;
	if (await env.LICENSES.get(`ratelimit:${e}`)) return generic;
	await env.LICENSES.put(`ratelimit:${e}`, "1", { expirationTtl: 600 });
	for (const id of (await env.LICENSES.get(`email:${e}`, "json")) || []) {
		const rec = await env.LICENSES.get(`order:${id}`, "json");
		if (rec && !rec.refunded) await sendKeyEmail(env, rec);
	}
	return generic;
}

// ---------- devices ----------
/** Validate the key and load its device list. Refunded or disputed licenses can't activate. */
async function loadLicense(env, body) {
	const lic = readLicense(env, body.key);
	if (!lic) return { error: json({ error: "That license key isn't valid." }, 403) };
	const orderId = await env.LICENSES.get(`lic:${lic.id}`);
	const order = orderId && (await env.LICENSES.get(`order:${orderId}`, "json"));
	if (order?.refunded) return { error: json({ error: "This license was refunded and can't be used." }, 403) };
	// Light rate limit: at most 60 device requests per license per hour.
	const rlKey = `rl:${lic.id}:${new Date().toISOString().slice(0, 13)}`;
	const count = Number((await env.LICENSES.get(rlKey)) || 0);
	if (count >= 60) return { error: json({ error: "Too many requests. Try again in an hour." }, 429) };
	await env.LICENSES.put(rlKey, String(count + 1), { expirationTtl: 3700 });
	const devices = (await env.LICENSES.get(`devices:${lic.id}`, "json")) || [];
	return { lic, devices };
}

const validDevice = (d) => typeof d === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(d);
const cleanName = (n) => String(n || "Device").replace(/[^\p{L}\p{N} ._()-]/gu, "").slice(0, 40) || "Device";
const publicList = (devices) => devices.map(({ id, name, added, seen }) => ({ id, name, added, seen }));

/** Activate (or refresh) this device. Returns a signed activation bound to the device. */
async function activate(env, request) {
	const body = await request.json().catch(() => ({}));
	if (!validDevice(body.device)) return json({ error: "Invalid device id." }, 400);
	const { lic, devices, error } = await loadLicense(env, body);
	if (error) return error;
	const now = new Date().toISOString();
	const known = devices.find((d) => d.id === body.device);
	if (!known && body.refresh) {
		// Background refresh from a device that was removed: don't take a slot back.
		return json({ error: "This device was removed from the license. Activate it again in Settings → GSync Teams." }, 410);
	}
	if (known) {
		known.seen = now;
		known.name = cleanName(body.name || known.name);
	} else {
		if (devices.length >= lic.devices) {
			return json({ error: `All ${lic.devices} devices for this license are in use. Remove one in Settings → GSync Teams, on any activated device.`, limit: lic.devices, devices: publicList(devices) }, 409);
		}
		devices.push({ id: body.device, name: cleanName(body.name), added: now, seen: now });
	}
	await env.LICENSES.put(`devices:${lic.id}`, JSON.stringify(devices));
	const token = sign(env, "GSA-", { l: lic.id, d: body.device, iat: Date.now(), e: Date.now() + ACTIVATION_DAYS * DAY });
	return json({ token, used: devices.length, limit: lic.devices, devices: publicList(devices) });
}

/** List this license's devices. */
async function listDevices(env, request) {
	const body = await request.json().catch(() => ({}));
	const { lic, devices, error } = await loadLicense(env, body);
	if (error) return error;
	return json({ used: devices.length, limit: lic.devices, devices: publicList(devices) });
}

/** Free a device slot (this device, or a lost or replaced one). */
async function deactivate(env, request) {
	const body = await request.json().catch(() => ({}));
	if (!validDevice(body.device)) return json({ error: "Invalid device id." }, 400);
	const { lic, devices, error } = await loadLicense(env, body);
	if (error) return error;
	const left = devices.filter((d) => d.id !== body.device);
	await env.LICENSES.put(`devices:${lic.id}`, JSON.stringify(left));
	return json({ used: left.length, limit: lic.devices, devices: publicList(left) });
}

// ---------- free trial ----------
/**
 * Start (or resume) the free trial on a device. `account` is a SHA-256 hash the plugin makes from the
 * signed-in Google account's Drive id, so the email and name never reach this server.
 * The trial ends TRIAL_DAYS after the earliest trial for this account OR this device: reinstalling the
 * plugin, clearing its data, using a new vault or a second device on the same account doesn't restart it.
 */
async function trial(env, request) {
	const body = await request.json().catch(() => ({}));
	if (!validDevice(body.device)) return json({ error: "Invalid device id." }, 400);
	if (typeof body.account !== "string" || !/^[a-f0-9]{64}$/.test(body.account)) return json({ error: "Sign in to Google in GSync first." }, 400);
	// Light rate limit: at most 30 trial requests per network per hour.
	const ip = request.headers.get("cf-connecting-ip") || "unknown";
	const rlKey = `rlt:${ip}:${new Date().toISOString().slice(0, 13)}`;
	const count = Number((await env.LICENSES.get(rlKey)) || 0);
	if (count >= 30) return json({ error: "Too many requests. Try again in an hour." }, 429);
	await env.LICENSES.put(rlKey, String(count + 1), { expirationTtl: 3700 });

	const accKey = `trial:acct:${body.account}`, devKey = `trial:dev:${body.device}`;
	const [acc, dev] = await Promise.all([env.LICENSES.get(accKey, "json"), env.LICENSES.get(devKey, "json")]);
	const now = Date.now();
	const startedAt = Math.min(acc?.start ?? now, dev?.start ?? now);
	const endsAt = startedAt + TRIAL_DAYS * DAY;
	if (acc?.start !== startedAt) await env.LICENSES.put(accKey, JSON.stringify({ start: startedAt }));
	if (dev?.start !== startedAt) await env.LICENSES.put(devKey, JSON.stringify({ start: startedAt }));
	if (now >= endsAt) {
		return json({ error: `The free trial for this Google account ended on ${new Date(endsAt).toISOString().slice(0, 10)}. Buy a license to keep using GSync Teams.`, ended: true, startedAt, endsAt }, 403);
	}
	const token = sign(env, "GTT-", { t: "trial", d: body.device, s: startedAt, e: endsAt });
	return json({ token, startedAt, endsAt, days: TRIAL_DAYS });
}

/** Manual keys for reviewers, giveaways or sales made elsewhere. */
async function adminIssue(env, request) {
	if (!env.ADMIN_TOKEN || request.headers.get("authorization") !== `Bearer ${env.ADMIN_TOKEN}`) return json({ error: "unauthorized" }, 401);
	const { name, email, sendEmail, users = MIN_USERS } = await request.json().catch(() => ({}));
	if (!name) return json({ error: "name required" }, 400);
	const n = Number(users);
	if (!Number.isInteger(n) || n < 1 || n > 1000) return json({ error: "users must be a whole number" }, 400);
	const e = normEmail(email);
	const orderId = `manual-${Date.now()}`;
	const lic = signLicense(env, e ? `${name} <${e}>` : name, n);
	const rec = { key: lic.key, licenseId: lic.id, users: n, devices: n * DEVICES_PER_USER, name, email: e, orderId, amount: "comp", issued: new Date().toISOString(), source: "admin" };
	await env.LICENSES.put(`order:${orderId}`, JSON.stringify(rec));
	await env.LICENSES.put(`lic:${lic.id}`, orderId);
	if (e) {
		const list = (await env.LICENSES.get(`email:${e}`, "json")) || [];
		list.push(orderId);
		await env.LICENSES.put(`email:${e}`, JSON.stringify(list));
	}
	if (sendEmail) rec.emailed = await sendKeyEmail(env, rec);
	return json(rec);
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const p = url.pathname;
		if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
		try {
			if (request.method === "GET" && (p === "/" || p === "/pro")) return html(landingPage(env));
			if (request.method === "GET" && p === "/success") return success(env, url.searchParams.get("session_id"));
			if (request.method === "GET" && p === "/api/health") return json({ ok: true, live: /^(sk|rk)_live_/.test(String(env.STRIPE_SECRET_KEY || "")) });
			if (request.method === "POST" && p === "/api/checkout") return createCheckout(env, env.PUBLIC_URL || url.origin, request);
			if (request.method === "GET" && p === "/buy") return buyLink(env, env.PUBLIC_URL || url.origin, url);
			if (request.method === "POST" && p === "/api/activate") return activate(env, request);
			if (request.method === "POST" && p === "/api/devices") return listDevices(env, request);
			if (request.method === "POST" && p === "/api/deactivate") return deactivate(env, request);
			if (request.method === "POST" && p === "/api/trial") return trial(env, request);
			if (request.method === "POST" && p === "/api/stripe/webhook") return webhook(env, request);
			if (request.method === "POST" && p === "/api/resend") return resend(env, request);
			if (request.method === "POST" && p === "/api/admin/issue") return adminIssue(env, request);
			return json({ error: "not found" }, 404);
		} catch (e) {
			console.log("error", e && e.stack);
			return json({ error: "Something went wrong. You have not been charged unless Stripe sent you a receipt." }, 500);
		}
	},
};