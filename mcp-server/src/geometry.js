// Single-view metrology: recover a pinhole camera from vanishing points plus one known
// vertical height, then turn image pixels into world coordinates (meters).
//
// Conventions
//   image:  u to the right, v down, origin top-left, in working-image pixels
//   camera: x right, y down, z forward
//   world:  Z up, floor is Z = 0, camera sits at (0, 0, H)
//           X follows the "lines_x" direction (pointing away from the camera),
//           Y = Z x X (so X, Y, Z is right-handed)

export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
export const len = (a) => Math.hypot(a[0], a[1], a[2]);
export function unit(a) {
  const n = len(a);
  if (n < 1e-12) throw new Error("zero-length vector");
  return mul(a, 1 / n);
}
const DEG = 180 / Math.PI;

/** Eigen-decomposition of a symmetric 3x3 matrix (Jacobi). Returns eigenvectors as columns. */
export function eigSym3(A) {
  const a = A.map((r) => r.slice());
  const v = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  for (let sweep = 0; sweep < 60; sweep++) {
    const off = a[0][1] ** 2 + a[0][2] ** 2 + a[1][2] ** 2;
    if (off < 1e-24) break;
    for (const [p, q] of [
      [0, 1],
      [0, 2],
      [1, 2],
    ]) {
      if (Math.abs(a[p][q]) < 1e-18) continue;
      const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = (theta >= 0 ? 1 : -1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1);
      const s = t * c;
      for (let k = 0; k < 3; k++) {
        const akp = a[k][p], akq = a[k][q];
        a[k][p] = c * akp - s * akq;
        a[k][q] = s * akp + c * akq;
      }
      for (let k = 0; k < 3; k++) {
        const apk = a[p][k], aqk = a[q][k];
        a[p][k] = c * apk - s * aqk;
        a[q][k] = s * apk + c * aqk;
      }
      for (let k = 0; k < 3; k++) {
        const vkp = v[k][p], vkq = v[k][q];
        v[k][p] = c * vkp - s * vkq;
        v[k][q] = s * vkp + c * vkq;
      }
    }
  }
  const values = [a[0][0], a[1][1], a[2][2]];
  const vectors = [0, 1, 2].map((i) => [v[0][i], v[1][i], v[2][i]]);
  return { values, vectors };
}

/**
 * Least-squares vanishing point of several image segments [u1, v1, u2, v2].
 * Returned in homogeneous, normalized coordinates h where pixel = (cx + s*h0/h2, cy + s*h1/h2).
 */
export function vanishingPoint(segments, frame) {
  if (!segments || segments.length < 2) throw new Error("need at least 2 line segments per direction");
  const { cx, cy, s } = frame;
  const A = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (const [u1, v1, u2, v2] of segments) {
    const p = [(u1 - cx) / s, (v1 - cy) / s, 1];
    const q = [(u2 - cx) / s, (v2 - cy) / s, 1];
    let l = cross(p, q);
    const n = Math.hypot(l[0], l[1]);
    if (n < 1e-12) throw new Error(`segment [${u1},${v1},${u2},${v2}] has zero length`);
    l = mul(l, 1 / n);
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) A[i][j] += l[i] * l[j];
  }
  const { values, vectors } = eigSym3(A);
  let k = 0;
  for (let i = 1; i < 3; i++) if (values[i] < values[k]) k = i;
  const h = vectors[k];
  // RMS distance (in pixels) of the vanishing point from each line, only meaningful when finite
  const rmsPx = Math.sqrt(Math.max(values[k], 0) / segments.length) * s;
  return { h, rmsPx };
}

function vpPixel(h, frame) {
  if (Math.abs(h[2]) < 1e-9) return null; // at infinity
  return [frame.cx + (frame.s * h[0]) / h[2], frame.cy + (frame.s * h[1]) / h[2]];
}

function isFinite(h) {
  return Math.abs(h[2]) > 1e-3 * Math.hypot(h[0], h[1]);
}

// The frame holds two things: (cx, cy, s) normalize pixels for the line fit, (px, py) is the
// principal point (where the optical axis hits the image; the image center unless cropped).

/** Image-plane offset from the principal point times h2: [(u-px)*h2, (v-py)*h2]. */
function offsetFromPP(h, frame) {
  return [h[0] * frame.s + (frame.cx - frame.px) * h[2], h[1] * frame.s + (frame.cy - frame.py) * h[2]];
}

/** 3D direction in camera coordinates that vanishes at h. */
function dirFromVP(h, f, frame) {
  const [a, b] = offsetFromPP(h, frame);
  return unit([a, b, f * h[2]]);
}

