/**
 * TROVE — Cloud Functions (Firebase Functions v2, Node 20)
 *
 * Callable (from the storefront, via httpsCallable):
 *   checkInvite, redeemInvite, createListing, shippingRates, createOrder,
 *   bookShipment, orderAction, adminSetListing, adminIssueInvites
 * HTTP webhooks (rewritten from Hosting):
 *   /api/midtrans-notify  -> midtransNotify
 *   /api/biteship-webhook -> biteshipWebhook
 * Scheduled:
 *   autoRelease (delivered > 3 days, no return/dispute -> released)
 *
 * Every price is computed here. The browser only ever sends listing ids,
 * an address and the courier it picked; the courier price is re-quoted here.
 */
const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { defineSecret, defineString } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");
const crypto = require("crypto");

admin.initializeApp();
const db = admin.firestore();
const FV = admin.firestore.FieldValue;
const TS = admin.firestore.Timestamp;

// ---------- config ----------
const MIDTRANS_SERVER_KEY = defineSecret("MIDTRANS_SERVER_KEY");   // SB-Mid-server-...
const BITESHIP_API_KEY = defineSecret("BITESHIP_API_KEY");         // biteship_test....
const BITESHIP_WEBHOOK_TOKEN = defineSecret("BITESHIP_WEBHOOK_TOKEN"); // any long random string
const MIDTRANS_PRODUCTION = defineString("MIDTRANS_PRODUCTION", { default: "false" });
const BITESHIP_COURIERS = defineString("BITESHIP_COURIERS", { default: "jne,jnt,sicepat,anteraja" });
const DEFAULT_ORIGIN_POSTAL = defineString("DEFAULT_ORIGIN_POSTAL", { default: "12190" });
const ANTHROPIC_API_KEY = defineSecret("ANTHROPIC_API_KEY"); // optional: AI autofill on the listing form
const SITE_URL = defineString("SITE_URL", { default: "https://your-project.web.app" });

const REGION = "asia-southeast2"; // Jakarta
const BUYER_FEE = 0.05;           // buyer protection
const MAX_ORDER_IDR = 50_000_000; // sandbox/demo cap
const RELEASE_AFTER_DAYS = 3;
const callOpts = (secrets = []) => ({ region: REGION, secrets, cors: true });

const midtransBase = () => MIDTRANS_PRODUCTION.value() === "true"
  ? { snap: "https://app.midtrans.com", api: "https://api.midtrans.com" }
  : { snap: "https://app.sandbox.midtrans.com", api: "https://api.sandbox.midtrans.com" };
const BITESHIP_BASE = "https://api.biteship.com";

// ---------- helpers ----------
function needUser(req, { member = true } = {}) {
  if (!req.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  if (member && req.auth.token.firebase?.sign_in_provider === "anonymous")
    throw new HttpsError("unauthenticated", "Create an account first.");
  return req.auth.uid;
}
const isAdmin = (req) => req.auth?.token?.admin === true;
async function needMember(uid) {
  const u = await db.doc(`users/${uid}`).get();
  if (!u.exists) throw new HttpsError("failed-precondition", "You need an invite to join TROVE.");
  if (u.data().status === "suspended") throw new HttpsError("permission-denied", "Account suspended.");
  return u.data();
}
const str = (v, max = 200) => String(v ?? "").trim().slice(0, max);
const code4 = () => crypto.randomBytes(3).toString("base64").replace(/[^A-Z0-9]/gi, "").toUpperCase().padEnd(4, "X").slice(0, 4);
function newCode(handle) { return `TRV-${handle.replace(/[^a-z0-9]/gi, "").slice(0, 4).toUpperCase().padEnd(4, "X")}-${code4()}`; }
async function serverEvent(type, uid, props = {}) {
  // trusted events (purchase, registration...) written by the server, so analytics can't be faked
  await db.collection("events").add({ type, uid: uid || null, anon: false, src: "server", props, ts: FV.serverTimestamp() });
}

// Order state machine (single source of truth)
const FLOW = {
  pending_payment: ["paid", "cancelled"],
  paid: ["shipped", "disputed", "refunded"],
  shipped: ["delivered", "disputed"],
  delivered: ["released", "disputed", "return_requested"],
  return_requested: ["return_shipped", "disputed"],
  return_shipped: ["refunded"],
  disputed: ["refunded", "released"],
};
function assertTransition(from, to) {
  if (!(FLOW[from] || []).includes(to)) throw new HttpsError("failed-precondition", `Invalid transition ${from} → ${to}`);
}
async function transition(orderRef, to, by, extra = {}) {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) throw new HttpsError("not-found", "Order not found");
    const o = snap.data();
    if (o.status === to) return { ...o, unchanged: true }; // idempotent
    assertTransition(o.status, to);
    tx.update(orderRef, {
      status: to, updatedAt: FV.serverTimestamp(), [`statusAt.${to}`]: FV.serverTimestamp(),
      log: FV.arrayUnion({ at: TS.now(), from: o.status, to, by }), ...extra,
    });
    if (["cancelled", "refunded"].includes(to)) o.lids.forEach((id) => tx.update(db.doc(`listings/${id}`), { status: "active" }));
    if (to === "paid") o.lids.forEach((id) => tx.update(db.doc(`listings/${id}`), { status: "sold", soldAt: FV.serverTimestamp() }));
    return { ...o, status: to };
  });
}

