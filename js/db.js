// Realtime Database data layer. Everything the UI needs lives behind these
// functions so pages don't touch Database calls directly.
//
// Tree shape:
//   config/general                 { nameEn, nameAr, currencySymbol, timezone, dayStartHour }
//   items/{itemId}                 { nameEn, nameAr, price, active }
//   expenseCategories/{catId}      { nameEn, nameAr, active }
//   paymentMethods/{methodId}      { nameEn, nameAr, active, affectsDrawer }
//   users/{uid}                    { name, email, role: 'admin'|'cashier', active, createdAt }
//   days/{YYYY-MM-DD}              { status, openedAt, openedBy, openingFloat,
//                                    closedAt, closedBy, countedCash, expectedCash, variance,
//                                    totals: { salesCash, salesCliq, salesOtherMethods, salesTotal,
//                                              expensesTillCash, expensesOutside, expensesTotal,
//                                              byCategory: {catId: amount}, byItem: {itemId: {name, amount}},
//                                              byPaymentMethod: {pmId: {name, amount}} } }
//   daySales/{YYYY-MM-DD}/{saleId}      { itemId, itemName, qty, amount, paymentMethodId, paymentMethodName, paid, notes, createdBy, createdAt }
//   dayExpenses/{YYYY-MM-DD}/{expId}    { categoryId, categoryName, description, amount, paymentMethodId, paymentMethodName, paid, invoiced, createdBy, createdAt }
//
// Sales/expenses are kept OUT of days/{id} (a separate top-level tree) so that
// pulling a range of days for reports never has to download every line item —
// only the small per-day totals object.

import {
  db, ref, get, set, update, remove, push,
  query, orderByChild, orderByKey, startAt, endAt,
  serverTimestamp, runTransaction
} from "./firebase.js";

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

// ---------- helpers ----------

