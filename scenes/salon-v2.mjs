// Detailed living-room scene measured from test-images/salon.webp (calibrated on salon-ortali.png).
// World: camera at (0, 0, 1.14), +X toward the back wall, +Y to the left, Z up, meters.
//
//   node scenes/salon-v2.mjs            -> writes scenes/salon-v2.json
//   node scenes/salon-v2.mjs --send     -> also builds it in Revit (RevitMcpBridge on localhost:8765)
//   node scenes/salon-v2.mjs --capture  -> also renders it from the photo's camera
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

// Colors sampled from the photo with sample_colors
const C = {
  wall: "#B09F93", panel: "#C0B4AD", trim: "#CDBFB6", ceiling: "#E2DAD5", floor: "#7E695F",
  fabric: "#7E7A7A", fabricLight: "#8F8F93", pillowL: "#7C6E60", pillowR: "#847973", plinth: "#A39A92",
  chair: "#6B2B36", chairFrame: "#EDE8E2", marble: "#CAC2BD", relief: "#DBD2CB", plant: "#615536",
  leafDark: "#4E5A33", pot: "#D9D2C5", brass: "#9C8452", glow: "#FEFEF7", glass: "#CFE3EA", metal: "#2A2A2A",
  porcelain: "#F7F5F2", frameWhite: "#F4F2EE",
};
const look = (material, color, extra = {}) => ({ material, color, ...extra });

const circle = (r, n = 20, cx = 0, cy = 0) =>
  Array.from({ length: n }, (_, i) => [cx + r * Math.cos((2 * Math.PI * i) / n), cy + r * Math.sin((2 * Math.PI * i) / n)]);
const ellipse = (a, b, n = 28, cy = 0) =>
  Array.from({ length: n }, (_, i) => [a * Math.cos((2 * Math.PI * i) / n), cy + b * Math.sin((2 * Math.PI * i) / n)]);
const square = (h) => [[-h, -h], [h, -h], [h, h], [-h, h]];

const scene = {
  group: "salon-v2",
  walls: [], floors: [], boxes: [], rounded_boxes: [], cylinders: [], spheres: [],
  revolves: [], sweeps: [], profile_extrusions: [],
};
const add = (kind, item) => scene[kind].push(item);

// ------------------------------------------------------------------ room
const wallLook = look("Duvar", C.wall);
add("walls", { name: "sol duvar", start: [1.0, 2.44], end: [5.78, 2.44], height: 2.95, ...wallLook, openings: [{ offset: 1.97, width: 2.4, height: 2.2 }] });
add("walls", { name: "sag duvar", start: [1.0, -1.74], end: [5.78, -1.74], height: 2.95, ...wallLook, openings: [{ offset: 2.6, width: 0.85, height: 2.2 }] });
add("walls", { name: "arka duvar", start: [5.68, -1.84], end: [5.68, 2.54], height: 2.95, ...wallLook });
const roomOutline = [[1.0, -1.64], [5.58, -1.64], [5.58, 2.34], [1.0, 2.34]];
add("floors", { name: "parke", boundary: roomOutline, top: 0, thickness: 0.15, ...look("Parke", C.floor) });
add("floors", { name: "tavan", boundary: roomOutline, bottom: 2.8, thickness: 0.15, ...look("Tavan", C.ceiling) });

// perimeter soffits with LED strips on their inner edge
for (const [name, y, ledY] of [["sol", 2.19, 2.035], ["sag", -1.49, -1.335]]) {
  add("boxes", { name: `asma tavan ${name}`, center: [3.29, y], size: [4.58, 0.3, 0.12], base: 2.68, ...look("Tavan", C.ceiling) });
  add("boxes", { name: `led serit ${name}`, center: [3.29, ledY], size: [4.58, 0.015, 0.02], base: 2.66, ...look("LED", C.glow) });
}

// skirting along the three walls
add("sweeps", {
  name: "supurgelik",
  path: [[1.0, 2.335, 0.05], [5.575, 2.335, 0.05], [5.575, -1.635, 0.05], [1.0, -1.635, 0.05]],
  profile: [[-0.012, -0.05], [0.012, -0.05], [0.012, 0.04], [0.004, 0.05], [-0.012, 0.05]],
  ...look("Citalar", C.trim),
});

