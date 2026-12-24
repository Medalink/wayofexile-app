import { compact, errorText, h, tauriInvoke, tauriListen } from "./shared.js";
import { showRoute } from "./advisor-route.js";

const kinds = {
  all: "All",
  passives: "Passives",
  swaps: "Swaps",
  refunds: "Refunds",
  runes: "Runes",
  anoints: "Anoints",
  supports: "Supports",
};
const firstPage = ["passives", "refunds", "swaps", "runes"];
const goals = ["balanced", "damage", "survival"];
const button = (text, onclick, props = {}) =>
  h("button", { type: "button", class: "sd-btn sd-btn-sm", onclick, ...props }, text);
const muted = (text) => h("span", { class: "ad-muted" }, text);
const capitalize = (text) => text[0].toUpperCase() + text.slice(1);
const count = (n, unit) => n + " " + unit + (n === 1 ? "" : "s");
const signed = (n) =>
  Math.abs(n) < 0.005
    ? "—"
    : (n > 0 ? "+" : "−") + Number(Math.abs(n).toFixed(Math.abs(n) < 0.1 ? 2 : 1)) + "%";
const value = (n, label) =>
  h("span", { class: "ad-value", dataset: { gain: Math.sign(n) }, title: label }, signed(n));
function phrase(text) {
  const raw = text.replace(/^Assumes /, "").replace(/\?$/, "");
  const match = raw.match(/^(.*?) = (yes|no)$/i);
  if (!match) return raw.replace(" = ", " is ");
  const label = match[1]
    .replace(/\?$/, "")
    .replace(/Low Mana/g, "low mana")
    .replace(/Low Life/g, "low life");
  const no = match[2] === "no";
  for (const [prefix, subject, verb] of [
    ["Are you ", "you", "are"],
    ["Is the enemy ", "the enemy", "is"],
    ["Have you ", "you", "have"],
    ["Has the enemy ", "the enemy", "has"],
    ["Are enemies ", "enemies", "are"],
  ]) {
    if (!label.startsWith(prefix)) continue;
    return subject + " " + verb + (no ? " not " : " ") + label.slice(prefix.length);
  }
  if (label.startsWith("Do you ")) return "you " + (no ? "do not " : "") + label.slice(7);
  if (label.startsWith("Does the enemy "))
    return "the enemy " + (no ? "does not " : "does ") + label.slice(15);
  return "“" + label + "” is " + (no ? "off" : "on");
}

function assumption(opt) {
  if (opt.kind === "bool" || opt.kind === "number") return "Only if " + phrase(opt.text);
  return opt.text.replace(/^Assumes /, "Requires ");
}
const more = (row) =>
  row.detail
    .match(/ · more when (.*?)(?= · |$)/)?.[1]
    .split(", ")
    .map(phrase)
    .join(", ");
const name = (row) => row.title.replace(/^Weapon set \d · /, "");
const setLabel = (row) => (row.weaponSet ? "Weapon set " + row.weaponSet : "");
const choose = () => document.getElementById("char-btn").click();

function openField(view, id) {
  window.addEventListener(
    "hashchange",
    () => {
      const field = document.getElementById(id);
      if (document.body.dataset.view !== view) return;
      if (view === "gear" && document.getElementById("gr-link-form").hidden) {
        document.getElementById("gr-change-btn").click();
      }
      field.scrollIntoView({ block: "center", behavior: "instant" });
      field.focus({ preventScroll: true });
    },
    { once: true },
  );
  location.hash = "#" + view;
}
const snapshot = () => openField("gear", "gr-url");

function givesUp(row, compact) {
  const lines = row.givesUp?.join(" · ");
  return lines
    ? "Gives up: " + (compact && lines.length > 95 ? lines.slice(0, 92).trimEnd() + "…" : lines)
    : "";
}

function losses(row, compact = false, shared = false) {
  const parts = [];
  if (row.dpsPct < 0) parts.push("Damage " + signed(row.dpsPct));
  if (row.ehpPct < 0) parts.push("Effective life " + signed(row.ehpPct));
  for (const [kind, pct] of Object.entries(row.maxHit)) {
    if (pct < 0 && !row.immunityLost.includes(kind)) parts.push(capitalize(kind) + " hit " + signed(pct));
  }
  for (const [id, delta] of Object.entries(row.statLosses)) {
    const label = { Str: "Strength", Dex: "Dexterity", Int: "Intelligence" }[id];
    parts.push((label || id.replace("Resist", " resistance")) + " −" + Math.abs(delta) + (label ? "" : "%"));
  }
  for (const type of row.immunityLost) parts.push("Lose " + type + " immunity");
  if (!shared && row.givesUp?.length) parts.push(givesUp(row, compact));
  return parts.length ? h("span", { class: "ad-loss" }, parts.join(" · ")) : null;
}

function dismissalKey(row) {
  const item = row.itemKey || (row.kind === "supports" ? row.slot + "/" + row.replaces : "");
  return item ? row.id + "@" + item : row.id;
}

function diversify(rows) {
  const top = [],
    rest = [],
    counts = {};
  for (const row of rows) {
    const n = counts[row.kind] || 0;
    if (n < 3 && top.length < 10) {
      counts[row.kind] = n + 1;
      top.push(row);
    } else rest.push(row);
  }
  return top.concat(rest);
}

