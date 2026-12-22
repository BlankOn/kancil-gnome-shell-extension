// Repair what a previous session of this account left behind.
//
// When an app re-activates xdg-desktop-portal while the session is logging
// out (Nonton did, reloading its crashed web view), systemd keeps a start job
// for the portal and gnome-session cannot restart the session bus. At the
// next login the portal is still the old one, stuck without its GNOME
// backend, and every GTK app waits for it before showing a window: only the
// spinning cursor, until the computer restarts. Restart such a portal.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import { isLeftoverUnit } from './kancilMode.js';

const SYSTEMD = 'org.freedesktop.systemd1';
const MANAGER_PATH = '/org/freedesktop/systemd1';
const MANAGER_IFACE = 'org.freedesktop.systemd1.Manager';
const UNIT_IFACE = 'org.freedesktop.systemd1.Unit';
const PORTAL_UNIT = 'xdg-desktop-portal.service';

async function call(path, iface, method, params, replyType) {
    let reply = await Gio.DBus.session.call(SYSTEMD, path, iface, method, params,
        replyType ? new GLib.VariantType(replyType) : null,
        Gio.DBusCallFlags.NONE, 5000, null);
    return reply.recursiveUnpack();
}

async function unitInfo(path) {
    let [props] = await call(path, 'org.freedesktop.DBus.Properties', 'GetAll',
        new GLib.Variant('(s)', [UNIT_IFACE]), '(a{sv})');
    return {
        activeState: props.ActiveState,
        // When it last left "inactive", i.e. began to start (systemd's
        // monotonic clock, in microseconds).
        startedAt: Number(props.InactiveExitTimestampMonotonic ?? 0),
    };
}

export async function repairLeftoverPortal() {
    try {
        let [shellPath] = await call(MANAGER_PATH, MANAGER_IFACE, 'GetUnitByPID',
            new GLib.Variant('(u)', [new Gio.Credentials().get_unix_pid()]), '(o)');
        let shell = await unitInfo(shellPath);

        let portalPath;
        try {
            [portalPath] = await call(MANAGER_PATH, MANAGER_IFACE, 'GetUnit',
                new GLib.Variant('(s)', [PORTAL_UNIT]), '(o)');
        } catch {
            return false; // Not loaded: nothing left over.
        }
        let portal = await unitInfo(portalPath);
        if (!isLeftoverUnit(portal, shell.startedAt))
            return false;

        console.log(`Kancil: ${PORTAL_UNIT} is left over from the previous session ` +
            `(${portal.activeState}); restarting it`);
        await call(MANAGER_PATH, MANAGER_IFACE, 'RestartUnit',
            new GLib.Variant('(ss)', [PORTAL_UNIT, 'replace']), '(o)');
        return true;
    } catch (e) {
        // Not under systemd (a development shell), or no user manager.
        console.debug(`Kancil: could not check ${PORTAL_UNIT}: ${e.message}`);
        return false;
    }
}
