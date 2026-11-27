using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Visual;
using AssetEditScope = Autodesk.Revit.DB.Visual.AppearanceAssetEditScope;
using D = System.Collections.Generic.Dictionary<string, object>;

namespace RevitMcpBridge
{
    /// <summary>
    /// Builds a whole scene (levels, walls, floors, generic solids) in one transaction.
    /// Input coordinates are meters: x/y in plan, z = elevation.
    /// </summary>
    internal class SceneBuilder
    {
        private readonly Document _doc;
        private string _group;
        private readonly List<object> _created = new List<object>();
        private readonly List<string> _warnings = new List<string>();
        private List<Level> _levels = new List<Level>();
        private readonly Dictionary<string, ElementId> _materials = new Dictionary<string, ElementId>();
        private readonly Dictionary<string, WallType> _wallTypes = new Dictionary<string, WallType>();
        private readonly Dictionary<string, FloorType> _floorTypes = new Dictionary<string, FloorType>();

        public SceneBuilder(Document doc) { _doc = doc; }

        public object Build(D a)
        {
            _group = Json.Str(a, "group");
            if (string.IsNullOrWhiteSpace(_group))
                _group = "scene-" + DateTime.Now.ToString("yyyyMMdd-HHmmss");
            bool replace = Json.Bool(a, "replace", true);
            int deleted = 0;

            using (var t = new Transaction(_doc, "MCP: " + _group))
            {
                t.Start();
                var options = t.GetFailureHandlingOptions();
                options.SetFailuresPreprocessor(new FailureSwallower(_warnings));
                options.SetClearAfterRollback(true);
                t.SetFailureHandlingOptions(options);

                if (replace)
                {
                    var old = Commands.Tagged(_doc, _group).Select(e => e.Id).ToList();
                    if (old.Count > 0) _doc.Delete(old);
                    deleted = old.Count;
                }

                RefreshLevels();
                Each("levels", a, MakeLevel);
                Each("walls", a, MakeWall);
                Each("floors", a, MakeFloor);
                Each("boxes", a, MakeBox);
                Each("extrusions", a, MakeExtrusion);
                Each("profile_extrusions", a, MakeProfileExtrusion);
                Each("cylinders", a, MakeCylinder);
                Each("stairs", a, MakeStairs);
                Each("rounded_boxes", a, MakeRoundedBox);
                Each("spheres", a, MakeSphere);
                Each("revolves", a, MakeRevolve);
                Each("sweeps", a, MakeSweep);

                var status = t.Commit();
                if (status != TransactionStatus.Committed)
                    throw new InvalidOperationException("Revit rolled back the build (" + status + "). " +
                                                        string.Join(" | ", _warnings.Distinct()));
            }

            return new D
            {
                { "group", _group },
                { "replaced_elements", deleted },
                { "created_count", _created.Count },
                { "created", _created },
                { "warnings", _warnings.Distinct().ToList() }
            };
        }

        private void Each(string key, D a, Action<D> make)
        {
            var items = Json.Objs(a, key);
            for (int i = 0; i < items.Count; i++)
            {
                try { make(items[i]); }
                catch (Exception ex) { _warnings.Add($"{key}[{i}] skipped: {ex.Message}"); }
            }
        }

        private void Record(Element e, string kind, D item)
        {
            e.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.Set(Commands.TagPrefix + _group);
            _created.Add(new D { { "id", e.Id.Value }, { "kind", kind }, { "name", Json.Str(item, "name") } });
        }

        // ---------------------------------------------------------------- levels

        private void RefreshLevels()
        {
            _levels = new FilteredElementCollector(_doc).OfClass(typeof(Level)).Cast<Level>()
                .OrderBy(l => l.Elevation).ToList();
        }

