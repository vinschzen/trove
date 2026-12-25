// TROVE live layer — turns the demo storefront into the real thing when firebase-config.js is filled in.
// Real: Google/phone login, invite-only registration, catalog from Firestore, seller listings with photo
// upload, Biteship rates + courier booking, Midtrans Snap checkout, live order tracking, analytics events.
// Still demo-only (local): offers, auction bidding, chat, seller-store analytics tab.
import { firebaseConfig, MIDTRANS_CLIENT_KEY, MIDTRANS_PRODUCTION, REGION } from "./firebase-config.js";

const V = "10.14.1", G = `https://www.gstatic.com/firebasejs/${V}`;
if (!firebaseConfig.apiKey) {
  console.info("[TROVE] firebase-config.js is empty — running the offline demo.");
} else {
  boot().catch((e) => { console.error("[TROVE] live boot failed", e); toast("Couldn't connect — showing the demo catalog"); });
}

async function boot() {
  const [{ initializeApp }, A, F, Fn, S] = await Promise.all([
    import(`${G}/firebase-app.js`), import(`${G}/firebase-auth.js`), import(`${G}/firebase-firestore.js`),
    import(`${G}/firebase-functions.js`), import(`${G}/firebase-storage.js`),
  ]);
  const app = initializeApp(firebaseConfig);
  const auth = A.getAuth(app); auth.languageCode = "id";
  const db = F.getFirestore(app);
  const fns = Fn.getFunctions(app, REGION || "asia-southeast2");
  const storage = S.getStorage(app);
  const call = (name, data) => Fn.httpsCallable(fns, name)(data).then((r) => r.data);
  const errMsg = (e) => (e?.message || String(e)).replace(/^Firebase: |\(.*?\)\.?$/g, "").trim();
  document.body.classList.add("live"); user.codes = [];
  const banner = document.querySelector(".demo");
  if (banner) banner.textContent = MIDTRANS_PRODUCTION ? "TROVE" : "Sandbox · test payments only — no real money moves";

  // ================= ANALYTICS =================
  const ctx = (() => {
    const p = new URLSearchParams(location.search), utm = {};
    ["utm_source", "utm_medium", "utm_campaign", "utm_content"].forEach((k) => p.get(k) && (utm[k.slice(4)] = p.get(k).slice(0, 60)));
    let ref = ""; try { ref = document.referrer ? new URL(document.referrer).hostname : ""; } catch {}
    if (ref === location.hostname) ref = "";
    const device = /Mobi|Android|iPhone/i.test(navigator.userAgent) ? "mobile" : innerWidth < 900 ? "tablet" : "desktop";
    return { utm, ref, device };
  })();
  const sid = (() => {
    try {
      const k = "trove_sid", t = "trove_sid_t", last = +sessionStorage.getItem(t) || 0;
      let s = sessionStorage.getItem(k);
      if (!s || Date.now() - last > 30 * 6e4) { s = Math.random().toString(36).slice(2, 10) + Date.now().toString(36); sessionStorage.setItem(k, s); sessionStorage.removeItem("trove_started"); }
      sessionStorage.setItem(t, Date.now()); return s;
    } catch { return Math.random().toString(36).slice(2, 12); }
  })();
  const queue = []; let ready = false;
  function track(type, props = {}, lid) {
    const ev = { type, props: clean(props), lid: lid || null };
    ready ? send(ev) : queue.push(ev);
  }
  function clean(p) { const o = {}; Object.entries(p).slice(0, 20).forEach(([k, v]) => { if (v !== undefined && v !== null) o[k] = typeof v === "string" ? v.slice(0, 200) : v; }); return o; }
  function send(ev) {
    const u = auth.currentUser; if (!u) return queue.push(ev);
    F.addDoc(F.collection(db, "events"), {
      uid: u.uid, anon: u.isAnonymous || !user.in, sid, type: ev.type, lid: ev.lid, path: location.hash || "/" + (state.view || ""),
      props: ev.props, device: ctx.device, utm: ctx.utm, ref: ctx.ref, src: "web", ts: F.serverTimestamp(),
    }).catch((e) => console.warn("[TROVE] event dropped", ev.type, e.code));
  }
  window.troveTrack = track;
  // impressions are batched: one event per page view with the listing ids seen
  let seen = new Set();
  const flushImp = () => { if (seen.size) { track("impressions", { lids: [...seen].slice(0, 60), view: state.view }); seen = new Set(); } };
  setInterval(flushImp, 15000);
  addEventListener("visibilitychange", () => document.visibilityState === "hidden" && flushImp());
  const io2 = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { const m = (e.target.getAttribute("onclick") || "").match(/'([\w-]+)'\)/); if (m) seen.add(m[1]); io2.unobserve(e.target); } }), { threshold: .5 });
  const watchCards = () => document.querySelectorAll(".card,.mini,.tile").forEach((c) => io2.observe(c));
  document.addEventListener("click", (e) => {
    const t = e.target.closest(".tile,.mini,.card"); if (!t) return;
    const m = (t.getAttribute("onclick") || "").match(/'([\w-]+)'\)/);
    track(t.classList.contains("tile") ? "hottest_click" : t.classList.contains("mini") ? "rail_click" : "grid_click", { from: state.view }, m && m[1]);
  }, true);

  // hooks into the storefront
  const _go = go;
  go = function (v, id) {
    if (v !== state.view || id !== state.id) { flushImp(); track(v === "item" ? "listing_view" : "page_view", { view: v, q: v === "browse" ? state.q || undefined : undefined }, v === "item" ? id : undefined); }
    if (v === "browse" && state.q && state.q !== go._lastQ) {
      go._lastQ = state.q;
      setTimeout(() => track("search", { q: state.q.toLowerCase(), results: state.listings.filter((l) => matches(l, state.q, state.f)).length }), 400);
    }
    if (v === "join") track("join_start", {});
    if (v === "sell") track("sell_start", {});
    _go(v, id);
  };
  const _render = render; render = function () { _render(); setTimeout(watchCards, 50); };
  const _addBag = addBag; addBag = function (id) { if (!state.bag.includes(id)) track("add_to_bag", { price: L(id)?.price }, id); _addBag(id); };
  const _tw = toggleWish; toggleWish = function (id, el) { track(state.wish.has(id) ? "wishlist_remove" : "wishlist_add", {}, id); _tw(id, el); };
  const _ss = saveSearch; saveSearch = function () { track("save_search", { q: state.q || "", brand: state.f.brand ? bById(state.f.brand).name : "" }); _ss(); };
  const _mo = makeOffer; makeOffer = function (lid, amt) { track("offer_made", { amount: amt }, lid); _mo(lid, amt); };
  const _bid = bid; bid = function (lid, amt) { track("bid_placed", { amount: amt }, lid); _bid(lid, amt); };

  // ================= AUTH STATE =================
  let profile = null; // users/{uid}
  Object.defineProperty(user, "in", { get() { return !!profile; }, set(v) { if (!v) A.signOut(auth).then(() => toast("Signed out")); }, configurable: true });
  A.onAuthStateChanged(auth, async (u) => {
    if (!u) { profile = null; return A.signInAnonymously(auth).catch((e) => console.warn("anon sign-in", e.code)); }
    profile = null;
    if (!u.isAnonymous) {
      const snap = await F.getDoc(F.doc(db, "users", u.uid)).catch(() => null);
      if (snap?.exists()) {
        profile = snap.data();
        user.handle = profile.handle; user.name = profile.name; user.city = profile.city; user.uid = u.uid;
        loadMyCodes(u.uid); watchOrders(u.uid);
      }
    }
    if (!ready) { ready = true; queue.splice(0).forEach(send); try { if (!sessionStorage.getItem("trove_started")) { sessionStorage.setItem("trove_started", 1); track("session_start", { landing: location.pathname + location.hash }); } } catch { track("session_start", {}); } }
    renderAcct(); render();
    if (login.after && profile) { const f = login.after; login.after = null; setTimeout(f, 300); }
  });
  async function loadMyCodes(uid) {
    const q = await F.getDocs(F.query(F.collection(db, "invites"), F.where("byUid", "==", uid))).catch(() => null);
    if (!q) return;
    user.codes = q.docs.map((d) => d.id);
    q.docs.forEach((d) => { const i = d.data(); INV[d.id] = { by: i.byHandle, max: i.max || 1, used: i.usedHandles || [], exp: i.expiresAt.toMillis() }; });
    if (state.view === "me") render();
  }

  // Google: link the anonymous session so pre-signup browsing joins the same user id.
  async function googleSignIn() {
    const prov = new A.GoogleAuthProvider();
    try { await A.linkWithPopup(auth.currentUser, prov); }
    catch (e) {
      if (e.code === "auth/credential-already-in-use" || e.code === "auth/email-already-in-use") {
        const cred = A.GoogleAuthProvider.credentialFromError(e); await A.signInWithCredential(auth, cred);
      } else if (e.code === "auth/provider-already-linked") { /* already google */ }
      else throw e;
    }
    track("sign_in", { method: "google" });
    return auth.currentUser;
  }
  let verifier, confirmation;
  function recaptcha(id) { try { verifier?.clear(); } catch {} verifier = new A.RecaptchaVerifier(auth, id, { size: "invisible" }); return verifier; }
  const e164 = (p) => "+62" + p.replace(/\D/g, "").replace(/^0|^62/, "");
  async function sendOtp(phone, btnId) {
    const v = recaptcha(btnId);
    try { confirmation = await A.linkWithPhoneNumber(auth.currentUser, e164(phone), v); }
    catch (e) { if (e.code === "auth/provider-already-linked" || e.code === "auth/credential-already-in-use") confirmation = await A.signInWithPhoneNumber(auth, e164(phone), recaptcha(btnId)); else throw e; }
    track("otp_sent", {});
  }
  async function confirmOtp(code) {
    try { await confirmation.confirm(code); }
    catch (e) {
      if (e.code === "auth/credential-already-in-use") { await A.signInWithCredential(auth, A.PhoneAuthProvider.credentialFromError(e)); }
      else throw e;
    }
    track("otp_verified", {});
  }
  async function afterSignIn() {
    const snap = await F.getDoc(F.doc(db, "users", auth.currentUser.uid));
    if (snap.exists()) { profile = snap.data(); user.handle = profile.handle; closeModal(); toast(`Welcome back, @${profile.handle}`); renderAcct(); render(); loadMyCodes(auth.currentUser.uid); watchOrders(auth.currentUser.uid); const f = login.after; login.after = null; if (f) setTimeout(f, 300); return true; }
    closeModal(); toast("No TROVE account yet — you need an invite code"); rg.method = auth.currentUser.providerData.some((p) => p.providerId === "google.com") ? "google" : ""; go("join"); return false;
  }

  login = function (after) {
    login.after = after;
    modal(`<div class="shh"><b style="font:400 30px 'Instrument Serif'">Sign in</b><span onclick="closeModal()">✕</span></div>
    <p class="note" style="margin-bottom:16px">Welcome back to TROVE.</p>
    <div class="col"><button class="btn pri" onclick="liveGoogle()">Continue with Google</button><button class="btn" onclick="livePhoneSheet()">Continue with phone number</button></div>
    <div class="or"><span>New to TROVE?</span></div>
    <p class="note" style="margin-bottom:12px">TROVE is invite-only. You need a code from someone who's already a member.</p>
    <button class="btn wide" onclick="closeModal();setTimeout(()=>go('join'),200)">Join with an invite code →</button>`);
  };
  window.liveGoogle = async () => { try { await googleSignIn(); await afterSignIn(); } catch (e) { if (e.code !== "auth/popup-closed-by-user") toast(errMsg(e)); } };
  window.livePhoneSheet = () => modal(`<div class="shh"><b>Sign in with phone</b><span onclick="closeModal()">✕</span></div>
    <div class="tel"><span>🇮🇩 +62</span><input id="lp" type="tel" inputmode="numeric" placeholder="812 3456 7890"></div>
    <button class="btn pri wide big" id="lpbtn" onclick="liveSendLoginOtp()">Send code</button>`);
  window.liveSendLoginOtp = async () => {
    const p = document.getElementById("lp").value; if (!/^8\d{8,11}$/.test(p.replace(/\D/g, "").replace(/^0/, ""))) return toast("Enter a valid number starting with 8");
    try { await sendOtp(p, "lpbtn"); modal(`<div class="shh"><b>Enter the code</b><span onclick="closeModal()">✕</span></div><p class="note">Sent to +62 ${esc(p)}</p>
      <input class="inp code" id="lo" inputmode="numeric" maxlength="6" placeholder="••••••" style="margin:14px 0"><button class="btn pri wide big" onclick="liveConfirmLogin()">Verify</button>`); setTimeout(() => document.getElementById("lo")?.focus(), 300); }
    catch (e) { toast(errMsg(e)); }
  };
  window.liveConfirmLogin = async () => { try { await confirmOtp(document.getElementById("lo").value.trim()); await afterSignIn(); } catch (e) { toast(errMsg(e)); } };

  // ---------- invite-only registration ----------
  const invCache = {}, nameCache = {};
  checkCode = function (c) {
    if (invCache[c]) return invCache[c];
    invCache[c] = { ok: 0, msg: "Checking code…", pending: 1 };
    call("checkInvite", { code: c }).then((r) => { invCache[c] = r; track(r.ok ? "invite_valid" : "invite_invalid", { reason: r.reason || "" }); if (state.view === "join") render(); })
      .catch((e) => { invCache[c] = { ok: 0, msg: errMsg(e) }; delete invCache[c].pending; render(); });
    return invCache[c];
  };
  const _codeIn = codeIn; codeIn = function (el) { const before = rg.code; _codeIn(el); if (rg.code !== before) Object.keys(invCache).forEach((k) => invCache[k].pending || k === rg.code || delete invCache[k]); };
  hState = function () {
    const h = rg.handle; if (!h) return ""; if (!/^[a-z0-9._]{3,20}$/.test(h)) return "bad";
    if (nameCache[h] === undefined) { nameCache[h] = "checking"; F.getDoc(F.doc(db, "usernames", h)).then((s) => { nameCache[h] = s.exists() ? "taken" : "ok"; if (state.view === "join" && rg.step === 2) { render(); const n = document.getElementById("hi"); n?.focus(); n?.setSelectionRange(99, 99); } }); }
    return nameCache[h] === "checking" ? "" : nameCache[h];
  };
  const googleLinked = () => auth.currentUser && auth.currentUser.providerData.some((p) => p.providerId === "google.com");
  rg2 = function () {
    const hs = hState(), g = googleLinked();
    if (g) rg.method = "google";
    return `<h2>Create your account</h2><p class="note lead">Invited by <b>@${esc(rg.by)}</b>.</p>
    <button class="btn wide gbtn" onclick="liveJoinGoogle()" ${g ? "disabled" : ""}>${g ? `✓ Google connected · ${esc(auth.currentUser.email || "")}` : "Continue with Google"}</button>
    ${g ? "" : `<div class="or"><span>or use your phone</span></div>
    <label class="lab">Phone number <span class="note">for login & order updates</span></label>
    <div class="tel ${rg.err === "phone" ? "err" : ""}"><span>🇮🇩 +62</span><input type="tel" inputmode="numeric" placeholder="812 3456 7890" value="${esc(rg.phone)}" oninput="rg.phone=this.value.replace(/[^0-9 ]/g,'')"></div>`}
    <label class="lab">Username <span class="note">${hs === "ok" ? "✓ available" : hs === "taken" ? "taken" : hs === "bad" ? "3–20 letters, numbers, . or _" : "shown on your store"}</span></label>
    <div class="tel ${hs === "taken" || hs === "bad" || rg.err === "handle" ? "err" : ""} ${hs === "ok" ? "okb" : ""}"><span>@</span><input id="hi" autocapitalize="none" spellcheck="false" value="${esc(rg.handle)}" placeholder="yourname" oninput="rg.handle=this.value.toLowerCase().replace(/\\s/g,'');clearTimeout(window._h);window._h=setTimeout(()=>{render();const n=document.getElementById('hi');n.focus();n.setSelectionRange(99,99)},350)"></div>
    <label class="lab">Display name</label><input class="inp ${rg.err === "name" ? "err" : ""}" value="${esc(rg.name)}" placeholder="Your name" oninput="rg.name=this.value">
    <label class="lab">City</label><select class="inp" onchange="rg.city=this.value">${["Jakarta", "Surabaya", "Bandung", "Bali", "Yogyakarta", "Medan", "Semarang", "Makassar", "Other"].map((c) => `<option ${rg.city === c ? "selected" : ""}>${c}</option>`).join("")}</select>
    <label class="chk"><input type="checkbox" ${rg.tos ? "checked" : ""} onchange="rg.tos=this.checked"><span>I agree to the <u>Terms</u>, <u>Privacy Policy</u> and the community rule: <b>no fakes, ever</b>. Selling a counterfeit gets you and your inviter flagged.</span></label>
    ${rg.err && rg.err.length > 8 ? `<p class="emsg">${esc(rg.err)}</p>` : ""}
    <button class="btn pri wide big" id="rgsend" onclick="rg2next()">${g ? "Create account" : "Send verification code"}</button>`;
  };
  window.liveJoinGoogle = async () => { try { await googleSignIn(); const s = await F.getDoc(F.doc(db, "users", auth.currentUser.uid)); if (s.exists()) { await afterSignIn(); return; } rg.name = rg.name || auth.currentUser.displayName || ""; render(); } catch (e) { if (e.code !== "auth/popup-closed-by-user") toast(errMsg(e)); } };
  rg2next = async function () {
    const digits = rg.phone.replace(/\D/g, "").replace(/^0/, ""), g = googleLinked();
    if (!g && !/^8\d{8,11}$/.test(digits)) { rg.err = "phone"; render(); return toast("Enter a valid Indonesian mobile number (starts with 8)"); }
    if (hState() !== "ok") { rg.err = "handle"; render(); return toast("Pick an available username"); }
    if (!rg.name.trim()) { rg.err = "name"; render(); return toast("Add a display name"); }
    if (!rg.tos) return toast("Please accept the terms to continue");
    track("join_account_submitted", { method: g ? "google" : "phone" });
    if (g) return finishJoin();
    const b = document.getElementById("rgsend"); b.disabled = true; b.textContent = "Sending…";
    try { await sendOtp(rg.phone, "rgsend"); rg.otp = ""; rg.t = Date.now(); rgGo(3); setTimeout(() => document.querySelector(".otp input")?.focus(), 300); startOtpTimer(); }
    catch (e) { rg.err = errMsg(e); render(); }
  };
  verifyOtp = async function () {
    try { await confirmOtp(rg.otp); document.querySelector(".otp")?.classList.add("good"); const s = await F.getDoc(F.doc(db, "users", auth.currentUser.uid)); if (s.exists()) { toast("This number already has an account — signed you in"); return afterSignIn(); } setTimeout(finishJoin, 400); }
    catch (e) { rg.err = e.code === "auth/invalid-verification-code" ? "That code isn't right. Try again." : errMsg(e); rg.otp = ""; render(); setTimeout(() => document.querySelector(".otp input")?.focus(), 50); }
  };
  finishJoin = async function () {
    try {
      const r = await call("redeemInvite", { code: rg.code, handle: rg.handle, name: rg.name.trim(), city: rg.city });
      NEWCODES = r.codes; r.codes.forEach((c) => (INV[c] = { by: r.handle, max: 1, used: [], exp: Date.now() + 30 * 864e5 }));
      const s = await F.getDoc(F.doc(db, "users", auth.currentUser.uid)); profile = s.data(); user.handle = profile.handle; user.codes = r.codes;
      watchOrders(auth.currentUser.uid); rgGo(4); renderAcct();
    } catch (e) { rg.err = errMsg(e); rgGo(2); }
  };
  const _joinV = VIEWS.join; VIEWS.join = function () {
    return _joinV().replace(/<p class="note" style="margin-top:22px">Demo codes:[\s\S]*?<\/p>/, "").replace(/<p class="note" style="text-align:center;margin-top:24px">Demo code:[\s\S]*?<\/p>/, "")
      .replace("You're already signed in", profile ? "You're already a member" : "Finish joining");
  };
  // storefront admin view → the real admin lives at /admin
  const _ra = renderAcct; renderAcct = function () { _ra(); const a = document.getElementById("acct"); if (a) a.innerHTML = a.innerHTML.replace(/<a onclick="nav\('admin'\)">Admin <span>⌘<\/span><\/a>/, "").replace("admin (demo)", "member"); };
  const _me = VIEWS.me; VIEWS.me = function () { return _me().replace(/<a onclick="go\('admin'\)">[\s\S]*?<\/a>/, ""); };

  // ================= CATALOG =================
  async function loadCatalog() {
    const q = await F.getDocs(F.query(F.collection(db, "listings"), F.where("status", "in", ["active", "reserved", "sold"]), F.limit(1000)));
    if (q.empty) return;
    const map = (d) => {
      const x = d.data(); let b = BRANDS.find((z) => norm(z.name) === norm(x.brand));
      if (!b) { b = { id: "b" + BRANDS.length, name: x.brand, aliases: [String(x.brand).toLowerCase()] }; BRANDS.push(b); }
      const old = state.listings.find((l) => l.id === d.id);
      const l = { id: d.id, brandId: b.id, title: x.title, size: x.size, cond: x.cond, price: x.price, season: x.season || "", color: x.color || "",
        photoUrl: x.photo, seller: x.sellerId === auth.currentUser?.uid ? ME : x.sellerHandle, sellerId: x.sellerId, cat: x.cat, desc: x.desc || "",
        meas: x.meas || {}, status: x.status, type: "fixed", createdAt: x.createdAt?.toMillis?.() || old?.createdAt || Date.now(),
        ship: x.ship ? { who: x.ship.who, courier: "JNE / J&T / SiCepat / AnterAja", days: "1–3 days", from: "Indonesia" } : undefined, live: true };
      l.keywords = buildKeywords(l); return l;
    };
    state.listings = q.docs.map(map).sort((a, b) => b.createdAt - a.createdAt);
    render();
  }
  loadCatalog().catch((e) => console.warn("[TROVE] catalog", e));

  // ================= SELLING =================
  publishSF = async function () {
    if (!profile) return login(() => go("sell"));
    const e = {}; if (!sf.photos.length) e.photos = 1; if (!sf.title.trim()) e.title = 1; if (!sf.cat) e.cat = 1; if (!sf.brandId) e.brand = 1; if (!sf.size) e.size = 1; if (!sf.cond) e.cond = 1;
    if (!(+sf.price >= 50000)) e.price = 1;
    sf.err = e; if (Object.keys(e).length) { render(); toast(e.photos ? "Add at least one photo" : e.price ? "Set a price of Rp 50.000 or more" : "Fill in the highlighted fields"); return; }
    const btn = document.querySelector(".sbar .btn.pri"); if (btn) { btn.disabled = true; btn.textContent = "Uploading photos…"; }
    try {
      const uid = auth.currentUser.uid;
      const urls = await Promise.all(sf.photos.map(async (p, i) => {
        const blob = await shrink(p.file, 1600); const r = S.ref(storage, `listings/${uid}/${Date.now()}-${i}.jpg`);
        await S.uploadBytes(r, blob, { contentType: "image/jpeg" }); return S.getDownloadURL(r);
      }));
      if (btn) btn.textContent = "Publishing…";
      const r = await call("createListing", { brand: sf.brandName || bById(sf.brandId).name, title: sf.title.trim(), size: sf.size, cond: sf.cond, cat: sf.cat,
        color: sf.color || "", season: sf.ai?.season || "", desc: sf.desc, price: +sf.price, photos: urls, meas: Object.fromEntries(Object.entries(sf.meas).filter(([, v]) => v)),
        ship: { who: sf.ship }, type: "fixed" });
      resetSF(); aiState = "idle"; await loadCatalog(); toast("Listed!"); go("item", r.id);
    } catch (err) { toast(errMsg(err)); if (btn) { btn.disabled = false; btn.textContent = "List item"; } }
  };
  // auctions need server-side bidding before they can go live
  const _sellV = VIEWS.sell; VIEWS.sell = function () {
    sf.type = "fixed";
    return _sellV().replace(/<div class="stype[^"]*" onclick="if\(sf\.type!=='auction'\)[\s\S]*?Could sell for more than you expect!<\/div><\/div><\/div>/, `<div class="stype" style="opacity:.5;cursor:default"><div class="rh"><i class="rad"></i><div><b>Auction</b><div class="note">Coming soon</div></div></div></div>`);
  };
  // AI autofill outside claude.ai → Cloud Function (only if ANTHROPIC_API_KEY is set)
  const _runAI = runAI; runAI = async function () {
    if (window.claude?.use) return _runAI();
    aiState = "run"; aiMsg = "Reading your photo…"; render();
    try {
      const imgs = await Promise.all(sf.photos.slice(0, 2).map(async (p) => { const b = await shrink(p.file, 1024); return await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(",")[1]); fr.readAsDataURL(b); }); }));
      const r = await call("autofillListing", { images: imgs, brands: BRANDS.map((b) => b.name) });
      let b = BRANDS.find((x) => norm(x.name) === norm(r.designer || "")); if (!b && r.designer && r.designer !== "Unknown") { b = { id: "b" + BRANDS.length, name: r.designer, aliases: [r.designer.toLowerCase()] }; BRANDS.push(b); }
      const ai = {}; if (b) { sf.brandId = b.id; sf.brandName = b.name; ai.brand = 1; }
      if (r.title) { sf.title = String(r.title).slice(0, 40); ai.title = 1; }
      if (CATS.some((c) => c[0] === r.category)) { sf.cat = r.category; ai.cat = 1; }
      if (r.size) { sf.size = r.size; ai.size = 1; } if (CONDS.some((c) => c[0] === r.condition)) { sf.cond = r.condition; ai.cond = 1; }
      if (r.description && !sf.desc) { sf.desc = r.description; ai.desc = 1; }
      if (r.priceIDR > 0) { sf.price = String(Math.round(r.priceIDR / 50000) * 50000); ai.price = 1; }
      sf.color = r.colorway || ""; ai.season = r.season || ""; sf.ai = ai; aiState = "done"; track("ai_autofill", { ok: true }); render();
    } catch (e) { aiState = "off"; aiMsg = "AI autofill isn't set up yet — fill in the fields below."; track("ai_autofill", { ok: false }); render(); }
  };

  // ================= CHECKOUT (Biteship + Midtrans Snap) =================
  const addr = (() => { try { return JSON.parse(localStorage.getItem("trove_addr") || "{}"); } catch { return {}; } })();
  let co = null;
  checkout = function (lids, existing) {
    if (existing?.snapToken) return payToken(existing.snapToken);
    if (!profile) return login(() => checkout(lids));
    co = { lids, rates: null, pick: null };
    track("checkout_opened", { n: lids.length, value: lids.reduce((s, id) => s + (L(id)?.price || 0), 0) }, lids[0]);
    coAddress();
  };
  function coSummary() {
    const items = co.lids.map(L), sub = items.reduce((s, l) => s + l.price, 0), fee = Math.round(sub * .05);
    const ship = co.pick ? (co.sellerPays ? 0 : co.pick.price) : null;
    return `<div style="padding:12px 0;border-bottom:1px solid var(--line);font-size:13px">${items.map((l) => `<div class="row" style="justify-content:space-between;flex-wrap:nowrap"><span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(bById(l.brandId).name)} ${esc(l.title)}</span><span class="mono">${idr(l.price)}</span></div>`).join("")}
      <div class="row" style="justify-content:space-between"><span class="note">Shipping</span><span class="mono">${ship === null ? "–" : ship === 0 ? "Free" : idr(ship)}</span></div>
      <div class="row" style="justify-content:space-between"><span class="note">Buyer protection (5%)</span><span class="mono">${idr(fee)}</span></div>
      <div class="serif" style="font-size:30px;margin-top:4px">${idr(sub + fee + (ship || 0))}</div></div>`;
  }
  function coAddress() {
    modal(`<div class="shh"><b>Shipping address</b><span onclick="closeModal()">✕</span></div>${coSummary()}
    <label class="lab">Recipient</label><input class="inp" id="ca_n" value="${esc(addr.name || profile.name || "")}" placeholder="Full name">
    <label class="lab">Phone</label><input class="inp" id="ca_p" type="tel" value="${esc(addr.phone || "")}" placeholder="0812 3456 7890">
    <label class="lab">Address</label><textarea class="inp" id="ca_l" rows="2" placeholder="Street, number, RT/RW, kelurahan, kecamatan">${esc(addr.line || "")}</textarea>
    <div class="row" style="flex-wrap:nowrap;gap:8px"><div style="flex:1"><label class="lab">City</label><input class="inp" id="ca_c" value="${esc(addr.city || profile.city || "")}"></div><div style="width:130px"><label class="lab">Postal code</label><input class="inp" id="ca_z" inputmode="numeric" maxlength="5" value="${esc(addr.postal || "")}"></div></div>
    <button class="btn pri wide big" onclick="liveRates()">See shipping options</button>`);
  }
  window.liveRates = async () => {
    const g = (id) => document.getElementById(id).value.trim();
    Object.assign(addr, { name: g("ca_n"), phone: g("ca_p").replace(/\s/g, ""), line: g("ca_l"), city: g("ca_c"), postal: g("ca_z") });
    if (!addr.name || !/^(\+62|62|0)8\d{7,11}$/.test(addr.phone) || addr.line.length < 8 || !/^\d{5}$/.test(addr.postal)) return toast("Complete name, phone, address and a 5-digit postal code");
    try { localStorage.setItem("trove_addr", JSON.stringify(addr)); } catch {}
    const box = document.querySelector(".box"); box.insertAdjacentHTML("beforeend", `<div style="text-align:center;padding:14px"><div class="spin"></div>Getting courier rates…</div>`);
    try {
      const r = await call("shippingRates", { lids: co.lids, postal: addr.postal });
      co.rates = r.rates.sort((a, b) => a.price - b.price); co.sellerPays = r.sellerPays; co.pick = co.rates[0] || null;
      track("shipping_quoted", { options: co.rates.length, cheapest: co.pick?.price, postal3: addr.postal.slice(0, 3) }, co.lids[0]);
      coCourier();
    } catch (e) { toast(errMsg(e)); coAddress(); }
  };
  function coCourier() {
    if (!co.rates.length) return modal(`<div class="shh"><b>No couriers</b><span onclick="closeModal()">✕</span></div><p class="note">No courier serves that route right now. Check the postal code.</p><button class="btn wide" onclick="liveBackAddr()">Back</button>`);
    modal(`<div class="shh"><b>Choose a courier</b><span onclick="closeModal()">✕</span></div>${co.sellerPays ? `<p class="note">The seller pays shipping on this order.</p>` : ""}
    <div class="olist">${co.rates.map((r, i) => `<div class="opt ${co.pick === r ? "sel" : ""}" onclick="livePick(${i})"><span>${esc(r.name)}<small>${esc(r.etd)}</small></span><span class="mono">${co.sellerPays ? "Free" : idr(r.price)} ${co.pick === r ? "✓" : ""}</span></div>`).join("")}</div>
    ${coSummary()}<p class="note" style="margin:8px 0">Ships to ${esc(addr.name)}, ${esc(addr.line)}, ${esc(addr.city)} ${esc(addr.postal)} · <u style="cursor:pointer" onclick="liveBackAddr()">change</u></p>
    <button class="btn pri wide big" id="paybtn" onclick="livePay()">Pay with Midtrans</button>`);
  }
  window.liveBackAddr = () => coAddress();
  window.livePick = (i) => { co.pick = co.rates[i]; coCourier(); };
  window.livePay = async () => {
    const b = document.getElementById("paybtn"); b.disabled = true; b.textContent = "Creating order…";
    try {
      const r = await call("createOrder", { lids: co.lids, address: addr, courier: { company: co.pick.company, type: co.pick.type } });
      state.bag = state.bag.filter((id) => !co.lids.includes(id)); renderAcct(); closeModal(); payToken(r.token);
    } catch (e) { toast(errMsg(e)); b.disabled = false; b.textContent = "Pay with Midtrans"; }
  };
  let snapLoading;
  function loadSnap() {
    if (window.snap) return Promise.resolve();
    return snapLoading ||= new Promise((res, rej) => { const s = document.createElement("script"); s.src = MIDTRANS_PRODUCTION ? "https://app.midtrans.com/snap/snap.js" : "https://app.sandbox.midtrans.com/snap/snap.js"; s.dataset.clientKey = MIDTRANS_CLIENT_KEY; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
  }
  async function payToken(token) {
    await loadSnap();
    window.snap.pay(token, {
      onSuccess: () => { toast("Paid — funds held until you confirm"); go("orders"); },
      onPending: () => { toast("Waiting for your payment"); go("orders"); },
      onError: () => { toast("Payment failed — try again from Orders"); go("orders"); },
      onClose: () => { track("payment_closed", {}); go("orders"); },
    });
  }

  // ================= ORDERS (live) =================
  const mine = { buy: [], sell: [] }; let unsub = [];
  function watchOrders(uid) {
    unsub.forEach((u) => u()); unsub = [];
    ["buy", "sell"].forEach((k) => unsub.push(F.onSnapshot(F.query(F.collection(db, "orders"), F.where(k === "buy" ? "buyerId" : "sellerId", "==", uid), F.orderBy("createdAt", "desc"), F.limit(50)),
      (s) => { mine[k] = s.docs.map((d) => ({ _id: d.id, ...d.data() })); if (state.view === "orders" && !document.querySelector(".modal")) render(); renderAcct(); },
      (e) => console.warn("orders", e.code))));
  }
  const LBL = { pending_payment: "awaiting payment", paid: "paid · waiting for pickup", shipped: "on the way", delivered: "delivered", released: "complete", return_requested: "return requested", return_shipped: "return in transit", disputed: "under review", refunded: "refunded", cancelled: "cancelled" };
  const STEPS = ["pending_payment", "paid", "shipped", "delivered", "released"];
  function orderCard(o, role) {
    const i = Math.max(0, STEPS.indexOf(o.status)), btn = (a, t, cls = "") => `<button class="btn sm ${cls}" onclick="liveAct('${o._id}','${a}')">${t}</button>`;
    const sh = o.shipment;
    return `<div class="panel"><div class="row" style="justify-content:space-between"><b>${o.items.length > 1 ? `Bundle · ${o.items.length} items` : esc(o.items[0].brand + " " + o.items[0].title)}</b><span class="st ${o.status}">${LBL[o.status] || o.status}</span></div>
    <div class="note mono" style="margin-top:2px">${o.orderId} · ${role === "buy" ? "from @" + esc(o.sellerHandle || "seller") : "to @" + esc(o.buyerHandle || "buyer")}</div>
    ${o.items.length > 1 ? `<div class="note">${o.items.map((x) => esc(x.title)).join(" · ")}</div>` : ""}
    <div class="steps">${STEPS.map((s, j) => `<div class="${j <= i && !["cancelled", "refunded"].includes(o.status) ? "on" : ""}"></div>`).join("")}</div>
    <div class="note">Total ${idr(o.total)} · ${esc(o.courier?.name || "")}${sh?.waybill ? ` · resi <b class="mono">${esc(sh.waybill)}</b>` : ""}${sh?.status ? ` · courier: ${esc(sh.status.replace(/_/g, " "))}` : ""}</div>
    ${sh?.link ? `<a class="note" href="${esc(sh.link)}" target="_blank" rel="noopener">Track parcel →</a>` : ""}
    <div class="row" style="margin-top:10px">
      ${role === "buy" && o.status === "pending_payment" && o.snapToken ? `<button class="btn sm pri" onclick="livePayAgain('${o._id}')">Pay ${idr(o.total)}</button>` : ""}
      ${role === "sell" && o.status === "paid" ? `<button class="btn sm pri" onclick="liveBook('${o._id}')">Book ${esc(o.courier?.name || "courier")} pickup</button>` : ""}
      ${role === "buy" && o.status === "delivered" ? btn("confirm", "Confirm — item is good", "pri") + btn("request_return", "Request return") : ""}
      ${role === "buy" && ["paid", "shipped", "delivered"].includes(o.status) ? btn("dispute", "Report a problem") : ""}
      ${role === "sell" && o.status === "return_requested" ? btn("approve_return", "Approve return") + btn("decline_return", "Decline") : ""}
      ${role === "sell" && o.status === "return_shipped" ? btn("return_received", "Return received → refund") : ""}
    </div></div>`;
  }
  VIEWS.orders = function () {
    return `<h2>Orders</h2>${!profile ? `<p class="note">Sign in to see your orders.</p>` : ""}
    ${mine.buy.length ? `<h3 class="sec">Buying</h3>${mine.buy.map((o) => orderCard(o, "buy")).join("")}` : profile ? `<p class="note">No purchases yet.</p>` : ""}
    ${mine.sell.length ? `<h3 class="sec">Selling</h3>${mine.sell.map((o) => orderCard(o, "sell")).join("")}` : ""}`;
  };
  window.livePayAgain = (id) => { const o = mine.buy.find((x) => x._id === id); if (o?.snapToken) payToken(o.snapToken); };
  window.liveAct = async (id, action) => {
    let reason = "";
    if (["request_return", "dispute", "decline_return"].includes(action)) { reason = window.prompt(action === "decline_return" ? "Why are you declining? (sent to admin)" : "What's wrong with the item?") || ""; if (!reason.trim()) return; }
    try { await call("orderAction", { id, action, reason }); toast("Updated"); track("order_action", { action }); } catch (e) { toast(errMsg(e)); }
  };
  window.liveBook = (id) => {
    const p = (() => { try { return JSON.parse(localStorage.getItem("trove_pickup") || "{}"); } catch { return {}; } })();
    modal(`<div class="shh"><b>Pickup address</b><span onclick="closeModal()">✕</span></div><p class="note">The courier picks the parcel up here.</p>
    <label class="lab">Name</label><input class="inp" id="pk_n" value="${esc(p.name || profile.name || "")}">
    <label class="lab">Phone</label><input class="inp" id="pk_p" value="${esc(p.phone || "")}">
    <label class="lab">Address</label><textarea class="inp" id="pk_a" rows="2">${esc(p.address || "")}</textarea>
    <label class="lab">Postal code</label><input class="inp" id="pk_z" maxlength="5" inputmode="numeric" value="${esc(p.postal || "")}">
    <button class="btn pri wide big" id="bkbtn" onclick="liveBookGo('${id}')">Book pickup</button>`);
  };
  window.liveBookGo = async (id) => {
    const g = (k) => document.getElementById(k).value.trim(), pickup = { name: g("pk_n"), phone: g("pk_p"), address: g("pk_a"), postal: g("pk_z") };
    if (!pickup.name || !pickup.phone || pickup.address.length < 8 || !/^\d{5}$/.test(pickup.postal)) return toast("Complete the pickup address");
    try { localStorage.setItem("trove_pickup", JSON.stringify(pickup)); } catch {}
    const b = document.getElementById("bkbtn"); b.disabled = true; b.textContent = "Booking…";
    try { const r = await call("bookShipment", { id, pickup }); closeModal(); toast(r.shipment?.waybill ? `Booked — resi ${r.shipment.waybill}` : "Pickup booked"); }
    catch (e) { toast(errMsg(e)); b.disabled = false; b.textContent = "Book pickup"; }
  };
  if (location.hash === "#orders") setTimeout(() => go("orders"), 800);
}
