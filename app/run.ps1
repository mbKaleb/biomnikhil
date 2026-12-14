# Kept at the old path. Shortcuts made before v0.1.14, and v0.1.13's launcher
# restarting after its update, still run app\run.ps1; the launcher is in
# app\scripts\ now.
param(
    [switch]$Reinstall
)
& "$PSScriptRoot\scripts\run.ps1" @PSBoundParameters
exit $LASTEXITCODE
