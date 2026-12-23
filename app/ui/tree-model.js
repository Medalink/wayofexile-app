export const NODE_STATES = ["unallocated", "path", "allocated"];

const FRAME_KEYS = {
  normal: ["frame:PSSkillFrame", "frame:PSSkillFrameHighlighted", "frame:PSSkillFrameActive"],
  notable: ["frame:NotableFrameUnallocated", "frame:NotableFrameCanAllocate", "frame:NotableFrameAllocated"],
  keystone: ["frame:KeystoneFrameUnallocated", "frame:KeystoneFrameCanAllocate", "frame:KeystoneFrameAllocated"],
  jewel: ["frame:JewelFrameUnallocated", "frame:JewelFrameCanAllocate", "frame:JewelFrameAllocated"],
  blightedJewel: ["frame:JewelSocketAltNormal", "frame:JewelSocketAltCanAllocate", "frame:JewelSocketAltActive"],
  blightedNotable: ["frame:BlightedNotableFrameUnallocated", "frame:BlightedNotableFrameCanAllocate", "frame:BlightedNotableFrameAllocated"],
  oracleNormal: ["frame:OracleFrameUnallocated", "frame:OracleFrameCanAllocate", "frame:OracleFrameAllocated"],
  oracleNotable: ["frame:OracleFrameNotableUnallocated", "frame:OracleFrameNotableCanAllocate", "frame:OracleFrameNotableAllocated"],
  ascNormal: ["frame:AscendancyFrameNormalUnallocated", "frame:AscendancyFrameNormalCanAllocate", "frame:AscendancyFrameNormalAllocated"],
  ascNotable: ["frame:AscendancyFrameNotableUnallocated", "frame:AscendancyFrameNotableCanAllocate", "frame:AscendancyFrameNotableAllocated"],
  ascMultichoice: ["frame:AscendancyFrameMultichoiceUnallocated", "frame:AscendancyFrameMultichoiceCanAllocate", "frame:AscendancyFrameMultichoiceAllocated"],
  ascStart: ["frame:AscendancyStartNode", "frame:AscendancyStartNode", "frame:AscendancyStartNode"],
};

const BACKING_KEYS = {
  ascNormal: "frame:AscendancyFrameNormalBacking",
  ascNotable: "frame:AscendancyFrameNotableBacking",
  ascMultichoice: "frame:AscendancyFrameNotableBacking",
};

const ICON_PREFIX = { normal: "normal", notable: "notable", keystone: "keystone" };
const ORACLE_ASCENDANCY = "Druid1";
const ATTRIBUTE_CHOICES = {
  strength: { name: "Strength", icon: "plusstrength" },
  dexterity: { name: "Dexterity", icon: "plusdexterity" },
  intelligence: { name: "Intelligence", icon: "plusintelligence" },
};

function atlasIndex(atlas) {
  const frames = new Map();
  for (const [key, frame] of Object.entries(atlas?.frames ?? {})) frames.set(key, { key, ...frame });
  const sheets = new Map();
  for (const [name, sheet] of Object.entries(atlas?.sheets ?? {})) sheets.set(name, { name, density: Number.POSITIVE_INFINITY, ...sheet });
  for (const frame of frames.values()) {
    const sheet = sheets.get(frame.sheet);
    if (sheet && frame.worldW > 0) sheet.density = Math.min(sheet.density, frame.w / frame.worldW);
  }
  const line = atlas?.line && sheets.has(atlas.line.sheet) ? atlas.line : null;
  if (line) sheets.get(line.sheet).density = Number.POSITIVE_INFINITY;
  return { frames, sheets, line, disabled: atlas?.disabled ?? null };
}

function nodeKind(node) {
  if (node.classStartIndex?.length) return "classStart";
  if (node.isMastery) return "mastery";
  if (node.isAscendancyStart) return "ascStart";
  if (node.isJewelSocket) return "jewel";
  if (node.isKeystone) return "keystone";
  if (node.isNotable) return "notable";
  return "normal";
}

function frameFamily(node, kind) {
  if (kind === "ascStart") return "ascStart";
  if (node.ascendancyId && (node.isMultipleChoice || node.isMultipleChoiceVariant)) return "ascMultichoice";
  if (node.ascendancyId) return kind === "notable" ? "ascNotable" : "ascNormal";
  if (kind === "jewel") return node.isBlighted ? "blightedJewel" : "jewel";
  if (node.isBlighted && kind === "notable") return "blightedNotable";
  if (node.unlockConstraint?.ascendancy === ORACLE_ASCENDANCY) return kind === "notable" ? "oracleNotable" : "oracleNormal";
  return FRAME_KEYS[kind] ? kind : null;
}

