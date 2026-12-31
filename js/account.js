// "Change password" for the signed-in user: a link above Sign out on every page, and its pop-up.
import { auth, updatePassword, reauthenticateWithCredential, EmailAuthProvider } from "./firebase.js?v=20261231l";
import { t } from "./i18n.js?v=20261231l";
import { showToast } from "./ui.js?v=20261231l";

function buildModal() {
  const m = document.createElement("div");
  m.className = "modal-overlay";
  m.id = "changepw-modal";
  m.style.display = "none";
  m.innerHTML = `
    <div class="modal">
      <h3>${t("account_change_password")}</h3>
      <div class="field"><label class="field-label">${t("account_current_password")}</label><input type="password" id="cpw-current" autocomplete="current-password"></div>
      <div class="field"><label class="field-label">${t("account_new_password")}</label><input type="password" id="cpw-new" autocomplete="new-password"></div>
      <div class="field"><label class="field-label">${t("account_confirm_password")}</label><input type="password" id="cpw-confirm" autocomplete="new-password"></div>
      <div class="modal-actions">
        <button class="btn btn-outline" type="button" id="cpw-cancel">${t("common_cancel")}</button>
        <button class="btn btn-primary" type="button" id="cpw-save">${t("common_save")}</button>
      </div>
    </div>`;
  document.body.appendChild(m);
  const close = () => { m.style.display = "none"; };
  m.querySelector("#cpw-cancel").addEventListener("click", close);
  m.addEventListener("click", (e) => { if (e.target === m) close(); });
  m.querySelector("#cpw-save").addEventListener("click", async () => {
    const cur = m.querySelector("#cpw-current").value, nw = m.querySelector("#cpw-new").value, cf = m.querySelector("#cpw-confirm").value;
    if (nw.length < 6) { showToast(t("users_err_password_short"), "danger"); return; }
    if (nw !== cf) { showToast(t("account_password_mismatch"), "danger"); return; }
    const btn = m.querySelector("#cpw-save"); btn.disabled = true;
    try {
      const user = auth.currentUser;
      await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, cur));
      await updatePassword(user, nw);
      close();
      showToast(t("account_password_changed"));
    } catch (err) {
      showToast(t(err && /credential|password/.test(err.code || "") ? "account_wrong_password" : "common_error"), "danger");
    } finally { btn.disabled = false; }
  });
  return m;
}

export function injectChangePassword() {
  document.querySelectorAll("[data-signout]").forEach((so) => {
    const parent = so.parentElement;
    if (!parent || parent.querySelector("[data-changepw]")) return;
    const a = document.createElement("a");
    a.href = "#";
    a.setAttribute("data-changepw", "");
    a.setAttribute("style", (so.getAttribute("style") || "") + "; display:block; margin-bottom:6px;");
    a.textContent = t("account_change_password");
    a.addEventListener("click", (e) => {
      e.preventDefault();
      const m = document.getElementById("changepw-modal") || buildModal();
      m.querySelectorAll("input").forEach((i) => { i.value = ""; });
      m.style.display = "flex";
      m.querySelector("#cpw-current").focus();
    });
    parent.insertBefore(a, so);
  });
}