        private void MakeLevel(D it)
        {
            double z = Units.F(Json.Num(it, "elevation", 0));
            string name = Json.Str(it, "name");
            if (_levels.Any(l => Math.Abs(l.Elevation - z) < 1e-4 || (name != null && l.Name == name)))
                return;
            var level = Level.Create(_doc, z);
            if (!string.IsNullOrWhiteSpace(name))
            {
                try { level.Name = name; }
                catch (Exception ex) { _warnings.Add($"Level name '{name}': {ex.Message}"); }
            }
            _created.Add(new D { { "id", level.Id.Value }, { "kind", "level" }, { "name", level.Name } });
            RefreshLevels();
        }

        /// <summary>Highest level at or below the given elevation (feet).</summary>
        private Level PickLevel(double zFeet)
        {
            if (_levels.Count == 0)
            {
                Level.Create(_doc, 0);
                RefreshLevels();
            }
            Level best = null;
            foreach (var l in _levels)
                if (l.Elevation <= zFeet + 1e-6) best = l;
            return best ?? _levels[0];
        }

        // ---------------------------------------------------------------- materials & types

        private ElementId MaterialFor(D it)
        {
            string name = Json.Str(it, "material");
            string color = Json.Str(it, "color");
            if (string.IsNullOrWhiteSpace(name) && string.IsNullOrWhiteSpace(color))
                return ElementId.InvalidElementId;
            if (string.IsNullOrWhiteSpace(name)) name = color.TrimStart('#').ToUpperInvariant();

            string full = "MCP " + name;
            if (!_materials.TryGetValue(full, out var id))
            {
                var mat = new FilteredElementCollector(_doc).OfClass(typeof(Material)).Cast<Material>()
                    .FirstOrDefault(m => m.Name == full);
                if (mat == null) mat = (Material)_doc.GetElement(Material.Create(_doc, full));
                id = mat.Id;
                _materials[full] = id;
            }

            var material = (Material)_doc.GetElement(id);
            Color c = null;
            if (!string.IsNullOrWhiteSpace(color) && TryColor(color, out c))
            {
                material.Color = c;
                material.UseRenderAppearanceForShading = false;
            }
            int transparency = -1;
            if (Json.Has(it, "transparency"))
            {
                transparency = (int)Math.Max(0, Math.Min(100, Json.Num(it, "transparency", 0)));
                material.Transparency = transparency;
            }

            string key = full + "|" + color + "|" + transparency;
            if (c != null && _appearanceDone.Add(key)) SetAppearance(material, c, transparency);
            return id;
        }

        private readonly HashSet<string> _appearanceDone = new HashSet<string>();
        private AppearanceAssetElement _genericAppearance;
        private bool _appearanceUnavailable;

        /// <summary>
        /// Gives the material its own "Generic" render appearance with the same color, so the
        /// Realistic display style and renderings show the MCP colors too.
        /// </summary>
        private void SetAppearance(Material material, Color color, int transparency)
        {
            if (_appearanceUnavailable) return;
            try
            {
                var asset = material.AppearanceAssetId != ElementId.InvalidElementId
                    ? _doc.GetElement(material.AppearanceAssetId) as AppearanceAssetElement
                    : null;
                if (asset == null || asset.Name != material.Name)
                {
                    var template = GenericAppearanceTemplate();
                    if (template == null)
                    {
                        _appearanceUnavailable = true;
                        _warnings.Add("No 'Generic' render appearance found in this project; Realistic view will not show MCP colors.");
                        return;
                    }
                    var existing = new FilteredElementCollector(_doc).OfClass(typeof(AppearanceAssetElement))
                        .Cast<AppearanceAssetElement>().FirstOrDefault(x => x.Name == material.Name);
                    asset = existing ?? template.Duplicate(material.Name);
                    material.AppearanceAssetId = asset.Id;
                }

                using (var scope = new AssetEditScope(_doc))
                {
                    var editable = scope.Start(asset.Id);
                    if (editable.FindByName("generic_diffuse") is AssetPropertyDoubleArray4d diffuse)
                    {
                        if (diffuse.NumberOfConnectedProperties > 0) diffuse.RemoveConnectedAsset();
                        diffuse.SetValueAsColor(color);
                    }
                    if (transparency >= 0 && editable.FindByName("generic_transparency") is AssetPropertyDouble tr)
                        tr.Value = transparency / 100.0;
                    scope.Commit(true);
                }
            }
            catch (Exception ex)
            {
                _warnings.Add($"Render appearance for '{material.Name}' not set: {ex.Message}");
            }
        }

