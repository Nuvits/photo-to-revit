using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using Autodesk.Revit.DB;
using D = System.Collections.Generic.Dictionary<string, object>;

namespace RevitMcpBridge
{
    /// <summary>Renders a perspective "MCP Camera" 3D view to PNG so the model can be compared with the photo.</summary>
    internal static class ViewCapture
    {
        private const string ViewName = "MCP Camera";

        /// <summary>
        /// The Revit API has no field-of-view setting; the FOV follows the perspective crop box size.
        /// Measured in Revit 2024: a freshly created perspective view's default crop height spans
        /// tan(vertical half-angle) = 0.350. Crop sizes are scaled relative to that default.
        /// </summary>
        private const double DefaultVerticalTanHalf = 0.350;

        public static object Capture(Document doc, D a)
        {
            View3D view;
            XYZ eye, target;
            var notes = new List<string>();

            using (var t = new Transaction(doc, "MCP: camera"))
            {
                t.Start();
                view = FreshView(doc, notes);

                if (Json.Has(a, "eye") && Json.Has(a, "target"))
                {
                    var e = Json.Vec(a, "eye", 3);
                    var g = Json.Vec(a, "target", 3);
                    eye = Units.P(e[0], e[1], e[2]);
                    target = Units.P(g[0], g[1], g[2]);
                }
                else
                {
                    DefaultCamera(doc, out eye, out target);
                }

                var forward = (target - eye).Normalize();
                var upHint = Json.Has(a, "up") ? ToXYZ(Json.Vec(a, "up", 3)) : XYZ.BasisZ;
                var up = upHint - forward * forward.DotProduct(upHint);
                if (up.GetLength() < 1e-6) up = XYZ.BasisZ - forward * forward.DotProduct(XYZ.BasisZ);
                up = up.GetLength() < 1e-6 ? XYZ.BasisY : up.Normalize();
                view.SetOrientation(new ViewOrientation3D(eye, up, forward));

                view.DisplayStyle = Json.Str(a, "style") == "realistic" ? DisplayStyle.Realistic : DisplayStyle.ShadingWithEdges;
                view.DetailLevel = ViewDetailLevel.Fine;

                var crop = Json.Obj(a, "crop_tan");
                if (crop != null)
                {
                    try { ApplyCropTangents(view, crop); }
                    catch (Exception ex) { notes.Add("Field of view not applied: " + ex.Message); }
                }
                else if (Json.Has(a, "aspect"))
                {
                    try
                    {
                        double aspect = Json.Num(a, "aspect", 1.5);
                        var box = view.CropBox;
                        double h = box.Max.Y - box.Min.Y;
                        double cx = (box.Max.X + box.Min.X) / 2;
                        box.Min = new XYZ(cx - h * aspect / 2, box.Min.Y, box.Min.Z);
                        box.Max = new XYZ(cx + h * aspect / 2, box.Max.Y, box.Max.Z);
                        view.CropBox = box;
                    }
                    catch (Exception ex) { notes.Add("Aspect not applied: " + ex.Message); }
                }
                t.Commit();
            }

            var dir = Path.Combine(Path.GetTempPath(), "RevitMcpBridge");
            Directory.CreateDirectory(dir);
            var prefix = "capture_" + DateTime.Now.Ticks;
            var options = new ImageExportOptions
            {
                ExportRange = ExportRange.SetOfViews,
                FilePath = Path.Combine(dir, prefix),
                HLRandWFViewsFileType = ImageFileType.PNG,
                ShadowViewsFileType = ImageFileType.PNG,
                ImageResolution = ImageResolution.DPI_150,
                ZoomType = ZoomFitType.FitToPage,
                FitDirection = FitDirectionType.Horizontal,
                PixelSize = (int)Json.Num(a, "width_px", 1400)
            };
            options.SetViewsAndSheets(new List<ElementId> { view.Id });
            doc.ExportImage(options);

