# Photo to Revit — an MCP server that turns a single image into a Revit 2024 model

Give Claude (or any MCP client) a photo, a render or a game screenshot plus **one real height you know**
("this wall is 3.2 m", "the ceiling is 2.8 m"). The server recovers the camera from the image's perspective,
measures what is visible in meters, and builds it in Revit 2024 — native walls and floors plus soft furniture,
moldings and fixtures — then renders Revit from the photo's own camera so you can compare the two side by side.

*Türkçe açıklama aşağıda.*

```
image ──► MCP server (Node) ──HTTP localhost:8765──► RevitMcpBridge add-in ──► Revit 2024
           • vanishing points  → camera (focal length, pitch, roll)
           • one known height  → real scale
           • pixels            → meters (floor, ceiling, wall planes)
```

## Tools

| Tool | What it does |
|---|---|
| `load_image` | Shows the image with a labeled pixel grid (working size ≤ 1568 px). |
| `calibrate_camera` | From line segments that are parallel in reality (`lines_x`, `lines_y`, `lines_z`) and one known vertical height, recovers focal length, orientation and scale. Supports cropped images (`principal_point`, or `"vanishing_point_x"` for one-point perspective). Returns a 1 m floor grid drawn on the photo to check the result. |
| `measure` | Pixel → meters: points on horizontal planes, heights of verticals, points on wall planes. |
| `sample_colors` | Reads the real color of surfaces (median, robust to highlights). |
| `annotate_image` | Draws picks, world points/lines or a whole scene wireframe over the photo before building. |
| `revit_build` | Builds a scene in one undoable transaction (see shapes below). |
| `revit_capture_view` | Renders Revit; `match_image` copies the calibrated camera, field of view and optical center. |
| `revit_status`, `revit_model_info`, `revit_delete_group` | Connection, levels/groups, cleanup. |

### Shapes

| Kind | For |
|---|---|
| `walls`, `floors` | Native Revit walls (with door/window openings) and floors (also ceilings) |
| `boxes`, `extrusions` | Boxes and vertical prisms from any plan outline |
| `rounded_boxes` | Boxes with rounded long edges: cushions, upholstered arms and backs |
| `cylinders`, `spheres` | Columns, legs, globe lights |
| `revolves` | Lathe shapes around a vertical axis: pots, vases, lamp shades, pedestals, cups |
| `profile_extrusions` | A cross-section along a straight 3D segment: tunnels, arches, rails, bolsters, seat cushions |
| `sweeps` | A profile along a 3D polyline (open or closed): moldings, panel frames, skirting, handrails |
| `stairs` | Solid stepped stairs |

Colors go to both the shaded color and the material's render appearance, so they also show in *Realistic* views.

## Requirements

- Windows, **Revit 2024**
- .NET SDK (any recent one; the add-in targets .NET Framework 4.8)
- Node.js 18+

## Install

```bash
powershell -ExecutionPolicy Bypass -File install.ps1
```

This builds the add-in, copies it to `%APPDATA%\Autodesk\Revit\Addins\2024\` and installs the Node packages.
Start Revit 2024 and open a project: the **MCP Bridge → MCP Durum** ribbon button shows the connection status.
The add-in listens on `http://localhost:8765/` (change with the `REVIT_MCP_PORT` environment variable).

**Claude Code:** open this folder — `.mcp.json` registers the `revit-image` server.

**Claude Desktop / other MCP clients:**

```json
{ "mcpServers": { "revit-image": { "command": "node", "args": ["C:\\path\\to\\Photo_to_Revit\\mcp-server\\src\\index.js"] } } }
```

## Example prompt

> Model `C:\refs\hall.jpg` in Revit. The ceiling is 3.5 m high. Build the visible floor, walls, columns and benches as group `hall-v1`, then render it from the photo's camera.

## Tips

- Best results come from long, clearly visible edges in two perpendicular horizontal directions; adding verticals also solves camera roll.
- One-point perspective (looking straight at a back wall): the field of view cannot be computed from lines. Use a known circle or square on the floor or a table — tune `fov_deg` until its measured width and depth match.
- Cropped images: pass `principal_point` (or `"vanishing_point_x"`), otherwise the room comes out skewed.
- Lens distortion (fish-eye) breaks the math; accuracy drops with distance from the camera.

## Known limits

- The Revit API has no field-of-view setting. The add-in scales the perspective crop box relative to Revit 2024's default
  (vertical half-angle tangent 0.350, measured). If another Revit version differs, adjust `ViewCapture.DefaultVerticalTanHalf`.
- Stairs are solid DirectShape steps, not Revit stair elements. Organic shapes (plants) are rough.

## Repository layout

```
RevitMcpBridge/   C# Revit 2024 add-in (HTTP bridge, scene builder, camera capture)
mcp-server/       Node MCP server (calibration math, image tools, Revit client) + tests
scenes/           Example scene scripts (node scenes/salon-v2.mjs --send --capture)
```

## Tests

```bash
cd mcp-server && npm test
```

## License

MIT — see [LICENSE](LICENSE).

---

## Türkçe

Tek bir görselden (fotoğraf, render, oyun ekran görüntüsü) Revit 2024'te 3D model üretir. Görseldeki bir duvarın ya da
tavanın gerçek yüksekliğini verirsiniz. Sunucu perspektiften kamerayı çözer, görünen her şeyi metre cinsinden ölçer ve
Revit'te kurar: duvar ve döşemeler Revit'in kendi elemanları olarak, mobilya ve detaylar ise Generic Model olarak oluşur.
Ardından fotoğrafın kamerasından Revit render'ı alınır, böylece ikisi yan yana karşılaştırılabilir.

**Kurulum:** `install.ps1` betiğini çalıştırın, Revit 2024'te bir proje açın ve şeritteki **MCP Bridge → MCP Durum** butonuyla
bağlantıyı kontrol edin. Claude Code'da bu klasörü açmanız yeterlidir.

**Örnek istek:** *"C:\refs\istasyon.jpg görselini modelle. Tavan 3,5 m. Görünen zemini, duvarları ve kolonları çiz, grup adı
istasyon-v1 olsun, sonra fotoğrafın kamerasından render al."*

**İpuçları:**

- **Kırpılmış görseller:** `principal_point` verin.
- **Tek kaçış noktalı çekimler:** Görüş açısını bilinen bir daire ya da kareyle ayarlayın.
- **Renkler:** Fotoğraftan okumak için `sample_colors` aracını kullanın.