// ================= INVITES / REGISTRATION =================
async function inviteState(code) {
  const snap = await db.doc(`invites/${code}`).get();
  if (!snap.exists) return { ok: false, reason: "not_found", msg: "That code doesn't exist. Check for typos or ask your friend to copy it again." };
  const i = snap.data();
  if (i.expiresAt.toMillis() < Date.now()) return { ok: false, reason: "expired", by: i.byHandle, msg: `This code from @${i.byHandle} has expired. Ask them for a fresh one.` };
  if ((i.usedBy || []).length >= (i.max || 1)) return { ok: false, reason: "used", by: i.byHandle, msg: `This code from @${i.byHandle} has already been used.` };
  return { ok: true, by: i.byHandle, city: i.byCity || "" };
}
exports.checkInvite = onCall(callOpts(), async (req) => {
  needUser(req, { member: false }); // anonymous visitors may check a code
  const code = str(req.data?.code, 20).toUpperCase();
  if (!/^TRV-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) return { ok: false, reason: "format", msg: "Codes look like TRV-XXXX-XXXX." };
  return inviteState(code);
});

exports.redeemInvite = onCall(callOpts(), async (req) => {
  const uid = needUser(req); // must be a real (Google/phone) account by now
  const code = str(req.data?.code, 20).toUpperCase();
  const handle = str(req.data?.handle, 20).toLowerCase();
  const name = str(req.data?.name, 60);
  const city = str(req.data?.city, 40);
  if (!/^[a-z0-9._]{3,20}$/.test(handle)) throw new HttpsError("invalid-argument", "Username must be 3–20 letters, numbers, . or _");
  if (!name) throw new HttpsError("invalid-argument", "Add a display name");
  const reserved = ["admin", "trove", "support", "help", "official"];
  if (reserved.includes(handle)) throw new HttpsError("already-exists", "That username is taken");

  const myCodes = [newCode(handle), newCode(handle), newCode(handle)];
  const result = await db.runTransaction(async (tx) => {
    const invRef = db.doc(`invites/${code}`), unRef = db.doc(`usernames/${handle}`), uRef = db.doc(`users/${uid}`);
    const [inv, un, u] = await Promise.all([tx.get(invRef), tx.get(unRef), tx.get(uRef)]);
    if (u.exists) throw new HttpsError("already-exists", "You already have an account");
    if (!inv.exists) throw new HttpsError("not-found", "Invite code not found");
    const i = inv.data();
    if (i.expiresAt.toMillis() < Date.now()) throw new HttpsError("failed-precondition", "Invite expired");
    if ((i.usedBy || []).length >= (i.max || 1)) throw new HttpsError("failed-precondition", "Invite already used");
    if (un.exists) throw new HttpsError("already-exists", "That username is taken");
    const token = req.auth.token;
    tx.update(invRef, { usedBy: FV.arrayUnion(uid), usedHandles: FV.arrayUnion(handle), usedAt: FV.serverTimestamp() });
    tx.set(unRef, { uid });
    tx.set(uRef, {
      handle, name, city, email: token.email || null, phone: token.phone_number || null,
      provider: token.firebase?.sign_in_provider || null,
      invitedBy: i.byUid || null, invitedByHandle: i.byHandle, inviteCode: code,
      status: "active", createdAt: FV.serverTimestamp(),
    });
    tx.set(db.doc(`profiles/${uid}`), { handle, name, city, rating: 0, sold: 0, joinedAt: FV.serverTimestamp() });
    const exp = TS.fromMillis(Date.now() + 30 * 864e5);
    myCodes.forEach((c) => tx.set(db.doc(`invites/${c}`), { byUid: uid, byHandle: handle, byCity: city, max: 1, usedBy: [], usedHandles: [], createdAt: FV.serverTimestamp(), expiresAt: exp }));
    return { invitedBy: i.byHandle };
  });
  await serverEvent("registered", uid, { code, invitedBy: result.invitedBy, provider: req.auth.token.firebase?.sign_in_provider });
  return { ok: true, handle, codes: myCodes, invitedBy: result.invitedBy };
});