function nodeIcon(frames, kind, icon) {
  const prefix = ICON_PREFIX[kind];
  return prefix && icon ? frames.get(`${prefix}Active:${icon}`) ?? null : null;
}

function arcGeometry(a, b, cx, cy) {
  const r = Math.hypot(a.x - cx, a.y - cy);
  let angleA = Math.atan2(a.y - cy, a.x - cx);
  let angleB = Math.atan2(b.y - cy, b.x - cx);
  let aAtStart = true;
  if (angleA > angleB) {
    [angleA, angleB] = [angleB, angleA];
    aAtStart = false;
  }
  let span = angleB - angleA;
  let start = angleA;
  if (span >= Math.PI) {
    start = angleB;
    span = Math.PI * 2 - span;
    aAtStart = !aAtStart;
  }
  return { cx, cy, r, start, span, aAtStart };
}

function arcBounds(arc, pad) {
  const xs = [];
  const ys = [];
  const push = (angle) => {
    xs.push(arc.cx + Math.cos(angle) * arc.r);
    ys.push(arc.cy + Math.sin(angle) * arc.r);
  };
  push(arc.start);
  push(arc.start + arc.span);
  for (let quarter = -4; quarter <= 8; quarter += 1) {
    const angle = (quarter * Math.PI) / 2;
    if (angle > arc.start && angle < arc.start + arc.span) push(angle);
  }
  return [Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + pad];
}

function classArt(frames, className, position) {
  return frames.get(`class${className}:Class${position}`) ?? null;
}

function treeLinks(data) {
  if (Array.isArray(data.edges)) return data.edges;
  const links = [];
  for (const [from, raw] of Object.entries(data.nodes ?? {})) {
    const arcs = new Map((raw.connections ?? []).map((link) => [String(link.to), link]));
    for (const to of raw.out ?? []) {
      const arc = arcs.get(String(to));
      links.push({ from, to, orbitX: arc?.orbitX, orbitY: arc?.orbitY });
    }
  }
  return links;
}