        private AppearanceAssetElement GenericAppearanceTemplate()
        {
            if (_genericAppearance != null) return _genericAppearance;
            foreach (var a in new FilteredElementCollector(_doc).OfClass(typeof(AppearanceAssetElement)).Cast<AppearanceAssetElement>())
            {
                try
                {
                    var asset = a.GetRenderingAsset();
                    if (asset != null && asset.FindByName("generic_diffuse") is AssetPropertyDoubleArray4d)
                    {
                        _genericAppearance = a;
                        break;
                    }
                }
                catch { /* some assets cannot be read */ }
            }
            return _genericAppearance;
        }

        private static bool TryColor(string hex, out Color color)
        {
            color = null;
            hex = hex.Trim().TrimStart('#');
            if (hex.Length != 6) return false;
            if (!int.TryParse(hex, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out var rgb)) return false;
            color = new Color((byte)((rgb >> 16) & 255), (byte)((rgb >> 8) & 255), (byte)(rgb & 255));
            return true;
        }

        private string MaterialLabel(ElementId id) =>
            id == ElementId.InvalidElementId ? "Default" : _doc.GetElement(id).Name.Replace("MCP ", "");

        private WallType WallTypeFor(double thicknessM, ElementId matId)
        {
            string name = $"MCP Wall {Math.Round(thicknessM * 1000)}mm {MaterialLabel(matId)}";
            if (_wallTypes.TryGetValue(name, out var cached)) return cached;

            var all = new FilteredElementCollector(_doc).OfClass(typeof(WallType)).Cast<WallType>().ToList();
            var type = all.FirstOrDefault(w => w.Name == name);
            if (type == null)
            {
                var baseType = all.FirstOrDefault(w => w.Kind == WallKind.Basic)
                               ?? throw new InvalidOperationException("The project has no basic wall type to copy.");
                type = (WallType)baseType.Duplicate(name);
                type.SetCompoundStructure(CompoundStructure.CreateSingleLayerCompoundStructure(
                    MaterialFunctionAssignment.Structure, Units.F(thicknessM), matId));
            }
            _wallTypes[name] = type;
            return type;
        }

        private FloorType FloorTypeFor(double thicknessM, ElementId matId)
        {
            string name = $"MCP Floor {Math.Round(thicknessM * 1000)}mm {MaterialLabel(matId)}";
            if (_floorTypes.TryGetValue(name, out var cached)) return cached;

            var all = new FilteredElementCollector(_doc).OfClass(typeof(FloorType)).Cast<FloorType>().ToList();
            var type = all.FirstOrDefault(f => f.Name == name);
            if (type == null)
            {
                var baseType = all.FirstOrDefault(f => !f.IsFoundationSlab)
                               ?? throw new InvalidOperationException("The project has no floor type to copy.");
                type = (FloorType)baseType.Duplicate(name);
                try
                {
                    var cs = CompoundStructure.CreateSingleLayerCompoundStructure(
                        MaterialFunctionAssignment.Structure, Units.F(thicknessM), matId);
                    cs.EndCap = EndCapCondition.NoEndCap; // floors reject the wall-style end cap
                    type.SetCompoundStructure(cs);
                }
                catch
                {
                    // Fallback: keep the base type's structure settings and replace its layers.
                    var cs = baseType.GetCompoundStructure();
                    cs.SetLayers(new List<CompoundStructureLayer>
                    {
                        new CompoundStructureLayer(Units.F(thicknessM), MaterialFunctionAssignment.Structure, matId)
                    });
                    cs.StructuralMaterialIndex = 0;
                    type.SetCompoundStructure(cs);
                }
            }
            _floorTypes[name] = type;
            return type;
        }

