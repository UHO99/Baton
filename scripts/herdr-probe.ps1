$root = Split-Path -Parent $PSScriptRoot
& node (Join-Path $root "scripts\real-github-verify.mjs")