export function buildTreeModel(data, atlas) {
  const { frames, sheets, line, disabled } = atlasIndex(atlas);

  const nodes = [];
  const bySkill = new Map();
  const byKey = new Map();
  for (const raw of Object.values(data.nodes ?? {})) {
    if (!Number.isFinite(raw.x) || !Number.isFinite(raw.y) || !Number.isFinite(raw.skill)) continue;
    if (bySkill.has(raw.skill)) continue;
    const kind = nodeKind(raw);
    const family = frameFamily(raw, kind);
    const node = {
      index: nodes.length,
      skill: raw.skill,
      key: raw.id ?? null,
      name: raw.name || "",
      stats: raw.stats ?? [],
      choices: (raw.variantEffects ?? []).map((effect) => effect.stats ?? []).filter((lines) => lines.length),
      flavour: raw.flavourText ?? null,
      kind,
      x: raw.x,
      y: raw.y,
      group: raw.group,
      ascendancy: raw.ascendancyId || null,
      classStarts: raw.classStartIndex ?? null,
      attribute: Boolean(raw.isGenericAttribute),
      choiceOption: Boolean(raw.isMultipleChoiceOption),
      hidden: kind === "mastery" || (Boolean(raw.ascendancyId) && !raw.name),
      icon: nodeIcon(frames, kind, raw.icon),
      frames: family ? FRAME_KEYS[family].map((key) => frames.get(key) ?? null) : null,
      backing: BACKING_KEYS[family] ? frames.get(BACKING_KEYS[family]) ?? null : null,
      effect: raw.activeEffectImage ? frames.get(`masteryEffectActive:${raw.activeEffectImage}`) ?? null : null,
      radius: 0,
      neighbors: [],
    };
    const outer = node.frames?.[0] ?? node.icon ?? null;
    node.radius = outer ? Math.max(outer.worldW, outer.worldH) / 2 : 0;
    nodes.push(node);
    bySkill.set(node.skill, node.index);
    if (node.key) byKey.set(node.key, node.index);
  }

  const lineWidth = line?.widthWorld ?? 43;
  const edges = [];
  const linked = new Set();
  for (const raw of treeLinks(data)) {
    const ia = bySkill.get(Number(raw.from));
    const ib = bySkill.get(Number(raw.to));
    if (ia === undefined || ib === undefined || ia === ib) continue;
    const a = nodes[ia];
    const b = nodes[ib];
    if (a.kind === "mastery" || b.kind === "mastery") continue;
    const pair = ia < ib ? `${ia}:${ib}` : `${ib}:${ia}`;
    if (linked.has(pair)) continue;
    linked.add(pair);
    a.neighbors.push(ib);
    b.neighbors.push(ia);
    const drawn = a.ascendancy === b.ascendancy && a.kind !== "classStart" && b.kind !== "classStart" && !a.hidden && !b.hidden;
    if (!drawn) continue;
    const arc = Number.isFinite(raw.orbitX) && Number.isFinite(raw.orbitY) ? arcGeometry(a, b, raw.orbitX, raw.orbitY) : null;
    const pad = lineWidth / 2;
    const bounds = arc
      ? arcBounds(arc, pad)
      : [Math.min(a.x, b.x) - pad, Math.min(a.y, b.y) - pad, Math.max(a.x, b.x) + pad, Math.max(a.y, b.y) + pad];
    edges.push({ index: edges.length, a: ia, b: ib, arc, bounds, length: arc ? arc.r * arc.span : Math.hypot(b.x - a.x, b.y - a.y) });
  }

  for (const node of nodes) {
    if (!node.neighbors.length && node.kind !== "mastery") node.hidden = true;
  }

  const byName = new Map();
  for (const strong of [true, false]) {
    for (const node of nodes) {
      if ((node.kind === "notable" || node.kind === "keystone") !== strong || !node.icon || !node.name) continue;
      const name = node.name.toLowerCase();
      if (!byName.has(name)) byName.set(name, node.index);
    }
  }

  const classes = (data.classes ?? []).map((raw, classIndex) => ({
    index: classIndex,
    name: raw.name,
    overridePairs: raw.overridePairs && !Array.isArray(raw.overridePairs) ? raw.overridePairs : null,
    ascendancies: (raw.ascendancies ?? [])
      .map((asc, slot) => asc && {
        id: asc.id,
        name: asc.name,
        position: slot + 1,
        offsetX: asc.offsetX ?? 0,
        offsetY: asc.offsetY ?? 0,
        overridePairs: asc.overridePairs && !Array.isArray(asc.overridePairs) ? asc.overridePairs : null,
      })
      .filter(Boolean),
  }));

  const startByClass = new Map();
  for (const node of nodes) {
    for (const classIndex of node.classStarts ?? []) startByClass.set(classIndex, node.index);
  }

  const ascendancyStart = new Map();
  for (const node of nodes) if (node.kind === "ascStart") ascendancyStart.set(node.ascendancy, node.index);

  const variants = new Map();
  for (const cls of classes) {
    for (const asc of cls.ascendancies) {
      if (!asc.overridePairs) continue;
      const swaps = new Map();
      let base = null;
      for (const [from, to] of Object.entries(asc.overridePairs)) {
        const index = bySkill.get(Number(from));
        const raw = data.skillOverrides?.[String(to)];
        if (index === undefined || !raw) continue;
        const node = nodes[index];
        base ??= node.ascendancy;
        swaps.set(index, {
          ...node,
          key: raw.id ?? node.key,
          name: raw.name || node.name,
          stats: raw.stats ?? node.stats,
          flavour: raw.flavourText ?? node.flavour,
          icon: nodeIcon(frames, node.kind, raw.icon) ?? node.icon,
        });
        if (Number.isFinite(raw.skill) && !bySkill.has(raw.skill)) bySkill.set(raw.skill, index);
        if (raw.id && !byKey.has(raw.id)) byKey.set(raw.id, index);
      }
      if (base && ascendancyStart.has(base)) {
        variants.set(asc.id, { base, swaps });
        ascendancyStart.set(asc.id, ascendancyStart.get(base));
      }
    }
  }

  const classVariants = new Map();
  for (const cls of classes) {
    if (!cls.overridePairs) continue;
    const swaps = new Map();
    for (const [from, to] of Object.entries(cls.overridePairs)) {
      const index = bySkill.get(Number(from));
      const raw = data.skillOverrides?.[String(to)];
      if (index === undefined || !raw) continue;
      const node = nodes[index];
      swaps.set(index, {
        ...node,
        key: raw.id ?? node.key,
        name: raw.name || node.name,
        stats: raw.stats ?? node.stats,
        flavour: raw.flavourText ?? node.flavour,
        icon: nodeIcon(frames, node.kind, raw.icon) ?? node.icon,
      });
      if (Number.isFinite(raw.skill) && !bySkill.has(raw.skill)) bySkill.set(raw.skill, index);
      if (raw.id && !byKey.has(raw.id)) byKey.set(raw.id, index);
    }
    if (swaps.size) classVariants.set(cls.name, swaps);
  }

  const artClasses = new Map();
  for (const cls of classes) {
    if (!cls.ascendancies.length) continue;
    if (!artClasses.has(cls.name)) artClasses.set(cls.name, cls);
  }

  const ascendancyArt = [];
  for (const cls of artClasses.values()) {
    for (const asc of cls.ascendancies) {
      const start = ascendancyStart.get(asc.id);
      if (start === undefined) continue;
      const frame = classArt(frames, cls.name, asc.position);
      if (!frame) continue;
      ascendancyArt.push({
        ascendancy: asc.id,
        name: asc.name,
        className: cls.name,
        frame,
        x: nodes[start].x + asc.offsetX,
        y: nodes[start].y + asc.offsetY,
      });
    }
  }

  const ascendancyNames = new Map();
  for (const cls of classes) for (const asc of cls.ascendancies) ascendancyNames.set(asc.id, asc.name);

  const effects = nodes.filter((node) => node.effect);
  const groupMembers = new Map();
  for (const node of nodes) {
    if (node.hidden || node.kind === "classStart") continue;
    const list = groupMembers.get(node.group);
    if (list) list.push(node.index);
    else groupMembers.set(node.group, [node.index]);
  }

  return {
    nodes,
    edges,
    sheets,
    frames,
    disabled,
    bySkill,
    byKey,
    byName,
    classes,
    startByClass,
    ascendancyStart,
    ascendancyArt,
    ascendancyNames,
    variants,
    classVariants,
    effects,
    groupMembers,
    lineWidth,
    line,
    centerCircle: [frames.get("startNode:MainCircle") ?? null, frames.get("startNode:MainCircleActive") ?? null],
    backgroundTile: frames.get("background:Background2") ?? null,
    bounds: { minX: data.min_x, minY: data.min_y, maxX: data.max_x, maxY: data.max_y },
    classArt: (className) => classArt(frames, className, 0),
    attributeIcons: new Map(Object.entries(ATTRIBUTE_CHOICES).map(([choice, { icon }]) => [choice, frames.get(`normalActive:Art/2DArt/SkillIcons/passives/${icon}.png`) ?? null])),
  };
}