// ================= LISTINGS =================
const CATS = ["outer", "top", "bottom", "shoe", "bag", "acc", "jewel"];
const CONDS = ["new", "excellent", "good", "fair"];
const DEFAULT_WEIGHT = { outer: 1500, top: 600, bottom: 800, shoe: 1800, bag: 1200, acc: 300, jewel: 200 };

exports.createListing = onCall(callOpts(), async (req) => {
  const uid = needUser(req);
  const me = await needMember(uid);
  const d = req.data || {};
  const price = Math.round(Number(d.price));
  if (!(price >= 50000 && price <= MAX_ORDER_IDR)) throw new HttpsError("invalid-argument", "Price must be Rp 50.000 – Rp 50.000.000 in the sandbox");
  if (!CATS.includes(d.cat) || !CONDS.includes(d.cond)) throw new HttpsError("invalid-argument", "Pick a category and condition");
  const photos = (Array.isArray(d.photos) ? d.photos : []).filter((p) => typeof p === "string" && p.startsWith("https://")).slice(0, 12);
  if (!photos.length) throw new HttpsError("invalid-argument", "Add at least one photo");
  const type = d.type === "auction" ? "auction" : "fixed";
  const ref = db.collection("listings").doc();
  await ref.set({
    sellerId: uid, sellerHandle: me.handle, brand: str(d.brand, 60), title: str(d.title, 40), size: str(d.size, 20),
    cond: d.cond, cat: d.cat, color: str(d.color, 40), season: str(d.season, 20), desc: str(d.desc, 1000),
    price, type, photos, photo: photos[0], meas: d.meas && typeof d.meas === "object" ? d.meas : {},
    weightGrams: Math.max(100, Math.min(30000, Math.round(Number(d.weightGrams) || DEFAULT_WEIGHT[d.cat]))),
    ship: { who: d.ship?.who === "buyer" ? "buyer" : "seller", couriers: BITESHIP_COURIERS.value(), originPostal: str(d.ship?.originPostal || me.postal || DEFAULT_ORIGIN_POSTAL.value(), 6) },
    ...(type === "auction" ? { start: price, endsAt: TS.fromMillis(Date.now() + Math.min(7 * 864e5, Math.max(3e5, Number(d.durationMs) || 864e5))), bids: [] } : {}),
    status: "active", createdAt: FV.serverTimestamp(),
  });
  await serverEvent("listing_created", uid, { lid: ref.id, price, cat: d.cat, brand: str(d.brand, 60) });
  return { id: ref.id };
});

