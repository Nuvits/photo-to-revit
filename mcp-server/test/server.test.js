// End-to-end: start the MCP server over stdio, feed it a synthetic room image, measure it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { cross, dot, unit } from "../src/geometry.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const W = 1200, H = 800;
let client, imgPath, pr;

function camera() {
  const yaw = 0.3, pitch = -0.1, hfov = 80, Hc = 1.7;
  const fwd = [Math.cos(pitch) * Math.cos(yaw), Math.cos(pitch) * Math.sin(yaw), Math.sin(pitch)];
  const right = unit(cross(fwd, [0, 0, 1]));
  const down = cross(fwd, right);
  const f = W / 2 / Math.tan((hfov * Math.PI) / 360);
  return (P) => {
    const d = [P[0], P[1], P[2] - Hc];
    const c = [dot(d, right), dot(d, down), dot(d, fwd)];
    return [W / 2 + (f * c[0]) / c[2], H / 2 + (f * c[1]) / c[2]];
  };
}

before(async () => {
  pr = camera();
  // draw a simple 3.2 m room: back wall at x=10, side wall at y=3
  const L = (A, B, c = "white") => { const a = pr(A), b = pr(B); return `<line x1="${a[0]}" y1="${a[1]}" x2="${b[0]}" y2="${b[1]}" stroke="${c}" stroke-width="3"/>`; };
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="100%" height="100%" fill="#333"/>
    ${L([3, 3, 0], [10, 3, 0])}${L([3, 3, 3.2], [10, 3, 3.2])}${L([10, -3, 0], [10, 3, 0])}${L([10, -3, 3.2], [10, 3, 3.2])}
    ${L([10, 3, 0], [10, 3, 3.2])}${L([10, -3, 0], [10, -3, 3.2])}${L([6, 3, 0], [6, 3, 2.1], "orange")}</svg>`;
  imgPath = path.join(os.tmpdir(), "revit-image-mcp-test.png");
  await sharp(Buffer.from(svg)).png().toFile(imgPath);

  client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(here, "..", "src", "index.js")] }));
});

after(async () => {
  await client?.close();
  fs.rmSync(imgPath, { force: true });
});

const seg = (A, B) => [...pr(A), ...pr(B)];
const json = (res) => JSON.parse(res.content.find((c) => c.type === "text").text);

test("lists all tools", async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "annotate_image", "calibrate_camera", "load_image", "measure", "revit_build",
    "revit_capture_view", "revit_delete_group", "revit_model_info", "revit_status", "sample_colors",
  ]);
});

test("sample_colors reads the surface color and ignores thin lines", async () => {
  const res = await client.callTool({
    name: "sample_colors",
    arguments: { path: imgPath, regions: [{ id: "bg", rect: [20, 20, 400, 300] }, { id: "empty", rect: [5000, 5000, 5100, 5100] }] },
  });
  assert.ok(!res.isError, JSON.stringify(res.content));
  const out = json(res);
  assert.equal(out.bg.hex, "#333333");
  assert.equal(typeof out.empty, "string");
});

test("load, calibrate, measure, annotate", async () => {
  const loaded = await client.callTool({ name: "load_image", arguments: { path: imgPath } });
  assert.equal(loaded.content[0].type, "image");
  assert.deepEqual(json(loaded).working_size, [W, H]);

  const cal = await client.callTool({
    name: "calibrate_camera",
    arguments: {
      path: imgPath,
      lines_x: [seg([3, 3, 0], [10, 3, 0]), seg([3, 3, 3.2], [10, 3, 3.2])],
      lines_y: [seg([10, -3, 0], [10, 3, 0]), seg([10, -3, 3.2], [10, 3, 3.2])],
      lines_z: [seg([10, 3, 0], [10, 3, 3.2]), seg([10, -3, 0], [10, -3, 3.2])],
      reference: { bottom: pr([10, 3, 0]), top: pr([10, 3, 3.2]), height_m: 3.2 },
    },
  });
  assert.ok(!cal.isError, JSON.stringify(cal.content));
  const report = json(cal);
  assert.ok(Math.abs(report.camera_height_m - 1.7) < 0.02, `H=${report.camera_height_m}`);
  assert.ok(Math.abs(report.hfov_deg - 80) < 1, `fov=${report.hfov_deg}`);

  const m = json(await client.callTool({
    name: "measure",
    arguments: {
      path: imgPath,
      points: [{ id: "corner", at: pr([10, -3, 0]) }, { id: "ceil", at: pr([10, -3, 3.2]), z: 3.2 }],
      verticals: [{ id: "door", bottom: pr([6, 3, 0]), top: pr([6, 3, 2.1]) }],
    },
  }));
  assert.ok(Math.abs(m.points.corner[0] - 10) < 0.05 && Math.abs(m.points.corner[1] + 3) < 0.05, JSON.stringify(m));
  assert.ok(Math.abs(m.verticals.door.height - 2.1) < 0.03, JSON.stringify(m));

  const ann = await client.callTool({
    name: "annotate_image",
    arguments: { path: imgPath, floor_grid: true, scene: { walls: [{ start: [3, 3], end: [10, 3], height: 3.2 }] } },
  });
  assert.equal(ann.content[0].type, "image");
  assert.ok(json(ann).scene_edges_drawn > 0);
});

test("Revit tools fail with a clear message when Revit is not reachable", async () => {
  const res = await client.callTool({ name: "revit_status", arguments: {} });
  if (!res.isError) return; // Revit 2024 with the add-in happens to be running
  assert.match(res.content[0].text, /Revit/);
});