function focalFromPair(ha, hb, frame) {
  if (!isFinite(ha) || !isFinite(hb)) return null;
  const a = offsetFromPP(ha, frame);
  const b = offsetFromPP(hb, frame);
  const f2 = -(a[0] * b[0] + a[1] * b[1]) / (ha[2] * hb[2]);
  return f2 > 0 ? Math.sqrt(f2) : null;
}

/**
 * Calibrate the camera.
 * input: { width, height, lines_x, lines_y?, lines_z?, fov_deg?, reference?, camera_height_m? }
 *   lines_*  : arrays of [u1,v1,u2,v2] for lines that are parallel in the real world
 *              x/y = two perpendicular horizontal directions, z = vertical
 *   reference: { bottom:[u,v], top:[u,v], height_m } a vertical with known height standing on the floor
 *   principal_point: [u,v] | "vanishing_point_x" - optical center for cropped images (default: image center)
 */
export function calibrate(input) {
  const { width, height } = input;
  const frame = { cx: width / 2, cy: height / 2, s: Math.max(width, height) / 2, px: width / 2, py: height / 2 };
  const notes = [];

  const vx = vanishingPoint(input.lines_x, frame);
  const vy = input.lines_y?.length ? vanishingPoint(input.lines_y, frame) : null;
  const vz = input.lines_z?.length ? vanishingPoint(input.lines_z, frame) : null;

  // ---- principal point
  const pp = input.principal_point;
  if (Array.isArray(pp)) {
    [frame.px, frame.py] = pp;
  } else if (pp === "vanishing_point_x") {
    const p = vpPixel(vx.h, frame);
    if (!p || !isFinite(vx.h)) throw new Error("principal_point 'vanishing_point_x' needs lines_x that converge inside or near the image.");
    [frame.px, frame.py] = p;
    notes.push("Principal point set to the lines_x vanishing point: assumes the camera looks straight along lines_x (one-point perspective).");
  }
  const offCenter = Math.hypot(frame.px - width / 2, frame.py - height / 2);
  if (offCenter > 0.25 * Math.max(width, height))
    notes.push(`Principal point is ${offCenter.toFixed(0)} px from the image center - fine for a crop, but double-check it.`);

  // ---- focal length
  const fovToF = (deg) => width / 2 / Math.tan((deg * Math.PI) / 360);
  const fToFov = (f) => 2 * Math.atan(width / 2 / f) * DEG;
  let f = null;
  let focalSource = null;
  if (input.fov_deg) {
    f = fovToF(input.fov_deg);
    focalSource = `given horizontal FOV ${input.fov_deg}°`;
  } else {
    const pairs = [
      [vx, vy, "x/y vanishing points"],
      [vx, vz, "x/z vanishing points"],
      [vy, vz, "y/z vanishing points"],
    ];
    for (const [a, b, label] of pairs) {
      if (!a || !b) continue;
      const cand = focalFromPair(a.h, b.h, frame);
      if (cand && fToFov(cand) > 15 && fToFov(cand) < 150) {
        f = cand;
        focalSource = `computed from ${label}`;
        // Far-away vanishing points make the focal length (and so depth) poorly constrained.
        const dist = (h) => Math.hypot(h[0], h[1]) / Math.abs(h[2]) * frame.s;
        if (Math.max(dist(a.h), dist(b.h)) > 3 * width)
          notes.push(
            `A vanishing point is far outside the image (nearly parallel lines), so the focal length is uncertain: ` +
              `depths along the view direction may be off by ~5-15%. Pass fov_deg if the field of view is known, ` +
              `or pick lines with stronger convergence.`
          );
        break;
      }
    }
    if (!f) {
      f = fovToF(70);
      focalSource = "DEFAULT horizontal FOV 70° (not enough finite vanishing points)";
      notes.push(
        "Focal length was guessed. Give fov_deg (games are often 75-90°, phone photos ~65-70°) or add lines_y/lines_z with converging lines for a better result."
      );
    }
  }

  // ---- orientation
  const dx = dirFromVP(vx.h, f, frame);
  let up;
  if (vz) {
    up = dirFromVP(vz.h, f, frame);
  } else if (vy) {
    up = cross(dx, dirFromVP(vy.h, f, frame));
  } else {
    const c = cross(dx, [1, 0, 0]);
    up = len(c) > 0.1 ? c : sub([0, -1, 0], mul(dx, -dx[1]));
    notes.push("No vertical/second direction given: assumed the camera has no roll.");
  }
  up = unit(up);
  if (up[1] > 0) up = mul(up, -1); // world up must point up in the image

  let X = unit(sub(dx, mul(up, dot(dx, up))));
  const pointsAway = Math.abs(X[2]) > 0.05 ? X[2] < 0 : X[0] < 0;
  if (pointsAway) X = mul(X, -1);
  const Z = up;
  const Y = cross(Z, X);

  const checks = {};
  const angle = (a, b) => Math.acos(Math.min(1, Math.abs(dot(a, b)))) * DEG;
  checks.x_vs_up_deg = +angle(dx, up).toFixed(2);
  if (vy) checks.x_vs_y_deg = +angle(dx, dirFromVP(vy.h, f, frame)).toFixed(2);
  for (const [k, v] of Object.entries(checks)) {
    if (Math.abs(v - 90) > 5)
      notes.push(`${k} is ${v}° (should be ~90°). The picked lines may be wrong or the FOV is off.`);
  }

  const cam = { width, height, cx: frame.px, cy: frame.py, f, X, Y, Z, H: 1 };

  // ---- scale (camera height)
  if (input.camera_height_m) {
    cam.H = input.camera_height_m;
  } else if (input.reference) {
    const { bottom, top, height_m } = input.reference;
    const v = verticalHeight(cam, bottom, top, 0); // with H = 1
    if (!v || !(v.height > 0))
      throw new Error("Reference vertical could not be measured: bottom must be on the floor below the horizon and top above it.");
    cam.H = height_m / v.height;
  } else {
    notes.push("No reference height given: scale is arbitrary (camera height set to 1 m).");
  }

  const fw = toWorld(cam, [0, 0, 1]);
  const xr = toWorld(cam, [1, 0, 0]);
  const horizonV = Math.abs(Z[1]) > 1e-9 ? frame.py - (f * Z[2]) / Z[1] : null;

  return {
    cam,
    report: {
      image_size: [width, height],
      principal_point_px: [+frame.px.toFixed(1), +frame.py.toFixed(1)],
      focal_px: +f.toFixed(1),
      focal_source: focalSource,
      hfov_deg: +fToFov(f).toFixed(1),
      vfov_deg: +(2 * Math.atan(height / 2 / f) * DEG).toFixed(1),
      camera_height_m: +cam.H.toFixed(3),
      camera_position_m: [0, 0, +cam.H.toFixed(3)],
      pitch_deg: +(Math.asin(fw[2]) * DEG).toFixed(2),
      roll_deg: +(Math.asin(xr[2]) * DEG).toFixed(2),
      view_yaw_from_x_deg: +(Math.atan2(fw[1], fw[0]) * DEG).toFixed(2),
      horizon_v_px: horizonV == null ? null : +horizonV.toFixed(1),
      vanishing_points_px: {
        x: vpPixel(vx.h, frame)?.map((n) => +n.toFixed(1)) ?? "infinity",
        y: vy ? vpPixel(vy.h, frame)?.map((n) => +n.toFixed(1)) ?? "infinity" : null,
        z: vz ? vpPixel(vz.h, frame)?.map((n) => +n.toFixed(1)) ?? "infinity" : null,
      },
      line_fit_rms_px: {
        x: +vx.rmsPx.toFixed(2),
        y: vy ? +vy.rmsPx.toFixed(2) : null,
        z: vz ? +vz.rmsPx.toFixed(2) : null,
      },
      orthogonality_checks: checks,
      world_axes:
        "Camera stands at (0,0,H). +X runs along lines_x away from the camera, +Y is to the left of +X, +Z is up. Floor is Z=0.",
      notes,
    },
  };
}

