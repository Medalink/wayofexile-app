import { errorText, tauriInvoke } from "./shared.js";
import { toast } from "./signal/signal.js";

export function bindWebsiteDeletion(getStatus, pendingSettings, onDeleted) {
  const dialog = document.getElementById("delete-website");
  const launch = document.getElementById("sy-delete-all");
  const cancel = dialog.querySelector("[autofocus]");
  const confirm = document.getElementById("delete-confirm");
  const error = document.getElementById("delete-error");
  let server;
  launch.addEventListener("click", async () => {
    await pendingSettings();
    const status = getStatus();
    if (!status?.registered || dialog.open) return;
    server = status.server;
    document.getElementById("delete-server").textContent = server;
    error.hidden = true;
    confirm.textContent = "Delete everything";
    dialog.showModal();
  });
  cancel.addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", (event) => {
    if (confirm.disabled) event.preventDefault();
  });
  confirm.addEventListener("click", async () => {
    confirm.disabled = cancel.disabled = true;
    error.hidden = true;
    confirm.textContent = "Deleting…";
    try {
      const next = await tauriInvoke("upload_delete_all", { server });
      dialog.close();
      onDeleted(next);
      toast(next.note || "Website data deleted. Uploads are off.", { tone: "success" });
    } catch (err) {
      error.textContent = errorText(err);
      error.hidden = false;
      confirm.textContent = "Retry deletion";
    } finally {
      confirm.disabled = cancel.disabled = false;
      if (dialog.open) confirm.focus();
    }
  });
}