export function classIndexFor(model, name) {
  if (!name) return null;
  const wanted = name.trim().toLowerCase();
  for (const cls of model.classes) {
    if (cls.name.toLowerCase() === wanted) return cls.index;
    if (cls.ascendancies.some((asc) => asc.name?.toLowerCase() === wanted || asc.id?.toLowerCase() === wanted)) return cls.index;
  }
  return null;
}

export function nodeView(model, index, ascendancy, className) {
  return model.variants.get(ascendancy)?.swaps.get(index)
    ?? model.classVariants?.get(className)?.get(index)
    ?? model.nodes[index];
}

export function attributeChoices(model, build) {
  const choices = new Map();
  for (const [skill, choice] of Object.entries(build?.passiveAttributes ?? {})) {
    const index = model.bySkill.get(Number(skill));
    if (index !== undefined && model.nodes[index].attribute && ATTRIBUTE_CHOICES[choice]) choices.set(index, choice);
  }
  return choices;
}

export function choiceName(choice) {
  return ATTRIBUTE_CHOICES[choice]?.name ?? null;
}

export function drawnAscendancy(model, ascendancy) {
  return model.variants.get(ascendancy)?.base ?? ascendancy;
}

export function ascendancyIdFor(model, name) {
  if (!name) return null;
  const wanted = name.trim().toLowerCase();
  for (const [id, label] of model.ascendancyNames) if (label?.toLowerCase() === wanted || id.toLowerCase() === wanted) return id;
  return null;
}
