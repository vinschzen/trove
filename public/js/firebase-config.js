// Fill this in from Firebase console → Project settings → Your apps → Web app → SDK setup (config).
// These values are public by design; security comes from firestore.rules and the Cloud Functions.
// Leave apiKey empty to run the offline demo.
export const firebaseConfig = {
  apiKey: "",
  authDomain: "YOUR-PROJECT-ID.firebaseapp.com",
  projectId: "YOUR-PROJECT-ID",
  storageBucket: "YOUR-PROJECT-ID.firebasestorage.app",
  messagingSenderId: "",
  appId: "",
};
export const REGION = "asia-southeast2";
// Midtrans dashboard (Sandbox) → Settings → Access Keys → Client Key (SB-Mid-client-...). Public by design.
export const MIDTRANS_CLIENT_KEY = "SB-Mid-client-REPLACE_ME";
export const MIDTRANS_PRODUCTION = false;
