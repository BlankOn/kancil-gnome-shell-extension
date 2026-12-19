/* restScreen.js
 *
 * What the child sees when Kancil time limits kick in, in both modes:
 *
 *   - KancilRestScreen: the whole day's time is used up (or it is outside
 *     the allowed hours). A calm full-screen "time to rest" that cannot be
 *     dismissed. It replaces the GNOME lock screen, which would not hold:
 *     the account password is the child's.
 *   - KancilAppTimeUp: one app's own time is used up. A friendly card over
 *     the screen; the child goes back to other apps with "OK".
 *   - KancilBanner: a short note when time is running out.
 *
 * Both time-up views have a small "for parents" part: with the parent PIN
 * (when one is set), add a few minutes, for the day or for that app. kancild
 * checks the PIN and grants the time; this file only asks.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { _ } from './translations.js';
import { connectClickHandler } from './touch-helper.js';

const BANNER_SECONDS = 6;

// The app's name as the child knows it: the one a parent gave it, if any.
function appName(appId, names = {}) {
    if (names?.[appId])
        return names[appId];
    let app = Shell.AppSystem.get_default().lookup_app(appId);
    return app ? app.get_name() : appId.replace(/\.desktop$/, '');
}

function appIcon(appId, size) {
    let app = Shell.AppSystem.get_default().lookup_app(appId);
    return app
        ? app.create_icon_texture(size)
        : new St.Icon({icon_name: 'application-x-executable-symbolic', icon_size: size});
}

// Above windows and the panel, but below the on-screen keyboard, so the
// parent PIN can be typed on a touchscreen.
function addBelowKeyboard(actor) {
    Main.layoutManager.addTopChrome(actor);
    let keyboardBox = Main.layoutManager.keyboardBox;
    if (keyboardBox?.get_parent() === Main.layoutManager.uiGroup)
        Main.layoutManager.uiGroup.set_child_below_sibling(actor, keyboardBox);
}

// Take all input, like GNOME's lock screen: grab the whole UI rather than
// our actor, so the on-screen keyboard (outside our actor) still gets taps.
// Our actor covers the screen, so nothing under it can be reached.
function takeInput() {
    return Main.pushModal(Main.uiGroup, {actionMode: Shell.ActionMode.SYSTEM_MODAL});
}

// With the whole UI grabbed, keep the keyboard focus on our actors (or the
// on-screen keyboard), never on the panel or windows hidden under them.
// Returns a function that stops watching.
function keepFocusIn(actors, fallback) {
    let list = () => (typeof actors === 'function' ? actors() : actors);
    let inside = actor => actor === null ||
        list().some(a => a.contains(actor)) ||
        Main.layoutManager.keyboardBox.contains(actor);
    let id = global.stage.connect('notify::key-focus', () => {
        if (!inside(global.stage.key_focus))
            fallback().grab_key_focus();
    });
    return () => global.stage.disconnect(id);
}

// The parent PIN keypad: 1-9, then (empty), 0, delete. Keys: '0'..'9' or
// 'back'. PINs are at most 64 characters (kancild's limit).
const PIN_MAX_LENGTH = 64;
const PIN_PAD_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', null, '0', 'back'];

function pinPadPress(text, key) {
    if (key === 'back')
        return text.slice(0, -1);
    if (/^[0-9]$/.test(key) && text.length < PIN_MAX_LENGTH)
        return text + key;
    return text;
}

function minutesLabel(minutes) {
    return _('+%d min').replace('%d', String(minutes));
}

// ---------------------------------------------------------------------------
// "For parents": a few "add time" buttons, and the PIN in a popup
// ---------------------------------------------------------------------------
class ParentGrant {
    /**
     * @param {KancilClient} client
     * @param {number[]} choices - minutes on the buttons
     * @param {function(number): Promise} grant - asks kancild for the minutes
     */
    constructor(client, choices, grant) {
        this._client = client;
        this._grant = grant;
        this._popup = null;

        this.actor = new St.BoxLayout({
            style_class: 'kancil-parent-grant',
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this.actor.add_child(new St.Label({
            text: _('For parents: add more time'),
            style_class: 'kancil-parent-grant-title',
            x_align: Clutter.ActorAlign.CENTER,
        }));

        // Only the "add time" buttons here; the PIN is asked in a popup
        // after one is tapped (and not at all when no PIN is set).
        let row = new St.BoxLayout({style_class: 'kancil-grant-row', x_align: Clutter.ActorAlign.CENTER});
        this._buttons = [];
        for (let minutes of choices) {
            let button = new St.Button({
                style_class: 'kancil-grant-button',
                label: minutesLabel(minutes),
                can_focus: true,
                reactive: true,
                track_hover: true,
            });
            connectClickHandler(button, () => this._onGrant(minutes));
            row.add_child(button);
            this._buttons.push(button);
        }
        this.actor.add_child(row);

        this._message = new St.Label({
            style_class: 'kancil-grant-message',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._message.clutter_text.line_wrap = true;
        // Takes no room (and adds no gap under the buttons) while empty.
        this._message.visible = false;
        this._message.clutter_text.connect('notify::text', () => {
            this._message.visible = this._message.text !== '';
        });
        this.actor.add_child(this._message);
        this.refresh();
    }

    async refresh() {
        this._message.text = '';
        if (!this._client.serviceRunning) {
            this._message.text = _('The Kancil service is not running.');
            return;
        }
        try {
            let state = await this._client.getAuthState();
            if (!state.pin_set)
                this._message.text = _('Set a parent PIN in Kancil Control Center so only parents can add time.');
        } catch (e) {
            this._message.text = e.message;
        }
    }

    focus() {
        this._buttons[0]?.grab_key_focus();
    }

    // The popup, while open: kept in the focus guard of the view.
    get popupActor() {
        return this._popup?.actor ?? null;
    }

    get popupFocus() {
        return this._popup?.focus ?? null;
    }

    async _onGrant(minutes) {
        this._message.text = '';
        try {
            let state = await this._client.getAuthState();
            if (state.pin_set && !state.unlocked) {
                this._openPinPopup(minutes);
                return;
            }
            await this._grant(minutes);
            this._client.refresh();
        } catch (e) {
            // kancild's messages are already readable ("try again in 8 seconds").
            this._message.text = e.message;
        }
    }

    _openPinPopup(minutes) {
        this.closePopup();
        let monitor = Main.layoutManager.primaryMonitor;
        let scrim = new St.Widget({
            style_class: 'kancil-pin-scrim',
            reactive: true,
            layout_manager: new Clutter.BinLayout(),
            x: monitor.x,
            y: monitor.y,
            width: monitor.width,
            height: monitor.height,
        });
        let card = new St.BoxLayout({
            style_class: 'kancil-pin-card',
            orientation: Clutter.Orientation.VERTICAL,
            can_focus: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        scrim.add_child(card);
        card.add_child(new St.Label({
            text: _('Parent PIN'),
            style_class: 'kancil-pin-title',
            x_align: Clutter.ActorAlign.CENTER,
        }));

        let entry = new St.Entry({
            style_class: 'kancil-pin-entry',
            hint_text: _('Parent PIN'),
            can_focus: true,
            x_align: Clutter.ActorAlign.CENTER,
        });
        entry.clutter_text.set_password_char('●');
        card.add_child(entry);
        // A number pad, so the PIN can be entered by touch or mouse; the
        // keyboard still works (PINs may have letters).
        card.add_child(this._makePad(entry));

        let message = new St.Label({
            style_class: 'kancil-grant-message',
            x_align: Clutter.ActorAlign.CENTER,
        });
        message.clutter_text.line_wrap = true;
        card.add_child(message);

        let actions = new St.BoxLayout({style_class: 'kancil-pin-actions', x_align: Clutter.ActorAlign.CENTER});
        let cancel = new St.Button({
            style_class: 'kancil-pin-cancel',
            label: _('Cancel'),
            can_focus: true,
            reactive: true,
            track_hover: true,
        });
        connectClickHandler(cancel, () => this.closePopup());
        let confirm = new St.Button({
            style_class: 'kancil-grant-button kancil-pin-confirm',
            label: _('Add %d min').replace('%d', String(minutes)),
            can_focus: true,
            reactive: true,
            track_hover: true,
        });
        let popup = {actor: scrim, entry, message, busy: false, focus: entry};
        let submit = () => this._confirmPin(popup, minutes);
        connectClickHandler(confirm, submit);
        entry.clutter_text.connect('activate', submit);
        actions.add_child(cancel);
        actions.add_child(confirm);
        card.add_child(actions);

        this._popup = popup;
        // Above the rest screen or the card, below the on-screen keyboard.
        addBelowKeyboard(scrim);
        // The PIN entry has the focus straight away, ready for typing (with
        // a touchscreen GNOME then shows its on-screen keyboard too).
        entry.grab_key_focus();
    }

    async _confirmPin(popup, minutes) {
        if (popup.busy || this._popup !== popup)
            return;
        let pin = popup.entry.get_text();
        if (!pin) {
            popup.message.text = _('Enter the parent PIN first.');
            popup.entry.grab_key_focus();
            return;
        }
        popup.busy = true;
        popup.message.text = '';
        try {
            if (!await this._client.unlock(pin)) {
                popup.entry.set_text('');
                popup.message.text = _('Wrong PIN.');
                return;
            }
            this.closePopup();
            await this._grant(minutes);
            this._client.refresh();
        } catch (e) {
            // kancild's messages are already readable ("try again in 8 seconds").
            if (this._popup === popup)
                popup.message.text = e.message;
            else
                this._message.text = e.message;
        } finally {
            popup.busy = false;
        }
    }

    _makePad(entry) {
        let grid = new Clutter.GridLayout({orientation: Clutter.Orientation.HORIZONTAL});
        let pad = new St.Widget({
            style_class: 'kancil-pin-pad',
            layout_manager: grid,
            x_align: Clutter.ActorAlign.CENTER,
        });
        grid.set_row_spacing(6);
        grid.set_column_spacing(8);
        PIN_PAD_KEYS.forEach((key, index) => {
            if (key === null)
                return;
            let button = new St.Button({
                style_class: 'kancil-pin-key',
                // Not focusable: the PIN entry keeps the focus (and the
                // keyboard, for PINs with letters).
                can_focus: false,
                reactive: true,
                track_hover: true,
            });
            if (key === 'back') {
                button.child = new St.Icon({icon_name: 'edit-clear-symbolic', icon_size: 20});
                button.accessible_name = _('Delete');
            } else {
                button.label = key;
            }
            connectClickHandler(button, () => {
                entry.set_text(pinPadPress(entry.get_text(), key));
                entry.clutter_text.set_cursor_position(-1);
            });
            grid.attach(button, index % 3, Math.floor(index / 3), 1, 1);
        });
        return pad;
    }

    closePopup() {
        if (!this._popup)
            return;
        let {actor} = this._popup;
        this._popup = null;
        Main.layoutManager.removeChrome(actor);
        actor.destroy();
    }

    destroy() {
        this.closePopup();
    }
}

// ---------------------------------------------------------------------------
// Whole day used up
// ---------------------------------------------------------------------------
export class KancilRestScreen {
    constructor(client) {
        this._client = client;
        this._actors = [];
        this._grab = null;
    }

    get shown() {
        return this._actors.length > 0;
    }

    show(outsideHours) {
        if (this.shown) {
            this._title.text = this._titleText(outsideHours);
            return;
        }
        // Cover every monitor; the message goes on the primary one.
        for (let monitor of Main.layoutManager.monitors) {
            let primary = monitor === Main.layoutManager.primaryMonitor;
            let actor = new St.BoxLayout({
                style_class: 'kancil-rest',
                orientation: Clutter.Orientation.VERTICAL,
                reactive: true,
                x: monitor.x,
                y: monitor.y,
                width: monitor.width,
                height: monitor.height,
            });
            if (primary)
                this._fill(actor, outsideHours);
            addBelowKeyboard(actor);
            this._actors.push(actor);
        }
        let main = this._actors[Main.layoutManager.primaryIndex] ?? this._actors[0];
        main.can_focus = true;
        try {
            this._grab = takeInput();
        } catch (e) {
            log(`Kancil: rest screen could not take input: ${e.message}`);
        }
        main.grab_key_focus();
        this._grant?.focus();
        this._unwatchFocus = keepFocusIn(
            () => [...this._actors, this._grant?.popupActor].filter(Boolean),
            () => this._grant?.popupFocus ?? main);
        this._monitorsId = Main.layoutManager.connect('monitors-changed', () => {
            let hours = this._outsideHours;
            this.hide();
            this.show(hours);
        });
    }

    _titleText(outsideHours) {
        this._outsideHours = outsideHours;
        return outsideHours ? _('It is not playtime now') : _('Time to rest');
    }

    _fill(actor, outsideHours) {
        let box = new St.BoxLayout({
            style_class: 'kancil-rest-box',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(new St.Icon({
            icon_name: 'weather-clear-night-symbolic',
            icon_size: 128,
            style_class: 'kancil-rest-moon',
            x_align: Clutter.ActorAlign.CENTER,
        }));
        this._title = new St.Label({
            text: this._titleText(outsideHours),
            style_class: 'kancil-rest-title',
            x_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(this._title);
        box.add_child(new St.Label({
            text: _("Let's play again later"),
            style_class: 'kancil-rest-subtitle',
            x_align: Clutter.ActorAlign.CENTER,
        }));
        this._grant = new ParentGrant(this._client, [15, 30, 60],
            minutes => this._client.grantExtraTime(minutes));
        box.add_child(this._grant.actor);
        actor.add_child(box);
    }

    hide() {
        if (this._monitorsId) {
            Main.layoutManager.disconnect(this._monitorsId);
            this._monitorsId = 0;
        }
        this._unwatchFocus?.();
        this._unwatchFocus = null;
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        this._grant?.destroy();
        for (let actor of this._actors) {
            Main.layoutManager.removeChrome(actor);
            actor.destroy();
        }
        this._actors = [];
        this._grant = null;
        this._title = null;
    }
}

// ---------------------------------------------------------------------------
// One app's time used up
// ---------------------------------------------------------------------------
export class KancilAppTimeUp {
    constructor(client) {
        this._client = client;
        this._actor = null;
        this._grab = null;
        this._appId = null;
    }

    get appId() {
        return this._actor ? this._appId : null;
    }

    show(appId) {
        if (this._actor && this._appId === appId)
            return;
        this.hide();
        this._appId = appId;
        let monitor = Main.layoutManager.primaryMonitor;

        this._actor = new St.Widget({
            style_class: 'kancil-app-time-up-scrim',
            reactive: true,
            layout_manager: new Clutter.BinLayout(),
            x: monitor.x,
            y: monitor.y,
            width: monitor.width,
            height: monitor.height,
        });
        let card = new St.BoxLayout({
            style_class: 'kancil-app-time-up',
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        let icon = appIcon(appId, 96);
        icon.x_align = Clutter.ActorAlign.CENTER;
        card.add_child(icon);
        card.add_child(new St.Label({
            text: _('Time for %s is up for today')
                .replace('%s', appName(appId, this._client.status?.appNames)),
            style_class: 'kancil-app-time-up-title',
            x_align: Clutter.ActorAlign.CENTER,
        }));
        card.add_child(new St.Label({
            text: _('You can play with something else.'),
            style_class: 'kancil-app-time-up-subtitle',
            x_align: Clutter.ActorAlign.CENTER,
        }));
        let ok = new St.Button({
            style_class: 'kancil-ok-button',
            label: _('OK'),
            can_focus: true,
            reactive: true,
            track_hover: true,
            x_align: Clutter.ActorAlign.CENTER,
        });
        connectClickHandler(ok, () => this.hide());
        card.add_child(ok);
        this._grant = new ParentGrant(this._client, [10, 15, 30],
            async minutes => {
                await this._client.grantAppExtraTime(appId, minutes);
                this.hide();
            });
        card.add_child(this._grant.actor);
        this._actor.add_child(card);

        addBelowKeyboard(this._actor);
        try {
            this._grab = takeInput();
        } catch (e) {
            log(`Kancil: app time-up card could not take input: ${e.message}`);
        }
        ok.grab_key_focus();
        this._unwatchFocus = keepFocusIn(
            () => [this._actor, this._grant?.popupActor].filter(Boolean),
            () => this._grant?.popupFocus ?? ok);
    }

    hide() {
        this._unwatchFocus?.();
        this._unwatchFocus = null;
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        this._grant?.destroy();
        if (this._actor) {
            Main.layoutManager.removeChrome(this._actor);
            this._actor.destroy();
            this._actor = null;
        }
        this._grant = null;
    }
}

// ---------------------------------------------------------------------------
// "N minutes left"
// ---------------------------------------------------------------------------
export class KancilBanner {
    constructor() {
        this._actor = null;
        this._timeoutId = 0;
    }

    show(text) {
        this.hide();
        let monitor = Main.layoutManager.primaryMonitor;
        let panelBox = Main.layoutManager.panelBox;
        this._actor = new St.Label({
            text,
            style_class: 'kancil-banner',
            opacity: 0,
        });
        Main.layoutManager.addTopChrome(this._actor);
        let [, width] = this._actor.get_preferred_width(-1);
        this._actor.set_position(
            Math.round(monitor.x + (monitor.width - width) / 2),
            panelBox.y + panelBox.height + 16);
        this._actor.ease({opacity: 255, duration: 250, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, BANNER_SECONDS, () => {
            this._timeoutId = 0;
            this.hide();
            return GLib.SOURCE_REMOVE;
        });
    }

    hide() {
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
        if (this._actor) {
            Main.layoutManager.removeChrome(this._actor);
            this._actor.destroy();
            this._actor = null;
        }
    }
}

export function minutesLeftText(seconds, appId = null, names = {}) {
    let minutes = Math.max(1, Math.round(seconds / 60));
    return appId
        ? _('%s: %d minutes left').replace('%s', appName(appId, names)).replace('%d', String(minutes))
        : _('%d minutes of playtime left').replace('%d', String(minutes));
}