// ================= SHIPPING (Biteship) =================
async function biteship(path, body) {
  const res = await fetch(BITESHIP_BASE + path, {
    method: body ? "POST" : "GET",
    // TODO(verify): Biteship's public examples send "Authorization: Bearer <key>"; older docs show the raw key. Both are accepted at the time of writing.
    headers: { Authorization: `Bearer ${BITESHIP_API_KEY.value()}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    logger.warn("biteship error", path, res.status, json);
    throw new HttpsError("unavailable", json.error || json.message || "Courier service error");
  }
  return json;
}
async function loadCart(lids) {
  if (!Array.isArray(lids) || !lids.length || lids.length > 10) throw new HttpsError("invalid-argument", "1–10 items");
  const snaps = await Promise.all(lids.map((id) => db.doc(`listings/${str(id, 40)}`).get()));
  const items = snaps.map((s) => { if (!s.exists) throw new HttpsError("not-found", "Item not found"); return { id: s.id, ...s.data() }; });
  if (new Set(items.map((i) => i.sellerId)).size > 1) throw new HttpsError("invalid-argument", "A bundle must come from one seller");
  return items;
}
async function quote(items, destPostal) {
  const origin = items[0].ship?.originPostal || DEFAULT_ORIGIN_POSTAL.value();
  const r = await biteship("/v1/rates/couriers", {
    origin_postal_code: Number(origin), destination_postal_code: Number(destPostal),
    couriers: BITESHIP_COURIERS.value(),
    items: items.map((i) => ({ name: `${i.brand} ${i.title}`.slice(0, 50), value: i.price, weight: i.weightGrams || 1000, quantity: 1 })),
  });
  return (r.pricing || []).map((p) => ({
    company: p.company || p.courier_code, type: p.type || p.courier_service_code,
    name: `${p.courier_name} ${p.courier_service_name}`, price: Math.round(p.price),
    etd: p.shipment_duration_range ? `${p.shipment_duration_range} ${p.shipment_duration_unit || "days"}` : p.duration || "",
  }));
}
exports.shippingRates = onCall(callOpts([BITESHIP_API_KEY]), async (req) => {
  needUser(req, { member: false });
  const postal = str(req.data?.postal, 6);
  if (!/^\d{5}$/.test(postal)) throw new HttpsError("invalid-argument", "Enter a 5-digit postal code");
  const items = await loadCart(req.data?.lids);
  return { rates: await quote(items, postal), sellerPays: items.every((i) => i.ship?.who === "seller") };
});

// ================= CHECKOUT (Midtrans Snap) =================
exports.createOrder = onCall(callOpts([MIDTRANS_SERVER_KEY, BITESHIP_API_KEY]), async (req) => {
  const uid = needUser(req);
  const me = await needMember(uid);
  const a = req.data?.address || {};
  const address = { name: str(a.name, 60), phone: str(a.phone, 20), line: str(a.line, 300), city: str(a.city, 60), postal: str(a.postal, 6), note: str(a.note, 200) };
  if (!address.name || !/^\+?\d{9,15}$/.test(address.phone.replace(/\s/g, "")) || address.line.length < 8 || !/^\d{5}$/.test(address.postal))
    throw new HttpsError("invalid-argument", "Complete your name, phone, address and postal code");
  const items = await loadCart(req.data?.lids);
  if (items.some((i) => i.sellerId === uid)) throw new HttpsError("invalid-argument", "You can't buy your own item");

  // re-quote the courier the buyer picked: never trust a price from the browser
  const pick = req.data?.courier || {};
  const rates = await quote(items, address.postal);
  const rate = rates.find((r) => r.company === pick.company && r.type === pick.type);
  if (!rate) throw new HttpsError("failed-precondition", "That courier option is no longer available — pick again");

  // accepted offers lower the price for this buyer
  const prices = await Promise.all(items.map(async (i) => {
    const off = await db.collection("offers").where("lid", "==", i.id).where("buyerId", "==", uid).where("status", "==", "accepted").limit(1).get();
    return off.empty ? i.price : off.docs[0].data().amount;
  }));
  const subtotal = prices.reduce((s, p) => s + p, 0);
  const sellerPays = items.every((i) => i.ship?.who === "seller");
  const shipping = sellerPays ? 0 : rate.price;
  const fee = Math.round(subtotal * BUYER_FEE);
  const total = subtotal + shipping + fee;
  if (total > MAX_ORDER_IDR) throw new HttpsError("failed-precondition", "Over the sandbox cap");

  const orderRef = db.collection("orders").doc();
  const orderId = `TV-${Date.now().toString(36).toUpperCase()}-${orderRef.id.slice(0, 4).toUpperCase()}`;
  // reserve the items atomically
  await db.runTransaction(async (tx) => {
    const snaps = await Promise.all(items.map((i) => tx.get(db.doc(`listings/${i.id}`))));
    snaps.forEach((s) => { if (s.data().status !== "active") throw new HttpsError("failed-precondition", `${s.data().title} was just reserved by someone else`); });
    snaps.forEach((s) => tx.update(s.ref, { status: "reserved", reservedBy: uid, reservedUntil: TS.fromMillis(Date.now() + 30 * 6e4) }));
    tx.set(orderRef, {
      orderId, buyerId: uid, buyerHandle: me.handle, sellerId: items[0].sellerId, sellerHandle: items[0].sellerHandle || null,
      lids: items.map((i) => i.id), items: items.map((i, k) => ({ id: i.id, brand: i.brand, title: i.title, size: i.size, photo: i.photo || null, price: prices[k] })),
      subtotal, shipping, sellerPaysShipping: sellerPays, courierCost: rate.price, fee, total, address,
      courier: { company: rate.company, type: rate.type, name: rate.name, etd: rate.etd },
      status: "pending_payment", createdAt: FV.serverTimestamp(), updatedAt: FV.serverTimestamp(),
      log: [{ at: TS.now(), from: null, to: "pending_payment", by: "buyer" }],
    });
  });

  const item_details = items.map((i, k) => ({ id: i.id, price: prices[k], quantity: 1, name: `${i.brand} ${i.title}`.slice(0, 50) }));
  if (shipping) item_details.push({ id: "SHIPPING", price: shipping, quantity: 1, name: rate.name.slice(0, 50) });
  item_details.push({ id: "PROTECTION", price: fee, quantity: 1, name: "Buyer protection (5%)" });
  const res = await fetch(`${midtransBase().snap}/snap/v1/transactions`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: "Basic " + Buffer.from(MIDTRANS_SERVER_KEY.value() + ":").toString("base64") },
    body: JSON.stringify({
      transaction_details: { order_id: orderId, gross_amount: total },
      item_details,
      customer_details: { first_name: address.name, phone: address.phone, email: req.auth.token.email || undefined,
        shipping_address: { first_name: address.name, phone: address.phone, address: address.line, city: address.city, postal_code: address.postal, country_code: "IDN" } },
      callbacks: { finish: `${SITE_URL.value()}/#orders` },
      expiry: { unit: "minutes", duration: 30 },
    }),
  });
  const snap = await res.json();
  if (!res.ok || !snap.token) {
    logger.error("midtrans snap error", snap);
    await transition(orderRef, "cancelled", "system: snap failed");
    throw new HttpsError("unavailable", (snap.error_messages || ["Payment service error"]).join(", "));
  }
  await orderRef.update({ snapToken: snap.token, snapRedirect: snap.redirect_url });
  await serverEvent("checkout_started", uid, { orderId, total, lids: items.map((i) => i.id), courier: rate.company });
  return { id: orderRef.id, orderId, token: snap.token, redirect: snap.redirect_url, total };
});