// ------------------------------------------------------------------ back wall paneling
const X_WALL = 5.565;
const molding = [[-0.018, -0.02], [0.018, -0.02], [0.022, -0.01], [0.022, 0.01], [0.018, 0.02], [-0.018, 0.02], [-0.022, 0.01], [-0.022, -0.01]];
const moldingThin = molding.map(([u, v]) => [u * 0.6, v * 0.6]);
const frame = (name, y1, y2, z1, z2, profile) =>
  add("sweeps", {
    name, closed: true, profile, ...look("Citalar", C.trim),
    path: [[X_WALL, y1, z1], [X_WALL, y2, z1], [X_WALL, y2, z2], [X_WALL, y1, z2]],
  });
const panels = [["sol", 1.255, 1.946], ["orta", -0.347, 0.978], ["sag", -1.309, -0.629]];
for (const [name, y1, y2] of panels) {
  frame(`panel ${name} dis`, y1, y2, 0.878, 2.635, molding);
  frame(`panel ${name} ic`, y1 + 0.07, y2 - 0.07, 0.948, 2.565, moldingThin);
  frame(`alt panel ${name}`, y1, y2, 0.16, 0.66, moldingThin);
}
add("sweeps", { name: "bordur", path: [[X_WALL, -1.64, 0.762], [X_WALL, 2.34, 0.762]], profile: [[-0.02, -0.02], [0.02, -0.02], [0.02, 0.02], [-0.02, 0.02]], ...look("Citalar", C.trim) });
add("boxes", { name: "rolyef pano", center: [5.555, 0.327], size: [0.05, 0.794, 1.36], base: 1.062, ...look("Rolyef", C.relief) });

// wall sconces: brass rod, glowing glass tube, small arm
for (const [name, y] of [["sol", 1.6], ["sag", -0.993]]) {
  add("boxes", { name: `aplik cubuk ${name}`, center: [5.55, y], size: [0.012, 0.012, 0.69], base: 1.51, ...look("Pirinc", C.brass) });
  add("cylinders", { name: `aplik cam ${name}`, center: [5.5, y], radius: 0.035, height: 0.3, base: 1.74, ...look("Aplik Isik", C.glow) });
  add("boxes", { name: `aplik kol ${name}`, center: [5.525, y], size: [0.05, 0.012, 0.012], base: 2.19, ...look("Pirinc", C.brass) });
}

// ------------------------------------------------------------------ chandelier
add("boxes", { name: "avize tavan plakasi", center: [4.78, 0.4], size: [0.06, 0.45, 0.02], base: 2.78, ...look("Pirinc", C.brass) });
for (const y of [0.2, 0.6]) add("boxes", { name: "avize aski", center: [4.78, y], size: [0.006, 0.006, 0.93], base: 1.86, ...look("Pirinc", C.brass) });
add("profile_extrusions", { name: "avize cubuk", start: [4.78, 0.88, 1.85], end: [4.78, -0.14, 1.85], profile: circle(0.012, 12), ...look("Pirinc", C.brass) });
for (const [i, y] of [0.82, 0.6, 0.37, 0.14, -0.08].entries()) {
  const z = i % 2 ? 1.85 : 1.87;
  add("spheres", { name: `avize glob ${i + 1}`, center: [4.78, y, z], radius: 0.065, ...look("Cam Glob", "#DDE6EA", { transparency: 60 }) });
  add("spheres", { name: `avize ampul ${i + 1}`, center: [4.78, y, z], radius: 0.018, ...look("LED", C.glow) });
}

// ------------------------------------------------------------------ sofa (Y -0.60..1.14, X 2.82..3.72)
const fabric = look("Kumas", C.fabric);

/**
 * Throw pillow seen from the side as a lens (thick middle, thin seams), leaning back by 'tilt',
 * pushed along its width; the two end slices are smaller so the corners look pinched like a real pillow.
 * Faces -X (toward the camera); (x, y) is the middle of its bottom seam.
 */
