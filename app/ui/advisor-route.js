import { h } from "./shared.js";
import { loadTreeModel, treeSpriteUrl } from "./tree-loader.js";

const tiles = new Map();

function nodeImage(model, node) {
  const key = node.icon?.key;
  if (!key) return null;
  if (!tiles.has(key)) {
    tiles.set(
      key,
      treeSpriteUrl(model, node.icon, 64)
        .then(async (url) => {
          if (!url) return null;
          const image = new Image();
          image.src = url;
          await image.decode();
          return image;
        })
        .catch(() => null),
    );
  }
  return tiles.get(key);
}

function draw(canvas, model, selected, owned, remove) {
  const nodes = model.nodes;
  const selectedIds = new Set(selected.map((node) => node.skill));
  const near = selected
    .flatMap((node) => node.neighbors.map((i) => nodes[i]))
    .filter((node) => owned.has(node.skill));
  const focus = [...selected, ...near];
  const xs = focus.map((node) => node.x);
  const ys = focus.map((node) => node.y);
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const ratio = window.devicePixelRatio;
  canvas.width = width * ratio;
  canvas.height = height * ratio;
  const scale = Math.min(
    width / (Math.max(...xs) - Math.min(...xs) + 510),
    height / (Math.max(...ys) - Math.min(...ys) + 510),
    0.23,
  );
  const x = width / 2 - ((Math.max(...xs) + Math.min(...xs)) * scale) / 2;
  const y = height / 2 - ((Math.max(...ys) + Math.min(...ys)) * scale) / 2;
  const ctx = canvas.getContext("2d");
  ctx.scale(ratio, ratio);
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  const visible = new Set(
    nodes
      .filter(
        (n) =>
          !n.hidden &&
          n.x * scale + x > -50 &&
          n.x * scale + x < width + 50 &&
          n.y * scale + y > -50 &&
          n.y * scale + y < height + 50,
      )
      .map((n) => n.index),
  );
  const tone = remove ? "#ff8176" : "#5de3b1";
  ctx.lineCap = "round";
  for (const edge of model.edges) {
    if (!visible.has(edge.a) && !visible.has(edge.b)) continue;
    const a = nodes[edge.a],
      b = nodes[edge.b];
    const active = (n) => selectedIds.has(n.skill) || owned.has(n.skill);
    const chosen = active(a) && active(b) && (selectedIds.has(a.skill) || selectedIds.has(b.skill));
    ctx.strokeStyle = chosen ? tone : active(a) && active(b) ? "#d9ae64" : "#363641";
    ctx.lineWidth = (chosen ? 3.5 : 1.6) / scale;
    ctx.beginPath();
    if (edge.arc) {
      const { cx, cy, r, start, span } = edge.arc;
      ctx.arc(cx, cy, r, start, start + span);
    } else {
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
    }
    ctx.stroke();
  }
  const pending = [];
  for (const i of visible) {
    const n = nodes[i];
    const chosen = selectedIds.has(n.skill);
    const allocated = owned.has(n.skill);
    const radius = Math.max(3 / scale, n.kind === "normal" ? 47 : 76);
    ctx.beginPath();
    ctx.arc(n.x, n.y, radius, 0, Math.PI * 2);
    ctx.fillStyle = chosen ? "#152d2b" : "#121316";
    ctx.fill();
    ctx.strokeStyle = chosen ? tone : allocated ? "#d9ae64" : "#55505a";
    ctx.lineWidth = (chosen ? 3 : 1.5) / scale;
    ctx.stroke();
    if (radius * scale < 6 && !chosen) continue;
    pending.push(
      nodeImage(model, n)?.then((image) => {
        if (!image || !canvas.isConnected) return;
        ctx.save();
        ctx.beginPath();
        ctx.arc(n.x, n.y, radius - 1.5 / scale, 0, Math.PI * 2);
        ctx.clip();
        ctx.globalAlpha = chosen || allocated ? 1 : 0.46;
        ctx.drawImage(image, n.x - radius, n.y - radius, 2 * radius, 2 * radius);
        ctx.restore();
      }),
    );
  }
  Promise.all(pending).then(() => {
    canvas.dataset.drawn = "true";
  });
}

function pathOrder(model, selected, owned) {
  const remaining = new Set(selected);
  const queue = selected.filter((node) =>
    node.neighbors.some((i) => owned.has(model.nodes[i].skill) && !remaining.has(model.nodes[i])),
  );
  const ordered = [];
  for (const n of queue) {
    if (!remaining.delete(n)) continue;
    ordered.push(n);
    queue.push(...n.neighbors.map((i) => model.nodes[i]).filter((next) => remaining.has(next)));
  }
  return [...ordered, ...remaining];
}

export async function showRoute(host, row, allocated) {
  const model = await loadTreeModel();
  if (!host.isConnected) return;
  const owned = new Set(Object.keys(allocated).map(Number));
  for (const [remove, ids] of [
    [true, row.removeNodes],
    [false, row.addNodes],
  ]) {
    if (!ids.length) continue;
    const nodes = ids.map((id) => model?.nodes[model.bySkill.get(id)]).filter(Boolean);
    if (nodes.length !== ids.length) {
      host.append(h("p", null, "Update the app to see this route on the latest tree."));
      continue;
    }
    const order = pathOrder(model, nodes, owned);
    if (remove) order.reverse();
    const names = order.map((n) => (n.attribute ? "Attribute" : n.name || "Passive"));
    const anchor = order[remove ? order.length - 1 : 0].neighbors
      .map((i) => model.nodes[i])
      .find((n) => owned.has(n.skill) && !ids.includes(n.skill) && n.name);
    if (!remove && anchor) names.unshift(anchor.name);
    const verb = remove ? "Refund" : anchor ? "From" : "Take";
    const canvas = h("canvas", {
      class: "ad-map",
      role: "img",
      "aria-label": verb + " " + names.join(", "),
      dataset: { row: row.id },
    });
    host.append(
      canvas,
      h("div", { class: "ad-path", dataset: { remove } }, h("strong", null, verb + " "), names.join(" → ")),
    );
    draw(canvas, model, nodes, owned, remove);
    if (remove) for (const id of ids) owned.delete(id);
  }
}
