<#
.SYNOPSIS
    Local quality gate: backend ruff + unit tests, frontend eslint + typecheck.

.DESCRIPTION
    By default only checks that need no running service/database are executed.
    -Integration also runs the API regression suite, which expects the backend
    at http://127.0.0.1:8000 (override with STUDIO_BASE_URL) and a login-able
    admin account (STUDIO_TEST_USER / STUDIO_TEST_PASSWORD).
    -Build additionally runs a full frontend production build.

.EXAMPLE
    ./scripts/check.ps1
    ./scripts/check.ps1 -Integration -Build
#>
param(
    [switch]$Integration,
    [switch]$Build
)

# Native commands (wsl.exe) may print warnings on stderr; with 'Stop' PowerShell
# 5 turns that noise into a terminating error, so rely on exit codes instead.
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$wslRoot = (wsl -e wslpath -a -u $root 2>$null).Trim()
if (-not $wslRoot) {
    Write-Host 'FAILED: cannot resolve workspace path inside WSL' -ForegroundColor Red
    exit 1
}
$python = if ($env:STUDIO_PYTHON) { $env:STUDIO_PYTHON } else { '/home/suhm/anaconda3/envs/agentscope/bin/python' }

$failed = @()

function Invoke-Step {
    param([string]$Name, [scriptblock]$Action)
    Write-Host "==> $Name" -ForegroundColor Cyan
    & $Action
    if ($LASTEXITCODE -ne 0) {
        $script:failed += $Name
        Write-Host "FAILED: $Name" -ForegroundColor Red
    }
}

function Invoke-Wsl {
    param([string]$Command)
    $cmd = "PY='$python'; if [ ! -x `"`$PY`" ]; then PY=python3; fi; cd '$wslRoot/server' && $Command"
    wsl -e bash -lc $cmd 2>&1
}

Invoke-Step 'backend: ruff' { Invoke-Wsl '$PY -m ruff check .' }
Invoke-Step 'backend: compile' { Invoke-Wsl '$PY -m py_compile main.py agent_platform/*.py scripts/*.py' }
Invoke-Step 'backend: unit tests' { Invoke-Wsl '$PY -m pytest tests/test_units.py' }

if ($Integration) {
    Invoke-Step 'backend: api regression' { Invoke-Wsl '$PY -m pytest tests/test_api.py' }
}

Push-Location (Join-Path $root 'web/frontend')
try {
    Invoke-Step 'frontend: eslint' { pnpm lint }
    Invoke-Step 'frontend: typecheck' { pnpm exec tsc -b }
    if ($Build) {
        Invoke-Step 'frontend: build' { pnpm build }
    }
}
finally {
    Pop-Location
}

if ($failed.Count -gt 0) {
    Write-Host "`nGate failed: $($failed -join ', ')" -ForegroundColor Red
    exit 1
}
Write-Host "`nAll checks passed" -ForegroundColor Green
