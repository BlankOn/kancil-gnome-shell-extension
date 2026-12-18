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

# Turn Kancil on. The package's gschema override only sets the default list
# of enabled extensions, which does nothing for a user who already has their
# own list (every Praya user does). Praya and Kancil cannot be on together:
# the one turned on last turns the other off (rivals.js). Fails (returns 1)
# outside a desktop session, as in the package's postinst.
enable_kancil() {
    gnome-extensions enable "$EXT_NAME" 2>/dev/null && return 0
    # GNOME Shell not reachable: add it to the setting directly, but only
    # with a session bus; without one the change would not be kept.
    [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ] || return 1
    current=$(gsettings get org.gnome.shell enabled-extensions 2>/dev/null) || return 1
    case "$current" in
        *"'$EXT_NAME'"*) return 0 ;;
        "@as []"|"[]") new="['$EXT_NAME']" ;;
        *) new="${current%]}, '$EXT_NAME']" ;;
    esac
    gsettings set org.gnome.shell enabled-extensions "$new" 2>/dev/null || return 1
    # Like GNOME's own enable: an extension also in disabled-extensions
    # stays off.
    current=$(gsettings get org.gnome.shell disabled-extensions 2>/dev/null) || return 0
    case "$current" in
        *"'$EXT_NAME'"*) ;;
        *) return 0 ;;
    esac
    items=${current#\[}
    items=${items%\]}
    new=""
    old_ifs=$IFS
    IFS=','
    for item in $items; do
        item=$(printf '%s' "$item" | sed 's/^ *//; s/ *$//')
        [ "$item" = "'$EXT_NAME'" ] && continue
        new="${new:+$new, }$item"
    done
    IFS=$old_ifs
    gsettings set org.gnome.shell disabled-extensions "[$new]" 2>/dev/null || true
}

# Whether the user has Praya on, i.e. chose Praya over Kancil.
praya_chosen() {
    current=$(gsettings get org.gnome.shell enabled-extensions 2>/dev/null) || return 1
    case "$current" in
        *"'praya@blankonlinux.id'"*|*"'praya-generic@blankonlinux.id'"*) return 0 ;;
    esac
    return 1
}

# Removing the Praya package leaves the per-user copy its updater made,
# still enabled, because that updater went away with the package: Praya
# would keep loading. Clean it up the way Praya's own updater does on
# removal. While the Praya package is installed, its copy is left alone.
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

# Set when turning Kancil on after installing it failed (no session in the
# postinst); the next login tries again.
PENDING_FILE="$DEST/.enable-pending"

# Check if already up to date
if [ -f "$VERSION_FILE" ] && [ "$(cat "$VERSION_FILE")" = "$PKG_VERSION" ]; then
    if [ -f "$PENDING_FILE" ] && enable_kancil; then
        rm -f "$PENDING_FILE"
    fi
    exit 0
fi

# Never installed for this user before: Kancil is turned on even over Praya
# (installing Kancil asks for it). An update leaves the user's choice alone.
FIRST_INSTALL=1
[ -f "$VERSION_FILE" ] && FIRST_INSTALL=0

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
if [ "$FIRST_INSTALL" = 1 ] || ! praya_chosen; then
    enable_kancil || touch "$PENDING_FILE"
fi