function age(ms) {
  const min = Math.floor((Date.now() - ms) / 60000);
  if (!Number.isFinite(min) || !ms) return "age unknown";
  return min < 1
    ? "just now"
    : min < 60
      ? min + "m ago"
      : min < 1440
        ? Math.floor(min / 60) + "h ago"
        : Math.floor(min / 1440) + "d ago";
}

function action(row) {
  switch (row.kind) {
    case "passives":
      return "Take " + name(row);
    case "refunds":
      return "Refund " + name(row);
    case "swaps":
      return "Take " + name(row).replace(" for ", " instead of ");
    case "runes":
      return "Socket " + row.title;
    case "anoints":
      return "Anoint " + row.title;
    case "supports":
      return row.id.startsWith("support-remove:") ? "Remove " + row.replaces : "Use " + row.title;
  }
}

function locationLabel(row) {
  return row.kind === "runes"
    ? row.detail
        .split(" · ")
        .slice(0, row.detail.startsWith("Weapon set") ? 2 : 1)
        .join(" · ")
    : row.slot;
}

function detail(row, shared = false) {
  const parts = shared ? [] : [setLabel(row), locationLabel(row)];
  if (row.kind === "passives") {
    const gain = row.detail.split(" · ")[0].replace(/\s*\(\d+ pts?\)$/, "");
    if (gain && !/^(Notable|Keystone|Socket)$/.test(gain)) parts.push(gain);
  }
  if (!shared && row.replaces && !row.id.startsWith("support-remove:"))
    parts.push("Replaces " + row.replaces);
  if (row.kind === "swaps") parts.push("Swap " + count(row.points, "point"));
  if (row.needsPoints) parts.push("Needs " + row.needsPoints + " more");
  if (row.kind === "supports") {
    parts.push("Counts one target");
    if (row.lineage) parts.push("Lineage gem · drop only");
  }
  if (more(row)) parts.push("More when " + more(row).replace(/^You /, "you ").replace(/^The /, "the "));
  if (row.assumes.length) parts.push(assumption(row.assumes[0]));
  if (row.kind === "passives" && row.alternatives?.length) parts.push("Or " + payment(row.alternatives[0]));
  return parts.filter(Boolean).join(" · ");
}

function payment(row) {
  if (!row.weaponSet) return count(row.points, "normal point");
  return (
    count(row.addNodes.length, "weapon set passive point") +
    " in set " +
    row.weaponSet +
    (row.points ? " + " + count(row.points, "normal point") : "")
  );
}

function cost(row) {
  if (row.kind === "refunds") return "Get " + count(row.points, "point");
  if (row.kind === "passives") {
    if (row.weaponSet)
      return [
        count(row.addNodes.length, "set " + row.weaponSet + " point"),
        row.points ? muted("+ " + count(row.points, "normal point")) : null,
      ];
    return count(row.points, "point");
  }
  if (row.kind === "swaps") return "No extra";
  if (row.kind === "supports")
    return row.id.startsWith("support-remove:") ? "Free" : row.lineage ? "Drop only" : "1 uncut gem";
  if (row.priceEx == null) return "Unpriced";
  return [
    Number(row.priceEx.toPrecision(3)) + " ex",
    muted(
      [age(Date.parse(row.priceHour)), row.priceThin ? "Low volume" : null, row.priceStale ? "Old" : null]
        .filter(Boolean)
        .join(" · "),
    ),
  ];
}

function socket(id) {
  const [kind, group, index] = id.split(":");
  if (kind === "anoint") return "amulet";
  if (kind === "rune") return [kind, group, index].join(":");
  if (kind === "support" || kind === "support-remove") return ["support", group, index].join(":");
}

function overlaps(row, other) {
  if (socket(row.id)) return socket(row.id) === socket(other.id);
  return (
    row.addNodes.some((id) => other.addNodes.includes(id) || other.removeNodes.includes(id)) ||
    row.removeNodes.some((id) => other.addNodes.includes(id) || other.removeNodes.includes(id))
  );
}

function removeAnswer(prefs, save, id) {
  const conditions = { ...prefs.conditions };
  delete conditions[id];
  save({ conditions });
}

function answerText(id, value) {
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return id === "enemyDistance" ? value / 10 + " m" : String(value);
}

function question(option, conditions, change, apply) {
  if (!option.id || !["bool", "number"].includes(option.kind)) return h("p", null, assumption(option));
  const set = (v) => change(option.id, v);
  const label = option.label.replace(/\?$/, "");
  const props = {
    class: "ad-question",
    role: "group",
    "aria-label": label,
    dataset: { question: option.id },
  };
  const current = conditions[option.id];
  const clear = button("Remove", () => set(undefined), {
    hidden: current == null,
    "aria-label": "Remove answer for " + label,
    class: "sd-btn sd-btn-sm ad-clear",
  });
  if (option.kind === "bool")
    return h(
      "div",
      props,
      h("span", null, label + "?"),
      [true, false].map((v) =>
        button(v ? "Yes" : "No", () => set(v), {
          "aria-pressed": String(current === v),
          "aria-label": (v ? "Yes, " : "No, ") + label,
        }),
      ),
      clear,
    );
  const factor = option.id === "enemyDistance" ? 10 : 1;
  const field = h("input", {
    class: "sd-input",
    type: "number",
    step: "any",
    oninput: (e) => {
      if (e.target.validity.valid) set(e.target.valueAsNumber * factor);
    },
    required: true,
    value: Number(current ?? option.value) / factor,
    "aria-label": label,
  });
  return h(
    "form",
    {
      ...props,
      onsubmit: (e) => {
        e.preventDefault();
        set(field.valueAsNumber * factor);
        apply();
      },
    },
    h("span", null, label + (factor > 1 ? " (m)" : "")),
    field,
    clear,
  );
}

