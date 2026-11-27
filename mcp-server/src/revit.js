// HTTP client for the RevitMcpBridge add-in running inside Revit 2024.
const PORT = Number(process.env.REVIT_MCP_PORT || 8765);

export async function revit(command, args = {}, timeoutMs = 200_000) {
  let res;
  try {
    res = await fetch(`http://localhost:${PORT}/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command, args }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const why = e?.cause?.code || e?.name || e?.message;
    throw new Error(
      `Could not reach Revit on http://localhost:${PORT}/ (${why}). ` +
        `Make sure Revit 2024 is open with a project and the "MCP Bridge" ribbon panel is present.`
    );
  }
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Unexpected reply from Revit (HTTP ${res.status}): ${text.slice(0, 300)}`);
  }
  if (!json.ok) throw new Error(`Revit: ${json.error}`);
  return json.result;
}
