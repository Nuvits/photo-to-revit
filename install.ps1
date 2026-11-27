# Builds the Revit 2024 add-in, installs it for the current user and installs the MCP server's packages.
# Usage:  powershell -ExecutionPolicy Bypass -File install.ps1
$ErrorActionPreference = "Stop"
$root = $PSScriptRoot

Write-Host "1/3  Building RevitMcpBridge (Revit 2024)..."
dotnet build "$root\RevitMcpBridge\RevitMcpBridge.csproj" -c Release -nologo -v q
if ($LASTEXITCODE -ne 0) { throw "Build failed" }

Write-Host "2/3  Installing the add-in..."
$addins = Join-Path $env:APPDATA "Autodesk\Revit\Addins\2024"
$target = Join-Path $addins "RevitMcpBridge"
New-Item -ItemType Directory -Force $target | Out-Null
Copy-Item "$root\RevitMcpBridge\bin\Release\RevitMcpBridge.dll" $target -Force
Copy-Item "$root\RevitMcpBridge\RevitMcpBridge.addin" $addins -Force
Write-Host "     -> $addins\RevitMcpBridge.addin"

Write-Host "3/3  Installing MCP server packages..."
Push-Location "$root\mcp-server"
npm install --no-fund --no-audit --loglevel=error
Pop-Location

Write-Host ""
Write-Host "Done. Start Revit 2024, open a project, and check the 'MCP Bridge' ribbon panel."
