#!/usr/bin/env node
// Revit Image MCP: measure a photo/screenshot with single-view metrology and build the result in Revit 2024.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { calibrate, pointOnPlane, verticalHeight, pointOnWall, projectSegment, project, sceneEdges, toWorld } from "./geometry.js";
import { getImage, renderJpeg, fileToJpeg, Overlay, sampleColor } from "./images.js";
import { revit } from "./revit.js";

const INSTRUCTIONS = `
Turns a single image (photo, render, screenshot) into a 3D model in Revit 2024. Units are meters.

Workflow:
1. load_image(path) - look at the picture with its pixel grid. All pixel coordinates are in that working image.
2. Pick straight edges that are parallel in reality: lines_x (one horizontal direction, e.g. floor/ceiling edges
   running away from the camera), lines_y (the perpendicular horizontal direction), lines_z (vertical edges).
   Use long, clearly visible edges; 2-4 per direction. Check your picks with annotate_image before calibrating.
3. calibrate_camera with the user's known height (reference: bottom/top pixels of a vertical whose real height
   the user gave, e.g. a wall or floor-to-ceiling height). Inspect the returned overlay: the 1 m floor grid must
   lie flat on the floor and follow the walls. If not, fix the lines or pass fov_deg.
4. measure the corners you need: floor corners (z=0), ceiling corners (z=ceiling height), heights of verticals,
   points on walls (openings). Only model what is actually visible; stop at image borders and occlusions.
5. Compose a scene (walls, floors, boxes, extrusions, profile_extrusions, cylinders, stairs) in the calibrated world
   coordinates, check it with annotate_image(scene=...) - the wireframe must sit on the photo - then revit_build.
6. revit_capture_view(match_image=path) renders Revit from the photo's camera to compare.
Cropped images (render/photo cut to portrait etc.) have their optical center off the image middle: pass principal_point
(or 'vanishing_point_x' for a one-point perspective looking straight at the back wall). If no second horizontal
direction converges, the field of view cannot be computed: use a known circle/square on the floor or table
(its measured width and depth must match) to tune fov_deg.
Keep one 'group' per image so a rebuild replaces the previous attempt.
`.trim();

const server = new McpServer({ name: "revit-image-mcp", version: "0.1.0" }, { instructions: INSTRUCTIONS });

// ------------------------------------------------------------------ schemas

const XY = z.array(z.number()).length(2);
const XYZ = z.array(z.number()).length(3);
const Seg = z.array(z.number()).length(4).describe("[u1, v1, u2, v2] in working-image pixels");
const Loop = z.array(XY).min(3);
const look = {
  name: z.string().optional().describe("Label for this element"),
  material: z.string().optional().describe("Material name, e.g. 'Concrete', 'Tile'. Created as 'MCP <name>' if missing."),
  color: z.string().optional().describe("#RRGGBB shading color for the material"),
  transparency: z.number().min(0).max(100).optional(),
};

