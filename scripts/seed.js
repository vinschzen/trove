/**
 * Seeds Firestore with the TROVE catalog, demo sellers and founding invite codes.
 *   cd scripts && npm install
 *   GOOGLE_APPLICATION_CREDENTIALS=./service-account.json node seed.js
 * (download the service account key from Firebase console → Project settings → Service accounts)
 * Safe to re-run: it overwrites the demo docs and creates 5 fresh founding codes each time.
 */
const admin = require("firebase-admin");
const crypto = require("crypto");
const cat = require("./catalog.json");
admin.initializeApp({ credential: admin.credential.applicationDefault() });
const db = admin.firestore(), FV = admin.firestore.FieldValue, TS = admin.firestore.Timestamp;
const W = { outer: 1500, top: 600, bottom: 800, shoe: 1800, bag: 1200, acc: 300, jewel: 200 };
const SELLERS = { "vintage.jkt": ["Jakarta", "12190"], "archive_sby": ["Surabaya", "60241"], "grailboy": ["Jakarta", "12730"],
  "tokyo.reseller": ["Bali", "80361"], "bandung.archive": ["Bandung", "40115"], "you": ["Jakarta", "10310"] };
const handleOf = (h) => (h === "you" ? "trove.studio" : h);
(async () => {
  let batch = db.batch(), n = 0;
  const flush = async () => { if (n) { await batch.commit(); batch = db.batch(); n = 0; } };
  const put = async (ref, data) => { batch.set(ref, data, { merge: true }); if (++n >= 400) await flush(); };
  for (const [h, [city, postal]] of Object.entries(SELLERS)) {
    const handle = handleOf(h), uid = `demo_${handle.replace(/\W/g, "_")}`;
    await put(db.doc(`users/${uid}`), { handle, name: handle, city, postal, status: "active", demo: true, invitedByHandle: "founding", createdAt: FV.serverTimestamp() });
    await put(db.doc(`profiles/${uid}`), { handle, name: handle, city, rating: 4.8, sold: 0, joinedAt: FV.serverTimestamp() });
    await put(db.doc(`usernames/${handle}`), { uid });
  }
  for (const l of cat.listings) {
    const handle = handleOf(l.seller), uid = `demo_${handle.replace(/\W/g, "_")}`;
    await put(db.doc(`listings/${l.id}`), {
      sellerId: uid, sellerHandle: handle, brand: l.brand, title: l.title, size: l.size, cond: l.cond, cat: l.cat,
      color: l.color || "", season: l.season || "", desc: "", price: l.price, type: "fixed", photo: l.photo, photos: [l.photo],
      meas: {}, weightGrams: W[l.cat] || 1000, ship: { who: "buyer", originPostal: SELLERS[l.seller][1] },
      status: "active", demo: true, createdAt: FV.serverTimestamp(),
    });
  }
  const codes = [];
  for (let i = 0; i < 5; i++) {
    const c = `TRV-FNDR-${crypto.randomBytes(3).toString("hex").slice(0, 4).toUpperCase()}`;
    codes.push(c);
    await put(db.doc(`invites/${c}`), { byUid: "founding", byHandle: "trove", byCity: "Jakarta", max: 1, usedBy: [], usedHandles: [], admin: true, createdAt: FV.serverTimestamp(), expiresAt: TS.fromMillis(Date.now() + 60 * 864e5) });
  }
  await flush();
  console.log(`Seeded ${cat.listings.length} listings and ${Object.keys(SELLERS).length} demo sellers.`);
  console.log("Founding invite codes (single use, 60 days):\n  " + codes.join("\n  "));
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
