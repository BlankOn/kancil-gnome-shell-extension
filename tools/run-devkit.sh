#!/bin/bash
# Run a nested GNOME Shell using GNOME 50's `--devkit` (the replacement for
# the removed `--nested`), loading the Praya extension straight from the
# working tree and enabling it. No RDP involved.
#
# Invoked by `make run-mutter-devkit`, which wraps it in dbus-run-session so
# the nested shell gets its own session bus instead of registering its
# services on the one your real desktop is using.
set -e

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# The uuid depends on the variant (PRAYA_GENERIC). Allow an override.
UUID="${UUID:-$("$REPO_DIR/tools/uuid.sh")}"

# Load the extension from the working tree via a throwaway data home.
source "$REPO_DIR/tools/dev-datahome.sh"

SHELL_PID=""
KANCILD_PID=""
cleanup() {
	trap - EXIT INT TERM
	echo
	echo "==> Shutting down"
	[ -n "$SHELL_PID" ] && kill "$SHELL_PID" 2>/dev/null
	[ -n "$KANCILD_PID" ] && kill "$KANCILD_PID" 2>/dev/null
	wait 2>/dev/null
	exit 0
}
trap cleanup EXIT INT TERM

# `make run-kancil`: a development kancild (from KANCIL_SERVICE_DIR) on this
# session bus, with its state kept in KANCIL_STATE_DIR. It counts time but
# never stops apps or ends sessions (--no-enforce).
if [ -n "${KANCIL_SERVICE_DIR:-}" ]; then
	echo "==> Starting development kancild from $KANCIL_SERVICE_DIR"
	(cd "$KANCIL_SERVICE_DIR" && exec python3 -m kancil.daemon --session --no-enforce \
		--tick 2 --state-dir "$KANCIL_STATE_DIR") &
	KANCILD_PID=$!
	export PRAYA_KANCIL_BUS=session
	sleep 1
	# `make run-kancil-preschool`: start managed right away instead of going
	# through the Control Center's setup, unless settings already exist.
	if [ -n "${KANCIL_SEED_APPS:-}" ] && [ ! -s "$KANCIL_STATE_DIR/policies.json" ]; then
		echo "==> Giving $(id -un) a preschool policy (no settings yet)"
		set -- --mode preschool --limit "${KANCIL_SEED_LIMIT:-45}"
		for app in ${KANCIL_SEED_APPS//,/ }; do
			set -- "$@" --allow "$app"
		done
		(cd "$KANCIL_SERVICE_DIR" && python3 -m kancil.ctl --session set "$(id -un)" "$@" >/dev/null) ||
			echo "!!! Could not set the policy; use the Control Center instead."
	fi
fi

echo "==> Starting nested GNOME Shell (devkit)"
gnome-shell --devkit --wayland &
SHELL_PID=$!

# A brand new data home carries no enabled-extensions state of its own, so
# wait for the shell's extension service and enable Praya explicitly.
echo "==> Waiting for GNOME Shell to come up"
for _ in $(seq 60); do
	if gnome-extensions list 2>/dev/null | grep -qx "$UUID"; then
		echo "==> Enabling $UUID"
		gnome-extensions enable "$UUID" || true
		break
	fi
	sleep 0.5
done

wait "$SHELL_PID"