const sceneShape = {
  levels: z.array(z.object({ name: z.string().optional(), elevation: z.number() })).optional(),
  walls: z
    .array(
      z.object({
        start: XY.describe("[x, y] centerline start"),
        end: XY.describe("[x, y] centerline end"),
        height: z.number().positive(),
        base: z.number().optional().describe("Bottom elevation, default 0"),
        thickness: z.number().positive().optional().describe("Default 0.2"),
        openings: z
          .array(
            z.object({
              offset: z.number().describe("Distance from wall start to the opening's near edge"),
              width: z.number().positive(),
              height: z.number().positive(),
              sill: z.number().optional().describe("Height of the opening bottom above wall base, default 0 (door)"),
            })
          )
          .optional(),
        ...look,
      })
    )
    .optional()
    .describe("Native Revit walls"),
  floors: z
    .array(
      z.object({
        boundary: Loop.describe("Outline [[x,y],...]"),
        holes: z.array(Loop).optional(),
        top: z.number().optional().describe("Top-of-slab elevation"),
        bottom: z.number().optional().describe("Use instead of top for ceilings: slab hangs above this elevation"),
        thickness: z.number().positive().optional().describe("Default 0.2"),
        ...look,
      })
    )
    .optional()
    .describe("Native Revit floors; also used for ceilings/roof slabs"),
  boxes: z
    .array(
      z.object({
        center: XY,
        size: XYZ.describe("[length x, width y, height z]"),
        base: z.number().optional(),
        rotation_deg: z.number().optional().describe("Rotation about Z, counter-clockwise"),
        ...look,
      })
    )
    .optional()
    .describe("Generic model boxes: furniture, crates, benches, beams, columns..."),
  extrusions: z
    .array(z.object({ profile: Loop, holes: z.array(Loop).optional(), base: z.number().optional(), height: z.number().positive(), ...look }))
    .optional()
    .describe("Vertical prism from any plan outline"),
  profile_extrusions: z
    .array(
      z.object({
        start: XYZ,
        end: XYZ,
        profile: Loop.describe("[[u, v], ...] u = right of travel direction, v = up"),
        holes: z.array(Loop).optional(),
        ...look,
      })
    )
    .optional()
    .describe("A cross-section pushed along a straight 3D segment: tunnels, arches, rails, pipes, handrails"),
  cylinders: z
    .array(z.object({ center: XY, radius: z.number().positive(), height: z.number().positive(), base: z.number().optional(), ...look }))
    .optional(),
  stairs: z
    .array(
      z.object({
        start: XY.describe("Middle of the first step's front edge"),
        direction_deg: z.number().describe("Walking direction, 0 = +X, 90 = +Y"),
        width: z.number().positive(),
        rise: z.number().positive().describe("Total height"),
        run: z.number().positive().describe("Total horizontal length"),
        steps: z.number().int().positive().optional(),
        base: z.number().optional(),
        ...look,
      })
    )
    .optional(),
  rounded_boxes: z
    .array(
      z.object({
        center: XY,
        size: XYZ.describe("[length x, width y, height z]; the 4 edges along the length are rounded"),
        base: z.number().optional(),
        rotation_deg: z.number().optional(),
        radius: z.number().positive().optional().describe("Edge radius, default 25% of the smaller cross-section side"),
        ...look,
      })
    )
    .optional()
    .describe("Soft boxes: cushions, pillows, upholstered arms and backs, mattresses"),
  spheres: z.array(z.object({ center: XYZ, radius: z.number().positive(), ...look })).optional(),
  revolves: z
    .array(
      z.object({
        center: XY.describe("Plan position of the vertical axis"),
        base: z.number().optional(),
        profile: Loop.describe("[[r, z], ...] closed half-section: r = distance from axis (>= 0), z = height above base"),
        ...look,
      })
    )
    .optional()
    .describe("Lathe shapes turned around a vertical axis: pots, vases, lamp shades, pedestals, bowls, round table bases"),
  sweeps: z
    .array(
      z.object({
        path: z.array(XYZ).min(2).describe("3D polyline the profile follows"),
        closed: z.boolean().optional().describe("Join the last point back to the first (frames)"),
        profile: Loop.describe("[[u, v], ...] cross-section; u = right of the first segment's direction, v = up"),
        ...look,
      })
    )
    .optional()
    .describe("Profile swept along a path: moldings, cornices, picture/panel frames, skirting, handrails, piping"),
};
const Scene = z.object(sceneShape);

// ------------------------------------------------------------------ helpers

const text = (obj) => ({ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) });
const image = (data) => ({ type: "image", data, mimeType: "image/jpeg" });
const round = (v, d = 3) => (Array.isArray(v) ? v.map((x) => round(x, d)) : Math.round(v * 10 ** d) / 10 ** d);

function tool(name, description, inputSchema, handler) {
  server.registerTool(name, { description, inputSchema }, async (args) => {
    try {
      return await handler(args);
    } catch (e) {
      return { isError: true, content: [text(`Error: ${e.message}`)] };
    }
  });
}

function requireCalib(entry) {
  if (!entry.calib) throw new Error("This image is not calibrated yet. Run calibrate_camera first.");
  return entry.calib;
}

function drawWorldEdges(ov, cam, edges, color, width = 2) {
  let drawn = 0;
  for (const [P, Q] of edges) {
    const s = projectSegment(cam, P, Q);
    if (!s) continue;
    ov.line(s[0], s[1], color, width);
    drawn++;
  }
  return drawn;
}

function drawFloorGrid(ov, cam, extent = 30) {
  for (let i = -extent; i <= extent; i++) {
    const major = i % 5 === 0;
    const color = major ? "rgba(0,229,255,0.9)" : "rgba(0,229,255,0.45)";
    const w = major ? 1.6 : 0.8;
    drawWorldEdges(ov, cam, [[[0, i, 0], [extent * 2, i, 0]]], color, w);
    if (i >= 0) drawWorldEdges(ov, cam, [[[i, -extent, 0], [i, extent, 0]]], color, w);
  }
  const o = project(cam, [0, 0, 0]);
  const x5 = project(cam, [5, 0, 0]);
  if (x5) ov.text(x5, "+X 5m", "#00e5ff");
  const y5 = project(cam, [5, 5, 0]);
  if (y5) ov.text(y5, "(5,5)", "#00e5ff");
  return o;
}

