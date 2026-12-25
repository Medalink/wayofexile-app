import { h, finite, compact, num, errorText, tauriInvoke, pageButton } from "./shared.js";

const $ = (id) => document.getElementById(id);
const setText = (node, text) => {
  if (node && node.textContent !== text) node.textContent = text;
};
const setData = (node, key, value) => {
  if (node && node.dataset[key] !== value) node.dataset[key] = value;
};

const norm = (value) => (value ?? "").trim().toLowerCase();

export function primaryDpsOf(calc) {
  if (!calc) return 0;
  if (finite(calc.fullDps) && calc.fullDps > 0) return calc.fullDps;
  if (finite(calc.combinedDps) && calc.combinedDps > 0) return calc.combinedDps;
  return 0;
}

export function dpsLabelOf(calc) {
  if (!calc) return "DPS";
  if (calc.dpsMetricLabel) return calc.dpsMetricLabel;
  return finite(calc.fullDps) && calc.fullDps > 0 ? "Full DPS" : "Combined DPS";
}

export function findFriendByName(snap, name) {
  const key = norm(name);
  if (!key) return null;
  return (snap?.progress?.friends ?? []).find((f) =>
    norm(f.name) === key || (f.aliases ?? []).some((a) => norm(a) === key)) ?? null;
}

function findGuildTagForName(snap, name) {
  const key = norm(name);
  if (!key) return null;
  for (const g of snap?.progress?.guilds ?? []) {
    if (!g.tag) continue;
    if ((g.members ?? []).some((m) => norm(m.characterName) === key)) return g.tag;
  }
  return null;
}

