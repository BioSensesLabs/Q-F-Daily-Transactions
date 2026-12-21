// Firestore data layer. Everything the UI needs lives behind these
// functions so pages don't touch Firestore calls directly.
//
// Collections:
//   config/general                 { nameEn, nameAr, currencySymbol, timezone, dayStartHour }
//   items/{itemId}                 { nameEn, nameAr, price, active }
//   expenseCategories/{catId}      { nameEn, nameAr, active }
//   paymentMethods/{methodId}      { nameEn, nameAr, active, affectsDrawer }
//   users/{uid}                    { name, email, role: 'admin'|'cashier', active, createdAt }
//   days/{YYYY-MM-DD}              { status, openedAt, openedBy, openingFloat,
//                                    closedAt, closedBy, countedCash, expectedCash, variance,
//                                    totals: { salesCash, salesCliq, salesOtherMethods, salesTotal,
//                                              expensesTillCash, expensesOutside, expensesTotal,
//                                              byCategory: {catId: amount}, byItem: {itemId: {name, amount}} } }
//     days/{day}/sales/{saleId}    { itemId, itemName, qty, amount, paymentMethodId, paymentMethodName, paid, notes, createdBy, createdAt }
//     days/{day}/expenses/{expId}  { categoryId, categoryName, description, amount, paymentMethodId, paymentMethodName, paid, invoiced, createdBy, createdAt }

import {
  db, doc, getDoc, setDoc, updateDoc, deleteDoc, addDoc, collection, query,
  where, orderBy, getDocs, serverTimestamp, runTransaction
} from "./firebase.js";
import { documentId } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

// ---------- dates ----------

export function todayId(date = new Date()) {
  // Restaurant operates in Asia/Amman; format using that timezone so the
  // "business day" lines up with the till, not the viewer's own clock.
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Amman", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(date);
  const map = {};
  parts.forEach((p) => { map[p.type] = p.value; });
  return `${map.year}-${map.month}-${map.day}`;
}

