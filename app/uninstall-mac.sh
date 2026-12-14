#!/bin/bash
# Kept at the old path: "Uninstall biomnikhil.command" made before v0.1.14
# still runs app/uninstall-mac.sh. The uninstaller is in app/scripts/ now.
exec /bin/bash "$(dirname "$0")/scripts/uninstall-mac.sh" "$@"