// ---------------------------------------------------------------- projection helpers

export function toWorld(cam, c) {
  return [dot(cam.X, c), dot(cam.Y, c), dot(cam.Z, c)];
}

export function toCamera(cam, w) {
  return add(add(mul(cam.X, w[0]), mul(cam.Y, w[1])), mul(cam.Z, w[2]));
}

export function ray(cam, u, v) {
  return toWorld(cam, unit([u - cam.cx, v - cam.cy, cam.f]));
}

/** Intersection of the pixel's ray with the horizontal plane Z = z. */
export function pointOnPlane(cam, u, v, z = 0) {
  const C = [0, 0, cam.H];
  const D = ray(cam, u, v);
  if (Math.abs(D[2]) < 1e-9) return null;
  const t = (z - cam.H) / D[2];
  if (t <= 0) return null;
  return add(C, mul(D, t));
}

/** Height of a vertical segment whose bottom pixel lies on the plane Z = bottomZ. */
export function verticalHeight(cam, bottom, top, bottomZ = 0) {
  const P = pointOnPlane(cam, bottom[0], bottom[1], bottomZ);
  if (!P) return null;
  const D = ray(cam, top[0], top[1]);
  const h2 = D[0] * D[0] + D[1] * D[1];
  if (h2 < 1e-12) return null;
  const s = (D[0] * P[0] + D[1] * P[1]) / h2;
  const topZ = cam.H + s * D[2];
  return { base: P, top_z: topZ, height: topZ - bottomZ };
}

