// Drop this import at the top of every protected page's script.
// requireAuth() resolves once we know who's signed in (and their Firestore
// profile/role), or redirects to the login page if nobody is.
import { auth, onAuthStateChanged, signOut } from "./firebase.js?v=20270101a";
import { getUser } from "./db.js?v=20270101a";
import { t } from "./i18n.js?v=20270101a";
import { injectChangePassword } from "./account.js?v=20270101a";

// role: "any" = admin or cashier, "admin" = admin only, "kitchen" = everyone,
// including kitchen accounts, which are sent back to the Kitchen screen from any other page.
const ROLE_LABEL = { admin: "role_admin", kitchen: "role_kitchen" };
export function requireAuth({ role = "any" } = {}) {
  return new Promise((resolve) => {
    onAuthStateChanged(auth, async (user) => {
      if (!user) {
        window.location.href = "index.html";
        return;
      }
      const profile = await getUser(user.uid);
      if (!profile || profile.active === false) {
        await signOut(auth);
        window.location.href = "index.html";
        return;
      }
      if (profile.role === "kitchen" && role !== "kitchen") {
        window.location.replace("kitchen.html");
        return;
      }
      if (role === "admin" && profile.role !== "admin") {
        window.location.href = "day.html";
        return;
      }
      document.querySelectorAll("[data-user-name]").forEach((el) => { el.textContent = profile.name || user.email; });
      document.querySelectorAll("[data-user-initials]").forEach((el) => {
        el.textContent = (profile.name || user.email || "?").trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
      });
      document.querySelectorAll("[data-user-role]").forEach((el) => {
        el.setAttribute("data-i18n", ROLE_LABEL[profile.role] || "role_cashier");
        el.textContent = t(ROLE_LABEL[profile.role] || "role_cashier");
      });
      if (profile.role !== "admin") {
        document.querySelectorAll("[data-admin-only]").forEach((el) => el.remove());
      }
      if (profile.role === "kitchen") {
        document.querySelectorAll('.sidebar nav a:not([href="kitchen.html"])').forEach((el) => el.remove());
      }
      document.querySelectorAll("[data-signout]").forEach((el) => {
        el.addEventListener("click", async (e) => {
          e.preventDefault();
          await signOut(auth);
          window.location.href = "index.html";
        });
      });
      injectChangePassword();
      resolve({ user, profile });
    });
  });
}
