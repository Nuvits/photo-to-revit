import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";

// Claude sees images at most ~1568 px on the long edge / ~1.15 MP, so we work at that size:
// every pixel coordinate the tools accept or return refers to this "working image".
const MAX_EDGE = 1568;
const MAX_PIXELS = 1_150_000;

const store = new Map();

export async function getImage(p) {
  if (!p) throw new Error("path is required");
  const abs = path.resolve(p);
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    throw new Error(`Image not found: ${abs}`);
  }
  const cached = store.get(abs);
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached;

  const { data, info } = await sharp(abs).rotate().png().toBuffer({ resolveWithObject: true });
  const scale = Math.min(1, MAX_EDGE / Math.max(info.width, info.height), Math.sqrt(MAX_PIXELS / (info.width * info.height)));
  const width = Math.round(info.width * scale);
  const height = Math.round(info.height * scale);
  const buf = scale < 1 ? await sharp(data).resize(width, height).png().toBuffer() : data;

  const entry = { abs, mtimeMs: stat.mtimeMs, buf, width, height, origWidth: info.width, origHeight: info.height, scale, calib: null };
  store.set(abs, entry);
  return entry;
}

export async function renderJpeg(entry, svg) {
  let img = sharp(entry.buf);
  if (svg) img = img.composite([{ input: Buffer.from(svg), top: 0, left: 0 }]);
  return (await img.jpeg({ quality: 85 }).toBuffer()).toString("base64");
}

export async function fileToJpeg(file, maxEdge = MAX_EDGE) {
  const buf = await sharp(file).resize(maxEdge, maxEdge, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
  return buf.toString("base64");
}

/** Raw RGB pixels of the working image (cached). */
async function getRaw(entry) {
  if (!entry.raw) {
    const { data, info } = await sharp(entry.buf).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    entry.raw = { data, w: info.width, h: info.height, ch: info.channels };
  }
  return entry.raw;
}

function insidePolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

const hex = (rgb) => "#" + rgb.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("").toUpperCase();

/**
 * Representative color of a polygon in the working image.
 * Median per channel (robust to highlights, reflections and small objects inside the region).
 */
export async function sampleColor(entry, polygon) {
  const raw = await getRaw(entry);
  const xs = polygon.map((p) => p[0]), ys = polygon.map((p) => p[1]);
  const x0 = Math.max(0, Math.floor(Math.min(...xs))), x1 = Math.min(raw.w - 1, Math.ceil(Math.max(...xs)));
  const y0 = Math.max(0, Math.floor(Math.min(...ys))), y1 = Math.min(raw.h - 1, Math.ceil(Math.max(...ys)));
  const step = Math.max(1, Math.floor(Math.sqrt(((x1 - x0 + 1) * (y1 - y0 + 1)) / 40000)));
  const ch = [[], [], []];
  const sum = [0, 0, 0];
  for (let y = y0; y <= y1; y += step)
    for (let x = x0; x <= x1; x += step) {
      if (!insidePolygon(x + 0.5, y + 0.5, polygon)) continue;
      const i = (y * raw.w + x) * raw.ch;
      for (let c = 0; c < 3; c++) {
        ch[c].push(raw.data[i + c]);
        sum[c] += raw.data[i + c];
      }
    }
  const n = ch[0].length;
  if (!n) return null;
  const median = ch.map((a) => a.sort((p, q) => p - q)[a.length >> 1]);
  return { hex: hex(median), mean: hex(sum.map((s) => s / n)), pixels: n };
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const r1 = (n) => Math.round(n * 10) / 10;

/** Tiny SVG builder for drawing on top of the working image. */
export class Overlay {
  constructor(width, height) {
    this.w = width;
    this.h = height;
    this.parts = [];
  }

  grid(step = 100) {
    const c = "rgba(255,230,0,0.45)";
    for (let x = step; x < this.w; x += step) {
      this.parts.push(`<line x1="${x}" y1="0" x2="${x}" y2="${this.h}" stroke="${c}" stroke-width="1"/>`);
      this.text([x + 2, 12], String(x), "#ffe600", 11);
    }
    for (let y = step; y < this.h; y += step) {
      this.parts.push(`<line x1="0" y1="${y}" x2="${this.w}" y2="${y}" stroke="${c}" stroke-width="1"/>`);
      this.text([2, y - 3], String(y), "#ffe600", 11);
    }
  }

  line(a, b, color = "#ff3b30", width = 2, dash = null) {
    const d = dash ? ` stroke-dasharray="${dash}"` : "";
    this.parts.push(
      `<line x1="${r1(a[0])}" y1="${r1(a[1])}" x2="${r1(b[0])}" y2="${r1(b[1])}" stroke="${color}" stroke-width="${width}"${d} stroke-linecap="round"/>`
    );
  }

  polygon(points, color = "#34c759", fillOpacity = 0.15) {
    const pts = points.map((p) => `${r1(p[0])},${r1(p[1])}`).join(" ");
    this.parts.push(`<polygon points="${pts}" fill="${color}" fill-opacity="${fillOpacity}" stroke="${color}" stroke-width="2"/>`);
  }

  point(p, color = "#ff3b30", label = null) {
    this.parts.push(`<circle cx="${r1(p[0])}" cy="${r1(p[1])}" r="5" fill="${color}" stroke="black" stroke-width="1.5"/>`);
    if (label != null && label !== "") this.text([p[0] + 8, p[1] - 6], label, color);
  }

  text(p, text, color = "#ffffff", size = 13) {
    const common = `x="${r1(p[0])}" y="${r1(p[1])}" font-family="Arial, Helvetica, sans-serif" font-size="${size}" font-weight="bold"`;
    this.parts.push(`<text ${common} stroke="black" stroke-width="3">${esc(text)}</text>`);
    this.parts.push(`<text ${common} fill="${color}">${esc(text)}</text>`);
  }

  toString() {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${this.w}" height="${this.h}" viewBox="0 0 ${this.w} ${this.h}">${this.parts.join("")}</svg>`;
  }
}
