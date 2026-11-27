// Synthetic camera test: project a known room, then recover measurements from the pixels alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { calibrate, pointOnPlane, verticalHeight, pointOnWall, project, cross, unit, dot, sceneEdges } from "../src/geometry.js";

const W = 1400, H = 800;

function makeCamera({ height = 1.6, yawDeg = 25, pitchDeg = -8, rollDeg = 0, hfovDeg = 75, pp = [W / 2, H / 2] }) {
  const y = (yawDeg * Math.PI) / 180, p = (pitchDeg * Math.PI) / 180, r = (rollDeg * Math.PI) / 180;
  const fwd = [Math.cos(p) * Math.cos(y), Math.cos(p) * Math.sin(y), Math.sin(p)];
  let right = unit(cross(fwd, [0, 0, 1]));
  let down = cross(fwd, right);
  // roll around the forward axis
  const r2 = right.map((v, i) => Math.cos(r) * v + Math.sin(r) * down[i]);
  const d2 = down.map((v, i) => -Math.sin(r) * right[i] + Math.cos(r) * v);
  right = r2; down = d2;
  const f = W / 2 / Math.tan((hfovDeg * Math.PI) / 360);
  const C = [0, 0, height];
  return (P) => {
    const d = [P[0] - C[0], P[1] - C[1], P[2] - C[2]];
    const c = [dot(d, right), dot(d, down), dot(d, fwd)];
    return [pp[0] + (f * c[0]) / c[2], pp[1] + (f * c[1]) / c[2]];
  };
}

const seg = (pr, A, B) => [...pr(A), ...pr(B)];

// a 3 m tall room corner ahead of the camera
function scenario(pr) {
  return {
    width: W,
    height: H,
    lines_x: [seg(pr, [4, 3, 0], [12, 3, 0]), seg(pr, [4, 3, 3], [12, 3, 3]), seg(pr, [5, -2, 0], [12, -2, 0])],
    lines_y: [seg(pr, [12, -2, 0], [12, 3, 0]), seg(pr, [12, -2, 3], [12, 3, 3])],
    lines_z: [seg(pr, [12, 3, 0], [12, 3, 3]), seg(pr, [12, -2, 0], [12, -2, 3]), seg(pr, [6, 3, 0], [6, 3, 3])],
    reference: { bottom: pr([8, 3, 0]), top: pr([8, 3, 3]), height_m: 3 },
  };
}

function checkMeasurements(cam, pr, tol) {
  const fp = pr([10, -1, 0]);
  const P = pointOnPlane(cam, fp[0], fp[1], 0);
  assert.ok(Math.abs(P[0] - 10) < tol && Math.abs(P[1] + 1) < tol, `floor point ${P}`);

  const door = verticalHeight(cam, pr([6, 3, 0]), pr([6, 3, 2.1]), 0);
  assert.ok(Math.abs(door.height - 2.1) < tol, `door height ${door.height}`);

  const ceil = pr([9, 0, 3]);
  const Q = pointOnPlane(cam, ceil[0], ceil[1], 3);
  assert.ok(Math.abs(Q[0] - 9) < tol && Math.abs(Q[1]) < tol, `ceiling point ${Q}`);

  const win = pr([8, 3, 1.2]);
  const R = pointOnWall(cam, win[0], win[1], [4, 3], [12, 3]);
  assert.ok(Math.abs(R[0] - 8) < tol && Math.abs(R[2] - 1.2) < tol, `wall point ${R}`);

  const back = project(cam, [10, -1, 0]);
  assert.ok(Math.hypot(back[0] - fp[0], back[1] - fp[1]) < 1, "reprojection");
}

test("three vanishing points, focal computed, with roll", () => {
  const pr = makeCamera({ rollDeg: 3 });
  const { cam, report } = calibrate(scenario(pr));
  assert.ok(Math.abs(report.hfov_deg - 75) < 0.5, `fov ${report.hfov_deg}`);
  assert.ok(Math.abs(report.camera_height_m - 1.6) < 0.01, `H ${report.camera_height_m}`);
  assert.ok(Math.abs(report.pitch_deg + 8) < 0.3, `pitch ${report.pitch_deg}`);
  checkMeasurements(cam, pr, 0.02);
});