        // ---------------------------------------------------------------- native elements

        private void MakeWall(D it)
        {
            var s = Json.Vec(it, "start", 2);
            var e = Json.Vec(it, "end", 2);
            double baseZ = Json.Num(it, "base", 0);
            double height = Json.Num(it, "height", double.NaN);
            if (double.IsNaN(height) || height <= 0) throw new ArgumentException("'height' must be > 0");
            double thickness = Json.Num(it, "thickness", 0.2);

            var level = PickLevel(Units.F(baseZ));
            var p0 = new XYZ(Units.F(s[0]), Units.F(s[1]), level.Elevation);
            var p1 = new XYZ(Units.F(e[0]), Units.F(e[1]), level.Elevation);
            if (p0.DistanceTo(p1) < 0.05) throw new ArgumentException("wall is too short");

            var type = WallTypeFor(thickness, MaterialFor(it));
            var wall = Wall.Create(_doc, Line.CreateBound(p0, p1), type.Id, level.Id,
                Units.F(height), Units.F(baseZ) - level.Elevation, false, false);
            Record(wall, "wall", it);

            var openings = Json.Objs(it, "openings");
            if (openings.Count == 0) return;

            _doc.Regenerate();
            var dir = (p1 - p0).Normalize();
            var start = new XYZ(p0.X, p0.Y, 0);
            foreach (var o in openings)
            {
                try
                {
                    double along = Units.F(Json.Num(o, "offset", 0));
                    double width = Units.F(Json.Num(o, "width", 1));
                    double sill = Units.F(baseZ + Json.Num(o, "sill", 0));
                    double top = sill + Units.F(Json.Num(o, "height", 2.1));
                    var a = start + dir * along + XYZ.BasisZ * sill;
                    var b = start + dir * (along + width) + XYZ.BasisZ * top;
                    _doc.Create.NewOpening(wall, a, b);
                }
                catch (Exception ex) { _warnings.Add("wall opening skipped: " + ex.Message); }
            }
        }

        private void MakeFloor(D it)
        {
            var boundary = Json.Points(Json.Get(it, "boundary"), "boundary");
            double thickness = Json.Num(it, "thickness", 0.2);
            double top = Json.Has(it, "top") ? Json.Num(it, "top", 0)
                       : Json.Has(it, "bottom") ? Json.Num(it, "bottom", 0) + thickness
                       : 0;

            var level = PickLevel(Units.F(top));
            var loops = new List<CurveLoop> { Loop(ToXYZ(boundary, level.Elevation)) };
            foreach (var hole in Json.Loops(it, "holes")) loops.Add(Loop(ToXYZ(hole, level.Elevation)));

            var type = FloorTypeFor(thickness, MaterialFor(it));
            var floor = Floor.Create(_doc, loops, type.Id, level.Id);
            floor.get_Parameter(BuiltInParameter.FLOOR_HEIGHTABOVELEVEL_PARAM)?.Set(Units.F(top) - level.Elevation);
            Record(floor, "floor", it);
        }

        // ---------------------------------------------------------------- DirectShape solids

        private void MakeBox(D it)
        {
            var c = Json.Vec(it, "center", 2);
            var size = Json.Vec(it, "size", 3);
            double baseZ = Json.Num(it, "base", 0);
            double rot = Json.Num(it, "rotation_deg", 0) * Math.PI / 180;
            double hx = size[0] / 2, hy = size[1] / 2;
            double cos = Math.Cos(rot), sin = Math.Sin(rot);

            var pts = new[] { new[] { -hx, -hy }, new[] { hx, -hy }, new[] { hx, hy }, new[] { -hx, hy } }
                .Select(p => Units.P(c[0] + p[0] * cos - p[1] * sin, c[1] + p[0] * sin + p[1] * cos, baseZ))
                .ToList();

            var solid = Prism(pts, null, XYZ.BasisZ, Units.F(size[2]), MaterialFor(it));
            Shape(new List<GeometryObject> { solid }, "box", it);
        }

