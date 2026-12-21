// One-time setup script. Run this ONCE with a Firebase service account key
// to bootstrap the very first Admin account and seed the starting menu,
// expense categories and payment methods — the same ones in the workbook
// this app replaces.
//
// Usage:
//   1. Firebase Console → Project settings → Service accounts →
//      "Generate new private key". Save the file as
//      scripts/serviceAccountKey.json (already in .gitignore — never commit it).
//   2. node scripts/seed.mjs --email admin@qidrawufakhara.jo --name "Rana Saleh" --password "ChangeMe123!"
//
// Safe to re-run: it only creates the admin user/config if they don't
// already exist, and uses merge writes for config docs.

import admin from "firebase-admin";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const keyPath = join(__dirname, "serviceAccountKey.json");

let serviceAccount;
try {
  serviceAccount = JSON.parse(readFileSync(keyPath, "utf8"));
} catch {
  console.error("\nCouldn't find scripts/serviceAccountKey.json.");
  console.error("Download it from Firebase Console → Project settings → Service accounts → Generate new private key,");
  console.error("save it at scripts/serviceAccountKey.json, and run this again.\n");
  process.exit(1);
}

admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
const auth = admin.auth();
const db = admin.firestore();

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : fallback;
}

async function ensureAdmin() {
  const email = arg("email");
  const name = arg("name", "Admin");
  const password = arg("password");
  if (!email || !password) {
    console.error("Usage: node scripts/seed.mjs --email you@example.com --name \"Your Name\" --password \"TempPass123!\"");
    process.exit(1);
  }

  let user;
  try {
    user = await auth.getUserByEmail(email);
    console.log(`Auth user already exists for ${email} (${user.uid}) — leaving password as-is.`);
  } catch {
    user = await auth.createUser({ email, password, displayName: name });
    console.log(`Created Auth user for ${email} (${user.uid}).`);
  }

  await db.collection("users").doc(user.uid).set({
    name, email, role: "admin", active: true,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });
  console.log("Wrote Admin profile to Firestore.");
}

async function seedConfig() {
  await db.collection("config").doc("general").set({
    nameEn: "Qidra wu Fakhara",
    nameAr: "قدرة و فخارة",
    currencySymbol: "JD",
    timezone: "Asia/Amman",
    dayStartHour: 8
  }, { merge: true });

  const paymentMethods = [
    { id: "cash", nameEn: "Cash", nameAr: "كاش", active: true },
    { id: "cliq", nameEn: "Cliq", nameAr: "كليك", active: true }
  ];
  for (const m of paymentMethods) {
    await db.collection("paymentMethods").doc(m.id).set(m, { merge: true });
  }

  // Matches the Expenses Shares sheet from the original workbook.
  const categories = [
    "Rent", "Salaries", "Meat", "Chicken", "Vegetables", "Gas", "Rice", "Samneh",
    "Olive Oil", "Herbs", "Water", "Disposables", "Frying Oil", "Garlic",
    "Hommus Hab", "Looz", "Cleaning Kit", "Fakhar", "Tamweenat", "Delivery", "Others"
  ];
  const categoryNamesAr = {
    "Rent": "إيجار", "Salaries": "رواتب", "Meat": "لحمة", "Chicken": "دجاج",
    "Vegetables": "خضار", "Gas": "غاز", "Rice": "رز", "Samneh": "سمنة",
    "Olive Oil": "زيت زيتون", "Herbs": "أعشاب", "Water": "ماء", "Disposables": "مستهلكات",
    "Frying Oil": "زيت قلي", "Garlic": "ثوم", "Hommus Hab": "حمص حب", "Looz": "لوز",
    "Cleaning Kit": "مواد تنظيف", "Fakhar": "فخار", "Tamweenat": "مواد تموينية",
    "Delivery": "توصيل", "Others": "أخرى"
  };
  const existingCats = await db.collection("expenseCategories").get();
  if (existingCats.empty) {
    for (const nameEn of categories) {
      await db.collection("expenseCategories").add({
        nameEn, nameAr: categoryNamesAr[nameEn] || nameEn, active: true
      });
    }
    console.log(`Seeded ${categories.length} expense categories.`);
  } else {
    console.log("Expense categories already exist — skipping.");
  }

  // Starting menu — edit freely from Settings → Sale items once the app is live.
  const items = [
    { nameEn: "Fakhara (clay pot)", nameAr: "فخارة", price: 4.000 },
    { nameEn: "Mansaf — full tray", nameAr: "منسف صينية", price: 24.000 },
    { nameEn: "Grilled chicken plate", nameAr: "صحن دجاج مشوي", price: 7.500 },
    { nameEn: "Fresh lemonade", nameAr: "ليموناضة طازجة", price: 1.500 },
    { nameEn: "Hummus plate", nameAr: "صحن حمص", price: 2.500 },
    { nameEn: "Soft drink", nameAr: "مشروب غازي", price: 0.750 }
  ];
  const existingItems = await db.collection("items").get();
  if (existingItems.empty) {
    for (const item of items) {
      await db.collection("items").add({ ...item, active: true });
    }
    console.log(`Seeded ${items.length} starting menu items.`);
  } else {
    console.log("Menu items already exist — skipping.");
  }
}

await ensureAdmin();
await seedConfig();
console.log("\nDone. Sign in at your deployed URL (or locally) with the email/password above.");
process.exit(0);
