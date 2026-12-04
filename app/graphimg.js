// Draws a Blueprint graph (from sa_layout.geometry) as a PNG so Claude and teammates can see the layout.
// Problems from the layout check are highlighted and numbered.
const { BrowserWindow } = require("electron");

const HEADER = 34, ROW = 26;
const PIN_COLOR = {
  exec: "#ffffff", bool: "#c23b3b", real: "#9ee05c", float: "#9ee05c", double: "#9ee05c", int: "#2fe0b4", int64: "#2fe0b4",
  byte: "#1d8a86", name: "#c78fff", string: "#f06fcf", text: "#e38bb0", object: "#3fa9f5", class: "#7b5cff",
  softobject: "#8fd3ff", struct: "#3d6fd6", interface: "#e8f07a", delegate: "#ff5a5a", wildcard: "#9a9a9a",
};
const HEAD = { event: "#8c2121", call: "#245c9e", pure: "#3c7a34", flow: "#5a5a5a", knot: null, var: null };
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function anchor(n, side, i) {
  const list = side === "out" ? n.outs : n.ins;
  const x = n.x + (side === "out" ? n.w : 0);
  if (n.kind === "knot" || n.kind === "var" || !list.length) return [x, n.y + n.h / 2];
  const top = n.kind === "pure" && n.h <= 60 ? 12 : HEADER;
  return [x, Math.min(n.y + top + ROW * i + ROW / 2, n.y + n.h - 6)];
}

// Pick the region to draw: the whole graph if it fits at a readable zoom, else the area around the focus nodes.
function viewBox(geo, focusNames) {
  const box = (ns, pad) => {
    if (!ns.length) return null;
    const x0 = Math.min(...ns.map((n) => n.x)) - pad, y0 = Math.min(...ns.map((n) => n.y)) - pad;
    const x1 = Math.max(...ns.map((n) => n.x + n.w)) + pad, y1 = Math.max(...ns.map((n) => n.y + n.h)) + pad;
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  };
  const all = [...geo.nodes, ...geo.comments];
  const whole = box(all, 60) || { x: 0, y: 0, w: 800, h: 500 };
  const fit = Math.min(1, 1800 / whole.w, 1200 / whole.h);
  if (fit >= 0.55 || !focusNames.size) return { ...whole, scale: Math.max(fit, 0.25) };
  const f = box(geo.nodes.filter((n) => focusNames.has(n.name)), 420) || whole;
  return { ...f, scale: Math.max(0.35, Math.min(1, 1800 / f.w, 1200 / f.h)) };
}

