/* kancilClient.js
 *
 * Reads the current user's Kancil status from kancild, the parental controls
 * system service (id.blankonlinux.Kancil on the system bus), and follows its
 * signals. The desktop only displays what kancild decides; limits are
 * enforced by kancild itself.
 *
 * When kancild is not installed, a development override from the environment
 * can stand in for it (see devOverrideStatus in kancilMode.js). It is ignored
 * whenever kancild is running, so it cannot be used to leave preschool mode.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import { devOverrideStatus, parseKancilStatus } from './kancilMode.js';

const BUS_NAME = 'id.blankonlinux.Kancil';
const OBJECT_PATH = '/id/blankonlinux/Kancil';
const INTERFACE = 'id.blankonlinux.Kancil1';
const CALL_TIMEOUT_MS = 5000;
// Re-read the status this often while managed, so the time bar keeps moving
// even between kancild's signals.
const REFRESH_SECONDS = 30;

export class KancilClient {
    /**
     * @param {function(object)} onStatus - called with the parsed status
     *   (see parseKancilStatus) whenever it may have changed
     * @param {object} [hooks] - optional {onTimeWarning(secondsLeft), onTimeUp(), onAppBlocked(appId)}
     */
    constructor(onStatus, hooks = {}) {
        this._onStatus = onStatus;
        this._hooks = hooks;
        this._user = GLib.get_user_name();
        this._status = parseKancilStatus(null);
        this._serviceRunning = false;
        this._cancellable = new Gio.Cancellable();
        this._signalId = 0;
        this._refreshId = 0;

        try {
            this._bus = Gio.bus_get_sync(Gio.BusType.SYSTEM, null);
        } catch (e) {
            log(`Praya: Kancil: no system bus: ${e.message}`);
            this._bus = null;
        }

        if (this._bus) {
            this._signalId = this._bus.signal_subscribe(
                BUS_NAME, INTERFACE, null, OBJECT_PATH, null,
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, _path, _iface, name, params) => this._onSignal(name, params));
            this._watchId = Gio.bus_watch_name_on_connection(
                this._bus, BUS_NAME, Gio.BusNameWatcherFlags.NONE,
                () => {
                    this._serviceRunning = true;
                    this.refresh();
                },
                () => {
                    this._serviceRunning = false;
                    this._useFallback();
                });
        } else {
            this._useFallback();
        }

        this._refreshId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, REFRESH_SECONDS, () => {
            if (this._serviceRunning && this._status.managed)
                this.refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    get status() {
        return this._status;
    }

    refresh() {
        if (!this._bus || !this._serviceRunning)
            return;
        this._bus.call(BUS_NAME, OBJECT_PATH, INTERFACE, 'GetStatus', null,
            new GLib.VariantType('(s)'), Gio.DBusCallFlags.NONE,
            CALL_TIMEOUT_MS, this._cancellable, (conn, result) => {
                try {
                    let [json] = conn.call_finish(result).deepUnpack();
                    this._setStatus(parseKancilStatus(json));
                } catch (e) {
                    if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    log(`Praya: Kancil: GetStatus failed: ${e.message}`);
                }
            });
    }

    _useFallback() {
        let override = devOverrideStatus(name => GLib.getenv(name));
        if (override)
            log(`Praya: Kancil: kancild not running, using ${override.mode} mode from the environment`);
        this._setStatus(override || parseKancilStatus(null));
    }

    _setStatus(status) {
        this._status = status;
        try {
            this._onStatus(status);
        } catch (e) {
            logError(e, 'Praya: Kancil status handler failed');
        }
    }

    _onSignal(name, params) {
        let args = params.deepUnpack();
        if (args[0] !== this._user)
            return;

        try {
            if (name === 'TimeWarning')
                this._hooks.onTimeWarning?.(args[1]);
            else if (name === 'TimeUp')
                this._hooks.onTimeUp?.();
            else if (name === 'AppBlocked')
                this._hooks.onAppBlocked?.(args[1]);
        } catch (e) {
            logError(e, `Praya: Kancil ${name} handler failed`);
        }
        this.refresh();
    }

    destroy() {
        this._cancellable.cancel();
        if (this._refreshId) {
            GLib.source_remove(this._refreshId);
            this._refreshId = 0;
        }
        if (this._watchId) {
            Gio.bus_unwatch_name(this._watchId);
            this._watchId = 0;
        }
        if (this._bus && this._signalId) {
            this._bus.signal_unsubscribe(this._signalId);
            this._signalId = 0;
        }
        this._onStatus = () => {};
        this._hooks = {};
    }
}
