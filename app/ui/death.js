import { causeChoices, h, isOlderState, tauriInvoke, tauriListen } from "./shared.js";

const area = document.getElementById("area");
const buttons = document.getElementById("causes");
const dismiss = document.getElementById("dismiss");
dismiss.onmousedown = event => event.preventDefault();
dismiss.onclick = () => tauriInvoke("dismiss_death_card");
let snapshot;
function render(next) {
  if (isOlderState(snapshot, next)) return;
  snapshot = next;
  const entry = next.run.deathLog[0];
  if (!entry || entry.cause) {
    buttons.replaceChildren();
    return;
  }
  const { tsMs, occurrence } = entry;
  const id = tsMs + ":" + occurrence;
  if (buttons.dataset.id === id && buttons.childElementCount) return;
  buttons.dataset.id = id;
  area.textContent = entry.areaName ?? entry.areaId ?? "";
  buttons.replaceChildren(...causeChoices.map(([cause, label]) => h("button", {
    class: "sd-btn sd-btn-sm",
    type: "button",
    tabindex: -1,
    dataset: { cause },
    onmousedown: (event) => event.preventDefault(),
    onclick: async () => {
      try {
        await tauriInvoke("tag_death", { tsMs, occurrence, cause });
      } catch {
        if (buttons.dataset.id === id) area.textContent = "Could not save. Try again.";
      }
    },
  }, label)));
}

await tauriListen("wayofexile:state", render);
render(await tauriInvoke("app_state"));