        private void MakeExtrusion(D it)
        {
            double baseZ = Json.Num(it, "base", 0);
            double height = Json.Num(it, "height", double.NaN);
            if (double.IsNaN(height) || height <= 0) throw new ArgumentException("'height' must be > 0");

            var outer = ToXYZ(Json.Points(Json.Get(it, "profile"), "profile"), Units.F(baseZ));
            var holes = Json.Loops(it, "holes").Select(h => ToXYZ(h, Units.F(baseZ))).ToList();
            var solid = Prism(outer, holes, XYZ.BasisZ, Units.F(height), MaterialFor(it));
            Shape(new List<GeometryObject> { solid }, "extrusion", it);
        }

        /// <summary>
        /// Extrudes a 2D profile along a straight 3D segment (tunnels, arches, beams, rails, pipes).
        /// Profile coords [u, v]: u = to the right of the travel direction, v = up.
        /// </summary>
        private void MakeProfileExtrusion(D it)
        {
            var s = Json.Vec(it, "start", 3);
            var e = Json.Vec(it, "end", 3);
            var start = Units.P(s[0], s[1], s[2]);
            var end = Units.P(e[0], e[1], e[2]);
            var path = end - start;
            double length = path.GetLength();
            if (length < 0.01) throw new ArgumentException("start and end are the same point");
            var dir = path.Normalize();

            var right = dir.CrossProduct(XYZ.BasisZ);
            right = right.GetLength() < 1e-6 ? XYZ.BasisX : right.Normalize();
            var up = right.CrossProduct(dir).Normalize();

            Func<double[], XYZ> map = p => start + right * Units.F(p[0]) + up * Units.F(p[1]);
            var outer = Json.Points(Json.Get(it, "profile"), "profile").Select(map).ToList();
            var holes = Json.Loops(it, "holes").Select(h => h.Select(map).ToList()).ToList();

            var solid = Prism(outer, holes, dir, length, MaterialFor(it));
            Shape(new List<GeometryObject> { solid }, "profile_extrusion", it);
        }

        private void MakeCylinder(D it)
        {
            var c = Json.Vec(it, "center", 2);
            double radius = Units.F(Json.Num(it, "radius", 0.25));
            double height = Units.F(Json.Num(it, "height", 3));
            var center = Units.P(c[0], c[1], Json.Num(it, "base", 0));

            var loop = new CurveLoop();
            loop.Append(Arc.Create(center, radius, 0, Math.PI, XYZ.BasisX, XYZ.BasisY));
            loop.Append(Arc.Create(center, radius, Math.PI, 2 * Math.PI, XYZ.BasisX, XYZ.BasisY));

            var solid = GeometryCreationUtilities.CreateExtrusionGeometry(
                new List<CurveLoop> { loop }, XYZ.BasisZ, height, Options(MaterialFor(it)));
            Shape(new List<GeometryObject> { solid }, "cylinder", it);
        }