function pillow(name, x, y, { w = 0.4, h = 0.4, t = 0.16, tilt = 25, bottom = 0.5, ...style }) {
  const tr = (tilt * Math.PI) / 180;
  const along = [-Math.sin(tr), Math.cos(tr)]; // (u = toward camera, v = up): top leans back
  const front = [Math.cos(tr), Math.sin(tr)];
  const lens = (k) => {
    const N = 12, side = [];
    for (let i = 0; i <= N; i++) {
      const s = -1 + (2 * i) / N;
      const half = ((t * k) / 2) * Math.pow(1 - s * s, 0.55) + 0.008;
      const c = [along[0] * s * (h / 2) * k, along[1] * s * (h / 2) * k];
      side.push([c, half]);
    }
    return [
      ...side.map(([c, d]) => [c[0] + front[0] * d, c[1] + front[1] * d]),
      ...side.reverse().map(([c, d]) => [c[0] - front[0] * d, c[1] - front[1] * d]),
    ];
  };
  const zc = bottom + (h / 2) * Math.cos(tr);
  const xc = x + (h / 2) * Math.sin(tr);
  const yL = y + w / 2, yR = y - w / 2, cap = 0.045;
  const slices = [
    [yL, yL - cap, 0.72],
    [yL - cap, yR + cap, 1],
    [yR + cap, yR, 0.72],
  ];
  slices.forEach(([y0, y1, k], i) =>
    add("profile_extrusions", { name: `${name} ${i + 1}`, start: [xc, y0, zc], end: [xc, y1, zc], profile: lens(k), ...style })
  );
}

add("boxes", { name: "kanepe kaide", center: [3.27, 0.27], size: [0.9, 1.74, 0.04], base: 0.2, ...look("Kaide", C.plinth) });
add("rounded_boxes", { name: "kanepe govde", center: [3.27, 0.27], size: [1.74, 0.9, 0.18], rotation_deg: 90, base: 0.24, radius: 0.03, ...fabric });
// Seat cushion side section (u = toward the camera from the back edge, v = up): rounded front at
// z 0.55 sloping down to z 0.47 at the back, as measured on the photo.
const seatSection = [[0, 0], [0.7, 0], [0.7, 0.085], [0.69, 0.11], [0.665, 0.125], [0.63, 0.13], [0.5, 0.12], [0.25, 0.08], [0, 0.05]];
for (const [i, y] of [0.63, -0.09].entries()) {
  add("profile_extrusions", { name: `oturak minder ${i + 1}`, start: [3.52, y + 0.355, 0.42], end: [3.52, y - 0.355, 0.42], profile: seatSection, ...fabric });
  add("rounded_boxes", { name: `sirt minder ${i + 1}`, center: [3.53, y], size: [0.72, 0.18, 0.38], rotation_deg: 90, base: 0.47, radius: 0.07, ...fabric });
}
add("rounded_boxes", { name: "kanepe sirt", center: [3.67, 0.27], size: [1.44, 0.1, 0.4], rotation_deg: 90, base: 0.42, radius: 0.04, ...fabric });
for (const [name, y] of [["sol", 1.065], ["sag", -0.525]])
  add("rounded_boxes", { name: `kanepe kol ${name}`, center: [3.27, y], size: [0.9, 0.15, 0.55], base: 0.24, radius: 0.05, ...fabric });
// measured on the photo: pillows stand almost upright from z 0.45 (sunk into the seat) to z 0.85
const pillowSize = { w: 0.4, h: 0.42, t: 0.18, tilt: 10, bottom: 0.45 };
pillow("kirlent sol", 3.37, 0.8, { ...pillowSize, ...look("Kirlent Bej", C.pillowL) });
pillow("kirlent sag", 3.37, -0.19, { ...pillowSize, ...look("Kirlent Gri", C.pillowR) });
for (const [name, y] of [["sol", 0.9], ["sag", -0.36]])
  add("profile_extrusions", { name: `silindir yastik ${name}`, start: [2.9, y, 0.63], end: [3.38, y, 0.63], profile: circle(0.085, 32), ...fabric });
for (const [x0, x1, y0, y1] of [[2.93, 2.88, 1.0, 1.03], [2.93, 2.88, -0.43, -0.46], [3.62, 3.67, 1.0, 1.03], [3.62, 3.67, -0.43, -0.46]])
  add("profile_extrusions", { name: "kanepe ayak", start: [x0, y0, 0.2], end: [x1, y1, 0.0], profile: square(0.018), ...look("Metal", C.metal) });

