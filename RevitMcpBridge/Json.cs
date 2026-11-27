using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Web.Script.Serialization;
using D = System.Collections.Generic.Dictionary<string, object>;

namespace RevitMcpBridge
{
    /// <summary>Small JSON helpers on top of JavaScriptSerializer (no extra DLLs to ship).</summary>
    internal static class Json
    {
        private static readonly JavaScriptSerializer S = new JavaScriptSerializer
        {
            MaxJsonLength = int.MaxValue,
            RecursionLimit = 512
        };

        public static D Parse(string s) =>
            string.IsNullOrWhiteSpace(s) ? new D() : S.Deserialize<D>(s);

        public static string Serialize(object o) => S.Serialize(o);

        public static object Get(D d, string key) =>
            d != null && d.TryGetValue(key, out var v) ? v : null;

        public static bool Has(D d, string key) => Get(d, key) != null;

        public static string Str(D d, string key) => Get(d, key)?.ToString();

        public static double Num(D d, string key, double fallback)
        {
            var v = Get(d, key);
            return v == null ? fallback : ToDouble(v);
        }

        public static bool Bool(D d, string key, bool fallback = false)
        {
            var v = Get(d, key);
            return v == null ? fallback : Convert.ToBoolean(v, CultureInfo.InvariantCulture);
        }

        public static D Obj(D d, string key) => Get(d, key) as D;

        public static List<D> Objs(D d, string key)
        {
            var list = new List<D>();
            if (Get(d, key) is IEnumerable items && !(items is string))
                foreach (var item in items)
                    if (item is D obj) list.Add(obj);
            return list;
        }

        public static double ToDouble(object v) => Convert.ToDouble(v, CultureInfo.InvariantCulture);

        /// <summary>Reads a numeric array like [x, y] or [x, y, z].</summary>
        public static double[] Vec(object v, int length, string what)
        {
            if (!(v is IEnumerable items) || v is string)
                throw new ArgumentException($"'{what}' must be an array of {length} numbers");
            var result = new List<double>();
            foreach (var item in items) result.Add(ToDouble(item));
            if (result.Count < length)
                throw new ArgumentException($"'{what}' must have {length} numbers");
            return result.ToArray();
        }

        public static double[] Vec(D d, string key, int length) => Vec(Get(d, key), length, key);

        /// <summary>Reads [[x,y], [x,y], ...].</summary>
        public static List<double[]> Points(object v, string what)
        {
            var list = new List<double[]>();
            if (!(v is IEnumerable items) || v is string)
                throw new ArgumentException($"'{what}' must be an array of points");
            foreach (var item in items) list.Add(Vec(item, 2, what));
            return list;
        }

        /// <summary>Reads [[[x,y],...], [[x,y],...]] (list of loops). Missing key gives empty list.</summary>
        public static List<List<double[]>> Loops(D d, string key)
        {
            var loops = new List<List<double[]>>();
            if (Get(d, key) is IEnumerable items && !(items is string))
                foreach (var loop in items) loops.Add(Points(loop, key));
            return loops;
        }
    }
}
