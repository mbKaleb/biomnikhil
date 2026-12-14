# Kept at the old path: Start menu entries made before v0.1.14 still run
# app\uninstall.ps1. The uninstaller is in app\scripts\ now.
& "$PSScriptRoot\scripts\uninstall.ps1" @args
exit $LASTEXITCODE