// Midtrans HTTP notification. Set in Midtrans dashboard → Settings → Payment → Notification URL:
//   https://<your-site>/api/midtrans-notify
exports.midtransNotify = onRequest({ region: REGION, secrets: [MIDTRANS_SERVER_KEY] }, async (req, res) => {
  if (req.method !== "POST") return res.status(405).send("POST only");
  const n = req.body || {};
  const key = MIDTRANS_SERVER_KEY.value();
  const expected = crypto.createHash("sha512").update(`${n.order_id}${n.status_code}${n.gross_amount}${key}`).digest("hex");
  const got = Buffer.from(String(n.signature_key || ""));
  if (got.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(expected), got)) {
    logger.warn("bad midtrans signature", n.order_id);
    return res.status(403).send("bad signature");
  }
  // challenge: ask Midtrans directly instead of trusting the body
  const st = await fetch(`${midtransBase().api}/v2/${encodeURIComponent(n.order_id)}/status`, {
    headers: { Accept: "application/json", Authorization: "Basic " + Buffer.from(key + ":").toString("base64") },
  }).then((r) => r.json());
  const q = await db.collection("orders").where("orderId", "==", n.order_id).limit(1).get();
  if (q.empty) return res.status(200).send("unknown order"); // 200 so Midtrans stops retrying
  const ref = q.docs[0].ref, o = q.docs[0].data();
  if (Number(st.gross_amount) !== o.total) { logger.error("amount mismatch", n.order_id, st.gross_amount, o.total); return res.status(200).send("amount mismatch"); }
  const ts = st.transaction_status, fraud = st.fraud_status;
  await ref.update({ payment: { status: ts, type: st.payment_type || null, fraud: fraud || null, at: TS.now(), transactionId: st.transaction_id || null } });
  try {
    if ((ts === "capture" && fraud === "accept") || ts === "settlement") {
      const after = await transition(ref, "paid", `midtrans: ${st.payment_type}`);
      if (!after.unchanged) await serverEvent("purchase", o.buyerId, { orderId: o.orderId, total: o.total, subtotal: o.subtotal, lids: o.lids, payment: st.payment_type, sellerId: o.sellerId });
    } else if (["deny", "cancel", "expire"].includes(ts)) {
      const after = await transition(ref, "cancelled", `midtrans: ${ts}`);
      if (!after.unchanged) await serverEvent("checkout_failed", o.buyerId, { orderId: o.orderId, reason: ts, total: o.total, lids: o.lids });
    }
  } catch (e) { logger.warn("transition skipped", n.order_id, e.message); }
  res.status(200).send("ok");
});