/** Intersection of the pixel's ray with the vertical plane through wall line A->B (plan coords). */
export function pointOnWall(cam, u, v, A, B) {
  const C = [0, 0, cam.H];
  const D = ray(cam, u, v);
  const n = [-(B[1] - A[1]), B[0] - A[0], 0];
  const denom = dot(n, D);
  if (Math.abs(denom) < 1e-9) return null;
  const t = dot(n, sub([A[0], A[1], 0], C)) / denom;
  if (t <= 0) return null;
  return add(C, mul(D, t));
}

/** World point -> pixel, or null when behind the camera. */
export function project(cam, P) {
  const c = toCamera(cam, sub(P, [0, 0, cam.H]));
  if (c[2] <= 1e-6) return null;
  return [cam.cx + (cam.f * c[0]) / c[2], cam.cy + (cam.f * c[1]) / c[2]];
}

/** Projects a 3D segment, clipping the part behind the camera. */
export function projectSegment(cam, P, Q, near = 0.05) {
  let a = toCamera(cam, sub(P, [0, 0, cam.H]));
  let b = toCamera(cam, sub(Q, [0, 0, cam.H]));
  if (a[2] < near && b[2] < near) return null;
  if (a[2] < near) a = add(a, mul(sub(b, a), (near - a[2]) / (b[2] - a[2])));
  if (b[2] < near) b = add(b, mul(sub(a, b), (near - b[2]) / (a[2] - b[2])));
  const px = (c) => [cam.cx + (cam.f * c[0]) / c[2], cam.cy + (cam.f * c[1]) / c[2]];
  return [px(a), px(b)];
}

// ---------------------------------------------------------------- scene -> wireframe

function prismEdges(bottom, top) {
  const edges = [];
  for (let i = 0; i < bottom.length; i++) {
    const j = (i + 1) % bottom.length;
    edges.push([bottom[i], bottom[j]], [top[i], top[j]], [bottom[i], top[i]]);
  }
  return edges;
}

const at = (pts, z) => pts.map((p) => [p[0], p[1], z]);