function svgFor(geo, { problems = [], focus = [], title = "" } = {}) {
  const focusNames = new Set(focus);
  const vb = viewBox(geo, focusNames);
  const W = Math.round(vb.w * vb.scale), H = Math.round(vb.h * vb.scale) + 34;
  const nodes = Object.fromEntries(geo.nodes.map((n) => [n.name, n]));
  const bad = new Map(); // node -> problem numbers
  const badWire = new Map();
  problems.forEach((p, i) => {
    for (const n of p.nodes) { if (!bad.has(n)) bad.set(n, []); bad.get(n).push(i + 1); }
    if (p.kind === "behind" || p.kind === "backward" || p.kind === "far") badWire.set(p.nodes[0] + ">" + p.nodes[1], i + 1);
  });
  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Helvetica, Arial, sans-serif">`);
  out.push(`<defs><pattern id="g16" width="${16 * vb.scale}" height="${16 * vb.scale}" patternUnits="userSpaceOnUse"><path d="M ${16 * vb.scale} 0 L 0 0 0 ${16 * vb.scale}" fill="none" stroke="#262626" stroke-width="1"/></pattern>
    <pattern id="g128" width="${128 * vb.scale}" height="${128 * vb.scale}" patternUnits="userSpaceOnUse"><rect width="100%" height="100%" fill="url(#g16)"/><path d="M ${128 * vb.scale} 0 L 0 0 0 ${128 * vb.scale}" fill="none" stroke="#0c0c0c" stroke-width="1.5"/></pattern></defs>`);
  out.push(`<rect width="${W}" height="${H}" fill="#1a1a1a"/><rect y="34" width="${W}" height="${H - 34}" fill="url(#g128)"/>`);
  out.push(`<rect width="${W}" height="34" fill="#0e1014"/><text x="12" y="22" fill="#f59a45" font-size="14" font-weight="bold">${esc(title)}</text>`);
  out.push(`<text x="${W - 12}" y="22" fill="${problems.length ? "#ff6b6b" : "#5fe39a"}" font-size="13" text-anchor="end">${problems.length ? problems.length + " layout problem" + (problems.length > 1 ? "s" : "") : "layout OK"} · orange = changed</text>`);
  out.push(`<g transform="translate(0,34) scale(${vb.scale}) translate(${-vb.x},${-vb.y})">`);

  for (const c of geo.comments) {
    // orange = a "Claude: ..." box (marks nodes Claude added), like in Unreal
    const fill = c.claude ? "rgba(255,107,20,0.10)" : "rgba(255,255,255,0.05)", head = c.claude ? "rgba(255,107,20,0.45)" : "rgba(255,255,255,0.12)";
    out.push(`<rect x="${c.x}" y="${c.y}" width="${c.w}" height="${c.h}" fill="${fill}" stroke="${c.claude ? "#ff6b14" : "#6b6b6b"}" stroke-width="1.5" rx="4"/>`);
    out.push(`<rect x="${c.x}" y="${c.y}" width="${c.w}" height="30" fill="${head}" rx="4"/>`);
    out.push(`<text x="${c.x + 10}" y="${c.y + 21}" fill="#e8e8e8" font-size="16">${esc(String(c.text).slice(0, Math.max(8, c.w / 9)))}</text>`);
  }
  for (const L of geo.links) {
    const A = nodes[L.from], B = nodes[L.to];
    if (!A || !B) continue;
    const [x1, y1] = anchor(A, "out", L.fi), [x2, y2] = anchor(B, "in", L.ti);
    const dx = Math.max(60, Math.abs(x2 - x1) / 2);
    const num = badWire.get(L.from + ">" + L.to);
    const col = num ? "#ff4d4d" : (PIN_COLOR[L.cat] || "#9a9a9a");
    out.push(`<path d="M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}" fill="none" stroke="${col}" stroke-width="${L.cat === "exec" ? 3 : 2}"${num ? ' stroke-dasharray="10 6"' : ""} opacity="${num ? 1 : 0.85}"/>`);
  }
  for (const n of geo.nodes) {
    const nums = bad.get(n.name);
    const focused = focusNames.has(n.name);
    if (n.kind === "knot") { out.push(`<circle cx="${n.x + n.w / 2}" cy="${n.y + n.h / 2}" r="7" fill="#d0d0d0"/>`); continue; }
    out.push(`<rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="7" fill="rgba(18,18,18,0.92)" stroke="${nums ? "#ff4d4d" : focused ? "#f59a45" : "#000"}" stroke-width="${nums || focused ? 4 : 1.5}"/>`);
    const head = HEAD[n.kind];
    if (head) {
      out.push(`<path d="M ${n.x} ${n.y + 7} a 7 7 0 0 1 7 -7 h ${n.w - 14} a 7 7 0 0 1 7 7 v ${HEADER - 10} h ${-n.w} z" fill="${head}"/>`);
      out.push(`<text x="${n.x + 10}" y="${n.y + 21}" fill="#fff" font-size="13" font-weight="bold">${esc(String(n.label).slice(0, Math.max(6, (n.w - 16) / 7.6)))}</text>`);
    } else {
      out.push(`<text x="${n.x + n.w / 2}" y="${n.y + n.h / 2 + 5}" fill="#eaeaea" font-size="13" text-anchor="middle">${esc(String(n.label).slice(0, Math.max(4, (n.w - 30) / 7)))}</text>`);
    }
    n.ins.forEach((cat, i) => { const [x, y] = anchor(n, "in", i); out.push(cat === "exec" ? `<path d="M ${x + 6} ${y - 6} l 8 6 l -8 6 z" fill="#fff"/>` : `<circle cx="${x + 10}" cy="${y}" r="5" fill="${PIN_COLOR[cat] || "#9a9a9a"}"/>`); });
    n.outs.forEach((cat, i) => { const [x, y] = anchor(n, "out", i); out.push(cat === "exec" ? `<path d="M ${x - 14} ${y - 6} l 8 6 l -8 6 z" fill="#fff"/>` : `<circle cx="${x - 10}" cy="${y}" r="5" fill="${PIN_COLOR[cat] || "#9a9a9a"}"/>`); });
    if (nums) {
      const label = nums.slice(0, 4).join(",");
      const bw = 12 + label.length * 9;
      out.push(`<rect x="${n.x - 8}" y="${n.y - 14}" width="${bw}" height="22" rx="11" fill="#ff4d4d"/><text x="${n.x - 8 + bw / 2}" y="${n.y + 2}" fill="#fff" font-size="14" font-weight="bold" text-anchor="middle">${label}</text>`);
    }
  }
  out.push(`</g></svg>`);
  return { svg: out.join("\n"), width: W, height: H };
}

async function renderPng(geo, opts) {
  const { svg, width, height } = svgFor(geo, opts);
  const w = new BrowserWindow({ show: false, width, height, useContentSize: true, frame: false,
    webPreferences: { offscreen: true, javascript: false, sandbox: true } });
  try {
    await w.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(
      `<!DOCTYPE html><html><body style="margin:0;background:#1a1a1a;overflow:hidden">${svg}</body></html>`));
    await new Promise((r) => setTimeout(r, 120));
    const img = await w.webContents.capturePage({ x: 0, y: 0, width, height });
    return img.toPNG();
  } finally {
    w.destroy();
  }
}

module.exports = { svgFor, renderPng };
