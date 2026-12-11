/* displayScale.js
 *
 * Kancil makes everything bigger for children by setting the display scale
 * to 150% (as Settings → Displays → Scale does), or the closest scale the
 * screen mode supports, and puts the previous scale back afterwards.
 *
 * The change is applied as a *temporary* configuration through Mutter's
 * org.gnome.Mutter.DisplayConfig interface: it is never written to
 * monitors.xml, so other sessions and later logins keep their own settings.
 * When monitors are plugged in or out, Mutter rebuilds the layout at the old
 * scale; the scale is then applied again.
 *
 * Mutter lives in the GNOME Shell process itself, so every call here is
 * asynchronous; a synchronous call would deadlock the shell.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { KANCIL_DISPLAY_SCALE, pickScale, rescaledPositions } from './kancilMode.js';

const DEST = 'org.gnome.Mutter.DisplayConfig';
const PATH = '/org/gnome/Mutter/DisplayConfig';
const IFACE = 'org.gnome.Mutter.DisplayConfig';
const METHOD_TEMPORARY = 1;
const LAYOUT_MODE_PHYSICAL = 2;

function call(method, params, replyType, callback) {
    Gio.DBus.session.call(DEST, PATH, IFACE, method, params,
        replyType ? new GLib.VariantType(replyType) : null,
        Gio.DBusCallFlags.NONE, -1, null, (conn, result) => {
            try {
                callback(conn.call_finish(result), null);
            } catch (e) {
                callback(null, e);
            }
        });
}

// Parse GetCurrentState into what is needed to re-apply the layout.
function parseState(reply) {
    let [serial, monitors, logicalMonitors, properties] = reply.deepUnpack();

    let currentModes = new Map(); // connector -> {id, scales}
    for (let [[connector], modes] of monitors) {
        for (let [id, , , , , scales, props] of modes) {
            if (props['is-current']?.deepUnpack())
                currentModes.set(connector, {id, scales});
        }
    }

    let logical = logicalMonitors.map(([x, y, scale, transform, primary, specs]) => ({
        x, y, scale, transform, primary,
        connectors: specs.map(([connector]) => connector),
    }));
    let layoutMode = properties['layout-mode']?.deepUnpack();
    return {serial, currentModes, logical, layoutMode};
}

function configVariant(state, logical) {
    let monitors = logical.map(lm => [
        lm.x, lm.y, lm.scale, lm.transform, lm.primary,
        lm.connectors
            .filter(c => state.currentModes.has(c))
            .map(c => [c, state.currentModes.get(c).id, {}]),
    ]);
    return new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})',
        [state.serial, METHOD_TEMPORARY, monitors, {}]);
}

export class KancilDisplayScale {
    constructor() {
        this._active = false;
        this._saved = null; // [{connectors, x, y, scale}] before Kancil
        this._monitorsId = 0;
        this._idleId = 0;
    }

    enable() {
        if (this._active)
            return;
        this._active = true;
        this._monitorsId = Main.layoutManager.connect('monitors-changed', () => this._queueSync());
        this._sync();
    }

    disable() {
        if (!this._active)
            return;
        this._active = false;
        if (this._monitorsId) {
            Main.layoutManager.disconnect(this._monitorsId);
            this._monitorsId = 0;
        }
        if (this._idleId) {
            GLib.source_remove(this._idleId);
            this._idleId = 0;
        }
        this._restore();
    }

    _queueSync() {
        if (this._idleId)
            return;
        this._idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._idleId = 0;
            if (this._active)
                this._sync();
            return GLib.SOURCE_REMOVE;
        });
    }

    _sync() {
        call('GetCurrentState', null, '(ua((ssss)a(siiddada{sv})a{sv})a(iiduba(ssss)a{sv})a{sv})',
            (reply, error) => {
                if (error) {
                    log(`Praya: Kancil: cannot read the display configuration: ${error.message}`);
                    return;
                }
                if (this._active)
                    this._applyKancilScale(parseState(reply));
            });
    }

    _applyKancilScale(state) {
        let targets = state.logical.map(lm => {
            let mode = state.currentModes.get(lm.connectors[0]);
            return pickScale(mode?.scales, KANCIL_DISPLAY_SCALE) ?? lm.scale;
        });
        if (state.logical.every((lm, i) => Math.abs(lm.scale - targets[i]) < 1e-3))
            return; // Already there (also stops the monitors-changed echo).

        // Remember the layout from before Kancil, once.
        if (!this._saved) {
            this._saved = state.logical.map(lm => ({
                connectors: lm.connectors, x: lm.x, y: lm.y, scale: lm.scale,
            }));
        }

        let positions = state.layoutMode === LAYOUT_MODE_PHYSICAL
            ? state.logical.map(lm => ({x: lm.x, y: lm.y}))
            : rescaledPositions(state.logical, targets);
        let logical = state.logical.map((lm, i) => ({
            ...lm, scale: targets[i], x: positions[i].x, y: positions[i].y,
        }));
        call('ApplyMonitorsConfig', configVariant(state, logical), null, (_reply, error) => {
            if (error)
                log(`Praya: Kancil: could not set the display scale: ${error.message}`);
        });
    }

    _restore() {
        let saved = this._saved;
        this._saved = null;
        if (!saved)
            return;
        call('GetCurrentState', null, '(ua((ssss)a(siiddada{sv})a{sv})a(iiduba(ssss)a{sv})a{sv})',
            (reply, error) => {
                if (error)
                    return;
                let state = parseState(reply);
                // Only when the same monitors are still there; otherwise
                // Mutter's own configuration for them is the right one.
                let key = lm => lm.connectors.join(',');
                let byKey = new Map(saved.map(s => [key(s), s]));
                if (state.logical.length !== saved.length ||
                    !state.logical.every(lm => byKey.has(key(lm))))
                    return;
                let logical = state.logical.map(lm => {
                    let s = byKey.get(key(lm));
                    return {...lm, x: s.x, y: s.y, scale: s.scale};
                });
                call('ApplyMonitorsConfig', configVariant(state, logical), null, (_r, e) => {
                    if (e)
                        log(`Praya: Kancil: could not restore the display scale: ${e.message}`);
                });
            });
    }
}