function summary(page, snap, save, retryPrices) {
  const base = page.baseline,
    meta = page.meta,
    prefs = page.preferences;
  const link = snap.linkedCharacter;
  const stale = Date.now() - link.fetchedTsMs > 86400000;
  const stats = meta?.points;
  const sets = meta?.weaponSetsWithItems ?? [];
  const free = (set) => stats["weaponSet" + set + "Free"];
  const live = meta?.passiveDelta.applied.length || 0;
  const warnings = [...(meta?.baselineProblems ?? [])];
  if (meta?.passiveDelta.ignored.length)
    warnings.push(count(meta.passiveDelta.ignored.length, "live change") + " skipped. Load a new snapshot.");
  if (meta?.unknownAttributeNodes.length)
    warnings.push("New attribute choices are unknown. Load a new snapshot.");
  if (meta?.rejectedConditions.length || meta?.rejectedFocusSkills.length)
    warnings.push("Some saved choices no longer apply. Check your skills and answers.");
  const tag = (label, text) => h("div", null, muted(label), h("strong", null, text));
  const skillInput = (s) =>
    h(
      "label",
      null,
      h("input", { type: "checkbox", value: s.index, checked: meta.focusSkills.includes(s.index) }),
      s.label,
    );
  const form = h(
    "form",
    {
      class: "ad-skills",
      onsubmit: (e) => {
        e.preventDefault();
        save({ focusSkills: Array.from(form.querySelectorAll("input:checked"), (i) => Number(i.value)) });
      },
    },
    page.skills.filter((s) => s.enabled).map(skillInput),
    h(
      "div",
      { class: "sd-actions" },
      h("button", { class: "sd-btn sd-btn-sm sd-btn-primary" }, "Apply"),
      button("Auto", () => save({ focusSkills: [] })),
    ),
  );
  const answers = Object.entries(prefs.conditions);
  return [
    page.saveError
      ? h("div", { role: "alert", class: "ad-notice" }, "Could not save your choices. " + page.saveError)
      : null,
    h(
      "div",
      { class: "ad-heading" },
      h(
        "div",
        null,
        h(
          "h2",
          null,
          snap.activeCharacter,
          muted(
            "Level " +
              (meta?.characterLevel || snap.run.level || link.level) +
              " " +
              (link.ascendancy || link.className),
          ),
        ),
        h(
          "div",
          { class: "ad-fresh", dataset: { stale } },
          "Snapshot " + age(link.fetchedTsMs),
          live ? " · " + count(live, "live change") + " applied" : null,
          stale ? button("Update snapshot", snapshot) : null,
          warnings.length
            ? h(
                "details",
                { class: "ad-warning" },
                h("summary", null, count(warnings.length, "build warning")),
                h(
                  "div",
                  null,
                  warnings.map((w) => h("p", null, w)),
                ),
              )
            : null,
        ),
      ),
      stats ? tag(stats.estimated ? "Estimated points free" : "Points free", stats.available) : null,
      sets.some((set) => free(set) > 0)
        ? tag("Weapon set passive points", sets.map((set) => "Set " + set + " · " + free(set)).join(" / "))
        : null,
      base ? tag("Damage / sec", base.dpsUnavailable ? "Unknown" : compact(base.dps)) : null,
      base ? tag("Effective life · Set " + base.survivalWeaponSet, compact(base.ehp)) : null,
    ),

    h(
      "div",
      { class: "ad-controls" },
      meta
        ? h(
            "details",
            { class: "ad-pick" },
            h("summary", null, "Skills", h("strong", null, meta.focusNames.join(", ") || "Choose skills")),
            form,
          )
        : null,
      h(
        "div",
        { class: "sd-btn-group", role: "group", "aria-label": "Objective" },
        goals.map((g) =>
          button(capitalize(g), () => save({ objective: g }), {
            "aria-pressed": String(g === prefs.objective),
            dataset: { goal: g },
          }),
        ),
      ),
      answers.length
        ? h(
            "details",
            { class: "ad-pick" },
            h("summary", null, count(answers.length, "answer")),
            h(
              "div",
              { class: "ad-skills" },
              answers.map(([id, v]) =>
                h(
                  "div",
                  null,
                  meta?.conditions.find((c) => c.id === id)?.label || id,
                  " ",
                  answerText(id, v),
                  " ",
                  button("Remove", () => removeAnswer(prefs, save, id), { dataset: { remove: id } }),
                ),
              ),
              button("Clear answers", () => save({ conditions: {} })),
            ),
          )
        : null,
      h(
        "span",
        { class: "ad-price" },
        page.priceStatus === "loading"
          ? "Checking prices…"
          : page.priceStatus === "offline"
            ? page.priceHour
              ? "Offline · prices " + age(Date.parse(page.priceHour))
              : "Offline · check prices in trade"
            : page.priceStatus === "ready"
              ? "Prices " + age(Date.parse(page.priceHour))
              : "No prices · check trade",
        page.priceStatus === "offline"
          ? button("Retry prices", retryPrices, { id: "ad-retry-prices" })
          : null,
      ),
    ),
  ];
}

