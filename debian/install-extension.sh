#!/bin/sh
# Stage the Kancil extension into a Debian package tree for one variant.
#
# Usage:
#   debian/install-extension.sh <dest-dir> <KANCIL_GENERIC 0|1>
#
# Generates distro.js / distro.py / metadata.json for the variant into a
# scratch directory (so the working tree is left untouched), resolves the
# uuid, and installs the extension under
# <dest-dir>/usr/share/gnome-shell/extensions/<uuid>/.
set -e

DEST="$1"
GENERIC="$2"

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_DIR"

SCRATCH="$(mktemp -d)"
trap 'rm -rf "$SCRATCH"' EXIT

KANCIL_GENERIC="$GENERIC" KANCIL_DISTRO_OUT="$SCRATCH" tools/gen-distro.sh >/dev/null
# Ask the generator for the uuid directly instead of importing distro.js with
# Node: the packaging build must not depend on a JavaScript runtime.
UUID="$(KANCIL_GENERIC="$GENERIC" tools/gen-distro.sh --print-uuid)"

EXT="$DEST/usr/share/gnome-shell/extensions/$UUID"
install -d "$EXT"

# Variant-agnostic sources.
for f in extension.js indicator.js constants.js chatbot.js chatbotEndpoint.js taskbar.js \
	translations.js touch-helper.js startButton.js searchProviders.js \
	searchResults.js searchEngine.js powerIndicator.js rivals.js kancilMode.js kancilClient.js preschool.js displayScale.js restScreen.js sessionRepair.js \
	contributors.py kancil_control.py stylesheet.css; do
	install -m 644 "$f" "$EXT/"
done
install -m 755 kancil-preferences.py lowspec-dialog.py kancil-control-center.py "$EXT/"

# Kancil Control Center: a desktop file gives it its name and icon (and lets
# kancild recognise it). Its Exec points at the BlankOn extension's path.
if [ "$GENERIC" = 0 ]; then
	install -D -m 644 id.blankonlinux.KancilControlCenter.desktop \
		"$DEST/usr/share/applications/id.blankonlinux.KancilControlCenter.desktop"
fi

# Generated per-variant files.
install -m 644 "$SCRATCH/distro.js" "$SCRATCH/distro.py" "$SCRATCH/metadata.json" "$EXT/"

# Assets and translations.
install -d "$EXT/assets"
install -m 644 assets/logo-white.png "$EXT/assets/"
install -m 644 assets/kancil.png "$EXT/assets/"
install -d "$EXT/locale"
for lang in $(cat po/LINGUAS); do
	install -d "$EXT/locale/$lang/LC_MESSAGES"
	install -m 644 "locale/$lang/LC_MESSAGES/kancil.mo" "$EXT/locale/$lang/LC_MESSAGES/"
done

echo "Staged $UUID into $DEST"
