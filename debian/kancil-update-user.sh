#!/bin/sh
EXT_NAME="kancil@blankonlinux.id"
# Overridable so the script can be exercised by the test suite without
# touching the real system extension or the user's home.
SRC="${KANCIL_EXT_SRC:-/usr/share/gnome-shell/extensions/$EXT_NAME}"
DEST="${KANCIL_EXT_DEST:-$HOME/.local/share/gnome-shell/extensions/$EXT_NAME}"
VERSION_FILE="$DEST/.installed-version"
AUTOSTART_FILE="$HOME/.config/autostart/kancil-extension-update.desktop"
SYSTEM_EXT_DIR="${KANCIL_SYSTEM_EXT_DIR:-/usr/share/gnome-shell/extensions}"
USER_EXT_DIR=$(dirname "$DEST")

# Make sure Kancil is on. The package's gschema override only sets the
# default list of enabled extensions, which does nothing for a user who
# already has their own list (every Praya user does). Done at every login,
# not only after an update: when the package was installed, the copy below
# may have been made from the package's postinst, where there is no session
# to enable it in.
enable_kancil() {
    gnome-extensions enable "$EXT_NAME" 2>/dev/null && return 0
    # GNOME Shell not reachable: add it to the setting directly.
    current=$(gsettings get org.gnome.shell enabled-extensions 2>/dev/null) || return 0
    case "$current" in
        *"'$EXT_NAME'"*) return 0 ;;
        "@as []"|"[]") new="['$EXT_NAME']" ;;
        *) new="${current%]}, '$EXT_NAME']" ;;
    esac
    gsettings set org.gnome.shell enabled-extensions "$new" 2>/dev/null || true
}

# Kancil replaces Praya (the packages conflict). Removing the Praya package
# leaves the per-user copy its updater made, still enabled, because that
# updater went away with the package: Praya would keep loading instead of
# Kancil. Clean it up the way Praya's own updater does on removal.
remove_praya_leftovers() {
    for praya in praya@blankonlinux.id praya-generic@blankonlinux.id; do
        [ -d "$SYSTEM_EXT_DIR/$praya" ] && continue
        [ -e "$USER_EXT_DIR/$praya" ] || continue
        gnome-extensions disable "$praya" 2>/dev/null || true
        rm -rf "${USER_EXT_DIR:?}/$praya"
    done
    rm -f "$HOME/.config/autostart/praya-extension-update.desktop"
}

# If package source is gone, clean up user files and exit
if [ ! -d "$SRC" ]; then
    gnome-extensions disable "$EXT_NAME" 2>/dev/null || true
    rm -rf "$DEST"
    rm -f "$AUTOSTART_FILE"
    exit 0
fi

# Get package version
PKG_VERSION=$(dpkg-query -W -f='${Version}' kancil-gnome-shell-extension 2>/dev/null || echo "unknown")

remove_praya_leftovers

# Check if already up to date
if [ -f "$VERSION_FILE" ] && [ "$(cat "$VERSION_FILE")" = "$PKG_VERSION" ]; then
    enable_kancil
    exit 0
fi

# Install into a fresh directory and swap it into place instead of copying
# over the live extension.
INSTALL_DIR=$(dirname "$DEST")
STAGE="$INSTALL_DIR/.$EXT_NAME.new.$$"
OLD="$INSTALL_DIR/.$EXT_NAME.old.$$"

mkdir -p "$INSTALL_DIR" || exit 1

# Clean up a previous attempt of *this* process (there should be none).
rm -rf "$STAGE" "$OLD" || exit 1

if ! mkdir -p "$STAGE" || ! cp -a "$SRC/." "$STAGE/"; then
    echo "kancil-update-user: failed to stage extension in $STAGE" >&2
    rm -rf "$STAGE"
    exit 1
fi

# Keep the old tree until the new one is in place, so a failed rename can be
# rolled back. `mv` of the symlink itself is fine: it never touches its target.
if [ -e "$DEST" ] || [ -L "$DEST" ]; then
    if ! mv "$DEST" "$OLD"; then
        echo "kancil-update-user: failed to move old extension out of the way" >&2
        rm -rf "$STAGE"
        exit 1
    fi
fi

if ! mv "$STAGE" "$DEST"; then
    echo "kancil-update-user: failed to install extension into $DEST" >&2
    [ -e "$OLD" ] && mv "$OLD" "$DEST"
    rm -rf "$STAGE"
    exit 1
fi

rm -rf "$OLD"

# Only recorded after a complete, successful install, so a failed or
# interrupted update is retried on the next login.
echo "$PKG_VERSION" > "$VERSION_FILE"
enable_kancil