function formatSyncTime(ms) {
  if (!finite(ms) || ms <= 0) return "not synced";
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function resistGapsOf(calc) {
  if (!calc) return [];
  const gaps = [];
  const check = (short, val, max) => {
    const cap = finite(max) && max > 0 ? max : 75;
    if (finite(val) && val < cap) gaps.push(`${short} ${Math.round(val)}%/${Math.round(cap)}%`);
  };
  check("F", calc.fireRes, calc.fireResMax);
  check("C", calc.coldRes, calc.coldResMax);
  check("L", calc.lightningRes, calc.lightningResMax);
  return gaps;
}

export function createGroupController({ call, applySnapshot, toast, renderPaperDoll, renderSkillsDpsInto, pobResChip, treeCtrl, hideEqTooltip }) {
  let snap = null;
  let userPobCalc = null;
  let activeSubTab = "party";
  let inspectedFriendId = null;
  let inspWs = 1;
  let busy = false;
  let mounted = false;
  const sigs = new Map();

  function renderIf(key, sig, fn) {
    if (sigs.get(key) === sig) return;
    sigs.set(key, sig);
    fn();
  }

  function friendById(id) {
    if (!id) return null;
    return (snap?.progress?.friends ?? []).find((f) => f.id === id) ?? null;
  }

  function guildTagForMember(name, explicitTag, friend) {
    return explicitTag || friend?.guildTag || findGuildTagForName(snap, name) || null;
  }

  function sourceBadgeForFriend(friend) {
    if (friend.pobSummary?.source === "web" || friend.webStats?.sharedGroups?.includes("gear")) {
      return { label: "wayofexile.com", tone: "success" };
    }
    const url = friend.sourceUrl || friend.linkedCharacter?.url || "";
    if (url.includes("poe.ninja")) return { label: "poe.ninja", tone: "accent" };
    if (url.includes("pobb.in")) return { label: "pobb.in", tone: "accent" };
    if (friend.linkedCharacter) return { label: "PoB2", tone: "accent" };
    if (friend.webStats) return { label: "wayofexile.com", tone: "success" };
    return null;
  }

  function resistMiniChips(calc) {
    if (!calc) return null;
    return h("span", { class: "gp-res-chips" },
      pobResChip("F", calc.fireRes, calc.fireResOverCap, calc.fireResMax),
      pobResChip("C", calc.coldRes, calc.coldResOverCap, calc.coldResMax),
      pobResChip("L", calc.lightningRes, calc.lightningResOverCap, calc.lightningResMax),
      pobResChip("Ch", calc.chaosRes, calc.chaosResOverCap, calc.chaosResMax));
  }

  async function copyTextWithToast(value, label) {
    if (!value) return;
    const ok = await call("copy_text", { text: value });
    if (ok !== undefined) toast(`${label} copied`, { tone: "success" });
  }

  async function addFriendQuick({ name, guildTag = null, webSlug = null, sourceUrl = null, note = null, openInspector = false, doRefresh = true }) {
    const clean = (name ?? "").trim();
    if (!clean) return null;
    const saved = await call("upsert_friend", {
      name: clean,
      note: note?.trim() || null,
      webSlug: webSlug?.trim() || null,
      sourceUrl: sourceUrl?.trim() || null,
      guildTag: guildTag?.trim() || null,
    });
    if (!saved) return null;
    applySnapshot(saved);
    const friend = findFriendByName(saved, clean);
    if (!friend) return null;
    if (sourceUrl?.trim()) {
      try {
        const imported = await tauriInvoke("import_friend_source", { friendId: friend.id, source: sourceUrl.trim() });
        if (imported) applySnapshot(imported);
        toast(`Loaded ${clean}`, { tone: "success" });
      } catch (err) {
        toast(errorText(err), { tone: "danger" });
      }
    } else if (doRefresh) {
      try {
        const refreshed = await tauriInvoke("refresh_friend", { friendId: friend.id });
        if (refreshed) applySnapshot(refreshed);
        toast(`Synced ${clean}`, { tone: "success" });
      } catch (err) {
        toast(`Added ${clean} (${errorText(err)})`, { tone: "pending" });
      }
    } else {
      toast(`Added ${clean}`, { tone: "success" });
    }
    if (openInspector) {
      inspectedFriendId = friend.id;
      inspWs = 1;
      renderAll();
      $("gp-inspector")?.scrollIntoView({ block: "start", behavior: "smooth" });
    }
    return friend;
  }

  async function loadChatLink(msg, url) {
    const sender = (msg.sender ?? "").trim();
    if (!sender) return;
    try {
      let next = await tauriInvoke("import_friend_source", { friendId: sender, source: url });
      if (!next) return;
      const friend = findFriendByName(next, sender);
      if (friend && msg.guildTag && !friend.guildTag) {
        const tagged = await call("upsert_friend", {
          name: friend.name,
          note: null,
          webSlug: null,
          sourceUrl: null,
          guildTag: msg.guildTag,
        });
        if (tagged) next = tagged;
      }
      applySnapshot(next);
      const target = findFriendByName(next, sender);
      if (target) {
        inspectedFriendId = target.id;
        inspWs = 1;
      }
      renderAll();
      $("gp-inspector")?.scrollIntoView({ block: "start", behavior: "smooth" });
      toast(`Loaded build link from ${sender}`, { tone: "success" });
    } catch (err) {
      toast(errorText(err), { tone: "danger" });
    }
  }

  async function refreshFriendById(id) {
    const friend = friendById(id);
    if (!friend) return;
    try {
      const next = await tauriInvoke("refresh_friend", { friendId: friend.id });
      if (next) applySnapshot(next);
      toast(`Refreshed ${friend.name}`, { tone: "success" });
    } catch (err) {
      toast(errorText(err), { tone: "danger" });
    }
  }

  async function refreshAllSocial() {
    if (busy) return;
    busy = true;
    const btn = $("gp-refresh-all");
    if (btn) btn.disabled = true;
    try {
      const friends = snap?.progress?.friends ?? [];
      for (const f of friends) {
        try {
          const next = await tauriInvoke("refresh_friend", { friendId: f.id });
          if (next) applySnapshot(next);
        } catch {}
      }
      if (snap?.settings?.upload?.enabled) {
        try {
          const next = await tauriInvoke("sync_guilds", {});
          if (next) applySnapshot(next);
        } catch {}
      }
      toast("Refreshed friends and guilds", { tone: "success" });
    } finally {
      busy = false;
      if (btn) btn.disabled = false;
    }
  }

  function chatMessageRow(msg, { showAddFriend = true } = {}) {
    const friend = findFriendByName(snap, msg.sender);
    const tag = guildTagForMember(msg.sender, msg.guildTag, friend);
    const channelLabel = msg.channel === "party" ? "%" : msg.channel === "guild" ? "&" : (msg.outgoing ? "To" : "From");
    return h("article", { class: "gp-chat-row", dataset: { channel: msg.channel } },
      h("div", { class: "gp-chat-head" },
        h("time", { class: "gp-chat-ts" }, msg.ts || ""),
        h("span", { class: "sd-badge", dataset: { tone: msg.channel === "party" ? "accent" : msg.channel === "guild" ? "success" : "neutral" } }, channelLabel),
        tag ? h("span", { class: "gp-guild-tag" }, `<${tag}>`) : null,
        h("b", { class: "gp-chat-sender" }, msg.sender),
        showAddFriend && msg.sender && !friend
          ? h("button", {
              class: "sd-btn sd-btn-ghost sd-btn-sm gp-chat-add",
              type: "button",
              onclick: () => addFriendQuick({ name: msg.sender, guildTag: tag }),
            }, "Add friend")
          : null),
      h("p", { class: "gp-chat-text" }, msg.text),
      !msg.outgoing && (msg.links ?? []).length
        ? h("div", { class: "gp-chat-links" }, ...msg.links.map((url) =>
            h("button", {
              class: "sd-btn sd-btn-sm gp-link-btn",
              type: "button",
              title: url,
              onclick: () => loadChatLink(msg, url),
            }, `Load link: ${url.replace(/^https?:\/\//, "").slice(0, 44)}`)))
        : null);
  }

  function renderSubTabs() {
    const partyCount = (snap?.run?.party?.length ?? 0) + 1;
    const friendsCount = snap?.progress?.friends?.length ?? 0;
    const guildsCount = snap?.progress?.guilds?.length ?? 0;
    setText($("gp-tab-party"), `Active party (${partyCount})`);
    setText($("gp-tab-friends"), `Friends (${friendsCount})`);
    setText($("gp-tab-guilds"), `Guilds (${guildsCount})`);
    for (const btn of document.querySelectorAll("#gp-subtabs [data-gp-tab]")) {
      btn.setAttribute("aria-pressed", String(btn.dataset.gpTab === activeSubTab));
    }
    for (const pane of document.querySelectorAll(".gp-view[data-gp-view]")) {
      pane.hidden = pane.dataset.gpView !== activeSubTab;
    }
  }

  function renderInspector() {
    const box = $("gp-inspector");
    if (!box) return;
    const friend = friendById(inspectedFriendId);
    if (!friend) {
      box.hidden = true;
      inspectedFriendId = null;
      return;
    }
    box.hidden = false;
    const ws = friend.webStats;
    const lc = friend.linkedCharacter;
    const pob = friend.pobSummary;
    const tag = guildTagForMember(friend.name, null, friend);
    setText($("gp-insp-name"), friend.name);
    const tagEl = $("gp-insp-tag");
    if (tag) {
      setText(tagEl, `<${tag}>`);
      tagEl.hidden = false;
    } else {
      tagEl.hidden = true;
    }
    const lvl = ws?.level ?? (finite(lc?.level) && lc.level > 0 ? lc.level : null);
    const cls = ws?.ascendancy || ws?.className || lc?.ascendancy || lc?.className || "";
    const area = ws?.areaName || "";
    setText($("gp-insp-meta"), [lvl ? `Level ${lvl}` : null, cls || null, area || null].filter(Boolean).join(" · "));

    const srcBadge = sourceBadgeForFriend(friend);
    const srcEl = $("gp-insp-source");
    if (srcBadge) {
      setText(srcEl, srcBadge.label);
      setData(srcEl, "tone", srcBadge.tone);
      srcEl.hidden = false;
    } else {
      srcEl.hidden = true;
    }

    const friendPage = snap?.friendPages?.[friend.id] ?? null;
    renderIf("gp-insp-page", JSON.stringify([friend.id, friendPage]), () => {
      $("gp-insp-page").replaceChildren(pageButton(friendPage, {
        id: "gp-insp-open",
        command: "open_friend_page",
        args: { friendId: friend.id },
        onError: (msg) => toast(msg, { tone: "danger" }),
      }) ?? "");
    });

    const passiveIds = lc?.passiveGraphIds ?? [];
    const treeBtn = $("gp-insp-tree");
    treeBtn.hidden = passiveIds.length === 0;
    if (passiveIds.length > 0) setText(treeBtn, `View passive tree (${passiveIds.length})`);

    const kpiSig = JSON.stringify([friend.id, pob, ws]);
    renderIf("gp-insp-kpis", kpiSig, () => {
      const tiles = [];
      if (pob) {
        const primary = primaryDpsOf(pob);
        tiles.push(h("div", { class: "gr-pob-kpi" },
          h("span", { class: "gr-pob-kpi-label" }, dpsLabelOf(pob)),
          h("b", { class: "gr-pob-kpi-val" }, primary > 0 ? compact(primary) : "-"),
          h("span", { class: "gr-pob-kpi-sub" }, pob.activeSkillName || "PoB2")));
        tiles.push(h("div", { class: "gr-pob-kpi" },
          h("span", { class: "gr-pob-kpi-label" }, "EHP"),
          h("b", { class: "gr-pob-kpi-val" }, finite(pob.ehp) && pob.ehp > 0 ? compact(pob.ehp) : "-"),
          h("span", { class: "gr-pob-kpi-sub" }, `Life ${num(pob.life ?? 0)} / ES ${num(pob.energyShield ?? 0)}`)));
        tiles.push(h("div", { class: "gr-pob-kpi gp-kpi-res" },
          h("span", { class: "gr-pob-kpi-label" }, "Resists"),
          resistMiniChips(pob)));
      }
      if (ws) {
        tiles.push(h("div", { class: "gr-pob-kpi" },
          h("span", { class: "gr-pob-kpi-label" }, "XP/h"),
          h("b", { class: "gr-pob-kpi-val" }, finite(ws.xpPerHour) ? `${compact(ws.xpPerHour)}/h` : "-"),
          h("span", { class: "gr-pob-kpi-sub" }, ws.lastSyncedAt ? `Synced ${ws.lastSyncedAt.slice(0, 10)}` : "")));
        tiles.push(h("div", { class: "gr-pob-kpi" },
          h("span", { class: "gr-pob-kpi-label" }, "Maps / Deaths"),
          h("b", { class: "gr-pob-kpi-val" }, `${ws.mapsCompleted ?? "-"} / ${ws.deaths ?? "-"}`),
          h("span", { class: "gr-pob-kpi-sub" }, ws.buildName || "No build name")));
      }
      $("gp-insp-kpis").replaceChildren(...(tiles.length ? tiles : [h("p", { class: "pw-empty" }, "Refresh from wayofexile.com or load a build link below to inspect stats.")]));
    });

    const items = lc?.equippedItems ?? [];
    const hasSet3 = (pob?.weaponSetCount ?? 0) >= 3 || items.some((item) => /^Weapon\s*[12]\s*\(?\s*Set\s*3\s*\)?$/i.test(item.slot ?? ""));
    if (inspWs === 3 && !hasSet3) inspWs = 1;
    const wsGroup = $("gp-insp-ws");
    wsGroup.hidden = items.length === 0;
    $("gp-insp-ws-3").hidden = !hasSet3;
    for (const btn of wsGroup.querySelectorAll("button[data-ws]")) {
      btn.setAttribute("aria-pressed", String(Number(btn.dataset.ws) === inspWs));
    }

    const eqSig = JSON.stringify([friend.id, inspWs, hasSet3, items]);
    renderIf("gp-insp-items", eqSig, () => {
      hideEqTooltip(true, $("gp-insp-items"));
      if (!items.length) {
        $("gp-insp-items").replaceChildren(h("p", { class: "pw-empty" }, "No equipped gear loaded for this friend yet."));
      } else {
        renderPaperDoll($("gp-insp-items"), items, {
          activeBuild: null,
          charLevel: lvl,
          ws: inspWs,
          hasSet3,
          allowGuide: false,
          onSwitchWs: (nextWs) => {
            inspWs = nextWs;
            renderInspector();
          },
        });
      }
    });

    const skillsSig = JSON.stringify([
      friend.id,
      lc?.equippedSkills ?? [],
      pob?.fullDps ?? null,
      pob?.totalGemDps ?? null,
      Boolean(pob?.totalGemDpsIncomplete),
      pob?.combinedDps ?? null,
      pob?.activeSkillName ?? null,
      pob?.skillsDps?.length ?? 0,
      pob?.skillsDps ?? [],
    ]);
    renderIf("gp-insp-skills", skillsSig, () => {
      renderSkillsDpsInto(
        { totalsEl: $("gp-insp-skills-totals"), skillsEl: $("gp-insp-skills"), missingEl: null, metaEl: null },
        lc,
        pob,
        null,
        lvl,
        { interactive: false, sigPrefix: "gp-insp-skills" },
      );
    });

    const msgs = (snap?.run?.chatMessages ?? []).filter((m) => norm(m.sender) === norm(friend.name)).slice(-12).reverse();
    renderIf("gp-insp-chat", JSON.stringify([friend.id, msgs]), () => {
      $("gp-insp-chat").replaceChildren(...(msgs.length
        ? msgs.map((m) => chatMessageRow(m, { showAddFriend: false }))
        : [h("p", { class: "pw-empty" }, "No local party, guild, or whisper messages from this player yet.")]));
    });
  }

  function renderPartyView() {
    const party = snap?.run?.party ?? [];
    const userDps = primaryDpsOf(userPobCalc);
    const friendDpsSum = party.reduce((acc, member) => {
      const f = findFriendByName(snap, member.name);
      return acc + primaryDpsOf(f?.pobSummary);
    }, 0);
    const combinedDps = userDps + friendDpsSum;

    const partyCalcs = [userPobCalc, ...party.map((m) => findFriendByName(snap, m.name)?.pobSummary)].filter(Boolean);
    const lowestRes = (key) => {
      const vals = partyCalcs.map((c) => c[key]).filter((v) => finite(v));
      return vals.length ? Math.round(Math.min(...vals)) : null;
    };
    const lowF = lowestRes("fireRes");
    const lowC = lowestRes("coldRes");
    const lowL = lowestRes("lightningRes");
    const partyDeaths = party.reduce((acc, m) => acc + (finite(m.deaths) ? m.deaths : 0), 0);

    setText($("gp-party-meta"), `${party.length + 1} in party`);
    renderIf("gp-party-kpis", JSON.stringify([party.length, Math.round(combinedDps), lowF, lowC, lowL, partyDeaths]), () => {
      const lowResText = lowF != null || lowC != null || lowL != null
        ? `F ${lowF ?? "-"}% · C ${lowC ?? "-"}% · L ${lowL ?? "-"}%`
        : "No PoB2 data";
      const hasGap = [lowF, lowC, lowL].some((v) => v != null && v < 75);
      $("gp-party-kpis").replaceChildren(
        h("div", { class: "gr-pob-kpi" },
          h("span", { class: "gr-pob-kpi-label" }, "Party members"),
          h("b", { class: "gr-pob-kpi-val" }, String(party.length + 1)),
          h("span", { class: "gr-pob-kpi-sub" }, "Including you")),
        h("div", { class: "gr-pob-kpi" },
          h("span", { class: "gr-pob-kpi-label" }, "Combined party DPS"),
          h("b", { class: "gr-pob-kpi-val" }, combinedDps > 0 ? compact(combinedDps) : "-"),
          h("span", { class: "gr-pob-kpi-sub" }, `${partyCalcs.length} synced PoB2 ${partyCalcs.length === 1 ? "sheet" : "sheets"}`)),
        h("div", { class: "gr-pob-kpi" },
          h("span", { class: "gr-pob-kpi-label" }, "Lowest elemental resist"),
          h("b", { class: "gr-pob-kpi-val" }, lowResText),
          h("span", { class: "gr-pob-kpi-sub" }, hasGap ? "Uncapped resistance gap" : (partyCalcs.length ? "All capped" : "Load PoB2 to compare"))),
        h("div", { class: "gr-pob-kpi" },
          h("span", { class: "gr-pob-kpi-label" }, "Session party deaths"),
          h("b", { class: "gr-pob-kpi-val" }, String(partyDeaths)),
          h("span", { class: "gr-pob-kpi-sub" }, "Party members this session")),
      );
    });

    const rosterSig = JSON.stringify(party.map((m) => {
      const f = findFriendByName(snap, m.name);
      return [m, f?.id, f?.guildTag, f?.lastSyncedMs, f?.webStats?.level, f?.webStats?.areaName, primaryDpsOf(f?.pobSummary), f?.pobSummary?.ehp];
    }));
    renderIf("gp-party-list", rosterSig, () => {
      if (!party.length) {
        $("gp-party-list").replaceChildren(h("p", { class: "pw-empty" }, "No party members seen this session yet."));
        return;
      }
      $("gp-party-list").replaceChildren(...party.map((member) => {
        const friend = findFriendByName(snap, member.name);
        const tag = guildTagForMember(member.name, member.guildTag, friend);
        const ws = friend?.webStats;
        const pob = friend?.pobSummary;
        const lvl = ws?.level ?? member.level;
        const cls = ws?.ascendancy || ws?.className || member.class || "";
        const meta = [lvl ? `Lv ${lvl}` : null, cls || null, ws?.areaName || null].filter(Boolean).join(" · ") || "Class unknown";
        const hasInspect = Boolean(friend && (friend.linkedCharacter || friend.webStats || friend.pobSummary));
        return h("article", { class: "gp-member-card", dataset: { inArea: String(Boolean(member.inArea)) } },
          h("div", { class: "gp-member-main" },
            h("div", { class: "gp-member-title" },
              h("b", null, member.name),
              tag ? h("span", { class: "gp-guild-tag" }, `<${tag}>`) : null,
              h("span", { class: "sd-badge", dataset: { tone: member.inArea ? "success" : "neutral" } }, member.inArea ? "In area" : "Seen"),
              friend ? h("span", { class: "sd-badge", dataset: { tone: "accent" } }, "Friend") : null),
            h("span", { class: "gp-member-sub" }, `${meta} · ${member.deaths ?? 0} ${member.deaths === 1 ? "death" : "deaths"} · Last seen ${member.lastSeenTs || "-"}`),
            pob ? h("div", { class: "gp-member-metrics" },
              h("span", { class: "gp-metric-pill" }, `${compact(primaryDpsOf(pob))} ${dpsLabelOf(pob)}`),
              h("span", { class: "gp-metric-pill" }, `${compact(pob.ehp ?? 0)} EHP`),
              resistMiniChips(pob)) : null),
          h("div", { class: "gp-member-actions" },
            hasInspect ? h("button", { class: "sd-btn sd-btn-primary sd-btn-sm", type: "button", onclick: () => inspectFriend(friend.id) }, "Inspect") : null,
            friend ? h("button", { class: "sd-btn sd-btn-sm", type: "button", onclick: () => refreshFriendById(friend.id) }, "Refresh") : null,
            !friend ? h("button", { class: "sd-btn sd-btn-primary sd-btn-sm", type: "button", onclick: () => addFriendQuick({ name: member.name, guildTag: tag }) }, "Add friend") : null,
            h("button", { class: "sd-btn sd-btn-ghost sd-btn-sm", type: "button", onclick: () => copyTextWithToast(`/whois ${member.name}`, "/whois command") }, "Copy /whois"),
            h("button", { class: "sd-btn sd-btn-ghost sd-btn-sm", type: "button", onclick: () => copyTextWithToast(`@${member.name} `, "Whisper prefix") }, `Copy @${member.name}`)));
      }));
    });

    const partyMsgs = (snap?.run?.chatMessages ?? []).filter((m) => m.channel === "party").slice(-50).reverse();
    renderIf("gp-party-chat", JSON.stringify(partyMsgs), () => {
      $("gp-party-chat").replaceChildren(...(partyMsgs.length
        ? partyMsgs.map((m) => chatMessageRow(m))
        : [h("p", { class: "pw-empty" }, "No local party (%) chat messages yet.")]));
    });
  }

  function renderFriendsView() {
    const friends = snap?.progress?.friends ?? [];
    setText($("gp-friends-meta"), `${friends.length} ${friends.length === 1 ? "friend" : "friends"}`);
    const sig = JSON.stringify([friends, (snap?.run?.chatMessages ?? []).filter((m) => m.channel !== "guild").slice(-60)]);
    renderIf("gp-friends-list", sig, () => {
      if (!friends.length) {
        $("gp-friends-list").replaceChildren(h("p", { class: "pw-empty" }, "No friends added yet. Add a friend above or from Active party."));
        return;
      }
      const chatAll = snap?.run?.chatMessages ?? [];
      $("gp-friends-list").replaceChildren(...friends.map((friend) => {
        const ws = friend.webStats;
        const lc = friend.linkedCharacter;
        const pob = friend.pobSummary;
        const tag = guildTagForMember(friend.name, null, friend);
        const lvl = ws?.level ?? (finite(lc?.level) && lc.level > 0 ? lc.level : null);
        const cls = ws?.ascendancy || ws?.className || lc?.ascendancy || lc?.className || "";
        const src = sourceBadgeForFriend(friend);
        const recentMsgs = chatAll.filter((m) => m.channel !== "guild" && norm(m.sender) === norm(friend.name)).slice(-4).reverse();
        const itemCount = lc?.equippedItems?.length ?? 0;
        const skillCount = lc?.equippedSkills?.length ?? 0;
        const passiveCount = lc?.passiveGraphIds?.length ?? 0;
        const gaps = resistGapsOf(pob);
        return h("article", { class: "gp-friend-card", dataset: { friendId: friend.id } },
          h("div", { class: "gp-friend-head" },
            h("div", { class: "gp-member-title" },
              h("b", null, friend.name),
              tag ? h("span", { class: "gp-guild-tag" }, `<${tag}>`) : null,
              src ? h("span", { class: "sd-badge", dataset: { tone: src.tone } }, src.label) : null),
            h("span", { class: "gp-member-sub" }, `Synced ${formatSyncTime(friend.lastSyncedMs)}`)),
          friend.note ? h("p", { class: "gp-friend-note" }, friend.note) : null,
          h("div", { class: "gp-friend-stats" },
            lvl || cls || ws?.areaName
              ? h("span", null, [lvl ? `Lv ${lvl}` : null, cls || null, ws?.areaName || null].filter(Boolean).join(" · "))
              : null,
            ws ? h("span", null, [
              finite(ws.xpPerHour) ? `${compact(ws.xpPerHour)} XP/h` : null,
              finite(ws.mapsCompleted) ? `${ws.mapsCompleted} maps` : null,
              finite(ws.deaths) ? `${ws.deaths} deaths` : null,
              ws.buildName || null,
            ].filter(Boolean).join(" · ")) : null,
            pob ? h("div", { class: "gp-member-metrics" },
              h("span", { class: "gp-metric-pill" }, `${compact(primaryDpsOf(pob))} ${dpsLabelOf(pob)}`),
              h("span", { class: "gp-metric-pill" }, `${compact(pob.ehp ?? 0)} EHP`),
              gaps.length ? h("span", { class: "sd-badge", dataset: { tone: "danger" } }, `Gaps: ${gaps.join(", ")}`) : null) : null,
            h("span", { class: "gp-member-sub" }, `${itemCount} gear · ${skillCount} skills · ${passiveCount} passives`)),
          recentMsgs.length
            ? h("div", { class: "gp-friend-chat" }, ...recentMsgs.map((m) => chatMessageRow(m, { showAddFriend: false })))
            : null,
          h("div", { class: "gp-member-actions" },
            h("button", { class: "sd-btn sd-btn-primary sd-btn-sm", type: "button", onclick: () => inspectFriend(friend.id) }, "Inspect"),
            h("button", { class: "sd-btn sd-btn-sm", type: "button", onclick: () => refreshFriendById(friend.id) }, "Refresh"),
            h("button", { class: "sd-btn sd-btn-ghost sd-btn-sm", type: "button", onclick: () => copyTextWithToast(`@${friend.name} `, "Whisper prefix") }, `Copy @${friend.name}`),
            h("button", { class: "sd-btn sd-btn-ghost sd-btn-sm", type: "button", onclick: async () => {
              const next = await call("remove_friend", { id: friend.id });
              if (next) {
                if (inspectedFriendId === friend.id) {
                  inspectedFriendId = null;
                  hideEqTooltip(true, $("gp-insp-items"));
                }
                const target = treeCtrl.getInspectTarget?.();
                if (target && (target.friendId === friend.id || norm(target.name) === norm(friend.name))) {
                  treeCtrl.setInspectTarget(null);
                }
                applySnapshot(next);
                toast(`Removed ${friend.name}`);
              }
            } }, "Remove")));
      }));
    });
  }

  function renderGuildsView() {
    const guilds = snap?.progress?.guilds ?? [];
    setText($("gp-guilds-meta"), `${guilds.length} ${guilds.length === 1 ? "guild" : "guilds"}`);
    const guildSig = JSON.stringify([guilds, snap?.progress?.friends?.map((f) => f.id) ?? []]);
    renderIf("gp-guilds-list", guildSig, () => {
      if (!guilds.length) {
        $("gp-guilds-list").replaceChildren(h("p", { class: "pw-empty" }, "No guilds yet. Create a local or synced guild, or join one with an invite code."));
        return;
      }
      $("gp-guilds-list").replaceChildren(...guilds.map((guild) => {
        const canManage = guild.role === "owner" || guild.role === "officer";
        const memberRows = guild.members ?? [];
        const addMemberForm = !guild.remote
          ? h("form", {
              class: "gp-inline-form gp-local-member-form",
              onsubmit: async (event) => {
                event.preventDefault();
                const form = event.currentTarget;
                const nameInput = form.querySelector("input[name='charName']");
                const roleSelect = form.querySelector("select[name='role']");
                const charName = nameInput.value.trim();
                if (!charName) return;
                const next = await call("add_local_guild_member", { slug: guild.slug, charName, role: roleSelect.value });
                if (next) {
                  nameInput.value = "";
                  applySnapshot(next);
                  toast(`Added ${charName} to ${guild.name}`, { tone: "success" });
                }
              },
            },
            h("input", { class: "sd-input", name: "charName", type: "text", maxlength: "64", placeholder: "Add character name", "aria-label": `Add member to ${guild.name}` }),
            h("select", { class: "sd-input gp-role-select", name: "role", "aria-label": "Member role" },
              h("option", { value: "member" }, "Member"),
              h("option", { value: "officer" }, "Officer")),
            h("button", { class: "sd-btn sd-btn-sm", type: "submit" }, "Add member"))
          : null;

        const rosterTable = memberRows.length
          ? h("div", { class: "st-table-wrap" },
              h("table", { class: "sd-table st-table" },
                h("thead", null, h("tr", null,
                  h("th", { scope: "col" }, "Character"),
                  h("th", { scope: "col" }, "Account / Role"),
                  h("th", { scope: "col" }, "Level / Class"),
                  h("th", { scope: "col" }, "Area"),
                  h("th", { class: "st-num", scope: "col" }, "Maps / Deaths"),
                  h("th", { scope: "col" }, "Build"),
                  h("th", { class: "st-num", scope: "col" }, "PoB2 DPS / EHP"),
                  h("th", { scope: "col" }, "Actions"))),
                h("tbody", null, memberRows.map((m) => {
                  const charName = m.characterName || m.accountName || "-";
                  const friend = m.characterName ? findFriendByName(snap, m.characterName) : null;
                  const canKick = canManage && m.role !== "owner" && (!guild.remote || m.memberId != null);
                  const dpsText = finite(m.dps) && m.dps > 0 ? `${compact(m.dps)} ${m.dpsLabel || "DPS"}` : "-";
                  const ehpText = finite(m.ehp) && m.ehp > 0 ? `${compact(m.ehp)} EHP` : "";
                  return h("tr", null,
                    h("td", null, h("b", null, charName)),
                    h("td", null, [m.accountName || null, m.role || "member"].filter(Boolean).join(" · ")),
                    h("td", null, [finite(m.level) ? `Lv ${m.level}` : null, m.ascendancy || m.className || null].filter(Boolean).join(" ") || "-"),
                    h("td", null, m.areaName || "-"),
                    h("td", { class: "st-num" }, `${m.mapsCompleted ?? "-"} / ${m.deaths ?? "-"}`),
                    h("td", null, m.buildName || "-"),
                    h("td", { class: "st-num" }, ehpText ? `${dpsText} · ${ehpText}` : dpsText),
                    h("td", null, h("div", { class: "gp-table-actions" },
                      m.characterName ? h("button", {
                        class: "sd-btn sd-btn-primary sd-btn-sm",
                        type: "button",
                        onclick: () => addFriendQuick({
                          name: m.characterName,
                          guildTag: guild.tag || null,
                          webSlug: m.characterSlug || null,
                          openInspector: true,
                          doRefresh: Boolean(m.characterSlug),
                        }),
                      }, "Inspect") : null,
                      m.characterName && !friend ? h("button", {
                        class: "sd-btn sd-btn-sm",
                        type: "button",
                        onclick: () => addFriendQuick({
                          name: m.characterName,
                          guildTag: guild.tag || null,
                          webSlug: m.characterSlug || null,
                          doRefresh: Boolean(m.characterSlug),
                        }),
                      }, "Add friend") : null,
                      canKick ? h("button", {
                        class: "sd-btn sd-btn-ghost sd-btn-sm",
                        type: "button",
                        onclick: async () => {
                          const next = await call("remove_guild_member", {
                            slug: guild.slug,
                            memberId: guild.remote ? m.memberId : null,
                            charName: m.characterName || null,
                          });
                          if (next) {
                            applySnapshot(next);
                            toast(`Removed ${charName}`, { tone: "success" });
                          }
                        },
                      }, "Kick") : null)));
                }))))
          : h("p", { class: "pw-empty" }, "No roster entries yet.");

        return h("article", { class: "gp-guild-card", dataset: { guildSlug: guild.slug } },
          h("header", { class: "gp-guild-card-head" },
            h("div", { class: "gp-member-title" },
              h("h4", null, guild.name),
              guild.tag ? h("span", { class: "gp-guild-tag" }, `[${guild.tag}]`) : null,
              guild.role ? h("span", { class: "sd-badge", dataset: { tone: "accent" } }, guild.role) : null,
              h("span", { class: "sd-badge", dataset: { tone: guild.remote ? "success" : "neutral" } }, guild.remote ? "Synced" : "Local")),
            h("div", { class: "gp-member-actions" },
              guild.remote ? h("button", {
                class: "sd-btn sd-btn-sm",
                type: "button",
                onclick: async () => {
                  try {
                    const next = await tauriInvoke("fetch_guild_roster", { slug: guild.slug });
                    if (next) applySnapshot(next);
                    toast(`Refreshed ${guild.name}`, { tone: "success" });
                  } catch (err) {
                    toast(errorText(err), { tone: "danger" });
                  }
                },
              }, "Refresh roster") : null,
              guild.remote && canManage ? h("button", {
                class: "sd-btn sd-btn-sm",
                type: "button",
                onclick: async () => {
                  try {
                    const next = await tauriInvoke("rotate_guild_invite", { slug: guild.slug });
                    if (next) applySnapshot(next);
                    toast("Invite code rotated", { tone: "success" });
                  } catch (err) {
                    toast(errorText(err), { tone: "danger" });
                  }
                },
              }, "Rotate invite") : null,
              h("button", {
                class: "sd-btn sd-btn-ghost sd-btn-sm",
                type: "button",
                onclick: async () => {
                  try {
                    const next = await tauriInvoke("leave_guild", { slug: guild.slug });
                    if (next) applySnapshot(next);
                    toast(guild.remote ? `Left ${guild.name}` : `Deleted ${guild.name}`, { tone: "success" });
                  } catch (err) {
                    toast(errorText(err), { tone: "danger" });
                  }
                },
              }, guild.remote ? "Leave" : "Delete"))),
          guild.description ? h("p", { class: "gp-friend-note" }, guild.description) : null,
          h("div", { class: "gp-guild-meta-row" },
            (() => {
              const memberCount = guild.memberCount ?? memberRows.length;
              const charCount = guild.characterCount ?? 0;
              return h("span", null, `${memberCount} ${memberCount === 1 ? "member" : "members"} · ${charCount} ${charCount === 1 ? "character" : "characters"}`);
            })(),
            guild.inviteCode
              ? h("div", { class: "gp-invite-box" },
                  h("code", { class: "gp-invite-code" }, guild.inviteCode),
                  h("button", {
                    class: "sd-btn sd-btn-sm",
                    type: "button",
                    onclick: () => copyTextWithToast(guild.inviteCode, "Invite code"),
                  }, "Copy invite"))
              : null),
          addMemberForm,
          rosterTable);
      }));
    });

    const guildMsgs = (snap?.run?.chatMessages ?? []).filter((m) => m.channel === "guild").slice(-50).reverse();
    renderIf("gp-guild-chat", JSON.stringify(guildMsgs), () => {
      $("gp-guild-chat").replaceChildren(...(guildMsgs.length
        ? guildMsgs.map((m) => chatMessageRow(m))
        : [h("p", { class: "pw-empty" }, "No local guild (&) chat messages yet.")]));
    });
  }

  function renderAll() {
    if (!snap) return;
    renderSubTabs();
    renderInspector();
    if (activeSubTab === "party") renderPartyView();
    else if (activeSubTab === "friends") renderFriendsView();
    else if (activeSubTab === "guilds") renderGuildsView();
  }

  function inspectFriend(friendId) {
    if (!friendId) return;
    inspectedFriendId = friendId;
    inspWs = 1;
    if (location.hash !== "#group") location.hash = "#group";
    renderAll();
    $("gp-inspector")?.scrollIntoView({ block: "start", behavior: "smooth" });
  }

  function mount() {
    if (mounted) return;
    mounted = true;

    $("gp-subtabs")?.addEventListener("click", (event) => {
      const btn = event.target.closest("[data-gp-tab]");
      if (!btn) return;
      activeSubTab = btn.dataset.gpTab;
      renderAll();
    });

    $("gp-refresh-all")?.addEventListener("click", refreshAllSocial);

    $("gp-insp-close")?.addEventListener("click", () => {
      inspectedFriendId = null;
      hideEqTooltip(true, $("gp-insp-items"));
      renderInspector();
    });
    $("gp-insp-refresh")?.addEventListener("click", () => {
      if (inspectedFriendId) refreshFriendById(inspectedFriendId);
    });
    $("gp-insp-tree")?.addEventListener("click", () => {
      const friend = friendById(inspectedFriendId);
      const lc = friend?.linkedCharacter;
      if (!friend || !(lc?.passiveGraphIds?.length)) return;
      treeCtrl.setInspectTarget({
        friendId: friend.id,
        name: friend.name,
        className: friend.webStats?.className || lc.className || null,
        ascendancy: friend.webStats?.ascendancy || lc.ascendancy || null,
        passiveGraphIds: lc.passiveGraphIds ?? [],
        passiveWeaponSets: lc.passiveWeaponSets ?? {},
      });
      location.hash = "#tree";
    });
    $("gp-insp-ws")?.addEventListener("click", (event) => {
      const btn = event.target.closest("button[data-ws]");
      if (!btn) return;
      const ws = Number.parseInt(btn.dataset.ws, 10);
      if ([1, 2, 3].includes(ws)) {
        inspWs = ws;
        renderInspector();
      }
    });
    $("gp-insp-import-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const friend = friendById(inspectedFriendId);
      const input = $("gp-insp-import-input");
      const source = input.value.trim();
      if (!friend || !source) return;
      const btn = $("gp-insp-import-btn");
      btn.disabled = true;
      try {
        const next = await tauriInvoke("import_friend_source", { friendId: friend.id, source });
        if (next) applySnapshot(next);
        input.value = "";
        toast(`Updated ${friend.name}`, { tone: "success" });
      } catch (err) {
        toast(errorText(err), { tone: "danger" });
      } finally {
        btn.disabled = false;
      }
    });

    $("gp-friend-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const nameEl = $("gp-friend-name");
      const sourceEl = $("gp-friend-source");
      const noteEl = $("gp-friend-note");
      const btn = $("gp-friend-submit");
      const name = nameEl.value.trim();
      const source = sourceEl.value.trim();
      const note = noteEl.value.trim();
      if (!name) return;
      btn.disabled = true;
      try {
        if (source) {
          const existing = findFriendByName(snap, name);
          const targetId = existing ? existing.id : name;
          let next = await tauriInvoke("import_friend_source", { friendId: targetId, source });
          if (next) {
            if (note) {
              const saved = await call("upsert_friend", {
                name: existing ? existing.name : name,
                note,
                webSlug: null,
                sourceUrl: null,
                guildTag: null,
              });
              if (saved) next = saved;
            }
            applySnapshot(next);
            const friend = findFriendByName(next, name);
            if (friend) {
              inspectedFriendId = friend.id;
              inspWs = 1;
              renderAll();
              $("gp-inspector")?.scrollIntoView({ block: "start", behavior: "smooth" });
            }
            toast(`Loaded ${name}`, { tone: "success" });
            nameEl.value = "";
            sourceEl.value = "";
            noteEl.value = "";
          }
        } else {
          const added = await addFriendQuick({
            name,
            note: note || null,
          });
          if (added) {
            nameEl.value = "";
            sourceEl.value = "";
            noteEl.value = "";
          }
        }
      } catch (err) {
        toast(errorText(err), { tone: "danger" });
      } finally {
        btn.disabled = false;
      }
    });

    $("gp-guild-create-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const nameEl = $("gp-guild-name");
      const tagEl = $("gp-guild-tag");
      const descEl = $("gp-guild-desc");
      const localEl = $("gp-guild-local");
      const name = nameEl.value.trim();
      const desc = descEl.value.trim();
      if (name.length < 2 || name.length > 64) {
        toast("Guild name must be 2 to 64 characters.", { tone: "danger" });
        nameEl.focus();
        return;
      }
      if (desc.length > 280) {
        toast("Guild description must be 280 characters or fewer.", { tone: "danger" });
        descEl.focus();
        return;
      }
      const btn = $("gp-guild-create-btn");
      btn.disabled = true;
      try {
        const next = await tauriInvoke("create_guild", {
          name,
          tag: tagEl.value.trim() || null,
          description: desc || null,
          localOnly: localEl.checked,
        });
        if (next) applySnapshot(next);
        nameEl.value = "";
        tagEl.value = "";
        descEl.value = "";
        toast(`Created guild ${name}`, { tone: "success" });
      } catch (err) {
        toast(errorText(err), { tone: "danger" });
      } finally {
        btn.disabled = false;
      }
    });

    $("gp-guild-join-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const input = $("gp-guild-invite-input");
      const inviteCode = input.value.trim();
      if (!inviteCode) {
        toast("Enter a guild invite code.", { tone: "danger" });
        input.focus();
        return;
      }
      const btn = $("gp-guild-join-btn");
      btn.disabled = true;
      try {
        const next = await tauriInvoke("join_guild", { inviteCode });
        if (next) applySnapshot(next);
        input.value = "";
        toast("Joined guild", { tone: "success" });
      } catch (err) {
        toast(errorText(err), { tone: "danger" });
      } finally {
        btn.disabled = false;
      }
    });

    $("gp-guild-sync")?.addEventListener("click", async () => {
      const btn = $("gp-guild-sync");
      btn.disabled = true;
      try {
        const next = await tauriInvoke("sync_guilds", {});
        if (next) applySnapshot(next);
        toast("Synced guilds", { tone: "success" });
      } catch (err) {
        toast(errorText(err), { tone: "danger" });
      } finally {
        btn.disabled = false;
      }
    });
  }

  function update(nextSnap, nextPobCalc) {
    snap = nextSnap;
    userPobCalc = nextPobCalc ?? null;
    if (inspectedFriendId && !friendById(inspectedFriendId)) {
      inspectedFriendId = null;
      hideEqTooltip(true, $("gp-insp-items"));
    }
    const treeTarget = treeCtrl.getInspectTarget?.();
    if (treeTarget) {
      const stillExists = (nextSnap?.progress?.friends ?? []).some((f) =>
        (treeTarget.friendId && f.id === treeTarget.friendId) || norm(f.name) === norm(treeTarget.name));
      if (!stillExists) treeCtrl.setInspectTarget(null);
    }
    const page = $("group");
    if (page && !page.hidden) renderAll();
  }

  function activate() {
    renderAll();
  }

  return { mount, update, activate, inspectFriend, addFriendQuick, findFriendByName };
}