// Seller (or admin) books the courier pickup after payment.
exports.bookShipment = onCall(callOpts([BITESHIP_API_KEY]), async (req) => {
  const uid = needUser(req);
  const ref = db.doc(`orders/${str(req.data?.id, 40)}`);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError("not-found", "Order not found");
  const o = snap.data();
  if (o.sellerId !== uid && !isAdmin(req)) throw new HttpsError("permission-denied", "Only the seller can book shipping");
  if (o.status !== "paid") throw new HttpsError("failed-precondition", "Order must be paid first");
  if (o.shipment?.biteshipId) return { already: true, shipment: o.shipment };
  const seller = (await db.doc(`users/${o.sellerId}`).get()).data() || {};
  const p = req.data?.pickup || {};
  const listing = (await db.doc(`listings/${o.lids[0]}`).get()).data() || {};
  const body = {
    shipper_contact_name: "TROVE", shipper_organization: "TROVE",
    origin_contact_name: str(p.name || seller.name || seller.handle || "TROVE seller", 60),
    origin_contact_phone: str(p.phone || seller.phone || "081200000000", 20),
    origin_address: str(p.address || seller.address || "Alamat penjual", 300),
    origin_postal_code: Number(p.postal || listing.ship?.originPostal || DEFAULT_ORIGIN_POSTAL.value()),
    destination_contact_name: o.address.name, destination_contact_phone: o.address.phone,
    destination_address: o.address.line, destination_postal_code: Number(o.address.postal), destination_note: o.address.note || "",
    courier_company: o.courier.company, courier_type: o.courier.type, delivery_type: "now",
    reference_id: o.orderId, order_note: `TROVE ${o.orderId}`,
    items: o.items.map((i) => ({ name: `${i.brand} ${i.title}`.slice(0, 50), value: i.price, quantity: 1, weight: 1000 })),
  };
  const r = await biteship("/v1/orders", body);
  const shipment = {
    biteshipId: r.id, status: r.status || "confirmed", waybill: r.courier?.waybill_id || null,
    trackingId: r.courier?.tracking_id || null, link: r.courier?.link || null, bookedAt: TS.now(),
    history: [{ at: TS.now(), status: r.status || "confirmed" }],
  };
  await transition(ref, "shipped", `seller booked ${o.courier.name}`, { shipment });
  await serverEvent("shipment_booked", uid, { orderId: o.orderId, courier: o.courier.company });
  return { shipment };
});