        /// <summary>Solid stair block: 'start' is the middle of the bottom step's front edge.</summary>
        private void MakeStairs(D it)
        {
            var s = Json.Vec(it, "start", 2);
            double baseZ = Json.Num(it, "base", 0);
            double rise = Json.Num(it, "rise", 3);
            double run = Json.Num(it, "run", 5);
            double width = Json.Num(it, "width", 1.5);
            double ang = Json.Num(it, "direction_deg", 0) * Math.PI / 180;
            int steps = (int)Json.Num(it, "steps", Math.Max(1, Math.Round(rise / 0.17)));
            if (steps < 1) steps = 1;

            double tread = run / steps, riser = rise / steps;
            double dx = Math.Cos(ang), dy = Math.Sin(ang);
            double px = -dy, py = dx;
            var mat = MaterialFor(it);
            var solids = new List<GeometryObject>();

            for (int i = 0; i < steps; i++)
            {
                double a0 = i * tread, a1 = (i + 1) * tread, w = width / 2;
                Func<double, double, XYZ> pt = (along, across) =>
                    Units.P(s[0] + dx * along + px * across, s[1] + dy * along + py * across, baseZ);
                var rect = new List<XYZ> { pt(a0, -w), pt(a1, -w), pt(a1, w), pt(a0, w) };
                solids.Add(Prism(rect, null, XYZ.BasisZ, Units.F(riser * (i + 1)), mat));
            }
            Shape(solids, "stairs", it);
        }

        /// <summary>
        /// Box whose four edges along its length (local x) are rounded: cushions, upholstered arms, rails.
        /// </summary>
        private void MakeRoundedBox(D it)
        {
            var c = Json.Vec(it, "center", 2);
            var size = Json.Vec(it, "size", 3);
            double baseZ = Json.Num(it, "base", 0);
            double rot = Json.Num(it, "rotation_deg", 0) * Math.PI / 180;
            double sx = Units.F(size[0]), sy = Units.F(size[1]), sz = Units.F(size[2]);
            double r = Units.F(Json.Num(it, "radius", Math.Min(size[1], size[2]) * 0.25));
            r = Math.Max(0.003, Math.Min(r, Math.Min(sy, sz) / 2 - 0.003));

            var ax = new XYZ(Math.Cos(rot), Math.Sin(rot), 0);
            var ay = new XYZ(-Math.Sin(rot), Math.Cos(rot), 0);
            var start = Units.P(c[0], c[1], baseZ) - ax * (sx / 2);
            Func<double, double, XYZ> map = (w, h) => start + ay * w + XYZ.BasisZ * h;
            double a = sy / 2;

            var loop = new CurveLoop();
            Action<XYZ, XYZ> line = (p, q) => { if (p.DistanceTo(q) > 0.003) loop.Append(Line.CreateBound(p, q)); };
            Action<double, double, double, double> arc = (cw, ch, a0, a1) =>
                loop.Append(Arc.Create(map(cw, ch), r, a0, a1, ay, XYZ.BasisZ));

            line(map(-a + r, 0), map(a - r, 0));
            arc(a - r, r, -Math.PI / 2, 0);
            line(map(a, r), map(a, sz - r));
            arc(a - r, sz - r, 0, Math.PI / 2);
            line(map(a - r, sz), map(-a + r, sz));
            arc(-a + r, sz - r, Math.PI / 2, Math.PI);
            line(map(-a, sz - r), map(-a, r));
            arc(-a + r, r, Math.PI, 1.5 * Math.PI);

            var solid = GeometryCreationUtilities.CreateExtrusionGeometry(
                new List<CurveLoop> { loop }, ax, sx, Options(MaterialFor(it)));
            Shape(new List<GeometryObject> { solid }, "rounded_box", it);
        }

        private void MakeSphere(D it)
        {
            var c = Json.Vec(it, "center", 3);
            double r = Units.F(Json.Num(it, "radius", 0.1));
            var ctr = Units.P(c[0], c[1], c[2]);
            var bottom = ctr - XYZ.BasisZ * r;
            var top = ctr + XYZ.BasisZ * r;

            var loop = new CurveLoop();
            loop.Append(Arc.Create(bottom, top, ctr + XYZ.BasisX * r));
            loop.Append(Line.CreateBound(top, bottom));

            var frame = new Frame(ctr, XYZ.BasisX, XYZ.BasisY, XYZ.BasisZ);
            var solid = GeometryCreationUtilities.CreateRevolvedGeometry(
                frame, new List<CurveLoop> { loop }, 0, 2 * Math.PI, Options(MaterialFor(it)));
            Shape(new List<GeometryObject> { solid }, "sphere", it);
        }