function installView(installPob, update, retry) {
  const message = h("p", { role: "status" }, update || "The calculator runs on this computer.");
  const install = button(
    update ? "Update Path of Building 2" : "Install Path of Building 2",
    async () => {
      if (install.ariaDisabled === "true") return;
      install.ariaDisabled = "true";
      install.textContent = "Installing…";
      message.textContent = "Downloading and installing the calculator…";
      const failure = await installPob();
      if (!failure) retry();
      if (failure) {
        message.textContent = "Installation failed. " + failure;
        install.ariaDisabled = "false";
        install.textContent = "Try again";
      }
    },
    { class: "sd-btn sd-btn-primary", id: "ad-install" },
  );
  return h(
    "div",
    { class: "ad-empty", dataset: { state: "runtime" } },
    h("h2", null, update ? "Your tree needs a newer calculator" : "Path of Building 2 is missing"),
    message,
    h(
      "div",
      { class: "sd-actions" },
      install,
      button("Use existing folder", () => openField("settings", "st-pob-runtime"), { id: "ad-folder" }),
      update ? button("Retry calculation", retry) : null,
    ),
  );
}

function notice(status, error, retry) {
  const [title, copy, label, ask] = {
    unknown: [
      "Choose your character",
      "Select the character you want to improve.",
      "Choose character",
      choose,
    ],
    snapshot: [
      "Load your character's equipment",
      "Paste a Path of Building 2 export or a poe.ninja character link in Equipment.",
      "Load snapshot",
      snapshot,
    ],
    error: /does not know tree version/.test(error)
      ? ["Update Path of Building 2", error + " Update your copy, then retry here."]
      : [
          "Calculation failed",
          "Load a fresh snapshot or check the Path of Building 2 folder in Settings.",
          "Load snapshot",
          snapshot,
        ],
    loading: ["Checking your character", "You can keep comparing items while upgrades load."],
    empty: [
      "No better change found",
      "Try a different objective or update your equipment.",
      "Update snapshot",
      snapshot,
    ],
  }[status];
  return h(
    "div",
    { class: "ad-empty", role: "status", dataset: { state: status } },
    h("h2", null, title),
    h("p", null, copy),
    error && !copy.includes(error) ? h("details", null, h("summary", null, "Error details"), error) : null,
    label ? button(label, ask, { class: "sd-btn sd-btn-primary" }) : null,
    error ? button("Retry calculation", retry, { id: "ad-retry" }) : null,
  );
}

function replace(root, ...children) {
  root.replaceChildren(...children.flat(Infinity).filter(Boolean));
}