// ------------------------------------------------------------------ image tools

tool(
  "load_image",
  "Load a reference image (photo, render, game screenshot) and show it with a labeled pixel grid. " +
    "Large images are scaled to a working size; every pixel coordinate used by the other tools refers to this working image.",
  {
    path: z.string().describe("Absolute path to a .jpg/.png/.webp file"),
    grid: z.boolean().optional().describe("Draw the pixel grid (default true)"),
    grid_step: z.number().int().min(20).optional().describe("Grid spacing in pixels (default 100)"),
  },
  async ({ path, grid = true, grid_step = 100 }) => {
    const img = await getImage(path);
    const ov = new Overlay(img.width, img.height);
    if (grid) ov.grid(grid_step);
    return {
      content: [
        image(await renderJpeg(img, ov.toString())),
        text({
          path: img.abs,
          working_size: [img.width, img.height],
          original_size: [img.origWidth, img.origHeight],
          scale_from_original: round(img.scale, 4),
          calibrated: !!img.calib,
        }),
      ],
    };
  }
);

tool(
  "annotate_image",
  "Draw on the working image to check picks: pixel points/lines/polygons, and - once calibrated - world points, " +
    "world lines and a whole scene wireframe projected into the photo.",
  {
    path: z.string(),
    grid: z.boolean().optional(),
    grid_step: z.number().int().min(20).optional(),
    points: z.array(z.object({ at: XY, label: z.string().optional(), color: z.string().optional() })).optional(),
    lines: z.array(z.object({ from: XY, to: XY, label: z.string().optional(), color: z.string().optional() })).optional(),
    polygons: z.array(z.object({ points: Loop, label: z.string().optional(), color: z.string().optional() })).optional(),
    world_points: z.array(z.object({ at: XYZ, label: z.string().optional(), color: z.string().optional() })).optional(),
    world_lines: z.array(z.object({ from: XYZ, to: XYZ, color: z.string().optional() })).optional(),
    scene: Scene.optional().describe("Same structure as revit_build; drawn as a wireframe"),
    floor_grid: z.boolean().optional().describe("Draw the 1 m floor grid (needs calibration)"),
  },
  async (a) => {
    const img = await getImage(a.path);
    const ov = new Overlay(img.width, img.height);
    if (a.grid) ov.grid(a.grid_step ?? 100);
    const needsCalib = a.world_points?.length || a.world_lines?.length || a.scene || a.floor_grid;
    const cam = needsCalib ? requireCalib(img) : null;
    const info = {};

    if (a.floor_grid) drawFloorGrid(ov, cam);
    if (a.scene) info.scene_edges_drawn = drawWorldEdges(ov, cam, sceneEdges(a.scene), "#ff2d95", 2);
    for (const l of a.world_lines ?? []) drawWorldEdges(ov, cam, [[l.from, l.to]], l.color ?? "#ff9500", 2.5);
    for (const p of a.world_points ?? []) {
      const px = project(cam, p.at);
      if (px) ov.point(px, p.color ?? "#ff9500", p.label);
    }
    for (const p of a.polygons ?? []) {
      ov.polygon(p.points, p.color ?? "#34c759");
      if (p.label) ov.text(p.points[0], p.label, p.color ?? "#34c759");
    }
    for (const l of a.lines ?? []) {
      ov.line(l.from, l.to, l.color ?? "#ff3b30", 2.5);
      if (l.label) ov.text([(l.from[0] + l.to[0]) / 2 + 6, (l.from[1] + l.to[1]) / 2], l.label, l.color ?? "#ff3b30");
    }
    for (const p of a.points ?? []) ov.point(p.at, p.color ?? "#ff3b30", p.label);

    return { content: [image(await renderJpeg(img, ov.toString())), text({ working_size: [img.width, img.height], ...info })] };
  }
);