export function idToDate(id) {
  const [y, m, d] = id.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

export function startOfWeekId(id) {
  const date = idToDate(id);
  const day = date.getUTCDay(); // 0 = Sunday
  date.setUTCDate(date.getUTCDate() - day);
  return todayId(date);
}

export function startOfMonthId(id) {
  const [y, m] = id.split("-");
  return `${y}-${m}-01`;
}

export function startOfYearId(id) {
  const [y] = id.split("-");
  return `${y}-01-01`;
}

export function shiftDays(id, n) {
  const date = idToDate(id);
  date.setUTCDate(date.getUTCDate() + n);
  return todayId(date);
}

export function daySpan(startId, endId) {
  return Math.round((idToDate(endId) - idToDate(startId)) / 86400000) + 1;
}

// ---------- config: general ----------

export async function getGeneralConfig() {
  const snap = await getDoc(doc(db, "config", "general"));
  return snap.exists() ? snap.data() : {
    nameEn: "Qidra wu Fakhara", nameAr: "قدرة و فخارة",
    currencySymbol: "JD", timezone: "Asia/Amman", dayStartHour: 8
  };
}

export async function saveGeneralConfig(data) {
  await setDoc(doc(db, "config", "general"), data, { merge: true });
}

// ---------- config: items / categories / payment methods ----------

function collectionHelpers(name) {
  return {
    async list(includeInactive = true) {
      const snap = await getDocs(collection(db, name));
      const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      return includeInactive ? rows : rows.filter((r) => r.active !== false);
    },
    async add(data) {
      const ref = await addDoc(collection(db, name), { active: true, ...data, createdAt: serverTimestamp() });
      return ref.id;
    },
    async update(id, data) {
      await updateDoc(doc(db, name, id), data);
    },
    async remove(id) {
      await deleteDoc(doc(db, name, id));
    }
  };
}

export const Items = collectionHelpers("items");
export const Categories = collectionHelpers("expenseCategories");
export const PaymentMethods = collectionHelpers("paymentMethods");

// ---------- users ----------

export async function listUsers() {
  const snap = await getDocs(collection(db, "users"));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function getUser(uid) {
  const snap = await getDoc(doc(db, "users", uid));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

export async function createUserDoc(uid, data) {
  await setDoc(doc(db, "users", uid), { active: true, createdAt: serverTimestamp(), ...data });
}

export async function updateUserDoc(uid, data) {
  await updateDoc(doc(db, "users", uid), data);
}

// ---------- days ----------

const emptyTotals = () => ({
  salesCash: 0, salesCliq: 0, salesOtherMethods: 0, salesTotal: 0,
  expensesTillCash: 0, expensesOutside: 0, expensesTotal: 0,
  byCategory: {}, byItem: {}, byPaymentMethod: {}
});

export async function getDay(dayId) {
  const snap = await getDoc(doc(db, "days", dayId));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

export async function openDay(dayId, { openingFloat, uid }) {
  await setDoc(doc(db, "days", dayId), {
    status: "open",
    openedAt: serverTimestamp(),
    openedBy: uid,
    openingFloat: Number(openingFloat) || 0,
    totals: emptyTotals()
  });
}

export async function closeDay(dayId, { countedCash, uid }) {
  const dayRef = doc(db, "days", dayId);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(dayRef);
    const data = snap.data();
    const totals = data.totals || emptyTotals();
    const expected = (data.openingFloat || 0) + totals.salesCash - totals.expensesTillCash;
    tx.update(dayRef, {
      status: "closed",
      closedAt: serverTimestamp(),
      closedBy: uid,
      countedCash: Number(countedCash) || 0,
      expectedCash: expected,
      variance: (Number(countedCash) || 0) - expected
    });
  });
}

export async function reopenDay(dayId) {
  await updateDoc(doc(db, "days", dayId), { status: "open" });
}

export async function listSales(dayId) {
  const snap = await getDocs(query(collection(db, "days", dayId, "sales"), orderBy("createdAt", "desc")));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function listExpenses(dayId) {
  const snap = await getDocs(query(collection(db, "days", dayId, "expenses"), orderBy("createdAt", "desc")));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function addSale(dayId, sale) {
  const dayRef = doc(db, "days", dayId);
  const saleRef = doc(collection(db, "days", dayId, "sales"));
  await runTransaction(db, async (tx) => {
    const daySnap = await tx.get(dayRef);
    if (!daySnap.exists()) throw new Error("day-not-open");
    const data = daySnap.data();
    const totals = data.totals || emptyTotals();
    const amount = Number(sale.amount) || 0;

    if (sale.paymentMethodId === "cash") totals.salesCash += amount;
    else if (sale.paymentMethodId === "cliq") totals.salesCliq += amount;
    else totals.salesOtherMethods += amount;
    totals.salesTotal += amount;

    if (!totals.byPaymentMethod) totals.byPaymentMethod = {};
    const pmKey = sale.paymentMethodId || sale.paymentMethodName;
    const pmExisting = totals.byPaymentMethod[pmKey] || { name: sale.paymentMethodName, amount: 0 };
    pmExisting.amount += amount;
    pmExisting.name = sale.paymentMethodName;
    totals.byPaymentMethod[pmKey] = pmExisting;

    const key = sale.itemId || sale.itemName;
    const existing = totals.byItem[key] || { name: sale.itemName, amount: 0 };
    existing.amount += amount;
    existing.name = sale.itemName;
    totals.byItem[key] = existing;

    tx.set(saleRef, { ...sale, amount, createdAt: serverTimestamp() });
    tx.update(dayRef, { totals });
  });
  return saleRef.id;
}

export async function addExpense(dayId, expense) {
  const dayRef = doc(db, "days", dayId);
  const expRef = doc(collection(db, "days", dayId, "expenses"));
  await runTransaction(db, async (tx) => {
    const daySnap = await tx.get(dayRef);
    if (!daySnap.exists()) throw new Error("day-not-open");
    const data = daySnap.data();
    const totals = data.totals || emptyTotals();
    const amount = Number(expense.amount) || 0;

    if (expense.paymentMethodId === "cash") totals.expensesTillCash += amount;
    else totals.expensesOutside += amount;
    totals.expensesTotal += amount;

    const key = expense.categoryId || expense.categoryName;
    totals.byCategory[key] = (totals.byCategory[key] || 0) + amount;

    tx.set(expRef, { ...expense, amount, createdAt: serverTimestamp() });
    tx.update(dayRef, { totals });
  });
  return expRef.id;
}

// ---------- reporting ----------

export async function getDaysInRange(startId, endId) {
  const q = query(
    collection(db, "days"),
    where(documentId(), ">=", startId),
    where(documentId(), "<=", endId)
  );
  const snap = await getDocs(q);
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export function aggregateDays(days) {
  const agg = {
    salesTotal: 0, expensesTotal: 0, salesCash: 0, salesCliq: 0,
    byCategory: {}, byItem: {}, byPaymentMethod: {}, byDay: []
  };
  days.forEach((d) => {
    const t = d.totals || emptyTotals();
    agg.salesTotal += t.salesTotal || 0;
    agg.expensesTotal += t.expensesTotal || 0;
    agg.salesCash += t.salesCash || 0;
    agg.salesCliq += t.salesCliq || 0;
    Object.entries(t.byCategory || {}).forEach(([k, v]) => {
      agg.byCategory[k] = (agg.byCategory[k] || 0) + v;
    });
    Object.entries(t.byItem || {}).forEach(([k, v]) => {
      const existing = agg.byItem[k] || { name: v.name, amount: 0 };
      existing.amount += v.amount;
      existing.name = v.name;
      agg.byItem[k] = existing;
    });
    Object.entries(t.byPaymentMethod || {}).forEach(([k, v]) => {
      const existing = agg.byPaymentMethod[k] || { name: v.name, amount: 0 };
      existing.amount += v.amount;
      existing.name = v.name;
      agg.byPaymentMethod[k] = existing;
    });
    agg.byDay.push({ id: d.id, sales: t.salesTotal || 0, expenses: t.expensesTotal || 0 });
  });
  return agg;
}
