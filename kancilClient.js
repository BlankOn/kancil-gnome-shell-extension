/* kancilClient.js
 *
 * Talks to kancild, the Kancil parental controls system service
 * (id.blankonlinux.Kancil on the system bus):
 *
 *   - reads the current user's status and follows its signals;
 *   - reports which app is in front and whether the user is idle, so kancild
 *     can keep the detailed per-app history and per-app limits;
 *   - offers the parent actions the rest screen needs (PIN unlock, extra
 *     time).
 *
 * kancild enforces the limits; the desktop only shows them.
 *
 * When kancild is not installed, a development override from the environment
 * can stand in for it (see devOverrideStatus in kancilMode.js). It is ignored
 * whenever kancild is running, so it cannot be used to leave preschool mode.
 * KANCIL_BUS=session talks to a development kancild on the session bus
 * (`python3 -m kancil.daemon --session`).
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { devOverrideStatus, isScreenOff, parseKancilStatus } from './kancilMode.js';

const BUS_NAME = 'id.blankonlinux.Kancil';
const OBJECT_PATH = '/id/blankonlinux/Kancil';
const INTERFACE = 'id.blankonlinux.Kancil1';
const CALL_TIMEOUT_MS = 30000;
// Re-read the status this often while managed, so the time left keeps moving
// even between kancild's signals.
const REFRESH_SECONDS = 30;
// Activity reports: on every change, and at least this often (kancild drops
// reports older than 90 s).
const HEARTBEAT_SECONDS = 30;
// No keyboard or pointer input for this long counts as idle.
const IDLE_MS = 2 * 60 * 1000;

export class KancilClient {
    /**
     * @param {function(object)} onStatus - called with the parsed status
     *   (see parseKancilStatus) whenever it may have changed
     * @param {object} [hooks] - optional {onTimeWarning(secondsLeft),
     *   onTimeUp(), onAppTimeWarning(appId, secondsLeft), onAppTimeUp(appId),
     *   onAppBlocked(appId)}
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
        this._reporting = false;

        let busType = GLib.getenv('KANCIL_BUS') === 'session'
            ? Gio.BusType.SESSION : Gio.BusType.SYSTEM;
        try {
            this._bus = Gio.bus_get_sync(busType, null);
        } catch (e) {
            log(`Kancil: no bus: ${e.message}`);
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

    get user() {
        return this._user;
    }

    get serviceRunning() {
        return this._serviceRunning;
    }

    /** Call a kancild method; resolves with the unpacked reply. */
    call(method, signature = null, values = [], replyType = null) {
        return new Promise((resolve, reject) => {
            if (!this._bus || !this._serviceRunning) {
                reject(new Error('kancild is not running'));
                return;
            }
            this._bus.call(BUS_NAME, OBJECT_PATH, INTERFACE, method,
                signature ? new GLib.Variant(signature, values) : null,
                replyType ? new GLib.VariantType(replyType) : null,
                Gio.DBusCallFlags.NONE, CALL_TIMEOUT_MS, this._cancellable,
                (conn, result) => {
                    try {
                        let reply = conn.call_finish(result);
                        resolve(replyType ? reply.deepUnpack() : null);
                    } catch (e) {
                        if (e instanceof GLib.Error)
                            Gio.DBusError.strip_remote_error(e);
                        reject(e);
                    }
                });
        });
    }

    async getAuthState() {
        let [json] = await this.call('GetAuthState', null, [], '(s)');
        return JSON.parse(json);
    }

    async unlock(pin) {
        let [ok] = await this.call('Unlock', '(s)', [pin], '(b)');
        return ok;
    }

    grantExtraTime(minutes) {
        return this.call('GrantExtraTime', '(su)', [this._user, minutes]);
    }

    grantAppExtraTime(appId, minutes) {
        return this.call('GrantAppExtraTime', '(ssu)', [this._user, appId, minutes]);
    }

    refresh() {
        if (!this._bus || !this._serviceRunning)
            return;
        this.call('GetStatus', null, [], '(s)')
            .then(([json]) => this._setStatus(parseKancilStatus(json)))
            .catch(e => {
                if (!(e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)))
                    log(`Kancil: GetStatus failed: ${e.message}`);
            });
    }

    _useFallback() {
        let override = devOverrideStatus(name => GLib.getenv(name));
        if (override)
            log(`Kancil: kancild not running, using ${override.mode} mode from the environment`);
        this._setStatus(override || parseKancilStatus(null));
    }

    _setStatus(status) {
        this._status = status;
        this._syncReporting();
        try {
            this._onStatus(status);
        } catch (e) {
            logError(e, 'Kancil: status handler failed');
        }
    }

    _onSignal(name, params) {
        let args = params ? params.deepUnpack() : [];
        if (name !== 'AuthChanged' && args[0] !== this._user)
            return;

        try {
            if (name === 'TimeWarning')
                this._hooks.onTimeWarning?.(args[1]);
            else if (name === 'TimeUp')
                this._hooks.onTimeUp?.();
            else if (name === 'AppTimeWarning')
                this._hooks.onAppTimeWarning?.(args[1], args[2]);
            else if (name === 'AppTimeUp')
                this._hooks.onAppTimeUp?.(args[1]);
            else if (name === 'AppBlocked')
                this._hooks.onAppBlocked?.(args[1]);
        } catch (e) {
            logError(e, `Kancil: ${name} handler failed`);
        }
        this.refresh();
    }

    // ---- activity reports ----------------------------------------------------

    _syncReporting() {
        let want = this._serviceRunning && this._status.managed;
        if (want && !this._reporting)
            this._startReporting();
        else if (!want && this._reporting)
            this._stopReporting();
    }

    _startReporting() {
        this._reporting = true;
        this._idle = false;
        this._tracker = Shell.WindowTracker.get_default();
        this._focusAppId = this._tracker.connect('notify::focus-app', () => this._report());
        this._idleMonitor = global.backend.get_core_idle_monitor();
        this._armIdleWatch();
        // The screen gone dark or locked is not screen time either. (logind's
        // locked hint covers locking; this also covers the screen going dark
        // without a lock. Suspend and logout stop the count in kancild.)
        Main.screenShield?.connectObject(
            'active-changed', () => this._report(),
            'locked-changed', () => this._report(),
            this);
        this._heartbeatId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, HEARTBEAT_SECONDS, () => {
            this._report();
            return GLib.SOURCE_CONTINUE;
        });
        this._report();
    }

    _armIdleWatch() {
        this._idleWatchId = this._idleMonitor.add_idle_watch(IDLE_MS, () => {
            this._idleWatchId = 0;
            this._idle = true;
            this._report();
            this._activeWatchId = this._idleMonitor.add_user_active_watch(() => {
                this._activeWatchId = 0;
                this._idle = false;
                this._report();
                this._armIdleWatch();
            });
        });
    }

    _stopReporting() {
        this._reporting = false;
        if (this._focusAppId) {
            this._tracker.disconnect(this._focusAppId);
            this._focusAppId = 0;
        }
        for (let key of ['_idleWatchId', '_activeWatchId']) {
            if (this[key]) {
                this._idleMonitor.remove_watch(this[key]);
                this[key] = 0;
            }
        }
        Main.screenShield?.disconnectObject(this);
        if (this._heartbeatId) {
            GLib.source_remove(this._heartbeatId);
            this._heartbeatId = 0;
        }
    }

    _report() {
        if (!this._reporting)
            return;
        let appId = this._tracker.focus_app?.get_id() ?? '';
        let away = this._idle || isScreenOff(Main.screenShield);
        this.call('ReportActivity', '(sb)', [away ? '' : appId, away])
            .catch(e => log(`Kancil: ReportActivity failed: ${e.message}`));
    }

    destroy() {
        this._stopReporting();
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