tool(
  "calibrate_camera",
  "Recover the camera from the image: focal length, orientation and - from one known vertical height - real scale. " +
    "lines_x / lines_y are two perpendicular horizontal directions, lines_z are verticals (each: 2+ segments of lines " +
    "that are parallel in reality). Only lines_x is required; more directions give better results. " +
    "Returns a report and the image with the measured 1 m floor grid, horizon and your lines drawn on it.",
  {
    path: z.string(),
    lines_x: z.array(Seg).min(2),
    lines_y: z.array(Seg).min(2).optional(),
    lines_z: z.array(Seg).min(2).optional(),
    fov_deg: z.number().min(10).max(170).optional().describe("Horizontal field of view if known"),
    reference: z
      .object({
        bottom: XY.describe("Pixel where the vertical meets the floor"),
        top: XY.describe("Pixel at the top of the vertical"),
        height_m: z.number().positive().describe("Real height given by the user"),
      })
      .optional(),
    camera_height_m: z.number().positive().optional().describe("Alternative scale: eye height above the floor"),
    principal_point: z
      .union([XY, z.literal("vanishing_point_x")])
      .optional()
      .describe(
        "Optical center for cropped images (default: image center). [u, v] in pixels, or 'vanishing_point_x' for a " +
          "one-point perspective shot that looks straight along lines_x (e.g. a room photographed facing its back wall)."
      ),
  },
  async (a) => {
    const img = await getImage(a.path);
    const { cam, report } = calibrate({ ...a, width: img.width, height: img.height });
    img.calib = cam;

    const ov = new Overlay(img.width, img.height);
    drawFloorGrid(ov, cam);
    const Z = cam.Z;
    if (Math.abs(Z[1]) > 1e-9) {
      const hv = (u) => cam.cy - (Z[0] * (u - cam.cx) + Z[2] * cam.f) / Z[1];
      ov.line([0, hv(0)], [img.width, hv(img.width)], "#ff3b30", 1.5, "8 6");
      ov.text([8, hv(8) - 6], "horizon", "#ff3b30");
    }
    const drawSet = (segs, color, tag) =>
      (segs ?? []).forEach((s, i) => {
        ov.line([s[0], s[1]], [s[2], s[3]], color, 3);
        ov.text([s[2] + 4, s[3]], `${tag}${i + 1}`, color);
      });
    drawSet(a.lines_x, "#ff453a", "x");
    drawSet(a.lines_y, "#32d74b", "y");
    drawSet(a.lines_z, "#0a84ff", "z");
    if (a.reference) {
      ov.line(a.reference.bottom, a.reference.top, "#bf5af2", 4);
      ov.text([a.reference.top[0] + 6, a.reference.top[1]], `${a.reference.height_m} m`, "#bf5af2");
    }
    return { content: [image(await renderJpeg(img, ov.toString())), text(report)] };
  }
);

tool(
  "measure",
  "Turn pixels into world coordinates (meters) using the calibration. " +
    "points: a pixel on a horizontal plane z (0 = floor, ceiling height for ceiling corners). " +
    "verticals: height of a vertical edge from its bottom pixel (on plane bottom_z) to its top pixel. " +
    "wall_points: a pixel on the vertical plane through a wall line given in plan coordinates (for openings, signs, trims).",
  {
    path: z.string(),
    points: z.array(z.object({ id: z.string(), at: XY, z: z.number().optional() })).optional(),
    verticals: z.array(z.object({ id: z.string(), bottom: XY, top: XY, bottom_z: z.number().optional() })).optional(),
    wall_points: z.array(z.object({ id: z.string(), at: XY, wall_from: XY, wall_to: XY })).optional(),
  },
  async (a) => {
    const img = await getImage(a.path);
    const cam = requireCalib(img);
    const out = { points: {}, verticals: {}, wall_points: {} };
    for (const p of a.points ?? []) {
      const P = pointOnPlane(cam, p.at[0], p.at[1], p.z ?? 0);
      out.points[p.id] = P ? round(P) : "not on that plane in front of the camera (check z or the pixel)";
    }
    for (const v of a.verticals ?? []) {
      const r = verticalHeight(cam, v.bottom, v.top, v.bottom_z ?? 0);
      out.verticals[v.id] = r ? { base: round(r.base), top_z: round(r.top_z), height: round(r.height) } : "could not measure";
    }
    for (const w of a.wall_points ?? []) {
      const P = pointOnWall(cam, w.at[0], w.at[1], w.wall_from, w.wall_to);
      out.wall_points[w.id] = P ? round(P) : "ray does not hit that wall plane";
    }
    return { content: [text(out)] };
  }
);