export function createAdvisor(artTile, installPob) {
  const root = document.getElementById("advisor");
  const top = h("div", { class: "ad-top" });
  const filters = h("div", { class: "ad-filters" });
  const list = h("div", { class: "ad-list", role: "group", "aria-label": "Ranked changes" });
  const side = h("aside", { class: "ad-side", "aria-label": "Selected change" });
  const body = h("div", { class: "ad-body" }, list, side);
  root.append(top, filters, body);
  let snap,
    page,
    signature,
    selection,
    activeRequest = 0,
    filter = "all",
    limit = 30,
    firstVisible,
    selectedRow,
    headerKey,
    sideKey,
    focused = false;
  let waiting = false,
    queued = [],
    frame = 0;
  const knownQuestions = new Map();
  let resume = null;
  let nextIndex = null;
  let draft = null;
  let automatic = null;
  const apply = () => {
    if (draft) save({ conditions: draft.conditions });
  };
  window.addEventListener("hashchange", () => {
    if (root.hidden) apply();
  });
  const retry = () => open(null, true);
  function closePickers(event) {
    for (const picker of root.querySelectorAll(".ad-pick[open]")) {
      if (event.type === "keydown") {
        if (event.key !== "Escape") return;
        picker.querySelector("summary").focus();
      } else if (picker.contains(event.target)) continue;
      picker.open = false;
      schedule();
    }
  }
  document.addEventListener("pointerdown", closePickers);
  document.addEventListener("keydown", closePickers);
  const save = (patch) => {
    if (!page?.preferences) return;
    const questionId = draft?.question;
    if (draft) patch.conditions = draft.conditions;
    draft = null;
    if (patch.conditions || patch.objective || patch.focusSkills) {
      automatic = null;
      if (!selection) limit = 30;
      resume = {
        scroll: selection ? list.scrollTop : 0,
        sideScroll: side.scrollTop,
        question: questionId,
        focusedBefore: document.activeElement,
        focus: patch.objective
          ? '[data-goal="' + patch.objective + '"]'
          : patch.focusSkills
            ? ".ad-pick:has(strong) summary"
            : null,
      };
      for (const picker of top.querySelectorAll(".ad-pick")) picker.open = false;
    }
    open({ ...page.preferences, ...patch });
  };
  function merge(data) {
    if (!page || page.generation !== data.generation || page.revision >= data.revision) return;
    page = {
      ...page,
      ...data,
      sections: data.preferences ? data.sections : { ...page.sections, ...data.sections },
    };
    schedule();
  }
  const listen = async () => {
    await tauriListen("wayofexile:pob-calc", (status) => {
      if (!root.hidden && !waiting && page?.status === "loading" && status.generation > page.generation)
        open();
    });
    await tauriListen("wayofexile:advice-paused", (paused) => {
      if (page) page.paused = paused;
      schedule();
    });
    await tauriListen("wayofexile:advice", (data) => {
      if (waiting) queued.push(data);
      else merge(data);
    });
  };
  function schedule() {
    if (!frame && !root.hidden)
      frame = requestAnimationFrame(() => {
        frame = 0;
        render();
      });
  }
  async function open(preferences = null, retry = false, request = {}) {
    const seq = ++activeRequest;
    waiting = true;
    queued = [];
    const character = snap.activeCharacter;
    if (retry) resume = { scroll: list.scrollTop, sideScroll: side.scrollTop };
    try {
      const next = await tauriInvoke("pob_advice", {
        character: character ?? "",
        preferences,
        retry,
        ...request,
      });
      if (seq !== activeRequest) return;
      if (!resume && page?.generation !== next.generation) {
        selection = null;
        automatic = null;
        limit = 30;
        sideKey = null;
      }
      page = next;
      for (const update of queued) merge(update);
    } catch (e) {
      if (seq === activeRequest) page = { status: "error", error: errorText(e) };
    } finally {
      if (seq === activeRequest) {
        waiting = false;
        queued = [];
        schedule();
      }
    }
  }

  function update(next, activate = false) {
    snap = next;
    const key = JSON.stringify([
      next.activeCharacter,
      next.linkedCharacter?.fetchedTsMs,
      next.run.level,
      next.run.characterConfidence,
      next.passiveChanges,
      next.activeBuild?.id,
      next.settings.pobRuntimeDir,
      next.settings.upload?.server,
      next.run.deathCauses,
      next.run.stats?.league,
    ]);
    if (key !== signature) {
      signature = key;
      resume = null;
      knownQuestions.clear();
      draft = automatic = nextIndex = null;
      activeRequest++;
      page = null;
      selection = null;
      headerKey = sideKey = null;
      filter = "all";
      limit = 30;
      waiting = false;
      if (!root.hidden) open();
    } else if (activate && !waiting) open();
    schedule();
  }

  function dismiss(row, state) {
    const dismissed = { ...page.preferences.dismissed };
    if (state) dismissed[dismissalKey(row)] = state;
    else delete dismissed[dismissalKey(row)];
    nextIndex = [...list.querySelectorAll(".ad-row")].findIndex((n) => n.dataset.id === row.id);
    limit = Math.max(limit, nextIndex + 1);
    selection = automatic = null;
    focused = true;
    save({ dismissed });
  }

  function pick(row, focus) {
    const leave = draft && selection !== row.id;
    resume = null;
    selection = row.id;
    focused = focus;
    if (leave) apply();
    else render();
  }

  function rowButton(row, description) {
    const id = Number(row.id.split(":").at(-1));
    const node = row.kind === "passives" ? id : (row.addNodes[0] ?? row.removeNodes[0]);
    const image = artTile(
      row.artKey || (node ? "pas-" + node : null),
      node ? "puzzle" : row.kind === "runes" ? "bag" : "bolt",
      "ad-art",
      { passiveGraphId: node, title: name(row) },
    );
    const state = page.preferences.dismissed[dismissalKey(row)];
    const subtitle = [state && (state === "done" ? "Done" : "Not for me"), detail(row, description)]
      .filter(Boolean)
      .join(" · ");
    const amount = h("span", { class: "ad-cost" }, cost(row));
    const accessible = (n) => (signed(n) === "—" ? "no change" : signed(n));
    const loss = losses(row, true, description);
    return button(
      [
        h(
          "span",
          { class: "ad-what" },
          image,
          h("span", null, h("strong", null, action(row)), subtitle ? muted(subtitle) : null, loss),
        ),
        value(row.dpsPct, "Damage per second"),
        h(
          "span",
          { class: "ad-life" },
          value(row.weakestHitPct, "Smallest maximum hit"),
          Math.abs(row.ehpPct) >= 0.005 ? muted(signed(row.ehpPct) + " life") : null,
        ),
        amount,
      ],
      () => pick(row, true),
      {
        class: "ad-row",
        "aria-describedby": description,
        "aria-label": [
          action(row),
          subtitle,
          "Damage " + accessible(row.dpsPct),
          "Survival, smallest maximum hit " + accessible(row.weakestHitPct),
          "Effective life " + accessible(row.ehpPct),
          loss?.textContent,
          "Cost " + [...amount.childNodes].map((n) => n.textContent).join(" "),
        ]
          .filter(Boolean)
          .join(". "),
        dataset: { id: row.id, kind: row.kind },
        "aria-pressed": String(row === selectedRow),
        tabindex: row === selectedRow || (!selectedRow && row === firstVisible) ? 0 : -1,
      },
    );
  }

  function inspect(row, all) {
    const prefs = page.preferences;
    const other = all.find((o) => o.id !== row.id && overlaps(row, o));
    const key = JSON.stringify([
      page.generation,
      page.target,
      page.taggedTarget,
      prefs.objective,
      row,
      other?.id,
      prefs.dismissed[dismissalKey(row)],
      side.clientWidth,
    ]);
    if (key === sideKey) return;
    sideKey = key;
    const route = h("div", { class: "ad-route" });
    const passive = ["passives", "swaps", "refunds"].includes(row.kind);
    const choices = [...row.assumes, ...(row.checkedOptions ?? [])];
    const remembered = knownQuestions.get(row.id) ?? new Map();
    for (const choice of choices) if (choice.id) remembered.set(choice.id, choice);
    for (const [id, choice] of remembered) {
      if (id in prefs.conditions && !choices.some((c) => c.id === id)) choices.push(choice);
    }
    knownQuestions.set(row.id, remembered);
    const commit = button("Apply", apply, { id: "ad-apply", hidden: !draft, class: "sd-btn sd-btn-primary" });
    const change = (id, v) => {
      selection = row.id;
      draft ??= { conditions: { ...prefs.conditions } };
      draft.question = id;
      if (v == null) delete draft.conditions[id];
      else draft.conditions[id] = v;
      const group = side.querySelector('[data-question="' + CSS.escape(id) + '"]');
      group
        .querySelectorAll("[aria-pressed]")
        .forEach((el, i) => el.setAttribute("aria-pressed", String(v === (i === 0))));
      group.querySelector(".ad-clear").hidden = v == null;
      if (v == null) {
        const input = group.querySelector("input");
        if (input) input.value = "";
        (input ?? group.querySelector("button")).focus({ preventScroll: true });
      }
      commit.hidden = false;
    };
    const heading = h("h3", null, action(row));
    const actions = h(
      "div",
      { class: "sd-actions" },
      prefs.dismissed[dismissalKey(row)]
        ? button("Restore", () => dismiss(row, null))
        : [
            button("Done", () => dismiss(row, "done"), {
              class: "sd-btn sd-btn-primary sd-btn-sm",
              dataset: { dismiss: "done" },
            }),
            button("Not for me", () => dismiss(row, "skip"), { dataset: { dismiss: "skip" } }),
          ],
    );
    const removal =
      row.kind === "supports" && row.alternatives?.find((a) => a.id.startsWith("support-remove:"));
    const overRemoval = (a) =>
      removal && a !== removal && removal.dpsPct > -100
        ? h(
            "div",
            { class: "ad-muted" },
            signed((100 * (a.dpsPct - removal.dpsPct)) / (100 + removal.dpsPct)) +
              " damage over removing " +
              row.replaces,
          )
        : null;
    const alternatives = passive
      ? row.alternatives?.map((option) => h("p", null, "Or spend " + payment(option) + " for the same gain."))
      : row.alternatives?.length
        ? h(
            "details",
            { class: "ad-alt" },
            h("summary", null, count(row.alternatives.length, "alternative")),
            row.alternatives.map((a) =>
              h(
                "div",
                null,
                h("strong", null, action(a)),
                a.kind === "supports" ? muted(" · Counts one target") : null,
                losses(a, false, socket(a.id) === socket(row.id)),
                h("div", null, signed(a.dpsPct) + " damage · " + signed(a.ehpPct) + " life · ", cost(a)),
                overRemoval(a),
              ),
            ),
          )
        : null;
    replace(
      side,
      heading,
      passive
        ? h("p", { class: "ad-payment" }, row.kind === "passives" ? payment(row) : detail(row))
        : detail(row)
          ? h("p", null, detail(row))
          : null,
      passive
        ? route
        : row.kind === "supports"
          ? h("p", null, "Damage assumes one target. Check how the skill feels against groups.")
          : h("p", { class: "ad-recipe" }, row.detail.split(" · more when")[0]),
      h(
        "div",
        { class: "ad-results" },
        h("span", null, "Damage ", value(row.dpsPct)),
        h("span", null, "Effective life ", value(row.ehpPct)),
        h("span", null, "Smallest hit ", value(row.weakestHitPct)),
        page.taggedTarget && prefs.objective !== "damage"
          ? h("span", null, capitalize(page.target) + " hit (tagged deaths) ", value(row.maxHit[page.target]))
          : null,
        losses(row),
      ),
      overRemoval(row),
      actions,
      row.extends
        ? h(
            "p",
            null,
            row.detail
              .split(" · Beyond ")
              .slice(1)
              .map((t) => "Beyond " + t),
          )
        : null,
      other
        ? h("p", { class: "ad-overlap" }, "Choose this or “" + action(other) + "”. Their gains don't add up.")
        : null,
      alternatives,
      choices.map((opt) => question(opt, draft?.conditions ?? prefs.conditions, change, apply)),
      choices.length ? h("div", { class: "ad-apply-bar" }, commit) : null,
      h(
        "details",
        { class: "ad-alt" },
        h("summary", null, "Maximum hit you can survive"),
        Object.entries(row.maxHit).map(([k, n]) => h("div", null, capitalize(k) + " ", value(n))),
      ),
      h("p", { class: "ad-version" }, "PoB2 " + page.version + " · Tree " + page.meta.treeVersion),
    );
    side.scrollTop = 0;
    if (passive) showRoute(route, row, page.meta.allocatedNodes);
  }

  function render() {
    if (root.hidden || !snap) return;
    const status = page?.status || "loading";
    const active = document.activeElement;
    const wasInList = list.contains(active);
    const activeFilter = active.dataset.filter;
    const currentGoal = active.dataset.goal;
    const skillFocus = active.matches(".ad-pick:has(strong) summary");
    const activeId = active.dataset.id;
    const activeMore = active.dataset.more;
    const preserve = (node) => node?.focus({ preventScroll: true });
    root.dataset.status = status;
    root.dataset.generation = page?.generation ?? 0;
    const usable = page?.preferences && ["loading", "ready"].includes(status);
    body.hidden = !usable;
    filters.hidden = !usable;
    const header = JSON.stringify(
      usable
        ? [
            page.generation,
            page.meta?.buildToken,
            page.saveError,
            page.priceStatus,
            page.priceHour,
            page.target,
            page.preferences.objective,
            snap.activeCharacter,
            snap.run.characterConfidence,
            Math.floor(Date.now() / 60000),
          ]
        : [status, page?.generation, page?.managedRuntime, page?.error],
    );
    if (header !== headerKey && (!usable || !top.querySelector(".ad-pick[open]"))) {
      headerKey = header;
      replace(
        top,
        ...(usable
          ? summary(page, snap, save, () => open(null, false, { retryPrices: true }))
          : [
              status === "runtime" || (page?.managedRuntime && /does not know tree version/.test(page.error))
                ? installView(installPob, page?.error, retry)
                : notice(status, page?.error, retry),
            ]),
      );
    }
    if (!usable) {
      replace(list);
      replace(side);
      if (resume && status === "error") {
        preserve(top.querySelector("#ad-retry, #ad-install"));
        resume = null;
      }
      return;
    }
    if (currentGoal) preserve(top.querySelector('[data-goal="' + currentGoal + '"]'));
    if (skillFocus) preserve(top.querySelector(".ad-pick:has(strong) summary"));
    if (resume?.focus) {
      const target = top.querySelector(resume.focus);
      if (target) {
        const movedOn = active !== document.body && active !== resume.focusedBefore;
        if (!movedOn) preserve(target);
        resume.focus = null;
        resume.controls = true;
      }
    }
    const parts = Object.values(page.sections);
    const prefs = page.preferences;
    const completed = new Set(
      Object.keys(prefs.dismissed)
        .filter((key) => prefs.dismissed[key] === "done")
        .map((key) => socket(key.split("@")[0]))
        .filter(Boolean),
    );
    const isDismissed = (r) => Boolean(prefs.dismissed[dismissalKey(r)]);
    const isHidden = (r) => isDismissed(r) || completed.has(socket(r.id));
    const rank = (a, b) =>
      Number(a.lineage) - Number(b.lineage) ||
      a.needsPoints - b.needsPoints ||
      b.score - a.score ||
      a.title.localeCompare(b.title);
    const main = parts
      .flatMap((s) => s.rows)
      .filter((r) => r.kind !== "refunds" || filter === "refunds" || r.score > 0);
    const conditional = parts
      .flatMap((s) => s.conditional)
      .filter((r) => r.kind !== "refunds" || filter === "refunds" || r.score > 0);
    const all = parts.flatMap((s) => [...s.rows, ...s.conditional]);
    const hidden = all.filter(isDismissed);
    if (filter === "hidden" && !hidden.length && status === "ready") filter = "all";
    const keep = (r) => !isHidden(r) && (filter === "all" || r.kind === filter);
    const ready = main.filter(keep).sort(rank);
    const maybe = conditional.filter(keep).sort(rank);
    const rows = filter === "hidden" ? hidden : filter === "all" ? diversify(ready) : ready;
    let shown = limit;
    const held = selection ?? (status === "ready" ? null : automatic);
    for (const group of held ? [rows, maybe] : []) {
      const i = group.findIndex((r) => r.id === held || r.alternatives?.some((a) => a.id === held));
      if (i < 0) continue;
      const row = group[i];
      if (row.id !== held) {
        const { alternatives, ...primary } = row;
        group[i] = {
          ...alternatives.find((a) => a.id === held),
          alternatives: [primary, ...alternatives.filter((a) => a.id !== held)],
        };
      }
      shown = Math.max(shown, i + 1);
      if (selection || list.scrollTop > 0) limit = shown;
    }
    const grouped = filter === "runes" || filter === "anoints";
    const groups = (items) => {
      const slice = items.slice(0, shown);
      if (!slice.length) return [];
      if (!grouped) return [slice];
      return Object.values(Object.groupBy(slice, (r) => socket(r.id)));
    };
    const showing = groups(rows);
    const below = filter === "hidden" ? [] : groups(maybe);
    const visible = [...showing, ...below].flat();
    firstVisible = visible[0];
    const done = firstPage.every((k) => page.sections[k]?.done);
    root.dataset.firstPage = String(done);
    const doneCount = parts.filter((s) => s.done).length;
    replace(
      filters,
      ...Object.entries({
        ...kinds,
        ...(hidden.length || filter === "hidden" ? { hidden: "Hidden" } : {}),
      }).map(([id, label]) =>
        button(
          label,
          () => {
            resume = null;
            filter = id;
            selection = automatic = nextIndex = null;
            limit = 30;
            list.scrollTop = 0;
            if (draft) apply();
            else render();
          },
          { class: "ad-filter", dataset: { filter: id }, "aria-pressed": String(filter === id) },
        ),
      ),
      h(
        "span",
        { class: "ad-count", role: "status" },
        status === "ready"
          ? count(rows.length + (filter === "hidden" ? 0 : maybe.length), "change")
          : page.paused
            ? "Paused while playing"
            : "Checking " + doneCount + " of 6…",
        status === "loading" && page.paused
          ? button("Calculate now", () => open(null, false, { runNow: true }), { id: "ad-now" })
          : null,
      ),
    );
    if (activeFilter && !top.contains(document.activeElement))
      preserve(filters.querySelector('[data-filter="' + activeFilter + '"]') ?? filters.firstElementChild);
    const missing = selection && !visible.some((r) => r.id === selection);
    if (missing && status === "ready") {
      selection = automatic = null;
      limit = 30;
    }
    const scroll = missing ? 0 : (resume?.scroll ?? list.scrollTop);
    const listTop = list.getBoundingClientRect().top + 34;
    const anchor =
      !resume &&
      !focused &&
      scroll > 0 &&
      [...list.querySelectorAll(".ad-row")].find((n) => n.getBoundingClientRect().bottom > listTop);
    const offset = anchor && anchor.getBoundingClientRect().top;
    if (nextIndex != null && visible.length) {
      selection = visible[Math.max(0, Math.min(nextIndex, visible.length - 1))].id;
      nextIndex = null;
    }
    if (!selection && (status === "ready" || !visible.some((r) => r.id === automatic)))
      automatic = visible[0]?.id;
    selectedRow = visible.find((r) => r.id === (selection ?? automatic));
    side.hidden = !selectedRow;
    if (!selectedRow) {
      sideKey = null;
      replace(side);
    }
    if (!visible.length) {
      const filtered = status === "ready" && (filter !== "all" || hidden.length);
      const message =
        filter === "supports"
          ? "No support beats what you use"
          : filter === "all"
            ? "All changes are hidden"
            : "No better " + kinds[filter].toLowerCase() + " found";
      replace(
        list,
        filtered
          ? h(
              "div",
              { class: "ad-empty", dataset: { state: "empty" } },
              h("h2", null, message),
              button(filter === "all" ? "Show hidden" : "Show all changes", () => {
                filters
                  .querySelector(filter === "all" ? "[data-filter=hidden]" : "[data-filter=all]")
                  .click();
                preserve(filters.querySelector("[aria-pressed=true]"));
              }),
            )
          : page.paused && status === "loading"
            ? h("div", { class: "ad-empty" }, "Upgrades resume when you switch back from the game.")
            : notice(status === "loading" ? "loading" : "empty", null, retry),
      );
      if ((resume && !resume.focus && !resume.controls && !activeFilter) || focused)
        preserve(filters.querySelector("[aria-pressed=true]"));
      if (status === "ready") {
        resume = null;
        focused = false;
      }
      return;
    }
    const moreButton = (group, kind) =>
      button(
        "Show more",
        () => {
          const next = group[shown].id;
          const previous = list.scrollTop;
          limit = shown + 40;
          render();
          const added = list.querySelector('[data-id="' + CSS.escape(next) + '"]');
          if (grouped) added?.scrollIntoView({ block: "nearest" });
          else list.scrollTop = previous;
          preserve(added);
        },
        {
          class: "sd-btn sd-btn-sm ad-more",
          dataset: { more: kind },
          "aria-label": kind === "main" ? "Show more changes" : "Show more that depend on your fights",
        },
      );
    const renderGroups = (groups, section) =>
      groups.map((group, i) => {
        const first = group[0];
        if (!grouped || !first.replaces) return group.map((row) => rowButton(row));
        const id = "ad-replaces-" + section + "-" + i;
        return h(
          "div",
          { role: "group", "aria-labelledby": id },
          h(
            "div",
            { class: "ad-replacement", id },
            h("strong", null, locationLabel(first)),
            " · Replaces " + first.replaces + ". ",
            h("span", { class: "ad-loss" }, givesUp(first, true)),
          ),
          group.map((row) => rowButton(row, id)),
        );
      });
    replace(
      list,
      h(
        "div",
        { class: "ad-columns" },
        ["Change", "Damage", "Survival", "Cost"].map((label) => h("span", null, label)),
      ),
      renderGroups(showing, "main"),
      rows.length > shown ? moreButton(rows, "main") : null,
      below.length ? h("h3", null, "Depends on your fights") : null,
      renderGroups(below, "conditional"),
      maybe.length > shown && filter !== "hidden" ? moreButton(maybe, "conditional") : null,
    );
    const byId = (id) => list.querySelector('[data-id="' + CSS.escape(id) + '"]');
    list.scrollTop = scroll;
    const same = anchor && byId(anchor.dataset.id);
    if (same) list.scrollTop += same.getBoundingClientRect().top - offset;
    if (selectedRow)
      inspect(
        selectedRow,
        all.filter((r) => !isHidden(r)),
      );
    if (!selectedRow) {
      if (wasInList) preserve(byId(activeId) ?? byId(visible[0].id));
      return;
    }
    const selected = byId(selectedRow.id);
    if (resume?.controls && selection) selected.scrollIntoView({ block: "nearest" });
    if (focused || (resume && !resume.controls)) {
      preserve(selected);
      selected.scrollIntoView({ block: "nearest" });
      focused = false;
    } else if (wasInList) {
      preserve(
        (activeId && byId(activeId)) ||
          (activeMore && list.querySelector('[data-more="' + activeMore + '"]')) ||
          selected,
      );
    }
    if (resume?.question) {
      side.scrollTop = resume.sideScroll;
      const group = side.querySelector('[data-question="' + CSS.escape(resume.question) + '"]');
      const answer = group?.querySelector('[aria-pressed="true"]') ?? group?.querySelector("input, button");
      preserve(answer);
      answer?.scrollIntoView({ block: "nearest" });
    }
    resume = null;
  }

  list.addEventListener("keydown", (e) => {
    if (!e.target.matches(".ad-row") || !["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const rows = [...list.querySelectorAll(".ad-row")];
    const index = rows.indexOf(e.target);
    const target =
      e.key === "Home"
        ? rows[0]
        : e.key === "End"
          ? rows.at(-1)
          : rows[index + (e.key === "ArrowDown" ? 1 : -1)];
    target?.click();
  });
  window.addEventListener("resize", () => {
    sideKey = null;
    schedule();
  });
  setInterval(() => {
    if (!root.hidden) {
      schedule();
      if (page?.status === "ready" && !waiting && new Date().getMinutes() === 0) open();
    }
  }, 60000);
  return { listen, update };
}
