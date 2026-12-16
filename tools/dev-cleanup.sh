# Shared by run-rdp.sh and run-devkit.sh (through dev-datahome.sh).
#
# Stop whatever a previous `make run` / `make run-mutter-devkit` left
# running: its GNOME Shell, the devkit viewer, gnome-remote-desktop, the RDP
# client, and any app opened inside it. A run that crashed, froze or was
# started twice otherwise keeps holding the display, the RDP port and the
# extension's data home, and the next run comes up blank.
#
# Every process of a dev session carries the session's private data home in
# its environment (dev-datahome.sh exports it before starting anything), so
# that is how they are found. Only the current user's processes are touched,
# and nothing outside a dev session has that environment entry.
#
# The caller must set DEV_DATA_HOME before sourcing this file, and must call
# kancil_dev_cleanup before exporting XDG_DATA_HOME itself.

kancil_dev_cleanup() {
	local marker="XDG_DATA_HOME=$DEV_DATA_HOME"
	local pids=() dir pid alive

	for dir in /proc/[0-9]*; do
		pid="${dir#/proc/}"
		[ "$pid" = "$$" ] && continue
		[ -O "$dir" ] || continue
		if tr '\0' '\n' 2>/dev/null < "$dir/environ" | grep -qxF "$marker"; then
			pids+=("$pid")
		fi
	done

	[ "${#pids[@]}" -eq 0 ] && return 0

	echo "==> Stopping ${#pids[@]} process(es) left by a previous run"
	kill -TERM "${pids[@]}" 2>/dev/null || true
	for _ in $(seq 20); do
		alive=0
		for pid in "${pids[@]}"; do
			kill -0 "$pid" 2>/dev/null && alive=1
		done
		[ "$alive" = 0 ] && return 0
		sleep 0.25
	done
	# Some (a frozen shell, the devkit viewer) ignore SIGTERM.
	echo "==> Forcing the remaining ones to stop"
	kill -KILL "${pids[@]}" 2>/dev/null || true
	sleep 0.5
}