// Biteship webhook. Add in Biteship dashboard → Integrations → Webhook (events: order.status, order.waybill_id, order.price):
//   https://<your-site>/api/biteship-webhook?token=<BITESHIP_WEBHOOK_TOKEN>
// TODO(verify): full status list; these are the documented/observed ones.
const DELIVERED = ["delivered"];
const FAILED = ["rejected", "courier_not_found", "returned", "cancelled", "disposed"];
exports.biteshipWebhook = onRequest({ region: REGION, secrets: [BITESHIP_WEBHOOK_TOKEN] }, async (req, res) => {
  // Biteship tests the URL with an EMPTY body on install and needs a 2xx back.
  if (!req.body || !Object.keys(req.body).length) return res.status(200).send("ok");
  if (req.query.token !== BITESHIP_WEBHOOK_TOKEN.value()) return res.status(403).send("bad token");
  const e = req.body;
  res.status(200).send("ok"); // answer fast, then process
  try {
    const q = await db.collection("orders").where("shipment.biteshipId", "==", e.order_id).limit(1).get();
    if (q.empty) return logger.info("biteship event for unknown order", e.order_id);
    const ref = q.docs[0].ref, o = q.docs[0].data();
    const upd = { "shipment.history": FV.arrayUnion({ at: TS.now(), status: e.status || e.event, event: e.event }) };
    if (e.status) upd["shipment.status"] = e.status;
    if (e.courier_waybill_id) upd["shipment.waybill"] = e.courier_waybill_id;
    if (e.courier_link) upd["shipment.link"] = e.courier_link;
    if (e.courier_driver_name) upd["shipment.driver"] = { name: e.courier_driver_name, phone: e.courier_driver_phone || null, plate: e.courier_driver_plate_number || null };
    if (e.event === "order.price" && e.price) upd["shipment.finalPrice"] = e.price;
    await ref.update(upd);
    if (e.event === "order.status" && DELIVERED.includes(e.status) && o.status === "shipped") {
      await transition(ref, "delivered", "biteship: delivered", { deliveredAt: FV.serverTimestamp() });
      await serverEvent("delivered", o.buyerId, { orderId: o.orderId });
    }
    if (e.event === "order.status" && FAILED.includes(e.status)) await ref.update({ "shipment.problem": e.status });
  } catch (err) { logger.error("biteship webhook processing", err); }
});

// ================= ORDER ACTIONS =================
exports.orderAction = onCall(callOpts(), async (req) => {
  const uid = needUser(req);
  const ref = db.doc(`orders/${str(req.data?.id, 40)}`);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError("not-found", "Order not found");
  const o = snap.data(), act = req.data?.action, adm = isAdmin(req);
  const buyer = o.buyerId === uid, seller = o.sellerId === uid;
  const rules = {
    confirm: [buyer, "released", "buyer confirmed"],
    request_return: [buyer, "return_requested", `buyer: ${str(req.data?.reason, 200) || "return requested"}`],
    dispute: [buyer || seller, "disputed", `${buyer ? "buyer" : "seller"}: ${str(req.data?.reason, 200)}`],
    approve_return: [seller || adm, "return_shipped", "seller approved return"],
    decline_return: [seller, "disputed", "seller declined return → admin review"],
    return_received: [seller || adm, "refunded", "seller received return"],
    admin_refund: [adm, "refunded", "admin refund"],
    admin_release: [adm, "released", "admin release"],
  };
  const r = rules[act];
  if (!r) throw new HttpsError("invalid-argument", "Unknown action");
  if (!r[0]) throw new HttpsError("permission-denied", "Not allowed");
  const after = await transition(ref, r[1], r[2]);
  // NOTE: refunds are recorded here; send the money back from the Midtrans dashboard (or wire the
  // refund API for card/GoPay) — not every Indonesian payment method supports API refunds.
  if (r[1] === "released") await ref.update({ payout: { status: "due", amount: o.subtotal - Math.round(o.subtotal * 0.05) - (o.sellerPaysShipping ? o.courierCost : 0) } });
  await serverEvent(`order_${act}`, uid, { orderId: o.orderId });
  return { status: after.status };
});

exports.autoRelease = onSchedule({ region: REGION, schedule: "every 6 hours" }, async () => {
  const cutoff = TS.fromMillis(Date.now() - RELEASE_AFTER_DAYS * 864e5);
  const q = await db.collection("orders").where("status", "==", "delivered").where("deliveredAt", "<", cutoff).get();
  for (const d of q.docs) {
    try { await transition(d.ref, "released", `auto-release after ${RELEASE_AFTER_DAYS} days`, { payout: { status: "due" } }); }
    catch (e) { logger.warn("auto-release", d.id, e.message); }
  }
  // free items whose 30-minute payment hold ran out
  const stale = await db.collection("orders").where("status", "==", "pending_payment").where("createdAt", "<", TS.fromMillis(Date.now() - 45 * 6e4)).get();
  for (const d of stale.docs) { try { await transition(d.ref, "cancelled", "payment window expired"); } catch (e) { /* ignore */ } }
});