// Realtime Database keys can't contain . # $ [ ] /  — sanitize anything
// used as a map key that didn't come from push() (e.g. a name fallback).
function safeKey(s) {
  return String(s).replace(/[.#$\[\]/]/g, "_");
}

function snapToArray(snap) {
  const rows = [];
  snap.forEach((child) => {
    rows.push({ id: child.key, ...child.val() });
  });
  return rows;
}

// ---------- config: general ----------

export async function getGeneralConfig() {
  const snap = await get(ref(db, "config/general"));
  return snap.exists() ? snap.val() : {
    nameEn: "Qidra wu Fakhara", nameAr: "قدرة و فخارة",
    currencySymbol: "JD", timezone: "Asia/Amman", dayStartHour: 8
  };
}

export async function saveGeneralConfig(data) {
  await update(ref(db, "config/general"), data);
}

// ---------- config: items / categories / payment methods ----------

function collectionHelpers(name) {
  return {
    async list(includeInactive = true) {
      const snap = await get(ref(db, name));
      const rows = snapToArray(snap);
      return includeInactive ? rows : rows.filter((r) => r.active !== false);
    },
    async add(data) {
      const newRef = push(ref(db, name));
      await set(newRef, { active: true, ...data, createdAt: serverTimestamp() });
      return newRef.key;
    },
    async update(id, data) {
      await update(ref(db, `${name}/${id}`), data);
    },
    async remove(id) {
      await remove(ref(db, `${name}/${id}`));
    }
  };
}

export const Items = collectionHelpers("items");
export const Categories = collectionHelpers("expenseCategories");
export const PaymentMethods = collectionHelpers("paymentMethods");

// ---------- users ----------

export async function listUsers() {
  const snap = await get(ref(db, "users"));
  return snapToArray(snap);
}

export async function getUser(uid) {
  const snap = await get(ref(db, `users/${uid}`));
  return snap.exists() ? { id: uid, ...snap.val() } : null;
}

export async function createUserDoc(uid, data) {
  await set(ref(db, `users/${uid}`), { active: true, createdAt: serverTimestamp(), ...data });
}

export async function updateUserDoc(uid, data) {
  await update(ref(db, `users/${uid}`), data);
}

// ---------- days ----------

const emptyTotals = () => ({
  salesCash: 0, salesCliq: 0, salesOtherMethods: 0, salesTotal: 0,
  expensesTillCash: 0, expensesOutside: 0, expensesTotal: 0,
  byCategory: {}, byItem: {}, byPaymentMethod: {}
});

export async function getDay(dayId) {
  const snap = await get(ref(db, `days/${dayId}`));
  return snap.exists() ? { id: dayId, ...snap.val() } : null;
}

export async function openDay(dayId, { openingFloat, uid }) {
  await set(ref(db, `days/${dayId}`), {
    status: "open",
    openedAt: serverTimestamp(),
    openedBy: uid,
    openingFloat: Number(openingFloat) || 0,
    totals: emptyTotals()
  });
}

export async function closeDay(dayId, { countedCash, uid }) {
  const snap = await get(ref(db, `days/${dayId}`));
  const data = snap.val() || {};
  const totals = data.totals || emptyTotals();
  const expected = (data.openingFloat || 0) + (totals.salesCash || 0) - (totals.expensesTillCash || 0);
  const counted = Number(countedCash) || 0;
  await update(ref(db, `days/${dayId}`), {
    status: "closed",
    closedAt: serverTimestamp(),
    closedBy: uid,
    countedCash: counted,
    expectedCash: expected,
    variance: counted - expected
  });
}

export async function reopenDay(dayId) {
  await update(ref(db, `days/${dayId}`), { status: "open" });
}

export async function listSales(dayId) {
  const snap = await get(query(ref(db, `daySales/${dayId}`), orderByChild("createdAt")));
  return snapToArray(snap).reverse(); // newest first
}

export async function listExpenses(dayId) {
  const snap = await get(query(ref(db, `dayExpenses/${dayId}`), orderByChild("createdAt")));
  return snapToArray(snap).reverse(); // newest first
}

export async function addSale(dayId, sale) {
  const statusSnap = await get(ref(db, `days/${dayId}/status`));
  if (statusSnap.val() !== "open") throw new Error("day-not-open");

  const amount = Number(sale.amount) || 0;
  const saleRef = push(ref(db, `daySales/${dayId}`));
  await set(saleRef, { ...sale, amount, createdAt: serverTimestamp() });

  await runTransaction(ref(db, `days/${dayId}/totals`), (totals) => {
    totals = totals || emptyTotals();
    if (!totals.byPaymentMethod) totals.byPaymentMethod = {};
    if (!totals.byItem) totals.byItem = {};

    if (sale.paymentMethodId === "cash") totals.salesCash = (totals.salesCash || 0) + amount;
    else if (sale.paymentMethodId === "cliq") totals.salesCliq = (totals.salesCliq || 0) + amount;
    else totals.salesOtherMethods = (totals.salesOtherMethods || 0) + amount;
    totals.salesTotal = (totals.salesTotal || 0) + amount;

    const pmKey = safeKey(sale.paymentMethodId || sale.paymentMethodName || "other");
    const pmExisting = totals.byPaymentMethod[pmKey] || { name: sale.paymentMethodName || "", amount: 0 };
    pmExisting.amount += amount;
    pmExisting.name = sale.paymentMethodName || pmExisting.name;
    totals.byPaymentMethod[pmKey] = pmExisting;

    const itemKey = safeKey(sale.itemId || sale.itemName || "item");
    const existing = totals.byItem[itemKey] || { name: sale.itemName || "", amount: 0 };
    existing.amount += amount;
    existing.name = sale.itemName || existing.name;
    totals.byItem[itemKey] = existing;

    return totals;
  });

  return saleRef.key;
}

export async function addExpense(dayId, expense) {
  const statusSnap = await get(ref(db, `days/${dayId}/status`));
  if (statusSnap.val() !== "open") throw new Error("day-not-open");

  const amount = Number(expense.amount) || 0;
  const expRef = push(ref(db, `dayExpenses/${dayId}`));
  await set(expRef, { ...expense, amount, createdAt: serverTimestamp() });

  await runTransaction(ref(db, `days/${dayId}/totals`), (totals) => {
    totals = totals || emptyTotals();
    if (!totals.byCategory) totals.byCategory = {};

    if (expense.paymentMethodId === "cash") totals.expensesTillCash = (totals.expensesTillCash || 0) + amount;
    else totals.expensesOutside = (totals.expensesOutside || 0) + amount;
    totals.expensesTotal = (totals.expensesTotal || 0) + amount;

    const catKey = safeKey(expense.categoryId || expense.categoryName || "other");
    totals.byCategory[catKey] = (totals.byCategory[catKey] || 0) + amount;

    return totals;
  });

  return expRef.key;
}

// ---------- reporting ----------

export async function getDaysInRange(startId, endId) {
  const snap = await get(query(ref(db, "days"), orderByKey(), startAt(startId), endAt(endId)));
  const rows = [];
  snap.forEach((child) => {
    rows.push({ id: child.key, ...child.val() });
  });
  return rows;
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
