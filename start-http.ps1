$ErrorActionPreference = 'Stop'
$env:MCP_TRANSPORT = 'http'

Set-Location -LiteralPath $PSScriptRoot
$node = Get-Command node -ErrorAction Stop
& $node.Source (Join-Path $PSScriptRoot 'private-atlassian-mcp.js')
if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}
