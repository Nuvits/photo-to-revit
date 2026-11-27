using System;
using System.Collections.Generic;
using System.Linq;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;
using D = System.Collections.Generic.Dictionary<string, object>;

namespace RevitMcpBridge
{
    internal static class Units
    {
        public const double FootInMeters = 0.3048;
        public static double F(double meters) => meters / FootInMeters;
        public static double M(double feet) => feet * FootInMeters;
        public static XYZ P(double x, double y, double z) => new XYZ(F(x), F(y), F(z));
    }

    internal static class Commands
    {
        public const string TagPrefix = "MCP:";

        public static object Run(UIApplication uiapp, string command, D args)
        {
            switch (command)
            {
                case "ping": return Ping(uiapp);
                case "model_info": return ModelInfo(RequireDoc(uiapp));
                case "build": return new SceneBuilder(RequireDoc(uiapp)).Build(args);
                case "delete_group": return DeleteGroup(RequireDoc(uiapp), args);
                case "capture_view": return ViewCapture.Capture(RequireDoc(uiapp), args);
                default: throw new InvalidOperationException("Unknown command: " + command);
            }
        }

        private static Document RequireDoc(UIApplication uiapp)
        {
            var doc = uiapp.ActiveUIDocument?.Document;
            if (doc == null)
                throw new InvalidOperationException("No active document. Open or create a project in Revit first.");
            if (doc.IsFamilyDocument)
                throw new InvalidOperationException("The active document is a family. Open a project (.rvt) instead.");
            return doc;
        }

        private static object Ping(UIApplication uiapp)
        {
            var doc = uiapp.ActiveUIDocument?.Document;
            return new D
            {
                { "revit_version", uiapp.Application.VersionNumber },
                { "revit_build", uiapp.Application.VersionBuild },
                { "document", doc?.Title },
                { "port", App.Port }
            };
        }

        private static object ModelInfo(Document doc)
        {
            var levels = new FilteredElementCollector(doc).OfClass(typeof(Level)).Cast<Level>()
                .OrderBy(l => l.Elevation)
                .Select(l => (object)new D
                {
                    { "id", l.Id.Value },
                    { "name", l.Name },
                    { "elevation_m", Math.Round(Units.M(l.Elevation), 4) }
                })
                .ToList();

            var groups = Tagged(doc, null)
                .GroupBy(GroupOf)
                .Select(g => (object)new D { { "group", g.Key }, { "count", g.Count() } })
                .ToList();

            return new D
            {
                { "document", doc.Title },
                { "path", doc.PathName },
                { "units", "All MCP coordinates are meters. Revit internal units (feet) are converted by the add-in." },
                { "levels", levels },
                { "mcp_groups", groups }
            };
        }

        private static object DeleteGroup(Document doc, D args)
        {
            bool all = Json.Bool(args, "all");
            string group = Json.Str(args, "group");
            if (!all && string.IsNullOrWhiteSpace(group))
                throw new ArgumentException("Pass 'group' or 'all': true.");

            var ids = Tagged(doc, all ? null : group).Select(e => e.Id).ToList();
            using (var t = new Transaction(doc, "MCP: delete " + (all ? "all" : group)))
            {
                t.Start();
                if (ids.Count > 0) doc.Delete(ids);
                t.Commit();
            }
            return new D { { "deleted", ids.Count } };
        }

        /// <summary>Elements created by the bridge carry "MCP:&lt;group&gt;" in their Comments parameter.</summary>
        internal static List<Element> Tagged(Document doc, string group)
        {
            var filter = new ElementMulticategoryFilter(new List<BuiltInCategory>
            {
                BuiltInCategory.OST_Walls, BuiltInCategory.OST_Floors, BuiltInCategory.OST_GenericModel
            });
            var result = new List<Element>();
            foreach (var e in new FilteredElementCollector(doc).WhereElementIsNotElementType().WherePasses(filter))
            {
                var tag = e.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString();
                if (tag == null || !tag.StartsWith(TagPrefix)) continue;
                if (group == null || tag.Substring(TagPrefix.Length) == group) result.Add(e);
            }
            return result;
        }

        internal static string GroupOf(Element e) =>
            e.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).AsString().Substring(TagPrefix.Length);
    }

    /// <summary>Turns Revit warnings into text instead of modal dialogs, so automation never blocks.</summary>
    internal class FailureSwallower : IFailuresPreprocessor
    {
        private readonly List<string> _log;
        public FailureSwallower(List<string> log) { _log = log; }

        public FailureProcessingResult PreprocessFailures(FailuresAccessor fa)
        {
            bool resolved = false;
            foreach (var f in fa.GetFailureMessages())
            {
                if (f.GetSeverity() == FailureSeverity.Warning)
                {
                    _log.Add("Revit warning: " + f.GetDescriptionText());
                    fa.DeleteWarning(f);
                }
                else if (f.HasResolutions())
                {
                    _log.Add("Revit error (auto-resolved): " + f.GetDescriptionText());
                    fa.ResolveFailure(f);
                    resolved = true;
                }
                else
                {
                    _log.Add("Revit error: " + f.GetDescriptionText());
                    return FailureProcessingResult.ProceedWithRollBack;
                }
            }
            return resolved ? FailureProcessingResult.ProceedWithCommit : FailureProcessingResult.Continue;
        }
    }
}