        /// <summary>
        /// Lathe: profile [[r, z], ...] (r = distance from the vertical axis, z above 'base') turned 360°
        /// around the axis at 'center'. Pots, vases, lamp shades, table pedestals, bowls.
        /// </summary>
        private void MakeRevolve(D it)
        {
            var c = Json.Vec(it, "center", 2);
            double baseZ = Json.Num(it, "base", 0);
            var profile = Json.Points(Json.Get(it, "profile"), "profile");
            if (profile.Any(p => p[0] < -1e-9)) throw new ArgumentException("revolve profile r values must be >= 0");

            var origin = Units.P(c[0], c[1], baseZ);
            var pts = profile.Select(p => origin + XYZ.BasisX * Units.F(p[0]) + XYZ.BasisZ * Units.F(p[1])).ToList();
            var frame = new Frame(origin, XYZ.BasisX, XYZ.BasisY, XYZ.BasisZ);
            var solid = GeometryCreationUtilities.CreateRevolvedGeometry(
                frame, new List<CurveLoop> { Loop(pts) }, 0, 2 * Math.PI, Options(MaterialFor(it)));
            Shape(new List<GeometryObject> { solid }, "revolve", it);
        }

        /// <summary>
        /// Sweeps a profile [[u, v], ...] along a 3D polyline 'path' (closed = true joins the ends):
        /// moldings, cornices, frames, skirting, handrails. u = right of the first segment, v = up.
        /// </summary>
        private void MakeSweep(D it)
        {
            var raw = Json.Get(it, "path") as System.Collections.IEnumerable;
            if (raw == null) throw new ArgumentException("'path' is required");
            var path = new List<XYZ>();
            foreach (var p in raw)
            {
                var v = Json.Vec(p, 3, "path");
                var q = Units.P(v[0], v[1], v[2]);
                if (path.Count == 0 || path[path.Count - 1].DistanceTo(q) > 0.003) path.Add(q);
            }
            bool closed = Json.Bool(it, "closed");
            if (closed && path.Count > 2 && path[0].DistanceTo(path[path.Count - 1]) < 0.003) path.RemoveAt(path.Count - 1);
            if (path.Count < 2) throw new ArgumentException("path needs at least 2 distinct points");

            var profile = Json.Points(Json.Get(it, "profile"), "profile");
            var mat = MaterialFor(it);

            var segments = new List<Line>();
            for (int i = 0; i + 1 < path.Count; i++) segments.Add(Line.CreateBound(path[i], path[i + 1]));
            if (closed) segments.Add(Line.CreateBound(path[path.Count - 1], path[0]));

            Func<XYZ, XYZ, List<XYZ>> profileAt = (origin, dir) =>
            {
                var right = dir.CrossProduct(XYZ.BasisZ);
                right = right.GetLength() < 1e-6 ? XYZ.BasisX : right.Normalize();
                var up = right.CrossProduct(dir).Normalize();
                return profile.Select(p => origin + right * Units.F(p[0]) + up * Units.F(p[1])).ToList();
            };

            try
            {
                var pathLoop = new CurveLoop();
                foreach (var s in segments) pathLoop.Append(s);
                var first = segments[0];
                var dir0 = (first.GetEndPoint(1) - first.GetEndPoint(0)).Normalize();
                var prof = Loop(Orient(profileAt(first.GetEndPoint(0), dir0), dir0, true));
                var solid = GeometryCreationUtilities.CreateSweptGeometry(
                    pathLoop, 0, first.GetEndParameter(0), new List<CurveLoop> { prof }, Options(mat));
                Shape(new List<GeometryObject> { solid }, "sweep", it);
            }
            catch
            {
                // Fallback for paths Revit will not sweep in one piece: one prism per segment,
                // each extended at the joints so the corners overlap.
                double ext = profile.Max(p => Math.Abs(Units.F(p[0])));
                var solids = new List<GeometryObject>();
                for (int i = 0; i < segments.Count; i++)
                {
                    var s = segments[i];
                    var dir = (s.GetEndPoint(1) - s.GetEndPoint(0)).Normalize();
                    bool extendStart = closed || i > 0, extendEnd = closed || i < segments.Count - 1;
                    var a = s.GetEndPoint(0) - (extendStart ? dir * ext : XYZ.Zero);
                    double length = s.Length + (extendStart ? ext : 0) + (extendEnd ? ext : 0);
                    solids.Add(Prism(profileAt(a, dir), null, dir, length, mat));
                }
                Shape(solids, "sweep", it);
            }
        }

