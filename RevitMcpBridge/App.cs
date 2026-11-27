using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Reflection;
using System.Text;
using System.Threading;
using Autodesk.Revit.Attributes;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;

namespace RevitMcpBridge
{
    /// <summary>One request coming from the MCP server, executed on Revit's API thread.</summary>
    internal class Job
    {
        public string Command;
        public Dictionary<string, object> Args;
        public object Result;
        public string Error;
        public readonly ManualResetEventSlim Done = new ManualResetEventSlim(false);
    }

    /// <summary>Runs queued jobs inside a valid Revit API context (ExternalEvent).</summary>
    internal class BridgeHandler : IExternalEventHandler
    {
        private readonly ConcurrentQueue<Job> _queue = new ConcurrentQueue<Job>();

        public void Enqueue(Job job) => _queue.Enqueue(job);

        public void Execute(UIApplication app)
        {
            while (_queue.TryDequeue(out var job))
            {
                try
                {
                    job.Result = Commands.Run(app, job.Command, job.Args);
                }
                catch (Exception ex)
                {
                    job.Error = ex.Message;
                    App.Log(job.Command + " failed: " + ex);
                }
                finally
                {
                    job.Done.Set();
                }
            }
        }

        public string GetName() => "Revit MCP Bridge";
    }

    public class App : IExternalApplication
    {
        public static int Port = 8765;
        internal static bool Listening;
        internal static string LastError;

        private static ExternalEvent _event;
        private static BridgeHandler _handler;
        private static HttpListener _listener;
        private static Thread _thread;

        public Result OnStartup(UIControlledApplication app)
        {
            try
            {
                var env = Environment.GetEnvironmentVariable("REVIT_MCP_PORT");
                if (int.TryParse(env, out var p) && p > 0) Port = p;

                _handler = new BridgeHandler();
                _event = ExternalEvent.Create(_handler);

                _listener = new HttpListener();
                _listener.Prefixes.Add($"http://localhost:{Port}/");
                _listener.Start();
                Listening = true;

                _thread = new Thread(Loop) { IsBackground = true, Name = "RevitMcpBridge" };
                _thread.Start();
                Log("Listening on http://localhost:" + Port + "/");
            }
            catch (Exception ex)
            {
                LastError = ex.Message;
                Log("Startup failed: " + ex);
            }

            try { AddRibbon(app); } catch (Exception ex) { Log("Ribbon failed: " + ex); }
            return Result.Succeeded;
        }

        public Result OnShutdown(UIControlledApplication app)
        {
            Listening = false;
            try { _listener?.Stop(); _listener?.Close(); } catch { }
            return Result.Succeeded;
        }

        private static void AddRibbon(UIControlledApplication app)
        {
            var panel = app.CreateRibbonPanel("MCP Bridge");
            var data = new PushButtonData("McpBridgeStatus", "MCP\nDurum",
                Assembly.GetExecutingAssembly().Location, typeof(StatusCommand).FullName)
            {
                ToolTip = "Revit MCP Bridge bağlantı durumunu gösterir."
            };
            panel.AddItem(data);
        }

        private static void Loop()
        {
            while (Listening && _listener != null && _listener.IsListening)
            {
                HttpListenerContext ctx;
                try { ctx = _listener.GetContext(); }
                catch { break; }

                try { Handle(ctx); }
                catch (Exception ex) { Log("Request error: " + ex); }
            }
        }

        private static void Handle(HttpListenerContext ctx)
        {
            Dictionary<string, object> response;
            try
            {
                if (ctx.Request.HttpMethod == "GET")
                {
                    response = new Dictionary<string, object> { { "ok", true }, { "result", "RevitMcpBridge alive" } };
                }
                else
                {
                    string body;
                    using (var reader = new StreamReader(ctx.Request.InputStream, Encoding.UTF8))
                        body = reader.ReadToEnd();

                    var req = Json.Parse(body);
                    var job = new Job
                    {
                        Command = Json.Str(req, "command") ?? "",
                        Args = Json.Obj(req, "args") ?? new Dictionary<string, object>()
                    };

                    _handler.Enqueue(job);
                    _event.Raise();

                    if (!job.Done.Wait(TimeSpan.FromSeconds(180)))
                    {
                        response = new Dictionary<string, object>
                        {
                            { "ok", false },
                            { "error", "Timed out waiting for Revit. Revit may be busy or a dialog may be open." }
                        };
                    }
                    else if (job.Error != null)
                    {
                        response = new Dictionary<string, object> { { "ok", false }, { "error", job.Error } };
                    }
                    else
                    {
                        response = new Dictionary<string, object> { { "ok", true }, { "result", job.Result } };
                    }
                }
            }
            catch (Exception ex)
            {
                response = new Dictionary<string, object> { { "ok", false }, { "error", ex.Message } };
            }

            var bytes = Encoding.UTF8.GetBytes(Json.Serialize(response));
            ctx.Response.ContentType = "application/json; charset=utf-8";
            ctx.Response.ContentLength64 = bytes.Length;
            ctx.Response.OutputStream.Write(bytes, 0, bytes.Length);
            ctx.Response.OutputStream.Close();
        }

        internal static void Log(string message)
        {
            try
            {
                File.AppendAllText(Path.Combine(Path.GetTempPath(), "RevitMcpBridge.log"),
                    DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + message + Environment.NewLine);
            }
            catch { }
        }
    }

    [Transaction(TransactionMode.ReadOnly)]
    public class StatusCommand : IExternalCommand
    {
        public Result Execute(ExternalCommandData commandData, ref string message, ElementSet elements)
        {
            var text = App.Listening
                ? $"Dinleniyor: http://localhost:{App.Port}/\nMCP sunucusu bu adrese bağlanır."
                : "Bağlantı başlatılamadı.\n" + (App.LastError ?? "") +
                  "\nDetay: %TEMP%\\RevitMcpBridge.log";
            TaskDialog.Show("Revit MCP Bridge", text);
            return Result.Succeeded;
        }
    }
}