            var file = new DirectoryInfo(dir).GetFiles(prefix + "*.png")
                .OrderByDescending(f => f.LastWriteTimeUtc).FirstOrDefault();
            if (file == null) throw new InvalidOperationException("Revit did not write the image file.");

            return new D
            {
                { "path", file.FullName },
                { "view", view.Name },
                { "eye_m", new[] { Units.M(eye.X), Units.M(eye.Y), Units.M(eye.Z) } },
                { "target_m", new[] { Units.M(target.X), Units.M(target.Y), Units.M(target.Z) } },
                { "notes", notes }
            };
        }

        /// <summary>Deletes old MCP camera views (when possible) and creates a new one with the default crop.</summary>
        private static View3D FreshView(Document doc, List<string> notes)
        {
            var old = new FilteredElementCollector(doc).OfClass(typeof(View3D)).Cast<View3D>()
                .Where(v => !v.IsTemplate && v.Name.StartsWith(ViewName)).ToList();
            bool nameFree = true;
            foreach (var v in old)
            {
                try { doc.Delete(v.Id); }
                catch
                {
                    if (v.Name == ViewName) nameFree = false;
                    notes.Add($"'{v.Name}' could not be deleted (is it the active view?), using a new view.");
                }
            }

            var vft = new FilteredElementCollector(doc).OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>()
                .First(x => x.ViewFamily == ViewFamily.ThreeDimensional);
            var view = View3D.CreatePerspective(doc, vft.Id);
            view.Name = nameFree ? ViewName : ViewName + " " + DateTime.Now.ToString("HHmmss");
            return view;
        }

        /// <summary>
        /// Sets the crop so the render covers the given tangent extents around the optical axis
        /// (left/right/bottom/top = offset / focal length, as in a pinhole camera; may be asymmetric).
        /// </summary>
        private static void ApplyCropTangents(View3D view, D crop)
        {
            double left = Json.Num(crop, "left", -0.5), right = Json.Num(crop, "right", 0.5);
            double bottom = Json.Num(crop, "bottom", -0.35), top = Json.Num(crop, "top", 0.35);
            if (right <= left || top <= bottom) throw new ArgumentException("crop_tan extents are inverted");

            var box = view.CropBox;
            double h0 = box.Max.Y - box.Min.Y;
            double cx = (box.Max.X + box.Min.X) / 2;
            double cy = (box.Max.Y + box.Min.Y) / 2;
            double k = (h0 / 2) / DefaultVerticalTanHalf; // crop units per unit of tangent

            box.Min = new XYZ(cx + left * k, cy + bottom * k, box.Min.Z);
            box.Max = new XYZ(cx + right * k, cy + top * k, box.Max.Z);
            view.CropBox = box;
        }

        private static XYZ ToXYZ(double[] v) => new XYZ(v[0], v[1], v[2]);

        /// <summary>Looks at all MCP-created elements from a high corner.</summary>
        private static void DefaultCamera(Document doc, out XYZ eye, out XYZ target)
        {
            BoundingBoxXYZ total = null;
            foreach (var e in Commands.Tagged(doc, null))
            {
                var bb = e.get_BoundingBox(null);
                if (bb == null) continue;
                if (total == null) total = new BoundingBoxXYZ { Min = bb.Min, Max = bb.Max };
                else
                {
                    total.Min = new XYZ(Math.Min(total.Min.X, bb.Min.X), Math.Min(total.Min.Y, bb.Min.Y), Math.Min(total.Min.Z, bb.Min.Z));
                    total.Max = new XYZ(Math.Max(total.Max.X, bb.Max.X), Math.Max(total.Max.Y, bb.Max.Y), Math.Max(total.Max.Z, bb.Max.Z));
                }
            }

            if (total == null)
            {
                target = XYZ.Zero;
                eye = Units.P(-20, -20, 15);
                return;
            }
            target = (total.Min + total.Max) / 2;
            double diag = Math.Max(total.Max.DistanceTo(total.Min), Units.F(5));
            eye = target + new XYZ(-1, -1, 0.7).Normalize() * diag * 2.0;
        }
    }
}