tool(
  "sample_colors",
  "Read the real colors of surfaces from the image, to use as 'color' in revit_build. Give each region as a polygon " +
    "(or rect [u1,v1,u2,v2]) in working-image pixels, drawn inside one surface and away from its edges, highlights " +
    "and objects in front of it. Returns the median color per region (robust to reflections) and shows the swatches.",
  {
    path: z.string(),
    regions: z
      .array(
        z.object({
          id: z.string(),
          polygon: Loop.optional(),
          rect: z.array(z.number()).length(4).optional(),
        })
      )
      .min(1),
  },
  async ({ path, regions }) => {
    const img = await getImage(path);
    const ov = new Overlay(img.width, img.height);
    const out = {};
    for (const r of regions) {
      const poly = r.polygon ?? (r.rect ? [[r.rect[0], r.rect[1]], [r.rect[2], r.rect[1]], [r.rect[2], r.rect[3]], [r.rect[0], r.rect[3]]] : null);
      if (!poly) {
        out[r.id] = "give polygon or rect";
        continue;
      }
      const s = await sampleColor(img, poly);
      out[r.id] = s ?? "no pixels inside the region";
      if (s) {
        ov.polygon(poly, s.hex, 0.85);
        ov.text(poly[0], `${r.id} ${s.hex}`, "#ffffff", 12);
      }
    }
    return { content: [image(await renderJpeg(img, ov.toString())), text(out)] };
  }
);

// ------------------------------------------------------------------ Revit tools

tool("revit_status", "Check the connection to Revit 2024 (RevitMcpBridge add-in) and the open document.", {}, async () => ({
  content: [text(await revit("ping"))],
}));

tool("revit_model_info", "List levels and the MCP-created groups in the active Revit document.", {}, async () => ({
  content: [text(await revit("model_info"))],
}));

tool(
  "revit_build",
  "Build a scene in the active Revit 2024 project in one undoable transaction. Coordinates in meters (x, y plan; z up). " +
    "Walls and floors are native Revit elements (types 'MCP Wall/Floor <thickness> <material>' are created on demand); " +
    "boxes, rounded_boxes, extrusions, profile_extrusions, cylinders, spheres, revolves, sweeps and stairs are Generic " +
    "Model DirectShapes. Colors are applied to both the shaded color and the render appearance. " +
    "Elements are tagged with the group name; building the same group again replaces it (replace=false to append).",
  {
    group: z.string().optional().describe("Name for this build, e.g. 'metro-hall-v1'"),
    replace: z.boolean().optional(),
    ...sceneShape,
  },
  async (a) => ({ content: [text(await revit("build", a))] })
);

tool(
  "revit_delete_group",
  "Delete everything created under an MCP group (or all MCP-created elements with all=true).",
  { group: z.string().optional(), all: z.boolean().optional() },
  async (a) => ({ content: [text(await revit("delete_group", a))] })
);

tool(
  "revit_capture_view",
  "Render the 'MCP Camera' perspective 3D view and return the picture. " +
    "Easiest: match_image = a calibrated image path - camera position, direction, field of view and optical center are " +
    "copied from the calibration, so the render lines up with the photo. Or give eye/target (meters) with optional " +
    "fov_deg + aspect. Without any of these it frames all MCP elements. " +
    "style 'shaded' (default) shows the MCP colors; 'realistic' uses Revit render appearances and ignores them.",
  {
    match_image: z.string().optional().describe("Path of an image already calibrated with calibrate_camera"),
    eye: XYZ.optional(),
    target: XYZ.optional(),
    fov_deg: z.number().min(5).max(150).optional().describe("Horizontal field of view of the render"),
    aspect: z.number().positive().optional().describe("Width/height of the render, e.g. 16/9"),
    width_px: z.number().int().min(200).max(4000).optional(),
    style: z.enum(["shaded", "realistic"]).optional(),
  },
  async (a) => {
    const args = { style: a.style, width_px: a.width_px, eye: a.eye, target: a.target };
    if (a.match_image) {
      const img = await getImage(a.match_image);
      const cam = requireCalib(img);
      const eye = [0, 0, cam.H];
      const fwd = toWorld(cam, [0, 0, 1]);
      args.eye = eye;
      args.target = eye.map((v, i) => v + 10 * fwd[i]);
      args.up = toWorld(cam, [0, -1, 0]);
      // tangent extents of the photo around the optical axis (asymmetric when cropped)
      args.crop_tan = {
        left: -cam.cx / cam.f,
        right: (cam.width - cam.cx) / cam.f,
        bottom: -(cam.height - cam.cy) / cam.f,
        top: cam.cy / cam.f,
      };
      args.width_px ??= Math.min(2000, Math.max(800, cam.width));
    } else if (a.fov_deg) {
      const aspect = a.aspect ?? 1.5;
      const th = Math.tan((a.fov_deg * Math.PI) / 360);
      args.crop_tan = { left: -th, right: th, bottom: -th / aspect, top: th / aspect };
    } else if (a.aspect) {
      args.aspect = a.aspect;
    }
    const r = await revit("capture_view", args);
    return { content: [image(await fileToJpeg(r.path)), text(r)] };
  }
);

await server.connect(new StdioServerTransport());
