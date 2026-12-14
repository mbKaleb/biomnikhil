#!/bin/bash
# Kept at the old path. biomnikhil.app made before v0.1.14, and v0.1.13's
# launcher restarting after its update, still run app/run-mac.sh; the launcher
# is in app/scripts/ now.
exec /bin/bash "$(dirname "$0")/scripts/run-mac.sh" "$@"