// ------------------------------------------------------------------ armchair (right, partly visible)
const fabric2 = look("Kumas Acik", C.fabricLight);
add("boxes", { name: "berjer kaide", center: [3.125, -1.185], size: [0.85, 0.83, 0.04], base: 0.2, ...look("Kaide", C.plinth) });
add("rounded_boxes", { name: "berjer govde", center: [3.125, -1.185], size: [0.83, 0.85, 0.2], rotation_deg: 90, base: 0.24, radius: 0.03, ...fabric2 });
add("rounded_boxes", { name: "berjer kol", center: [3.125, -0.86], size: [0.85, 0.18, 0.5], base: 0.24, radius: 0.05, ...fabric2 });
add("rounded_boxes", { name: "berjer minder", center: [3.0, -1.27], size: [0.6, 0.6, 0.13], rotation_deg: 90, base: 0.44, radius: 0.05, ...fabric2 });
add("rounded_boxes", { name: "berjer sirt", center: [3.47, -1.27], size: [0.66, 0.16, 0.4], rotation_deg: 90, base: 0.44, radius: 0.06, ...fabric2 });
add("profile_extrusions", { name: "berjer silindir yastik", start: [2.78, -1.07, 0.66], end: [3.3, -1.07, 0.66], profile: circle(0.09, 20), ...fabric2 });
add("profile_extrusions", { name: "berjer ayak", start: [2.8, -0.82, 0.2], end: [2.75, -0.79, 0], profile: square(0.018), ...look("Metal", C.metal) });

// ------------------------------------------------------------------ glass coffee table and objects on it
add("cylinders", { name: "sehpa cam", center: [1.46, 0.107], radius: 0.5, height: 0.012, base: 0.408, ...look("Cam", C.glass, { transparency: 75 }) });
add("revolves", { name: "sehpa ayak", center: [1.46, 0.107], profile: [[0, 0], [0.22, 0], [0.22, 0.012], [0.04, 0.03], [0.028, 0.39], [0.06, 0.408], [0, 0.408]], ...look("Metal", C.metal) });
for (const [i, [x, y]] of [[1.497, 0.527], [1.9, 0.1]].entries()) {
  add("revolves", { name: `tabak ${i + 1}`, center: [x, y], base: 0.42, profile: [[0, 0], [0.05, 0], [0.08, 0.012], [0.072, 0.014], [0.045, 0.005], [0, 0.005]], ...look("Porselen", C.porcelain) });
  add("revolves", { name: `fincan ${i + 1}`, center: [x, y], base: 0.425, profile: [[0, 0], [0.028, 0], [0.045, 0.062], [0.04, 0.062], [0.025, 0.006], [0, 0.006]], ...look("Porselen", C.porcelain) });
}
add("boxes", { name: "dergi 1", center: [1.565, -0.168], size: [0.3, 0.4, 0.03], base: 0.42, rotation_deg: -25, ...look("Dergi Siyah", "#2B2B2B") });
add("boxes", { name: "dergi 2", center: [1.56, -0.2], size: [0.28, 0.37, 0.015], base: 0.45, rotation_deg: -12, ...look("Dergi Beyaz", "#E9E6E2") });
add("boxes", { name: "dergi 3", center: [1.55, -0.24], size: [0.27, 0.35, 0.01], base: 0.465, rotation_deg: -18, ...look("Dergi Kirmizi", "#A8262E") });

// ------------------------------------------------------------------ dining table and oval-back chairs
add("boxes", { name: "yemek masasi", center: [4.7, 0.435], size: [1.0, 2.37, 0.04], base: 0.72, ...look("Mermer", C.marble) });
for (const [x, y] of [[4.3, -0.65], [4.3, 1.52], [5.1, -0.65], [5.1, 1.52]])
  add("boxes", { name: "masa ayak", center: [x, y], size: [0.06, 0.06, 0.72], ...look("Mermer", C.marble) });

const chair = (name, backX, y, facing) => {
  // facing = +1: sits on the near side looking toward +X; -1: far side looking toward -X
  const seatX = backX + facing * 0.22;
  add("rounded_boxes", { name: `${name} oturak`, center: [seatX, y], size: [0.44, 0.44, 0.07], rotation_deg: 90, base: 0.44, radius: 0.025, ...look("Bordo", C.chair) });
  for (const dx of [-0.17, 0.17]) for (const dy of [-0.17, 0.17])
    add("boxes", { name: `${name} ayak`, center: [seatX + dx, y + dy], size: [0.03, 0.03, 0.44], ...look("Sandalye Cerceve", C.chairFrame) });
  const x0 = backX - 0.03, x1 = backX + 0.03;
  add("profile_extrusions", { name: `${name} sirt cerceve`, start: [x0, y, 0.73], end: [x1, y, 0.73], profile: ellipse(0.22, 0.26), holes: [ellipse(0.19, 0.23)], ...look("Sandalye Cerceve", C.chairFrame) });
  add("profile_extrusions", { name: `${name} sirt`, start: [backX - 0.02, y, 0.73], end: [backX + 0.02, y, 0.73], profile: ellipse(0.195, 0.235), ...look("Bordo", C.chair) });
};
[[4.07, 0.86], [4.07, 0.33], [4.07, -0.26]].forEach(([x, y], i) => chair(`sandalye ${i + 1}`, x, y, 1));
[[5.28, 0.94], [5.28, -0.1]].forEach(([x, y], i) => chair(`sandalye ${i + 4}`, x, y, -1));

