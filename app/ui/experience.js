import { tauriInvoke } from "./shared.js";

function target(run) {
  return { character: run.characterName, level: run.level };
}

export function experienceField(form, save) {
  const input = form.elements.percent;
  const clear = form.querySelector('[type="button"]');
  let current;
  let saved;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    save({ ...current, percent: input.valueAsNumber });
  });
  clear.addEventListener("click", () => save({ ...current, percent: null }));
  return (run) => {
    form.hidden = !run.characterName || !run.level || run.level >= 100;
    const reading = run.experienceReading;
    if (current?.character !== run.characterName || current?.level !== run.level || saved !== reading?.tsMs) {
      form.reset();
    }
    current = target(run);
    saved = reading?.tsMs;
    clear.hidden = !reading;
    input.placeholder = run.projectedXpInLevel != null && run.xpNeededInLevel
      ? (100 * run.projectedXpInLevel / run.xpNeededInLevel).toFixed(1) : "0–99.9";
  };
}

export function experienceDrag(widget, getRun, render, report) {
  let drag;
  function update(event) {
    if (drag.percent == null && Math.abs(event.clientX - drag.startX) < 4) return;
    const { left, width, handle, band, label, penalty, offset } = drag;
    const value = Math.max(0, Math.min(99.9, Math.round(1000 * (event.clientX - left - offset) / width) / 10));
    drag.percent = value;
    handle.style.left = value + "%";
    label.textContent = value.toFixed(1) + "%";
    band.style.left = Math.max(0, value - penalty) + "%";
    band.style.width = Math.min(value, penalty) + "%";
    band.hidden = value === 0;
  }
  widget.addEventListener("pointerdown", (event) => {
    const handle = event.target.closest(".pw-xprisk-value");
    if (!handle || event.button !== 0 || drag) return;
    event.stopPropagation();
    event.preventDefault();
    const run = getRun();
    const track = handle.parentElement;
    const { left, width } = track.getBoundingClientRect();
    const marker = handle.getBoundingClientRect();
    drag = {
      startX: event.clientX, offset: event.clientX - marker.left - marker.width / 2,
      left, width, handle, target: target(run), id: event.pointerId,
      penalty: run.deathXpPenaltyPct || 10,
      band: track.querySelector(".pw-xprisk-band"),
      label: handle.querySelector("output"),
    };
    widget.setPointerCapture(event.pointerId);
  });
  function finish(save) {
    const { id, target, percent } = drag;
    drag = null;
    widget.releasePointerCapture(id);
    render();
    if (save && percent != null) tauriInvoke("set_experience", { ...target, percent }).catch((err) => report("set_experience", err));
  }
  widget.addEventListener("pointermove", (event) => {
    if (event.pointerId === drag?.id) update(event);
  });
  widget.addEventListener("pointerup", (event) => {
    if (event.pointerId === drag?.id) {
      update(event);
      finish(true);
    }
  });
  widget.addEventListener("lostpointercapture", (event) => {
    if (event.pointerId === drag?.id) finish(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && drag) {
      event.preventDefault();
      finish(false);
    }
  });
  return (editable) => {
    if (drag && !editable) finish(false);
    return Boolean(drag);
  };
}