        private void Shape(IList<GeometryObject> geometry, string kind, D it)
        {
            var ds = DirectShape.CreateElement(_doc, new ElementId(BuiltInCategory.OST_GenericModel));
            ds.ApplicationId = "RevitMcpBridge";
            ds.ApplicationDataId = _group;
            ds.SetShape(geometry);
            var name = Json.Str(it, "name");
            if (!string.IsNullOrWhiteSpace(name))
            {
                try { ds.Name = name; } catch { /* some versions do not allow renaming */ }
            }
            Record(ds, kind, it);
        }

        // ---------------------------------------------------------------- geometry helpers

        private static SolidOptions Options(ElementId mat) =>
            new SolidOptions(mat ?? ElementId.InvalidElementId, ElementId.InvalidElementId);

        private static Solid Prism(List<XYZ> outer, List<List<XYZ>> holes, XYZ dir, double distance, ElementId mat)
        {
            if (distance <= 0) throw new ArgumentException("extrusion height/length must be > 0");
            var loops = new List<CurveLoop> { Loop(Orient(outer, dir, true)) };
            if (holes != null)
                foreach (var h in holes) loops.Add(Loop(Orient(h, dir, false)));
            return GeometryCreationUtilities.CreateExtrusionGeometry(loops, dir.Normalize(), distance, Options(mat));
        }

        private static List<XYZ> ToXYZ(List<double[]> pts, double zFeet) =>
            pts.Select(p => new XYZ(Units.F(p[0]), Units.F(p[1]), zFeet)).ToList();

        /// <summary>Closed loop of straight lines; drops repeated and closing duplicate points.</summary>
        private static CurveLoop Loop(List<XYZ> pts)
        {
            var clean = new List<XYZ>();
            foreach (var p in pts)
                if (clean.Count == 0 || clean[clean.Count - 1].DistanceTo(p) > 0.01) clean.Add(p);
            if (clean.Count > 2 && clean[0].DistanceTo(clean[clean.Count - 1]) <= 0.01) clean.RemoveAt(clean.Count - 1);
            if (clean.Count < 3) throw new ArgumentException("a loop needs at least 3 distinct points");

            var loop = new CurveLoop();
            for (int i = 0; i < clean.Count; i++)
                loop.Append(Line.CreateBound(clean[i], clean[(i + 1) % clean.Count]));
            return loop;
        }

        /// <summary>Outer loops counter-clockwise around the extrusion direction, holes clockwise.</summary>
        private static List<XYZ> Orient(List<XYZ> pts, XYZ dir, bool counterClockwise)
        {
            var n = XYZ.Zero;
            for (int i = 0; i < pts.Count; i++)
            {
                var a = pts[i];
                var b = pts[(i + 1) % pts.Count];
                n += new XYZ((a.Y - b.Y) * (a.Z + b.Z), (a.Z - b.Z) * (a.X + b.X), (a.X - b.X) * (a.Y + b.Y));
            }
            bool isCcw = n.DotProduct(dir) > 0;
            if (isCcw == counterClockwise) return pts;
            var copy = new List<XYZ>(pts);
            copy.Reverse();
            return copy;
        }
    }
}