test("two horizontal directions only (no verticals)", () => {
  const pr = makeCamera({});
  const s = scenario(pr);
  delete s.lines_z;
  const { cam, report } = calibrate(s);
  assert.ok(Math.abs(report.camera_height_m - 1.6) < 0.01);
  checkMeasurements(cam, pr, 0.02);
});

test("one direction + known FOV, zero roll assumed", () => {
  const pr = makeCamera({ yawDeg: 10, pitchDeg: -3 });
  const s = scenario(pr);
  delete s.lines_y;
  delete s.lines_z;
  s.fov_deg = 75;
  const { cam, report } = calibrate(s);
  assert.ok(Math.abs(report.camera_height_m - 1.6) < 0.01, `H ${report.camera_height_m}`);
  checkMeasurements(cam, pr, 0.02);
});

test("cropped image: off-center principal point, given and taken from the vanishing point", () => {
  const pp = [930, 330]; // a crop that cut away the left and bottom of the frame
  const pr = makeCamera({ yawDeg: 0, pitchDeg: 0, pp });
  const s = scenario(pr);
  delete s.lines_y;
  s.fov_deg = 75;

  // wrong (centered) principal point skews the room
  const bad = calibrate(s);
  const fp = pr([10, -1, 0]);
  const Pbad = pointOnPlane(bad.cam, fp[0], fp[1], 0);
  assert.ok(Math.hypot(Pbad[0] - 10, Pbad[1] + 1) > 0.3, "centered principal point should be visibly wrong");

  for (const principal_point of [pp, "vanishing_point_x"]) {
    const { cam, report } = calibrate({ ...s, principal_point });
    assert.ok(Math.abs(report.camera_height_m - 1.6) < 0.01, `H ${report.camera_height_m}`);
    assert.ok(Math.abs(report.view_yaw_from_x_deg) < 0.2, `yaw ${report.view_yaw_from_x_deg}`);
    checkMeasurements(cam, pr, 0.02);
  }
});

test("scene wireframe covers every element type", () => {
  const edges = sceneEdges({
    walls: [{ start: [0, 0], end: [4, 0], height: 3 }],
    floors: [{ boundary: [[0, 0], [4, 0], [4, 4]], top: 0 }],
    boxes: [{ center: [1, 1], size: [1, 1, 1] }],
    extrusions: [{ profile: [[0, 0], [1, 0], [1, 1]], height: 2 }],
    profile_extrusions: [{ start: [0, 0, 0], end: [0, 10, 0], profile: [[-1, 0], [1, 0], [0, 2]] }],
    cylinders: [{ center: [2, 2], radius: 0.3, height: 3 }],
    stairs: [{ start: [0, 0], direction_deg: 90, width: 1.2, rise: 1, run: 2, steps: 4 }],
  });
  assert.equal(edges.length, 12 + 9 + 12 + 9 + 9 + 52 + 48);
});

test("scene wireframe for soft and curved shapes", () => {
  const edges = sceneEdges({
    rounded_boxes: [{ center: [0, 0], size: [2, 0.8, 0.4] }],
    spheres: [{ center: [0, 0, 1], radius: 0.2 }],
    revolves: [{ center: [0, 0], profile: [[0, 0], [0.3, 0], [0.35, 0.5], [0, 0.5]] }],
    sweeps: [{ path: [[0, 0, 0], [2, 0, 0], [2, 2, 0]], closed: true, profile: [[0, 0], [0.05, 0], [0.05, 0.1], [0, 0.1]] }],
  });
  // box 12, sphere 3 rings x 24, revolve 2 rings x 24 + 4 profiles x 4, sweep 3 segments x 12
  assert.equal(edges.length, 12 + 72 + 48 + 16 + 36);
  for (const [P, Q] of edges) assert.ok([...P, ...Q].every(Number.isFinite));
});