// ------------------------------------------------------------------ plant in the back-right corner
add("revolves", { name: "saksi", center: [5.2, -1.04], profile: [[0, 0], [0.16, 0], [0.21, 0.42], [0.19, 0.42], [0.145, 0.03], [0, 0.03]], ...look("Saksi", C.pot) });
add("cylinders", { name: "toprak", center: [5.2, -1.04], radius: 0.185, height: 0.02, base: 0.38, ...look("Toprak", "#3B2F27") });
for (const [x, y, z, r, col] of [
  [5.2, -1.04, 1.05, 0.28, C.plant], [5.08, -0.82, 0.92, 0.22, C.leafDark], [5.28, -1.3, 0.95, 0.22, C.leafDark],
  [5.15, -1.0, 1.3, 0.2, C.plant], [5.25, -0.7, 1.12, 0.16, C.plant], [5.12, -1.32, 1.22, 0.15, C.plant],
])
  add("spheres", { name: "bitki yaprak", center: [x, y, z], radius: r, ...look(col === C.plant ? "Bitki" : "Bitki Koyu", col) });
add("cylinders", { name: "bitki govde", center: [5.2, -1.04], radius: 0.02, height: 0.7, base: 0.4, ...look("Bitki Koyu", C.leafDark) });

// ------------------------------------------------------------------ sliding glass door on the left wall
add("boxes", { name: "surgulu cam", center: [4.17, 2.44], size: [2.4, 0.02, 2.2], ...look("Cam", C.glass, { transparency: 75 }) });
add("sweeps", { name: "kapi kasasi", path: [[2.97, 2.40, 0], [2.97, 2.40, 2.2], [5.37, 2.40, 2.2], [5.37, 2.40, 0]], profile: [[-0.03, -0.04], [0.03, -0.04], [0.03, 0.04], [-0.03, 0.04]], ...look("Dograma", C.frameWhite) });
add("boxes", { name: "kayit orta", center: [4.17, 2.44], size: [0.06, 0.1, 2.2], ...look("Dograma", C.frameWhite) });
add("boxes", { name: "esik", center: [4.17, 2.44], size: [2.4, 0.16, 0.03], ...look("Dograma", C.frameWhite) });

// ------------------------------------------------------------------ output
for (const k of Object.keys(scene)) if (Array.isArray(scene[k]) && !scene[k].length) delete scene[k];
const out = path.join(here, "salon-v2.json");
fs.writeFileSync(out, JSON.stringify(scene, null, 1));
const count = Object.values(scene).filter(Array.isArray).reduce((n, a) => n + a.length, 0);
console.log(`wrote ${out} (${count} elements)`);

async function revit(command, args) {
  const res = await fetch("http://localhost:8765/", { method: "POST", body: JSON.stringify({ command, args }), signal: AbortSignal.timeout(300000) });
  const json = await res.json();
  if (!json.ok) throw new Error(json.error);
  return json.result;
}

if (process.argv.includes("--send")) {
  const r = await revit("build", scene);
  console.log(JSON.stringify({ group: r.group, created: r.created_count, replaced: r.replaced_elements, warnings: r.warnings }, null, 1));
}
if (process.argv.includes("--capture")) {
  // camera from the calibration of salon-ortali.png (f = 888.2 px, optical center at the vanishing point)
  const base = { eye: [0, 0, 1.14], target: [10, 0.052, 1.14], up: [0, 0, 1], width_px: 1200, crop_tan: { left: -0.5635, right: 0.4091, bottom: -0.6463, top: 0.6138 } };
  for (const style of ["shaded", "realistic"]) {
    const r = await revit("capture_view", { ...base, style });
    console.log(`${style}: ${r.path}`);
  }
}