/** Wireframe edges (meters) for the same scene JSON that revit_build accepts. */
export function sceneEdges(scene = {}) {
  const edges = [];
  for (const w of scene.walls ?? []) {
    const [sx, sy] = w.start;
    const [ex, ey] = w.end;
    const L = Math.hypot(ex - sx, ey - sy) || 1;
    const t = (w.thickness ?? 0.2) / 2;
    const nx = (-(ey - sy) / L) * t, ny = ((ex - sx) / L) * t;
    const rect = [
      [sx + nx, sy + ny],
      [ex + nx, ey + ny],
      [ex - nx, ey - ny],
      [sx - nx, sy - ny],
    ];
    const b = w.base ?? 0;
    edges.push(...prismEdges(at(rect, b), at(rect, b + w.height)));
  }
  for (const f of scene.floors ?? []) {
    const th = f.thickness ?? 0.2;
    const top = f.top ?? (f.bottom != null ? f.bottom + th : 0);
    edges.push(...prismEdges(at(f.boundary, top - th), at(f.boundary, top)));
    for (const h of f.holes ?? []) edges.push(...prismEdges(at(h, top - th), at(h, top)));
  }
  for (const bx of scene.boxes ?? []) {
    const [cx, cy] = bx.center;
    const [sx, sy, sz] = bx.size;
    const r = ((bx.rotation_deg ?? 0) * Math.PI) / 180;
    const c = Math.cos(r), s = Math.sin(r);
    const rect = [
      [-sx / 2, -sy / 2],
      [sx / 2, -sy / 2],
      [sx / 2, sy / 2],
      [-sx / 2, sy / 2],
    ].map(([x, y]) => [cx + x * c - y * s, cy + x * s + y * c]);
    const b = bx.base ?? 0;
    edges.push(...prismEdges(at(rect, b), at(rect, b + sz)));
  }
  for (const e of scene.extrusions ?? []) {
    const b = e.base ?? 0;
    edges.push(...prismEdges(at(e.profile, b), at(e.profile, b + e.height)));
  }
  for (const pe of scene.profile_extrusions ?? []) {
    const S = pe.start, E = pe.end;
    const d = unit(sub(E, S));
    let right = cross(d, [0, 0, 1]);
    right = len(right) < 1e-6 ? [1, 0, 0] : unit(right);
    const upv = unit(cross(right, d));
    const map = (O) => (p) => add(add(O, mul(right, p[0])), mul(upv, p[1]));
    edges.push(...prismEdges(pe.profile.map(map(S)), pe.profile.map(map(E))));
  }
  for (const cy of scene.cylinders ?? []) {
    const n = 24;
    const ring = Array.from({ length: n }, (_, i) => {
      const a = (2 * Math.PI * i) / n;
      return [cy.center[0] + cy.radius * Math.cos(a), cy.center[1] + cy.radius * Math.sin(a)];
    });
    const b = cy.base ?? 0;
    const all = prismEdges(at(ring, b), at(ring, b + cy.height));
    // keep both rings, but only every 6th vertical edge
    edges.push(...all.filter((_, i) => i % 3 !== 2 || Math.floor(i / 3) % 6 === 0));
  }
  const ring = (cx, cy, r, z, n = 24) =>
    Array.from({ length: n }, (_, i) => [cx + r * Math.cos((2 * Math.PI * i) / n), cy + r * Math.sin((2 * Math.PI * i) / n), z]);
  const closedEdges = (pts) => pts.map((p, i) => [p, pts[(i + 1) % pts.length]]);
  for (const rb of scene.rounded_boxes ?? []) {
    const [cx, cy] = rb.center;
    const [sx, sy, sz] = rb.size;
    const r = ((rb.rotation_deg ?? 0) * Math.PI) / 180;
    const c = Math.cos(r), s = Math.sin(r);
    const rect = [[-sx / 2, -sy / 2], [sx / 2, -sy / 2], [sx / 2, sy / 2], [-sx / 2, sy / 2]].map(([x, y]) => [cx + x * c - y * s, cy + x * s + y * c]);
    const b = rb.base ?? 0;
    edges.push(...prismEdges(at(rect, b), at(rect, b + sz)));
  }
  for (const sp of scene.spheres ?? []) {
    const [cx, cy, cz] = sp.center;
    const n = 24;
    edges.push(...closedEdges(ring(cx, cy, sp.radius, cz, n)));
    for (const ang of [0, Math.PI / 2]) {
      const meridian = Array.from({ length: n }, (_, i) => {
        const t = (2 * Math.PI * i) / n;
        return [cx + sp.radius * Math.cos(t) * Math.cos(ang), cy + sp.radius * Math.cos(t) * Math.sin(ang), cz + sp.radius * Math.sin(t)];
      });
      edges.push(...closedEdges(meridian));
    }
  }
  for (const rv of scene.revolves ?? []) {
    const [cx, cy] = rv.center;
    const b = rv.base ?? 0;
    for (const [rr, zz] of rv.profile) if (rr > 1e-6) edges.push(...closedEdges(ring(cx, cy, rr, b + zz)));
    for (const ang of [0, Math.PI / 2, Math.PI, 1.5 * Math.PI]) {
      const pts = rv.profile.map(([rr, zz]) => [cx + rr * Math.cos(ang), cy + rr * Math.sin(ang), b + zz]);
      edges.push(...closedEdges(pts));
    }
  }
  for (const sw of scene.sweeps ?? []) {
    const path = sw.path.slice();
    if (sw.closed) path.push(path[0]);
    for (let i = 0; i + 1 < path.length; i++) {
      const S = path[i], E = path[i + 1];
      const d = unit(sub(E, S));
      let right = cross(d, [0, 0, 1]);
      right = len(right) < 1e-6 ? [1, 0, 0] : unit(right);
      const upv = unit(cross(right, d));
      const map = (O) => (p) => add(add(O, mul(right, p[0])), mul(upv, p[1]));
      edges.push(...prismEdges(sw.profile.map(map(S)), sw.profile.map(map(E))));
    }
  }
  for (const st of scene.stairs ?? []) {
    const steps = st.steps ?? Math.max(1, Math.round(st.rise / 0.17));
    const a = ((st.direction_deg ?? 0) * Math.PI) / 180;
    const dx = Math.cos(a), dy = Math.sin(a), px = -dy, py = dx;
    const w = st.width / 2, tread = st.run / steps, riser = st.rise / steps, b = st.base ?? 0;
    for (let i = 0; i < steps; i++) {
      const pt = (al, ac) => [st.start[0] + dx * al + px * ac, st.start[1] + dy * al + py * ac];
      const rect = [pt(i * tread, -w), pt((i + 1) * tread, -w), pt((i + 1) * tread, w), pt(i * tread, w)];
      edges.push(...prismEdges(at(rect, b), at(rect, b + riser * (i + 1))));
    }
  }
  return edges;
}
