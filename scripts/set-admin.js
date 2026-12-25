/**
 * Creates (or updates) an admin login for /admin.
 *   GOOGLE_APPLICATION_CREDENTIALS=./service-account.json node set-admin.js you@example.com 'a-long-password'
 * Leave out the password to just grant admin to an existing account. Sign out and in again after.
 */
const admin = require("firebase-admin");
admin.initializeApp({ credential: admin.credential.applicationDefault() });
(async () => {
  const [email, password] = process.argv.slice(2);
  if (!email) throw new Error("usage: node set-admin.js email [password]");
  let u;
  try { u = await admin.auth().getUserByEmail(email); if (password) await admin.auth().updateUser(u.uid, { password }); }
  catch (e) { if (e.code !== "auth/user-not-found" || !password) throw e; u = await admin.auth().createUser({ email, password, emailVerified: true }); }
  await admin.auth().setCustomUserClaims(u.uid, { admin: true });
  console.log(`✓ ${email} is an admin (uid ${u.uid}). Open /admin and sign in.`);
  process.exit(0);
})().catch((e) => { console.error(e.message); process.exit(1); });