// ================= ADMIN =================
function needAdmin(req) { if (!isAdmin(req)) throw new HttpsError("permission-denied", "Admins only"); }
exports.adminSetListing = onCall(callOpts(), async (req) => {
  needAdmin(req);
  const status = ["active", "removed"].includes(req.data?.status) ? req.data.status : null;
  const patch = {};
  if (status) patch.status = status;
  if (typeof req.data?.featured === "boolean") patch.featured = req.data.featured;
  await db.doc(`listings/${str(req.data?.id, 40)}`).update(patch);
  return { ok: true };
});
exports.adminIssueInvites = onCall(callOpts(), async (req) => {
  needAdmin(req);
  const n = Math.min(50, Math.max(1, Number(req.data?.count) || 5));
  const label = str(req.data?.label || "trove", 20).toLowerCase();
  const exp = TS.fromMillis(Date.now() + (Number(req.data?.days) || 30) * 864e5);
  const codes = Array.from({ length: n }, () => newCode(label));
  const batch = db.batch();
  codes.forEach((c) => batch.set(db.doc(`invites/${c}`), { byUid: req.auth.uid, byHandle: label, byCity: "", max: Number(req.data?.uses) || 1, usedBy: [], usedHandles: [], createdAt: FV.serverTimestamp(), expiresAt: exp, admin: true }));
  await batch.commit();
  return { codes };
});
exports.adminSetUserStatus = onCall(callOpts(), async (req) => {
  needAdmin(req);
  const status = req.data?.status === "suspended" ? "suspended" : "active";
  const uid = str(req.data?.uid, 128);
  await db.doc(`users/${uid}`).update({ status });
  if (status === "suspended") {
    const ls = await db.collection("listings").where("sellerId", "==", uid).where("status", "==", "active").get();
    const b = db.batch(); ls.docs.forEach((d) => b.update(d.ref, { status: "removed", removedReason: "seller suspended" })); await b.commit();
  }
  return { ok: true };
});

// ================= AI AUTOFILL (optional) =================
// Reads 1–2 listing photos with Claude and suggests designer, title, category, condition and price.
// Needs: firebase functions:secrets:set ANTHROPIC_API_KEY  (get a key at console.anthropic.com)
exports.autofillListing = onCall({ ...callOpts([ANTHROPIC_API_KEY]), timeoutSeconds: 60 }, async (req) => {
  const uid = needUser(req);
  await needMember(uid);
  const imgs = (req.data?.images || []).filter((b) => typeof b === "string" && b.length < 2_500_000).slice(0, 2);
  if (!imgs.length) throw new HttpsError("invalid-argument", "Send a photo");
  const brands = (req.data?.brands || []).slice(0, 200).map((b) => str(b, 60));
  const prompt = `You help sellers list secondhand luxury and archive streetwear on an Indonesian marketplace. Look at the photo(s) of ONE item and reply with JSON only:
{"designer": string (exact name from the list if it matches, else the brand you see, else "Unknown"), "title": string (max 40 chars, model/item name without the designer), "category": one of ${JSON.stringify(CATS)}, "size": string or "" (only if a size tag is readable), "condition": one of ${JSON.stringify(CONDS)}, "colorway": string, "season": string or "", "description": string (2-4 short honest sentences; no hype; never claim authenticity), "priceIDR": integer (realistic resale asking price in Rupiah)}
Designer list: ${JSON.stringify(brands)}. Leave a field blank rather than guess.`;
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": ANTHROPIC_API_KEY.value(), "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: "claude-sonnet-5-5", max_tokens: 600,
      messages: [{ role: "user", content: [...imgs.map((data) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } })), { type: "text", text: prompt }] }],
    }),
  });
  const j = await res.json();
  if (!res.ok) { logger.warn("anthropic", j); throw new HttpsError("unavailable", "AI autofill unavailable"); }
  const text = (j.content || []).map((c) => c.text || "").join("");
  try { return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)); }
  catch { throw new HttpsError("internal", "Couldn't read that photo"); }
});
