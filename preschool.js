/* preschool.js
 *
 * Kancil preschool mode: Kancil turned into a very simple, tablet-like
 * desktop for young children. It is switched on by kancild (see
 * kancilClient.js) and switched off again when the mode changes.
 *
 *   - Top bar: bigger, with a larger BlankOn logo (opens home), the open
 *     app's name with a big close button, the time left ("Time left: 3
 *     min"), and brightness, volume and network (Wi-Fi or cable) buttons.
 *     Taskbar, date/time, show desktop and the quick settings menu are
 *     hidden; only the battery icon stays.
 *   - Home: the Kancil panel as an almost full-screen grid of big tiles for
 *     the apps the parent allowed. It never opens by itself: the logo
 *     opens and closes it, also over a running app ("peek").
 *     A power button at its top right offers, in a big child-sized dialog,
 *     sleep, logging out, restarting or turning the computer off.
 *     Tiles are in alphabetical order until the child moves them: holding a
 *     tile picks it up, like on a phone, and the order is kept in
 *     ~/.config/kancil/home-order.json.
 *   - Windows: always maximized, one app at a time. Opening an app puts
 *     the others in the background (minimized, as they were), and so does
 *     the close button (only the Control Center really closes), so the
 *     desktop shows after closing. Up to 10 wait there, then the one used
 *     longest ago is closed.
 *     Shortcuts that move, minimize or resize windows, switch apps or open
 *     the overview are turned off while the mode is active.
 *
 * Limits themselves (allowed apps, screen time) are enforced by kancild;
 * this file only shapes the interface.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import NM from 'gi://NM';
import Polkit from 'gi://Polkit';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Slider from 'resource:///org/gnome/shell/ui/slider.js';
import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';

import { _ } from './translations.js';
import { connectClickHandler, enableTouchScroll } from './touch-helper.js';
import { KancilDisplayScale } from './displayScale.js';
import {
    homeAppIds,
    homeColumns,
    matchesSearch,
    networkIcon,
    signalLevel,
    wifiNetworks,
    GTK_SCROLLBAR_CSS,
    withKancilCss,
    withoutKancilCss,
    appsToClose,
    touchRecent,
    mergeHomeOrder,
    moveItem,
    orderHomeApps,
    parseHomeOrder,
    timeLeft,
    scrollThumb,
    slotAt,
    slotPosition,
    tileColors,
} from './kancilMode.js';

const HOME_MARGIN = 10;
// The open app's icon on the top bar, next to its name.
const APP_TITLE_ICON_SIZE = 26;
// Apps the big close button really closes; others go to the background.
// By application id, so it also works without the app's desktop file.
const REALLY_CLOSE_APP_IDS = ['id.blankonlinux.KancilControlCenter'];
// Background and text of a tile whose app's time is up today.
const TIME_UP_TILE_COLORS = ['#B4B2A9', '#444441'];
// The brightness slider never goes below this: a dark screen would hide it.
const MIN_BRIGHTNESS = 0.1;
// Home is much wider than the regular Kancil panel (indicator.js), so it
// slides in more slowly to keep the same calm feel; closing stays quick.
const HOME_SHOW_MS = 400;
const HOME_HIDE_MS = 180;
const TILE_GAP = 20;
// Matches the .kancil-preschool-tile border; St widths exclude the border.
const TILE_BORDER = 5;
const TILE_ICON_SIZE = 96;
// The scroller column beside the tiles (see .kancil-preschool-scroller), and
// how long the list slides when a chevron is pressed.
const SCROLLER_WIDTH = 64;
const SCROLL_STEP_MS = 350;
// Holding the child's name this long opens the Kancil Control Center.
// The face grows while held (parent corner): by this many times its size
// each second. Held this long, it stops and goes away without opening
// anything (nobody holds it that long on purpose).
const AVATAR_GROW_PER_SECOND = 2;
const AVATAR_GROW_MAX_MS = 30000;
// Holding a tile this long picks it up to move it.
const TILE_HOLD_MS = 500;
// A mouse press that travels further than this is not a hold.
const TILE_HOLD_SLOP = 12;
// How far the other tiles take to make room, and how big a picked-up tile
// grows.
const TILE_MOVE_MS = 200;
const TILE_LIFT_SCALE = 1.1;
// Holding a tile this close to the top or bottom edge scrolls the list.
const DRAG_SCROLL_EDGE = 80;
const DRAG_SCROLL_STEP = 12;
// A mouse-wheel notch glides this share of a row, over WHEEL_GLIDE_MS.
const WHEEL_ROW_SHARE = 0.5;
const WHEEL_GLIDE_MS = 220;

// Marker left while the shortcuts below are turned off, so they are put back
// even if the shell stopped without disabling the mode cleanly.
const LOCKDOWN_MARKER = GLib.build_filenamev(
    [GLib.get_user_config_dir(), 'kancil', 'kancil-lockdown']);
// The child's own order of the home tiles.
const HOME_ORDER_FILE = GLib.build_filenamev(
    [GLib.get_user_config_dir(), 'kancil', 'home-order.json']);

function loadHomeOrder() {
    try {
        let [, bytes] = GLib.file_get_contents(HOME_ORDER_FILE);
        return parseHomeOrder(JSON.parse(new TextDecoder().decode(bytes)));
    } catch {
        return []; // No file yet, or a broken one: alphabetical.
    }
}

function saveHomeOrder(order) {
    try {
        GLib.mkdir_with_parents(GLib.path_get_dirname(HOME_ORDER_FILE), 0o700);
        GLib.file_set_contents(HOME_ORDER_FILE, `${JSON.stringify({order}, null, 2)}\n`);
    } catch (e) {
        console.warn(`Kancil: cannot save the home order: ${e.message}`);
    }
}

// Keybindings turned off in preschool mode: [schema, keys]. Keys missing
// from the installed schema are skipped. They are restored with reset(),
// i.e. back to the system default.
const LOCKED_KEYBINDINGS = [
    ['org.gnome.desktop.wm.keybindings', [
        'minimize', 'toggle-maximized', 'maximize', 'unmaximize',
        'maximize-horizontally', 'maximize-vertically',
        'begin-move', 'begin-resize', 'activate-window-menu', 'show-desktop',
        'panel-run-dialog', 'panel-main-menu',
        'switch-applications', 'switch-applications-backward',
        'switch-windows', 'switch-windows-backward', 'switch-group',
        'switch-group-backward', 'cycle-windows', 'cycle-windows-backward',
        'cycle-group', 'cycle-group-backward',
        'switch-to-workspace-left', 'switch-to-workspace-right',
        'switch-to-workspace-up', 'switch-to-workspace-down',
        'move-to-workspace-left', 'move-to-workspace-right',
        'move-to-workspace-up', 'move-to-workspace-down',
        'move-to-monitor-left', 'move-to-monitor-right',
        'move-to-monitor-up', 'move-to-monitor-down',
    ]],
    ['org.gnome.mutter.keybindings', ['toggle-tiled-left', 'toggle-tiled-right']],
    ['org.gnome.shell.keybindings', [
        'toggle-overview', 'toggle-application-view', 'toggle-quick-settings',
        'toggle-message-tray', 'focus-active-notification',
        'show-screenshot-ui', 'show-screen-recording-ui',
        'shift-overview-up', 'shift-overview-down',
    ]],
];
// Other settings: [schema, key, preschool value as a GLib.Variant factory].
const LOCKED_VALUES = [
    ['org.gnome.mutter', 'edge-tiling', () => new GLib.Variant('b', false)],
    // No buttons at all in app title bars: the big close button in the top
    // bar replaces them. While a dialog (a file picker, a save dialog) is in
    // front it gets a close button back (_syncButtonLayout).
    ['org.gnome.desktop.wm.preferences', 'button-layout', () => new GLib.Variant('s', APP_BUTTON_LAYOUT)],
    // Scrollbars always shown in apps, not only while scrolling (their
    // width: GTK_SCROLLBAR_CSS, in the child's gtk.css).
    ['org.gnome.desktop.interface', 'overlay-scrolling', () => new GLib.Variant('b', false)],
];

// The child's GTK stylesheets, where preschool adds wider scrollbars.
const GTK_CSS_FILES = ['gtk-3.0', 'gtk-4.0'].map(dir =>
    GLib.build_filenamev([GLib.get_user_config_dir(), dir, 'gtk.css']));

function readText(path) {
    try {
        let [, bytes] = GLib.file_get_contents(path);
        return new TextDecoder().decode(bytes);
    } catch (e) {
        return '';
    }
}

// Add (@css) or remove (null) Kancil's block in the child's gtk.css files.
function setGtkCss(css) {
    for (let path of GTK_CSS_FILES) {
        let exists = GLib.file_test(path, GLib.FileTest.EXISTS);
        if (!css && !exists)
            continue;
        let text = readText(path);
        let next = css ? withKancilCss(text, css) : withoutKancilCss(text);
        if (next === text)
            continue;
        try {
            if (!css && next === '' && exists) {
                GLib.unlink(path);  // Only Kancil's block was there.
                continue;
            }
            GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o700);
            GLib.file_set_contents(path, next);
        } catch (e) {
            log(`Kancil: could not update ${path}: ${e.message}`);
        }
    }
}
// The title bar buttons: none on app windows, only "close" on dialogs. It is
// one setting for all windows, so it follows the window in front.
const APP_BUTTON_LAYOUT = '';
const DIALOG_BUTTON_LAYOUT = ':close';

// Ending the session goes through gnome-session, like GNOME's own menu, so
// apps can still ask to save their work. gnome-session then asks GNOME
// Shell to show its end-session dialog; after the child already chose in
// Kancil's dialog, that second, small dialog is skipped unless an app is
// holding the session up (unsaved work), when a grown-up should see it.
const END_SESSION = {
    shutdown: {method: 'Shutdown', params: null, dialogType: 1, signal: 'ConfirmedShutdown'},
    restart: {method: 'Reboot', params: null, dialogType: 2, signal: 'ConfirmedReboot'},
    logout: {method: 'Logout', params: () => new GLib.Variant('(u)', [0]),
        dialogType: 0, signal: 'ConfirmedLogout'},
};
// How long a choice in Kancil's dialog stands in for GNOME's dialog.
const END_SESSION_CONFIRM_MS = 15000;

// Add a Kancil actor above app windows but below the lock screen, the top
// bar, modal dialogs (password prompts, polkit) and the on-screen keyboard.
// addTopChrome() would put it above all of those: a dialog would then open
// hidden behind home while taking all input, and nothing could be clicked.
// Calling it again raises @actor within that layer.
function addKancilChrome(actor) {
    let layout = Main.layoutManager;
    if (actor.get_parent() !== layout.uiGroup)
        layout.addChrome(actor);
    layout.uiGroup.set_child_below_sibling(actor, layout.screenShieldGroup);
}

function settingsFor(schemaId) {
    let source = Gio.SettingsSchemaSource.get_default();
    let schema = source && source.lookup(schemaId, true);
    return schema ? {settings: new Gio.Settings({settings_schema: schema}), schema} : null;
}

// ---------------------------------------------------------------------------
// Home: the almost full-screen Kancil panel with big app tiles
// ---------------------------------------------------------------------------
class PreschoolHome {
    constructor({onLaunch, onParentHold, onPower, onClearMemory}) {
        this._onLaunch = onLaunch;
        this._onParentHold = onParentHold;
        this._timeUp = new Set();
        this._appIds = [];
        this._currentAppId = null;
        this._shown = false;
        // Ids in the order shown, their tiles, and the slot geometry.
        this._order = loadHomeOrder();
        this._ids = [];
        this._tiles = new Map();
        this._slots = null;
        this._tilePress = null;
        this._tileDrag = null;
        this._dragScrollId = 0;

        this.actor = new St.BoxLayout({
            style_class: 'kancil-panel kancil-preschool-home',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            visible: false,
            opacity: 0,
        });

        // The parent corner: pressing the face makes it grow, bigger and
        // bigger over everything, for as long as it is held; letting go
        // opens the Kancil Control Center (which asks for the parent PIN).
        let header = new St.BoxLayout({
            style_class: 'kancil-preschool-header',
            x_align: Clutter.ActorAlign.START,
        });
        let avatar = new St.Bin({
            style_class: 'kancil-preschool-avatar',
            child: new St.Icon({icon_name: 'face-smile-symbolic', icon_size: 38}),
            reactive: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        avatar.connect('event', (_actor, event) => this._onAvatarEvent(event));
        header.add_child(avatar);
        this._avatar = avatar;
        let name = (GLib.get_real_name() || '').trim().split(/\s+/)[0];
        if (!name || name === 'Unknown')
            name = GLib.get_user_name();
        this._greeting = new St.Label({
            text: _('Hi, %s').replace('%s', name),
            style_class: 'kancil-preschool-greeting',
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(this._greeting);

        // Search, right after the greeting: only the apps whose name matches
        // stay on home.
        this._query = '';
        this._search = new St.Entry({
            style_class: 'kancil-preschool-search',
            hint_text: _('Search apps'),
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            primary_icon: new St.Icon({icon_name: 'edit-find-symbolic', icon_size: 22}),
        });
        this._search.clutter_text.connect('text-changed', () => {
            let query = this._search.get_text();
            if (query === this._query)
                return;
            this._query = query;
            this._rebuild();
        });
        this._search.clutter_text.connect('key-press-event', (_actor, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape && this._search.get_text() !== '') {
                this._search.set_text('');
                return Clutter.EVENT_STOP;
            }
            if ([Clutter.KEY_Return, Clutter.KEY_KP_Enter].includes(event.get_key_symbol()) &&
                this._ids.length > 0) {
                this._onLaunch(this._ids[0]);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        // Home is not a window: typing reaches it only while the shell holds
        // the keyboard, from the first tap on the box until home closes.
        this._search.clutter_text.connect('key-focus-in', () => this._takeKeyboard());

        // Top right: turn off, restart or log out (see PreschoolPowerDialog).
        let topRow = new St.BoxLayout({x_expand: true});
        topRow.add_child(header);
        topRow.add_child(this._search);
        topRow.add_child(new St.Widget({x_expand: true}));
        // Before it, smaller: close every open app, to free the memory
        // that apps waiting in the background hold.
        this._clearButton = new St.Button({
            style_class: 'kancil-preschool-clear',
            can_focus: true,
            reactive: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        let clearBox = new St.BoxLayout({style_class: 'kancil-preschool-clear-box'});
        clearBox.add_child(new St.Icon({icon_name: 'edit-clear-all-symbolic', icon_size: 16}));
        this._clearLabel = new St.Label({
            text: _('Clear memory'),
            y_align: Clutter.ActorAlign.CENTER,
        });
        clearBox.add_child(this._clearLabel);
        this._clearButton.set_child(clearBox);
        connectClickHandler(this._clearButton, () => onClearMemory?.());
        topRow.add_child(this._clearButton);

        this._powerButton = new St.Button({
            style_class: 'kancil-preschool-power',
            child: new St.Icon({icon_name: 'system-shutdown-symbolic', icon_size: 32}),
            can_focus: true,
            reactive: true,
            track_hover: true,
            accessible_name: _('Turn off'),
            y_align: Clutter.ActorAlign.CENTER,
        });
        connectClickHandler(this._powerButton, () => onPower?.());
        topRow.add_child(this._powerButton);
        this.actor.add_child(topRow);

        // Tiles in a scroll view, with a big child-sized scroller beside it:
        // ▲ button, a rounded track with its thumb, ▼ button. Swiping and the
        // mouse wheel scroll as well; the scroller only shows when needed.
        let body = new St.BoxLayout({
            style_class: 'kancil-preschool-body',
            x_expand: true,
            y_expand: true,
        });
        this._scroll = new St.ScrollView({
            style_class: 'kancil-preschool-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.EXTERNAL,
            x_expand: true,
            y_expand: true,
        });
        this._grid = new St.BoxLayout({
            style_class: 'kancil-preschool-grid',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this._scroll.set_child(this._grid);
        // A finger that starts scrolling is not holding a tile.
        enableTouchScroll(this._scroll, {onDragStart: () => this._cancelTilePress()});
        // GNOME's scroll view jumps a fixed step per mouse-wheel notch; make
        // each notch glide instead. Touchpads and touch already scroll
        // smoothly and are left to it.
        this._scroll.connect('scroll-event', (_actor, event) => this._onScrollEvent(event));
        body.add_child(this._scroll);
        body.add_child(this._createScroller());
        this.actor.add_child(body);
        this.actor.connect('notify::translation-x', () => this._clipToMonitor());

        addKancilChrome(this.actor);
        this._monitorsId = Main.layoutManager.connect('monitors-changed', () => this.relayout());
        // The bar grows once the preschool style applies; follow it.
        this._panelHeightId = Main.layoutManager.panelBox.connect('notify::height',
            () => this.relayout());
        this._installedId = Shell.AppSystem.get_default().connect('installed-changed',
            () => this._rebuild());
        this.relayout();
    }

    get shown() {
        return this._shown;
    }

    setApps(appIds) {
        if (JSON.stringify(appIds) === JSON.stringify(this._appIds))
            return;
        this._appIds = appIds;
        this._rebuild();
    }

    // Names a parent gave apps ("Menggambar" for Drawy), shown on the tiles.
    setAppNames(names) {
        names = names ?? {};
        if (JSON.stringify(names) === JSON.stringify(this._appNames ?? {}))
            return;
        this._appNames = names;
        this._rebuild();
    }

    _onAvatarEvent(event) {
        let type = event.type();
        if (type === Clutter.EventType.BUTTON_PRESS || type === Clutter.EventType.TOUCH_BEGIN) {
            if (type === Clutter.EventType.BUTTON_PRESS && event.get_button() !== 1)
                return Clutter.EVENT_PROPAGATE;
            this._startAvatarGrow();
            return Clutter.EVENT_STOP;
        }
        if (!this._avatarGrow)
            return Clutter.EVENT_PROPAGATE;
        // The face holds the pointer or finger, so letting go anywhere comes
        // here (the stage also watches, should that hold be lost).
        if (type === Clutter.EventType.BUTTON_RELEASE || type === Clutter.EventType.TOUCH_END) {
            this._letGoOfAvatar();
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.TOUCH_CANCEL)
            this._endAvatarGrow();
        return Clutter.EVENT_STOP;
    }

    _letGoOfAvatar() {
        let open = this._shown;
        this._endAvatarGrow();
        if (open)
            this._onParentHold?.();
    }

    // A copy of the face on the top layer, above home and the top bar,
    // growing while held; letting go opens the Control Center.
    //
    // It must never be left behind growing over the screen, so it also ends
    // when the press ends anywhere (not only on the face), when the face is
    // no longer on screen (home closed), when the shell takes the pointer or
    // finger away (another grab), and after AVATAR_GROW_MAX_MS at the most.
    _startAvatarGrow() {
        this._endAvatarGrow();
        // Only on an open home: not while it slides away or is hidden.
        if (!this._shown || !this._avatar.mapped)
            return;
        let [x, y] = this._avatar.get_transformed_position();
        let [width, height] = this._avatar.get_transformed_size();
        let clone = new Clutter.Clone({source: this._avatar, x, y, width, height, reactive: false});
        clone.set_pivot_point(0.5, 0.5);
        Main.layoutManager.addTopChrome(clone);
        let scale = 1 + AVATAR_GROW_PER_SECOND * AVATAR_GROW_MAX_MS / 1000;
        clone.ease({
            scale_x: scale,
            scale_y: scale,
            duration: AVATAR_GROW_MAX_MS,
            mode: Clutter.AnimationMode.LINEAR,
        });
        let grow = {clone, grab: global.stage.grab(this._avatar)};
        this._avatarGrow = grow;

        grow.releaseId = global.stage.connect('captured-event', (_stage, event) => {
            let type = event.type();
            if (type === Clutter.EventType.BUTTON_RELEASE || type === Clutter.EventType.TOUCH_END) {
                this._letGoOfAvatar();
                return Clutter.EVENT_STOP;
            }
            if (type === Clutter.EventType.TOUCH_CANCEL)
                this._endAvatarGrow();
            return Clutter.EVENT_PROPAGATE;
        });
        grow.mappedId = this._avatar.connect('notify::mapped', () => {
            if (!this._avatar.mapped)
                this._endAvatarGrow();
        });
        grow.revokedId = grow.grab.connect('notify::revoked', () => {
            if (grow.grab.revoked)
                this._endAvatarGrow();
        });
        grow.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, AVATAR_GROW_MAX_MS, () => {
            grow.timeoutId = 0;
            this._endAvatarGrow();
            return GLib.SOURCE_REMOVE;
        });
    }

    _endAvatarGrow() {
        let grow = this._avatarGrow;
        if (!grow)
            return;
        this._avatarGrow = null;
        global.stage.disconnect(grow.releaseId);
        this._avatar.disconnect(grow.mappedId);
        grow.grab.disconnect(grow.revokedId);
        if (grow.timeoutId)
            GLib.source_remove(grow.timeoutId);
        grow.grab.dismiss();
        grow.clone.remove_all_transitions();
        Main.layoutManager.removeChrome(grow.clone);
        grow.clone.destroy();
    }

    // Apps whose own time is used up today: shown asleep, not launched.
    setTimeUp(appIds) {
        let timeUp = new Set(appIds);
        if (timeUp.size === this._timeUp.size && [...timeUp].every(id => this._timeUp.has(id)))
            return;
        this._timeUp = timeUp;
        this._rebuild();
    }

    isTimeUp(appId) {
        return this._timeUp.has(appId);
    }

    setCurrentApp(appId) {
        if (appId === this._currentAppId)
            return;
        this._currentAppId = appId;
        for (let tile of this._tiles.values()) {
            if (tile._appId === appId)
                tile.add_style_class_name('current');
            else
                tile.remove_style_class_name('current');
        }
    }

    _geometry() {
        let monitor = Main.layoutManager.primaryMonitor;
        let panelBox = Main.layoutManager.panelBox;
        let panelHeight = panelBox.height;
        let atBottom = panelBox.y > monitor.y + monitor.height / 2;
        return {
            x: monitor.x + HOME_MARGIN,
            y: monitor.y + HOME_MARGIN + (atBottom ? 0 : panelHeight),
            width: monitor.width - HOME_MARGIN * 2,
            height: monitor.height - panelHeight - HOME_MARGIN * 2,
        };
    }

    relayout() {
        if (!Main.layoutManager.primaryMonitor)
            return;
        let g = this._geometry();
        this.actor.set_position(g.x, g.y);
        this.actor.set_size(g.width, g.height);
        this._rebuild();
    }

    _createScroller() {
        this._scroller = new St.BoxLayout({
            style_class: 'kancil-preschool-scroller',
            orientation: Clutter.Orientation.VERTICAL,
            visible: false,
        });
        let chevron = (iconName, direction) => {
            let button = new St.Button({
                style_class: 'kancil-preschool-chevron',
                can_focus: true,
                reactive: true,
                track_hover: true,
                x_align: Clutter.ActorAlign.CENTER,
                child: new St.Icon({icon_name: iconName, icon_size: 28}),
            });
            connectClickHandler(button, () => this._scrollBy(direction * this._rowStep()));
            return button;
        };
        this._upButton = chevron('go-up-symbolic', -1);
        this._downButton = chevron('go-down-symbolic', 1);

        this._track = new St.Widget({
            style_class: 'kancil-preschool-track',
            reactive: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._thumb = new St.Widget({
            style_class: 'kancil-preschool-thumb',
            reactive: true,
            track_hover: true,
        });
        this._thumb.connect('event', (_actor, event) => this._onThumbEvent(event));
        this._track.add_child(this._thumb);
        // A tap on the track pages towards it.
        this._track.connect('event', (_actor, event) => {
            let type = event.type();
            if (type !== Clutter.EventType.BUTTON_PRESS && type !== Clutter.EventType.TOUCH_BEGIN)
                return Clutter.EVENT_PROPAGATE;
            if (this._drag)
                return Clutter.EVENT_STOP;
            let [, stageY] = event.get_coords();
            let [ok, , y] = this._track.transform_stage_point(0, stageY);
            if (ok) {
                let page = this._scroll.vadjustment.page_size;
                if (y < this._thumb.y)
                    this._scrollBy(-page);
                else if (y > this._thumb.y + this._thumb.height)
                    this._scrollBy(page);
            }
            return Clutter.EVENT_STOP;
        });
        this._track.connect('notify::height', () => this._syncScroller());

        this._scroller.add_child(this._upButton);
        this._scroller.add_child(this._track);
        this._scroller.add_child(this._downButton);

        let adjustment = this._scroll.vadjustment;
        adjustment.connect('notify::value', () => this._syncScroller());
        adjustment.connect('changed', () => this._syncScroller());
        return this._scroller;
    }

    _rowStep() {
        return (this._tileHeight || 200) + TILE_GAP;
    }

    // Drag the thumb to scroll. While held, the thumb has the pointer to
    // itself (a stage grab), so the drag keeps working when the finger or
    // pointer leaves the narrow track.
    _onThumbEvent(event) {
        let type = event.type();
        let [, y] = event.get_coords();
        let adjustment = this._scroll.vadjustment;

        if (type === Clutter.EventType.BUTTON_PRESS || type === Clutter.EventType.TOUCH_BEGIN) {
            adjustment.remove_transition('value');
            this._scrollTarget = undefined;
            this._drag = {
                startY: y,
                startValue: adjustment.value,
                grab: global.stage.grab(this._thumb),
                sequence: event.get_event_sequence(),
            };
            this._thumb.add_style_pseudo_class('active');
            return Clutter.EVENT_STOP;
        }

        if (!this._drag)
            return Clutter.EVENT_PROPAGATE;

        if (type === Clutter.EventType.MOTION || type === Clutter.EventType.TOUCH_UPDATE) {
            let travel = this._track.height - this._thumb.height;
            let range = adjustment.upper - adjustment.page_size - adjustment.lower;
            if (travel > 0 && range > 0) {
                let value = this._drag.startValue + (y - this._drag.startY) * range / travel;
                adjustment.value = Math.max(adjustment.lower,
                    Math.min(adjustment.upper - adjustment.page_size, value));
            }
            return Clutter.EVENT_STOP;
        }

        if (type === Clutter.EventType.BUTTON_RELEASE || type === Clutter.EventType.TOUCH_END ||
            type === Clutter.EventType.TOUCH_CANCEL) {
            this._endThumbDrag();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _endThumbDrag() {
        if (!this._drag)
            return;
        this._drag.grab?.dismiss();
        this._drag = null;
        this._thumb.remove_style_pseudo_class('active');
    }

    _onScrollEvent(event) {
        if (event.is_pointer_emulated?.())
            return Clutter.EVENT_STOP; // The real event is handled below.

        let notches;
        let direction = event.get_scroll_direction();
        if (direction === Clutter.ScrollDirection.UP) {
            notches = -1;
        } else if (direction === Clutter.ScrollDirection.DOWN) {
            notches = 1;
        } else if (direction === Clutter.ScrollDirection.SMOOTH &&
                   event.get_scroll_source() === Clutter.ScrollSource.WHEEL) {
            // High-resolution wheels: one notch is a delta of 1.
            let [, dy] = event.get_scroll_delta();
            notches = dy;
        } else {
            return Clutter.EVENT_PROPAGATE; // Touchpad: already smooth.
        }
        if (!notches)
            return Clutter.EVENT_STOP;
        this._scrollBy(notches * this._rowStep() * WHEEL_ROW_SHARE, WHEEL_GLIDE_MS);
        return Clutter.EVENT_STOP;
    }

    // Glide by @delta pixels. Steps that come while a glide is still running
    // add up from where that glide is heading, so quick wheel notches or
    // chevron taps make one continuous, smooth movement.
    _scrollBy(delta, duration = SCROLL_STEP_MS) {
        let adjustment = this._scroll.vadjustment;
        let max = adjustment.upper - adjustment.page_size;
        let gliding = adjustment.get_transition('value') !== null &&
            this._scrollTarget !== undefined;
        let from = gliding ? this._scrollTarget : adjustment.value;
        let target = Math.max(adjustment.lower, Math.min(max, from + delta));
        this._scrollTarget = target;
        adjustment.remove_transition('value');
        adjustment.ease(target, {
            duration,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => {
                if (this._scrollTarget === target)
                    this._scrollTarget = undefined;
            },
        });
    }

    _syncScroller() {
        let adjustment = this._scroll.vadjustment;
        let thumb = scrollThumb(this._track.height, {
            value: adjustment.value,
            lower: adjustment.lower,
            upper: adjustment.upper,
            pageSize: adjustment.page_size,
        });
        if (!thumb)
            return;
        this._thumb.set_size(this._track.width, thumb.size);
        this._thumb.set_position(0, thumb.offset);
        let atTop = adjustment.value <= adjustment.lower + 0.5;
        let atBottom = adjustment.value >= adjustment.upper - adjustment.page_size - 0.5;
        // Dimmed, not hidden, so the buttons do not jump around.
        this._upButton.opacity = atTop ? 90 : 255;
        this._downButton.opacity = atBottom ? 90 : 255;
    }

    _rebuild() {
        this._endTileDrag();
        this._cancelTilePress();
        this._grid.destroy_all_children();
        this._tiles = new Map();
        this._ids = [];
        this._slots = null;
        let g = this._geometry();

        let apps = [];
        let appSystem = Shell.AppSystem.get_default();
        for (let id of this._appIds) {
            let app = appSystem.lookup_app(id);
            let info = app ? app.get_app_info() : GioUnix.DesktopAppInfo.new(id);
            if (!app && !info)
                continue;
            let own = app ? app.get_name() : info.get_name();
            apps.push({id, app, info, own, name: this._appNames?.[id] ?? own});
        }
        // Colours follow the alphabetical place among all apps, so a tile
        // keeps its colour while searching.
        let alphabetical = orderHomeApps(apps);
        let searching = this._query.trim() !== '';
        if (searching)
            apps = apps.filter(a => matchesSearch(a.name, this._query) ||
                matchesSearch(a.own, this._query));

        if (apps.length === 0) {
            this._scroller.visible = false;
            this._grid.add_child(new St.Label({
                text: searching ? _('No apps found')
                    : _('Ask a grown-up to choose your apps'),
                style_class: 'kancil-preschool-empty',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                x_expand: true,
                y_expand: true,
            }));
            return;
        }

        // Inner size: home padding (28 px each side) and the header row.
        let innerWidth = g.width - 56;
        // Height left for tiles: home padding and the greeting row (64 px
        // avatar plus the spacing below it).
        let innerHeight = g.height - 48 - 94;

        // Tiles keep a comfortable size, about two rows on screen; more
        // apps than that scroll, with the scroller taking a column.
        let layout = width => {
            let columns = homeColumns(width);
            let rows = Math.ceil(apps.length / columns);
            let tileWidth = Math.floor((width - (columns - 1) * TILE_GAP) / columns);
            let visibleRows = Math.min(rows, 2);
            let tileHeight = Math.floor(Math.min(tileWidth * 0.8,
                (innerHeight - (visibleRows - 1) * TILE_GAP) / visibleRows));
            let height = rows * tileHeight + (rows - 1) * TILE_GAP;
            return {columns, tileWidth, tileHeight, scrolls: height > innerHeight + 1};
        };
        let {columns, tileWidth, tileHeight, scrolls} = layout(innerWidth);
        if (scrolls)
            ({columns, tileWidth, tileHeight} = layout(innerWidth - SCROLLER_WIDTH - TILE_GAP));
        this._scroller.visible = scrolls;
        this._tileHeight = tileHeight;
        this._scroll.vadjustment.value = 0;
        let iconSize = Math.max(48, Math.min(TILE_ICON_SIZE, tileHeight - 70));

        // Tiles sit at fixed slots on one board, so a tile being moved can
        // float over the others while they slide to make room.
        let count = apps.length;
        let rows = Math.ceil(count / columns);
        this._slots = {columns, tileWidth, tileHeight, gap: TILE_GAP, count};
        this._board = new St.Widget({
            width: columns * tileWidth + (columns - 1) * TILE_GAP,
            height: rows * tileHeight + (rows - 1) * TILE_GAP,
            x_align: Clutter.ActorAlign.START,
        });
        this._grid.add_child(this._board);

        // A tile keeps its colour wherever it is moved: colours follow the
        // alphabetical order, not the position.
        let byId = new Map(apps.map(a => [a.id, a]));
        this._ids = orderHomeApps(apps, this._order);
        for (let id of this._ids) {
            let {app, info, name} = byId.get(id);
            let tile = this._createTile(id, app, info, name, alphabetical.indexOf(id),
                tileWidth, tileHeight, iconSize);
            this._tiles.set(id, tile);
            this._board.add_child(tile);
        }
        this._placeTiles(false);
    }

    // Put every tile (but the one being moved) in its slot.
    _placeTiles(animate) {
        this._ids.forEach((id, index) => {
            let tile = this._tiles.get(id);
            if (!tile || id === this._tileDrag?.id)
                return;
            let [x, y] = slotPosition(index, this._slots);
            if (animate) {
                tile.ease({x, y, duration: TILE_MOVE_MS,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            } else {
                tile.remove_transition('x');
                tile.remove_transition('y');
                tile.set_position(x, y);
            }
        });
    }

    // A tap opens the app; holding the tile picks it up to move it.
    _onTileEvent(tile, id, event) {
        let type = event.type();

        if (this._tileDrag)
            return this._onTileDragEvent(event);

        if (type === Clutter.EventType.BUTTON_PRESS || type === Clutter.EventType.TOUCH_BEGIN) {
            if (type === Clutter.EventType.BUTTON_PRESS && event.get_button() !== 1)
                return Clutter.EVENT_PROPAGATE;
            this._cancelTilePress();
            let [x, y] = event.get_coords();
            tile.set_pivot_point(0.5, 0.5);
            // Grows a little while held, then pops up when picked.
            tile.ease({
                scale_x: 1.04, scale_y: 1.04,
                duration: TILE_HOLD_MS,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            this._tilePress = {tile, id, x, y, timeoutId: 0};
            // Only some tiles show while searching: no moving them then.
            if (!this._query.trim()) {
                this._tilePress.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TILE_HOLD_MS, () => {
                    this._tilePress.timeoutId = 0;
                    this._startTileDrag();
                    return GLib.SOURCE_REMOVE;
                });
            }
            return Clutter.EVENT_STOP;
        }

        let press = this._tilePress;
        if (!press || press.tile !== tile)
            return Clutter.EVENT_PROPAGATE;

        if (type === Clutter.EventType.MOTION || type === Clutter.EventType.TOUCH_UPDATE) {
            let [x, y] = event.get_coords();
            if (Math.abs(x - press.x) > TILE_HOLD_SLOP || Math.abs(y - press.y) > TILE_HOLD_SLOP)
                this._cancelTilePress();
            return Clutter.EVENT_PROPAGATE;
        }
        if (type === Clutter.EventType.BUTTON_RELEASE || type === Clutter.EventType.TOUCH_END) {
            this._cancelTilePress();
            this._onLaunch(id);
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.TOUCH_CANCEL || type === Clutter.EventType.LEAVE) {
            this._cancelTilePress();
            return Clutter.EVENT_PROPAGATE;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _cancelTilePress() {
        let press = this._tilePress;
        if (!press)
            return;
        this._tilePress = null;
        if (press.timeoutId)
            GLib.source_remove(press.timeoutId);
        if (press.tile !== this._tileDrag?.tile) {
            press.tile.remove_transition('scale-x');
            press.tile.remove_transition('scale-y');
            press.tile.ease({scale_x: 1, scale_y: 1, duration: 120});
        }
    }

    _startTileDrag() {
        let press = this._tilePress;
        this._tilePress = null;
        if (!press || !this._board)
            return;
        let {tile, id, x, y} = press;
        let [, bx, by] = this._board.transform_stage_point(x, y);
        this._tileDrag = {
            tile, id,
            startOrder: [...this._ids],
            offsetX: bx - tile.x,
            offsetY: by - tile.y,
            lastX: x,
            lastY: y,
            scrollDirection: 0,
            // The tile has the pointer or finger to itself until it is put
            // down, also over the scroller and outside home.
            grab: global.stage.grab(tile),
        };
        tile.remove_transition('x');
        tile.remove_transition('y');
        this._board.set_child_above_sibling(tile, null);
        tile.add_style_class_name('lifted');
        tile.ease({
            scale_x: TILE_LIFT_SCALE, scale_y: TILE_LIFT_SCALE,
            duration: 150,
            mode: Clutter.AnimationMode.EASE_OUT_BACK,
        });
    }

    _onTileDragEvent(event) {
        let type = event.type();
        if (type === Clutter.EventType.MOTION || type === Clutter.EventType.TOUCH_UPDATE) {
            let [x, y] = event.get_coords();
            this._tileDrag.lastX = x;
            this._tileDrag.lastY = y;
            this._moveDraggedTile();
            this._updateDragScroll();
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.BUTTON_RELEASE || type === Clutter.EventType.TOUCH_END ||
            type === Clutter.EventType.TOUCH_CANCEL) {
            this._endTileDrag();
            return Clutter.EVENT_STOP;
        }
        // Everything else (other buttons, the wheel) waits until it is put
        // down.
        return Clutter.EVENT_STOP;
    }

    // Follow the pointer, and when the tile's middle is over another slot,
    // move it there; the tiles in between slide along.
    _moveDraggedTile() {
        let drag = this._tileDrag;
        let [, bx, by] = this._board.transform_stage_point(drag.lastX, drag.lastY);
        let x = bx - drag.offsetX;
        let y = by - drag.offsetY;
        drag.tile.set_position(x, y);
        let from = this._ids.indexOf(drag.id);
        let to = slotAt(x + this._slots.tileWidth / 2, y + this._slots.tileHeight / 2,
            this._slots);
        if (to !== from) {
            this._ids = moveItem(this._ids, from, to);
            this._placeTiles(true);
        }
    }

    // Near the top or bottom edge, keep scrolling while the tile is held
    // there, so it can go to apps further down.
    _updateDragScroll() {
        let drag = this._tileDrag;
        let [, top] = this._scroll.get_transformed_position();
        let [, height] = this._scroll.get_transformed_size();
        drag.scrollDirection = drag.lastY < top + DRAG_SCROLL_EDGE ? -1
            : drag.lastY > top + height - DRAG_SCROLL_EDGE ? 1 : 0;
        if (!drag.scrollDirection || this._dragScrollId)
            return;
        this._dragScrollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            let current = this._tileDrag;
            if (!current?.scrollDirection) {
                this._dragScrollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            let adjustment = this._scroll.vadjustment;
            adjustment.remove_transition('value');
            this._scrollTarget = undefined;
            adjustment.value = Math.max(adjustment.lower, Math.min(
                adjustment.upper - adjustment.page_size,
                adjustment.value + current.scrollDirection * DRAG_SCROLL_STEP));
            this._moveDraggedTile();
            return GLib.SOURCE_CONTINUE;
        });
    }

    // Put the tile down in its slot and keep the new order.
    _endTileDrag() {
        let drag = this._tileDrag;
        if (!drag)
            return;
        this._tileDrag = null;
        if (this._dragScrollId) {
            GLib.source_remove(this._dragScrollId);
            this._dragScrollId = 0;
        }
        drag.grab.dismiss();
        drag.tile.remove_style_class_name('lifted');
        let [x, y] = slotPosition(this._ids.indexOf(drag.id), this._slots);
        drag.tile.ease({
            x, y, scale_x: 1, scale_y: 1,
            duration: TILE_MOVE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        if (JSON.stringify(this._ids) !== JSON.stringify(drag.startOrder)) {
            this._order = mergeHomeOrder(this._ids, this._order);
            saveHomeOrder(this._order);
        }
    }

    _createTile(id, app, info, name, colorIndex, width, height, iconSize) {
        // Grey when its time is up today: it cannot be opened until tomorrow.
        let timeUp = this._timeUp.has(id);
        let [bg, fg] = timeUp ? TIME_UP_TILE_COLORS : tileColors(colorIndex);
        let tile = new St.Button({
            style_class: 'kancil-preschool-tile',
            style: `background-color: ${bg}; color: ${fg};` +
                ` width: ${width - TILE_BORDER * 2}px; height: ${height - TILE_BORDER * 2}px;`,
            can_focus: true,
            reactive: true,
            track_hover: true,
        });
        let box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'kancil-preschool-tile-box',
        });
        let icon = app
            ? app.create_icon_texture(iconSize)
            : new St.Icon({gicon: info.get_icon(), icon_size: iconSize});
        icon.x_align = Clutter.ActorAlign.CENTER;
        if (timeUp)
            icon.add_effect(new Clutter.DesaturateEffect({factor: 1.0}));
        box.add_child(icon);
        let label = new St.Label({
            text: name,
            style_class: 'kancil-preschool-tile-label',
            x_align: Clutter.ActorAlign.CENTER,
        });
        label.clutter_text.set_ellipsize(3); // Pango.EllipsizeMode.END
        box.add_child(label);
        // Tile content and, for time-up apps, a moon badge in the corner,
        // layered so the badge does not push the icon around.
        let layers = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
        });
        box.x_expand = true;
        box.y_expand = true;
        layers.add_child(box);
        tile.set_child(layers);
        tile._appId = id;
        if (id === this._currentAppId)
            tile.add_style_class_name('current');
        if (timeUp) {
            tile.add_style_class_name('time-up');
            let badge = new St.Icon({
                icon_name: 'weather-clear-night-symbolic',
                icon_size: 28,
                style_class: 'kancil-preschool-tile-badge',
                style: `color: ${fg};`,
                x_align: Clutter.ActorAlign.END,
                y_align: Clutter.ActorAlign.START,
                x_expand: true,
                y_expand: true,
            });
            layers.add_child(badge);
        }
        tile.connect('event', (_actor, event) => this._onTileEvent(tile, id, event));
        // Keyboard: Space or Enter opens it.
        tile.connect('clicked', () => this._onLaunch(id));
        return tile;
    }

    // Slide in from the left like the regular Kancil panel: fade in while
    // moving from just off the monitor's left edge. Whatever lies past that
    // edge is clipped so it never shows on a monitor placed to the left.
    show() {
        if (this._shown)
            return;
        this._shown = true;
        this.actor.remove_all_transitions();
        // Always open at the top of the list.
        let adjustment = this._scroll.vadjustment;
        adjustment.remove_transition('value');
        this._scrollTarget = undefined;
        adjustment.value = adjustment.lower;

        this.actor.visible = true;
        this.actor.translation_x = -this.actor.width;
        this._clipToMonitor();
        this.actor.ease({
            opacity: 255,
            translation_x: 0,
            duration: HOME_SHOW_MS,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    // Typing goes to the search box (see the constructor).
    _takeKeyboard() {
        if (this._keyboardGrab || !this._shown || global.display.is_grabbed())
            return;
        try {
            this._keyboardGrab = Main.pushModal(global.stage, {actionMode: Shell.ActionMode.NORMAL});
        } catch (e) {
            log(`Kancil: home could not take the keyboard: ${e.message}`);
            this._keyboardGrab = null;
        }
    }

    _releaseKeyboard() {
        if (!this._keyboardGrab)
            return;
        Main.popModal(this._keyboardGrab);
        this._keyboardGrab = null;
    }

    hide() {
        if (!this._shown)
            return;
        this._shown = false;
        this._endAvatarGrow();
        this._releaseKeyboard();
        // A fresh home next time.
        if (this._search.get_text() !== '')
            this._search.set_text('');
        if (global.stage.key_focus === this._search.clutter_text)
            global.stage.set_key_focus(null);
        this._endThumbDrag();
        this._cancelTilePress();
        this._endTileDrag();
        this.actor.remove_all_transitions();
        this.actor.ease({
            opacity: 0,
            translation_x: -this.actor.width,
            duration: HOME_HIDE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (!this._shown)
                    this.actor.visible = false;
            },
        });
    }

    _clipToMonitor() {
        let monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        // In the actor's own coordinates; leave room for the shadow on the
        // other sides.
        const pad = 64;
        let left = Math.max(monitor.x - (this.actor.x + this.actor.translation_x), -pad);
        this.actor.set_clip(left, -pad,
            this.actor.width + pad - left, this.actor.height + pad * 2);
    }

    destroy() {
        this._endAvatarGrow();
        this._endThumbDrag();
        this._cancelTilePress();
        this._endTileDrag();
        Main.layoutManager.disconnect(this._monitorsId);
        Main.layoutManager.panelBox.disconnect(this._panelHeightId);
        Shell.AppSystem.get_default().disconnect(this._installedId);
        Main.layoutManager.removeChrome(this.actor);
        this.actor.destroy();
    }
}

// ---------------------------------------------------------------------------
// Power: a big, child-sized choice to turn off, restart or log out
// ---------------------------------------------------------------------------
class PreschoolPowerDialog {
    constructor({onChoose}) {
        this._onChoose = onChoose;

        // Covers the whole monitor, top bar included; a tap outside the card
        // goes back.
        this.actor = new St.Widget({
            style_class: 'kancil-power-scrim',
            layout_manager: new Clutter.BinLayout(),
            reactive: true,
            visible: false,
            opacity: 0,
        });
        connectClickHandler(this.actor, () => this.close());

        let card = new St.BoxLayout({
            style_class: 'kancil-power-card',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        // Taps on the card itself do not go back.
        card.connect('button-press-event', () => Clutter.EVENT_STOP);
        card.connect('touch-event', () => Clutter.EVENT_STOP);
        card.add_child(new St.Label({
            text: _('Done for now?'),
            style_class: 'kancil-power-title',
            x_align: Clutter.ActorAlign.CENTER,
        }));

        let choices = new St.BoxLayout({
            style_class: 'kancil-power-choices',
            x_align: Clutter.ActorAlign.CENTER,
        });
        for (let [action, icon, label] of [
            ['suspend', 'weather-clear-night-symbolic', _('Sleep')],
            ['logout', 'system-log-out-symbolic', _('Log out')],
            ['restart', 'system-reboot-symbolic', _('Restart')],
            ['shutdown', 'system-shutdown-symbolic', _('Turn off')],
        ]) {
            let box = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: 'kancil-power-choice-box',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            box.add_child(new St.Icon({icon_name: icon, icon_size: 64,
                x_align: Clutter.ActorAlign.CENTER}));
            box.add_child(new St.Label({text: label, x_align: Clutter.ActorAlign.CENTER}));
            let button = new St.Button({
                style_class: `kancil-power-choice ${action}`,
                child: box,
                can_focus: true,
                reactive: true,
                track_hover: true,
            });
            connectClickHandler(button, () => {
                this.close();
                this._onChoose(action);
            });
            choices.add_child(button);
            if (action === 'suspend')
                this._suspendButton = button;
        }
        card.add_child(choices);
        // "Sleep" only where the computer can suspend (not in most VMs, say).
        this._systemActions = SystemActions.getDefault();
        this._suspendBinding = this._systemActions.bind_property('can-suspend',
            this._suspendButton, 'visible',
            GObject.BindingFlags.SYNC_CREATE);

        let back = new St.Button({
            style_class: 'kancil-power-back',
            label: _('Back'),
            can_focus: true,
            reactive: true,
            track_hover: true,
            x_align: Clutter.ActorAlign.CENTER,
        });
        connectClickHandler(back, () => this.close());
        card.add_child(back);
        this.actor.add_child(card);

        addKancilChrome(this.actor);
    }

    get shown() {
        return this.actor.visible;
    }

    open() {
        let monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        this.actor.set_position(monitor.x, monitor.y);
        this.actor.set_size(monitor.width, monitor.height);
        // Above home, which may have been raised since.
        addKancilChrome(this.actor);
        this.actor.remove_all_transitions();
        this.actor.visible = true;
        this.actor.ease({opacity: 255, duration: 150, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
    }

    close() {
        if (!this.actor.visible)
            return;
        this.actor.remove_all_transitions();
        this.actor.ease({
            opacity: 0,
            duration: 120,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                this.actor.visible = false;
            },
        });
    }

    destroy() {
        this._suspendBinding?.unbind();
        this._suspendBinding = null;
        Main.layoutManager.removeChrome(this.actor);
        this.actor.destroy();
    }
}

// ---------------------------------------------------------------------------
// Volume: a big button with a slider popup
// ---------------------------------------------------------------------------
// A big top bar button that opens a slider under it (volume, brightness).
// A round button on the top bar that opens a popup under itself. A tap
// anywhere else closes the popup again.
class PreschoolPopupButton {
    constructor({icon}) {
        this.button = new St.Button({
            style_class: 'kancil-preschool-icon-button',
            can_focus: true,
            reactive: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._icon = new St.Icon({icon_name: icon, icon_size: 20});
        this.button.set_child(this._icon);
        connectClickHandler(this.button, () => this._togglePopup());

        this._popup = new St.BoxLayout({
            style_class: 'kancil-preschool-popup',
            reactive: true,
            visible: false,
        });
        this._popupWidth = 320;
        addKancilChrome(this._popup);
    }

    // Shown when there is something to control, unless the top bar has
    // put the quick-access icons away (an app is on screen).
    syncVisibility() {
        this.button.visible = this._available() && !this.suppressed;
        if (!this.button.visible)
            this.closePopup();
    }

    _onPopupOpened() {
    }

    _togglePopup() {
        if (this._popup.visible) {
            this.closePopup();
            return;
        }
        let [bx, by] = this.button.get_transformed_position();
        let [, bh] = this.button.get_transformed_size();
        let monitor = Main.layoutManager.primaryMonitor;
        let width = this._popupWidth;
        this._popup.set_width(width);
        let x = Math.min(bx, monitor.x + monitor.width - width - HOME_MARGIN);
        this._popup.set_position(Math.max(monitor.x + HOME_MARGIN, x), by + bh + 8);
        this._popup.visible = true;
        this._onPopupOpened();

        // An invisible layer behind the popup catches the next tap anywhere
        // else (on an app too, whose input never reaches the shell) and
        // closes the popup without passing that tap on.
        this._scrim = new St.Widget({
            reactive: true,
            x: monitor.x,
            y: monitor.y,
            width: monitor.width,
            height: monitor.height,
        });
        addKancilChrome(this._scrim);
        // Above home (and so above everything Kancil shows), popup on top.
        addKancilChrome(this._popup);
        connectClickHandler(this._scrim, () => this.closePopup());

        // The layer sits below the top bar, so also close on a tap on any
        // other part of the bar (the logo, the clock, the battery, …).
        this._outsideId = global.stage.connect('captured-event', (_actor, event) => {
            let type = event.type();
            if (type !== Clutter.EventType.BUTTON_PRESS && type !== Clutter.EventType.TOUCH_BEGIN)
                return Clutter.EVENT_PROPAGATE;
            let [x, y] = event.get_coords();
            let target = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
            if (target && !this._popup.contains(target) && !this.button.contains(target) &&
                target !== this._scrim)
                this.closePopup();
            return Clutter.EVENT_PROPAGATE;
        });
    }

    closePopup() {
        this._popup.visible = false;
        if (this._outsideId) {
            global.stage.disconnect(this._outsideId);
            this._outsideId = 0;
        }
        if (this._scrim) {
            Main.layoutManager.removeChrome(this._scrim);
            this._scrim.destroy();
            this._scrim = null;
        }
    }

    destroy() {
        this.closePopup();
        Main.layoutManager.removeChrome(this._popup);
        this._popup.destroy();
        this.button.destroy();
    }
}

// Subclasses connect their source, call _setLevel() when it changes and
// implement _onSliderChanged() and _available().
class PreschoolSliderButton extends PreschoolPopupButton {
    constructor({icon, lowIcon, highIcon}) {
        super({icon});
        this._popup.add_child(new St.Icon({icon_name: lowIcon, icon_size: 24}));
        this._slider = new Slider.Slider(0);
        this._slider.x_expand = true;
        // Keep GNOME's 'slider' class: it is what draws the track line.
        this._slider.add_style_class_name('kancil-preschool-slider');
        this._sliderId = this._slider.connect('notify::value', () => {
            this._settingLevel = true;
            this._onSliderChanged(this._slider.value);
            this._settingLevel = false;
        });
        this._popup.add_child(this._slider);
        this._popup.add_child(new St.Icon({icon_name: highIcon, icon_size: 24}));
    }

    // The slider follows the source, except while the child moves it.
    _setLevel(level) {
        if (this._settingLevel)
            return;
        this._slider.block_signal_handler(this._sliderId);
        this._slider.value = level;
        this._slider.unblock_signal_handler(this._sliderId);
    }
}

class PreschoolVolume extends PreschoolSliderButton {
    constructor() {
        super({
            icon: 'audio-volume-high-symbolic',
            lowIcon: 'audio-volume-low-symbolic',
            highIcon: 'audio-volume-high-symbolic',
        });
        this._control = Volume.getMixerControl();
        this._stream = null;
        this._streamIds = [];
        this._sinkId = this._control.connect('default-sink-changed', () => this._bindStream());
        this._stateId = this._control.connect('state-changed', () => this._bindStream());
        this._bindStream();
    }

    _bindStream() {
        for (let id of this._streamIds)
            this._stream.disconnect(id);
        this._streamIds = [];
        this._stream = this._control.get_default_sink();
        if (this._stream) {
            this._streamIds.push(this._stream.connect('notify::volume', () => this._sync()));
            this._streamIds.push(this._stream.connect('notify::is-muted', () => this._sync()));
        }
        this._sync();
    }

    _available() {
        return Boolean(this._stream);
    }

    _level() {
        if (!this._stream || this._stream.is_muted)
            return 0;
        return Math.min(1, this._stream.volume / this._control.get_vol_max_norm());
    }

    _sync() {
        let level = this._level();
        let name = 'audio-volume-muted-symbolic';
        if (level > 0.66)
            name = 'audio-volume-high-symbolic';
        else if (level > 0.33)
            name = 'audio-volume-medium-symbolic';
        else if (level > 0)
            name = 'audio-volume-low-symbolic';
        this._icon.icon_name = name;
        this.syncVisibility();
        this._setLevel(level);
    }

    _onSliderChanged(value) {
        if (!this._stream)
            return;
        this._stream.volume = value * this._control.get_vol_max_norm();
        this._stream.push_volume();
        if (this._stream.is_muted && value > 0)
            this._stream.change_is_muted(false);
    }

    destroy() {
        for (let id of this._streamIds)
            this._stream.disconnect(id);
        this._streamIds = [];
        this._control.disconnect(this._sinkId);
        this._control.disconnect(this._stateId);
        super.destroy();
    }
}

// Screen brightness, through GNOME's own brightness manager (the same as
// the Quick Settings slider). Only shown when the screen's brightness can
// be controlled: laptops and tablets, not most desktop monitors.
class PreschoolBrightness extends PreschoolSliderButton {
    constructor() {
        super({
            icon: 'display-brightness-symbolic',
            lowIcon: 'display-brightness-symbolic',
            highIcon: 'display-brightness-symbolic',
        });
        this._popup.get_first_child().add_style_class_name('kancil-preschool-dim');
        this._manager = Main.brightnessManager ?? null;
        this._manager?.connectObject('changed', () => this._bindScale(), this);
        this._bindScale();
    }

    _bindScale() {
        this._scale?.disconnectObject(this);
        this._scale = this._manager?.globalScale ?? null;
        this._scale?.connectObject('notify::value', () => this._setLevel(this._scale.value), this);
        if (this._scale)
            this._setLevel(this._scale.value);
        this.syncVisibility();
    }

    _available() {
        return Boolean(this._scale);
    }

    _onSliderChanged(value) {
        // Never fully dark: a child could not find the slider again.
        if (this._scale)
            this._scale.value = Math.max(MIN_BRIGHTNESS, value);
    }

    destroy() {
        this._scale?.disconnectObject(this);
        this._manager?.disconnectObject(this);
        super.destroy();
    }
}

function isEnterprise(ap) {
    let x8021 = NM['80211ApSecurityFlags'].KEY_MGMT_802_1X;
    return Boolean((ap.get_wpa_flags() & x8021) || (ap.get_rsn_flags() & x8021));
}

// Whether this account may add Wi-Fi networks for the whole computer (as
// GNOME's Wi-Fi menu checks); otherwise new ones are for this account only.
let _mayShare = null;
function mayShareNetworks() {
    if (_mayShare === null) {
        try {
            _mayShare = Polkit.Permission.new_sync(
                'org.freedesktop.NetworkManager.settings.modify.system', null, null)
                ?.get_allowed() ?? false;
        } catch {
            _mayShare = false;
        }
    }
    return _mayShare;
}

// Network, before the battery: Wi-Fi (with its signal) or the cable. A tap
// shows what the computer is connected to and the Wi-Fi networks around;
// tapping one connects to it. A new network with a password gets GNOME's
// own password dialog (its network agent asks NetworkManager's secrets).
class PreschoolNetwork extends PreschoolPopupButton {
    constructor({onConnecting}) {
        super({icon: 'network-wired-disconnected-symbolic'});
        this._onConnecting = onConnecting;
        this._popupWidth = 360;
        this._popup.orientation = Clutter.Orientation.VERTICAL;
        this._popup.add_style_class_name('kancil-preschool-network');

        this._statusLabel = new St.Label({style_class: 'kancil-preschool-network-status'});
        this._statusLabel.clutter_text.line_wrap = true;
        this._popup.add_child(this._statusLabel);

        this._wiredRow = new St.BoxLayout({style_class: 'kancil-preschool-network-row'});
        this._wiredRow.add_child(new St.Icon({icon_name: 'network-wired-symbolic', icon_size: 20}));
        this._wiredLabel = new St.Label({x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this._wiredRow.add_child(this._wiredLabel);
        this._popup.add_child(this._wiredRow);

        this._wifiOnButton = new St.Button({
            style_class: 'kancil-preschool-network-wifi-on',
            label: _('Turn on Wi-Fi'),
            can_focus: true,
            x_align: Clutter.ActorAlign.START,
        });
        connectClickHandler(this._wifiOnButton, () => this._enableWifi());
        this._popup.add_child(this._wifiOnButton);

        this._wifiTitle = new St.Label({
            style_class: 'kancil-preschool-network-title',
            text: _('Wi-Fi networks'),
        });
        this._popup.add_child(this._wifiTitle);
        this._list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL});
        this._scroll = new St.ScrollView({
            style_class: 'kancil-preschool-network-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            child: this._list,
        });
        enableTouchScroll(this._scroll);
        this._popup.add_child(this._scroll);

        this._devices = [];
        this._activeAp = null;
        this._syncId = 0;
        this._cancellable = new Gio.Cancellable();
        NM.Client.new_async(this._cancellable, (_o, result) => {
            try {
                this._client = NM.Client.new_finish(result);
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    console.warn(`Kancil: no NetworkManager: ${e.message}`);
                return;
            }
            let queue = () => this._queueSync();
            for (let signal of ['notify::primary-connection', 'notify::activating-connection',
                'notify::wireless-enabled', 'notify::state', 'active-connection-added',
                'active-connection-removed'])
                this._client.connectObject(signal, queue, this);
            this._client.connectObject('device-added', () => this._bindDevices(), this);
            this._client.connectObject('device-removed', () => this._bindDevices(), this);
            this._bindDevices();
        });
    }

    _bindDevices() {
        for (let device of this._devices)
            device.disconnectObject(this);
        // Real Wi-Fi and Ethernet ports only (veth and other virtual
        // devices are Ethernet to NetworkManager too).
        this._devices = this._client.get_devices().filter(d =>
            [NM.DeviceType.WIFI, NM.DeviceType.ETHERNET].includes(d.get_device_type()) &&
            d.get_managed());
        let queue = () => this._queueSync();
        for (let device of this._devices) {
            device.connectObject('state-changed', queue, this);
            if (device.get_device_type() === NM.DeviceType.WIFI) {
                device.connectObject('notify::active-access-point', queue, this);
                device.connectObject('access-point-added', queue, this);
                device.connectObject('access-point-removed', queue, this);
            }
        }
        this._queueSync();
    }

    _queueSync() {
        if (this._syncId)
            return;
        this._syncId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._syncId = 0;
            this._sync();
            return GLib.SOURCE_REMOVE;
        });
    }

    _wifiDevices() {
        return this._devices.filter(d => d.get_device_type() === NM.DeviceType.WIFI);
    }

    _ethernetDevices() {
        return this._devices.filter(d => d.get_device_type() === NM.DeviceType.ETHERNET);
    }

    _available() {
        return this._devices.length > 0;
    }

    static _ssid(ap) {
        let bytes = ap?.get_ssid();
        return bytes ? NM.utils_ssid_to_utf8(bytes.get_data()) : '';
    }

    // What the computer is connected to now (or connecting to).
    _state() {
        let client = this._client;
        let state = {
            kind: 'none', connecting: false, strength: 0, name: '',
            hasWifi: this._wifiDevices().length > 0,
            wifiEnabled: client?.wireless_enabled ?? false,
        };
        let active = client?.get_primary_connection() ?? client?.get_activating_connection();
        if (!active)
            return state;
        state.connecting = active.get_state() !== NM.ActiveConnectionState.ACTIVATED;
        let type = active.get_connection_type();
        if (type === '802-11-wireless') {
            state.kind = 'wifi';
            let ap = active.get_devices()[0]?.get_active_access_point?.();
            state.strength = ap?.get_strength() ?? 0;
            state.name = PreschoolNetwork._ssid(ap) || active.get_id();
            state.ap = ap;
        } else {
            state.kind = type === '802-3-ethernet' ? 'ethernet' : 'other';
            state.name = active.get_id();
        }
        return state;
    }

    _sync() {
        if (!this._client)
            return;
        let state = this._state();
        // Follow the strength of the network in use.
        if (this._activeAp !== (state.ap ?? null)) {
            this._activeAp?.disconnectObject(this);
            this._activeAp = state.ap ?? null;
            this._activeAp?.connectObject('notify::strength', () => this._queueSync(), this);
        }
        this._icon.icon_name = networkIcon(state);
        this.syncVisibility();
        if (this._popup.visible)
            this._fillPopup(state);
    }

    _onPopupOpened() {
        for (let device of this._wifiDevices())
            device.request_scan_async(null, null);
        this._fillPopup(this._state());
    }

    _fillPopup(state) {
        let quoted = `“${state.name}”`;
        let text;
        if (state.kind === 'wifi') {
            text = state.connecting ? _('Connecting to %s…').replace('%s', quoted)
                : _('Connected to Wi-Fi %s').replace('%s', quoted);
        } else if (state.kind === 'ethernet') {
            text = state.connecting ? _('Connecting by cable…') : _('Connected by cable');
        } else if (state.kind === 'other') {
            text = _('Connected to %s').replace('%s', quoted);
        } else {
            text = _('Not connected');
        }
        this._statusLabel.text = text;

        let wired = this._ethernetDevices();
        this._wiredRow.visible = wired.length > 0;
        let plugged = wired.some(d => d.get_carrier?.());
        this._wiredLabel.text = state.kind === 'ethernet' ? _('Cable: connected')
            : plugged ? _('Cable: plugged in, not connected') : _('Cable: not plugged in');

        let wifi = this._wifiDevices();
        let wifiOn = this._client.wireless_enabled;
        this._wifiOnButton.visible = wifi.length > 0 && !wifiOn;
        this._wifiTitle.visible = wifi.length > 0 && wifiOn;
        this._scroll.visible = wifi.length > 0 && wifiOn;
        this._list.destroy_all_children();
        if (!this._scroll.visible)
            return;

        let points = [];
        for (let device of wifi) {
            for (let ap of device.get_access_points()) {
                let secured = ap.get_flags() !== NM['80211ApFlags'].NONE ||
                    ap.get_wpa_flags() !== NM['80211ApSecurityFlags'].NONE ||
                    ap.get_rsn_flags() !== NM['80211ApSecurityFlags'].NONE;
                points.push({ssid: PreschoolNetwork._ssid(ap), strength: ap.get_strength(),
                    secured, ap, device});
            }
        }
        let activeName = state.kind === 'wifi' ? state.name : null;
        let networks = wifiNetworks(points, activeName);
        for (let network of networks)
            network.points = points.filter(p => p.ssid === network.ssid && p.device === network.device);
        if (networks.length === 0) {
            this._list.add_child(new St.Label({
                style_class: 'kancil-preschool-network-empty',
                text: _('Looking for Wi-Fi networks…'),
            }));
            return;
        }
        for (let network of networks)
            this._list.add_child(this._networkRow(network, network.ssid === activeName));
    }

    _networkRow(network, active) {
        let row = new St.Button({
            style_class: 'kancil-preschool-network-item',
            can_focus: true,
            reactive: true,
            track_hover: true,
            x_expand: true,
        });
        if (active)
            row.add_style_pseudo_class('checked');
        let box = new St.BoxLayout({style_class: 'kancil-preschool-network-row', x_expand: true});
        box.add_child(new St.Icon({
            icon_name: `network-wireless-signal-${signalLevel(network.strength)}-symbolic`,
            icon_size: 20,
        }));
        box.add_child(new St.Label({
            text: network.ssid,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        if (network.secured)
            box.add_child(new St.Icon({icon_name: 'channel-secure-symbolic', icon_size: 16}));
        if (active)
            box.add_child(new St.Icon({icon_name: 'object-select-symbolic', icon_size: 18}));
        row.set_child(box);
        connectClickHandler(row, () => {
            if (!active)
                this._connect(network);
        });
        return row;
    }

    // Like GNOME's own Wi-Fi menu (ui/status/network.js). Saved connections
    // are matched with ap.connection_valid(): ap/device.filter_connections()
    // hand back an array GJS cannot free, which crashed the shell.
    _connect({ap, device, ssid, points}) {
        let client = this._client;
        let sameName = points.map(p => p.ap);
        let [saved] = client.get_connections().filter(c => sameName.some(a => a.connection_valid(c)));
        let done = (method, result) => {
            try {
                client[method](result);
            } catch (e) {
                console.warn(`Kancil: could not connect to ${ssid}: ${e.message}`);
            }
            this._queueSync();
        };
        if (saved) {
            client.activate_connection_async(saved, device, null, null,
                (_c, result) => done('activate_connection_finish', result));
        } else if (isEnterprise(ap)) {
            // A school or office network with a user name: GNOME Settings
            // asks for it.
            let devicePath = NM.Object.prototype.get_path.call(device);
            try {
                GLib.spawn_async(null, ['gnome-control-center', 'wifi', 'connect-8021x-wifi',
                    devicePath, ap.get_path()], null, GLib.SpawnFlags.SEARCH_PATH, null);
            } catch (e) {
                console.warn(`Kancil: could not open Settings for ${ssid}: ${e.message}`);
            }
        } else {
            // A new network. Only for this account, unless it may change the
            // computer's network settings; GNOME asks for the password.
            let connection = new NM.SimpleConnection();
            if (!mayShareNetworks()) {
                let setting = new NM.SettingConnection();
                setting.add_permission('user', GLib.get_user_name(), null);
                connection.add_setting(setting);
            }
            client.add_and_activate_connection_async(connection, device, ap.get_path(), null,
                (_c, result) => done('add_and_activate_connection_finish', result));
        }
        // GNOME's password dialog opens under Kancil's home and popups:
        // make way for it.
        this.closePopup();
        this._onConnecting?.();
    }

    _enableWifi() {
        this._client.dbus_set_property(NM.DBUS_PATH, NM.DBUS_INTERFACE, 'WirelessEnabled',
            new GLib.Variant('b', true), -1, null, (client, result) => {
                try {
                    client.dbus_set_property_finish(result);
                } catch (e) {
                    console.warn(`Kancil: could not turn on Wi-Fi: ${e.message}`);
                }
            });
    }

    destroy() {
        this._cancellable.cancel();
        if (this._syncId)
            GLib.source_remove(this._syncId);
        this._syncId = 0;
        this._activeAp?.disconnectObject(this);
        for (let device of this._devices)
            device.disconnectObject(this);
        this._devices = [];
        this._client?.disconnectObject(this);
        this._client = null;
        super.destroy();
    }
}

// ---------------------------------------------------------------------------
// The mode itself
// ---------------------------------------------------------------------------
export class PreschoolMode {
    constructor(extension) {
        this._ext = extension;
        this._active = false;
    }

    get active() {
        return this._active;
    }

    // Undo a lockdown left over from a shell that stopped while preschool
    // mode was on. Called at startup when the mode turns out to be off.
    static restoreLeftoverLockdown() {
        if (GLib.file_test(LOCKDOWN_MARKER, GLib.FileTest.EXISTS))
            PreschoolMode._resetLockedSettings();
    }

    enable(status) {
        if (this._active) {
            this.update(status);
            return;
        }
        this._active = true;
        this._keptHidden = [];
        this._recentApps = [];
        this._backgrounded = new WeakSet();
        this._windowSignals = new Map();
        this._tracker = Shell.WindowTracker.get_default();

        let indicator = this._ext._indicator;
        if (indicator._panelVisible)
            indicator._hidePanel();
        indicator._homeOverride = () => this._onLogo();

        this._setupTopBar();
        this._home = new PreschoolHome({
            onLaunch: id => this._launch(id),
            onParentHold: () => this._ext.openKancilControlCenter(),
            onPower: () => this._power.open(),
            onClearMemory: () => this._clearMemory(),
        });
        this._power = new PreschoolPowerDialog({onChoose: action => this._endSession(action)});
        this._patchEndSessionDialog();
        this._applyLockdown();
        // Everything 150% bigger for small children (Settings → Displays →
        // Scale), put back when the mode ends.
        this._displayScale = new KancilDisplayScale();
        this._displayScale.enable();
        this._setupWindows();
        // No overview for preschool children. GNOME also opens it by itself
        // at startup when there are no windows, possibly before this point.
        this._overviewId = Main.overview.connect('showing', () => this._hideOverview());
        this._overviewShownId = Main.overview.connect('shown', () => this._hideOverview());
        if (Main.layoutManager._startingUp) {
            // The startup overview ends with 'shown' before startup is
            // marked complete, so hide it once startup really is done.
            this._startupId = Main.layoutManager.connect('startup-complete', () => {
                Main.layoutManager.disconnect(this._startupId);
                this._startupId = 0;
                this._hideOverview();
            });
        }
        this._hideOverview();

        this.update(status);
        this._sync();
    }

    update(status) {
        if (!this._active)
            return;
        this._status = status;
        this._home.setAppNames(status.appNames);
        this._home.setApps(homeAppIds(status));
        this._home.setTimeUp(status.appsTimeUp ?? []);
        this._updateTime();
    }

    disable() {
        if (!this._active)
            return;
        this._active = false;

        if (this._startupId) {
            Main.layoutManager.disconnect(this._startupId);
            this._startupId = 0;
        }
        if (this._overviewId) {
            Main.overview.disconnect(this._overviewId);
            Main.overview.disconnect(this._overviewShownId);
            this._overviewId = 0;
            this._overviewShownId = 0;
        }
        if (this._syncIdleId) {
            GLib.source_remove(this._syncIdleId);
            this._syncIdleId = 0;
        }
        this._teardownWindows();
        this._displayScale.disable();
        this._displayScale = null;
        this._disconnectHomeOutside();
        PreschoolMode._resetLockedSettings();
        this._ext._indicator._homeOverride = null;
        this._setQuickAccessHidden(false);
        this._home.destroy();
        this._home = null;
        this._power.destroy();
        this._power = null;
        this._unpatchEndSessionDialog();
        this._teardownTopBar();
    }

    // ---- turning off, restarting, logging out ------------------------------

    _endSession(action) {
        if (action === 'suspend') {
            // Sleep: the session stays; GNOME locks it if set to.
            try {
                SystemActions.getDefault().activateSuspend();
            } catch (e) {
                console.warn(`Kancil: suspend failed: ${e.message}`);
            }
            return;
        }
        let end = END_SESSION[action];
        this._endSessionChosen = {
            dialogType: end.dialogType,
            until: GLib.get_monotonic_time() + END_SESSION_CONFIRM_MS * 1000,
        };
        Gio.DBus.session.call(
            'org.gnome.SessionManager', '/org/gnome/SessionManager',
            'org.gnome.SessionManager', end.method, end.params?.() ?? null,
            null, Gio.DBusCallFlags.NONE, -1, null,
            (connection, result) => {
                try {
                    connection.call_finish(result);
                } catch (e) {
                    this._endSessionChosen = null;
                    console.warn(`Kancil: ${end.method} failed: ${e.message}`);
                }
            });
    }

    // When gnome-session asks for GNOME's end-session dialog right after the
    // child chose the same thing in Kancil's, confirm it straight away
    // instead of showing it, unless apps are holding the session up.
    _patchEndSessionDialog() {
        let dialog = Main.endSessionDialog;
        if (!dialog || typeof dialog.OpenAsync !== 'function')
            return;
        let original = Object.getPrototypeOf(dialog).OpenAsync;
        dialog.OpenAsync = (parameters, invocation) => {
            let chosen = this._endSessionChosen;
            this._endSessionChosen = null;
            let [type, , , inhibitors] = parameters;
            let end = Object.values(END_SESSION).find(e => e.dialogType === type);
            if (chosen && end && chosen.dialogType === type &&
                GLib.get_monotonic_time() < chosen.until &&
                inhibitors.length === 0 && dialog._dbusImpl) {
                invocation.return_value(null);
                dialog._dbusImpl.emit_signal(end.signal, null);
                return Promise.resolve();
            }
            return original.call(dialog, parameters, invocation);
        };
        this._endSessionPatched = dialog;
    }

    _unpatchEndSessionDialog() {
        if (this._endSessionPatched) {
            delete this._endSessionPatched.OpenAsync;
            this._endSessionPatched = null;
        }
        this._endSessionChosen = null;
    }

    _hideOverview() {
        // Hiding it during the startup animation is not supported by GNOME;
        // the 'startup-complete' handler in enable() calls this again.
        if (Main.layoutManager._startingUp)
            return;
        if (Main.overview.visible)
            this._idle(() => Main.overview.hide());
    }

    // ---- top bar -----------------------------------------------------------

    _keepHidden(actor) {
        if (!actor)
            return;
        let wasVisible = actor.visible;
        actor.visible = false;
        // GNOME shows some of these again on its own (session mode updates,
        // network state, …); hide them again whenever that happens.
        let id = actor.connect('notify::visible', () => {
            if (actor.visible)
                actor.visible = false;
        });
        this._keptHidden.push({actor, id, wasVisible});
    }

    _setupTopBar() {
        let ext = this._ext;
        let indicator = ext._indicator;
        Main.panel.add_style_class_name('kancil-preschool');
        // The bar and app windows keep the same distance from the screen's
        // edges (and from each other) as home does.
        this._setupMargins();

        // Always the BlankOn logo, bigger, whatever the start button setting.
        indicator._startButtonBox.destroy_all_children();
        indicator._startButtonBox.add_child(new St.Widget({
            style_class: 'kancil-panel-logo kancil-preschool-logo',
            y_align: Clutter.ActorAlign.CENTER,
        }));

        // Right after the logo: "Time left: 3 min" (only with a daily limit).
        this._timeLeftLabel = new St.Label({
            style_class: 'kancil-preschool-time-left',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        let leftBox = Main.panel._leftBox;
        let logoIndex = leftBox.get_children().indexOf(indicator.container);
        leftBox.insert_child_at_index(this._timeLeftLabel, logoIndex + 1);

        this._keepHidden(ext._taskbar);
        this._keepHidden(ext._showDesktopHoverArea);
        this._keepHidden(Main.panel.statusArea.dateMenu?.container);

        // Quick settings: keep only the battery icon, and no menu (it holds
        // Wi-Fi, Settings, power off, …, which belong to the parent).
        let quickSettings = Main.panel.statusArea.quickSettings;
        if (quickSettings) {
            this._quickSettingsReactive = quickSettings.reactive;
            quickSettings.reactive = false;
            if (quickSettings.menu.isOpen)
                quickSettings.menu.close();
            let battery = quickSettings._system ?? quickSettings._power;
            let indicators = quickSettings._indicators;
            if (indicators) {
                for (let child of indicators.get_children()) {
                    if (child !== battery)
                        this._keepHidden(child);
                }
                // GNOME adds some indicators later (network, power profile,
                // …), after the mode is already on; hide those too.
                this._indicatorsBox = indicators;
                this._indicatorAddedId = indicators.connect('child-added', (_box, child) => {
                    if (child !== (quickSettings._system ?? quickSettings._power))
                        this._keepHidden(child);
                });
            }
        }

        // Centre: the open app's icon and name. Kancil takes GNOME's centre
        // box out of the bar (so its taskbar can use the full width), so
        // this is a label laid over the middle of the bar instead. It is not
        // reactive: taps go to the bar underneath.
        this._appBox = new St.BoxLayout({
            style_class: 'kancil-preschool-app-box',
            visible: false,
            reactive: false,
        });
        this._appIcon = new St.Bin({y_align: Clutter.ActorAlign.CENTER});
        this._appBox.add_child(this._appIcon);
        this._appLabel = new St.Label({
            style_class: 'kancil-preschool-app-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._appBox.add_child(this._appLabel);
        this._closeButton = new St.Button({
            style_class: 'kancil-preschool-close',
            accessible_name: _('Close'),
            can_focus: true,
            reactive: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 18}),
        });
        this._closeButton.visible = false;
        connectClickHandler(this._closeButton, () => this._closeCurrentApp());
        Main.layoutManager.addChrome(this._appBox, {trackFullscreen: true});
        Main.layoutManager.uiGroup.set_child_above_sibling(this._appBox,
            Main.layoutManager.panelBox);
        // Re-centred when the app changes (_sync) and when monitors change.
        // Do not follow allocation signals here: moving this actor makes the
        // shell lay out again, which fired them again and froze the shell.
        this._appBoxIds = [
            [Main.layoutManager, Main.layoutManager.connect('monitors-changed',
                () => this._placeAppBox())],
        ];

        // Right: brightness and volume.
        this._rightBox = new St.BoxLayout({
            style_class: 'kancil-preschool-right',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._brightness = new PreschoolBrightness();
        this._rightBox.add_child(this._brightness.button);
        this._volume = new PreschoolVolume();
        this._rightBox.add_child(this._volume.button);
        // Then the network, right before the battery.
        this._network = new PreschoolNetwork({onConnecting: () => this._hideHome(false)});
        this._rightBox.add_child(this._network.button);
        Main.panel._rightBox.insert_child_at_index(this._rightBox, 0);
        // The big close button sits at the right end of the bar, above where
        // apps normally put their own close button (hidden in this mode).
        Main.panel._rightBox.add_child(this._closeButton);
    }

    _teardownTopBar() {
        if (this._indicatorAddedId) {
            this._indicatorsBox.disconnect(this._indicatorAddedId);
            this._indicatorAddedId = 0;
            this._indicatorsBox = null;
        }
        for (let {actor, id, wasVisible} of this._keptHidden) {
            actor.disconnect(id);
            actor.visible = wasVisible;
        }
        this._keptHidden = [];

        let quickSettings = Main.panel.statusArea.quickSettings;
        if (quickSettings && this._quickSettingsReactive !== undefined)
            quickSettings.reactive = this._quickSettingsReactive;

        this._network.destroy();
        this._network = null;
        this._volume.destroy();
        this._volume = null;
        this._brightness.destroy();
        this._brightness = null;
        this._timeLeftLabel.destroy();
        this._timeLeftLabel = null;
        this._rightBox.destroy();
        this._closeButton.destroy();
        for (let [actor, id] of this._appBoxIds)
            actor.disconnect(id);
        this._appBoxIds = [];
        Main.layoutManager.removeChrome(this._appBox);
        this._appBox.destroy();
        this._teardownMargins();
        Main.panel.remove_style_class_name('kancil-preschool');
        this._ext._indicator._applyStartButtonConfig();
    }

    // Maximized app windows fill the work area, so struts (invisible areas
    // windows keep out of) give them HOME_MARGIN on every side: below the
    // bar, at the left, right and bottom. The bar's own margin is in the
    // stylesheet (#panel.kancil-preschool).
    _setupMargins() {
        this._margins = [];
        this._placeMargins();
        this._marginIds = [
            [Main.layoutManager, Main.layoutManager.connect('monitors-changed',
                () => this._placeMargins())],
            [Main.layoutManager.panelBox, Main.layoutManager.panelBox.connect('notify::height',
                () => this._placeMargins())],
        ];
    }

    _placeMargins() {
        for (let strut of this._margins) {
            Main.layoutManager.removeChrome(strut);
            strut.destroy();
        }
        this._margins = [];
        let monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        let top = Main.layoutManager.panelBox.height + HOME_MARGIN;
        for (let [x, y, width, height] of [
            [monitor.x, monitor.y, monitor.width, top],
            [monitor.x, monitor.y, HOME_MARGIN, monitor.height],
            [monitor.x + monitor.width - HOME_MARGIN, monitor.y, HOME_MARGIN, monitor.height],
            [monitor.x, monitor.y + monitor.height - HOME_MARGIN, monitor.width, HOME_MARGIN],
        ]) {
            let strut = new St.Widget({x, y, width, height, reactive: false});
            // Not reactive: taps pass through to what is under it.
            Main.layoutManager.addChrome(strut, {affectsStruts: true});
            this._margins.push(strut);
        }
    }

    _teardownMargins() {
        for (let [actor, id] of this._marginIds ?? [])
            actor.disconnect(id);
        this._marginIds = [];
        for (let strut of this._margins ?? []) {
            Main.layoutManager.removeChrome(strut);
            strut.destroy();
        }
        this._margins = [];
    }

    _updateTime() {
        let left = timeLeft(this._status);
        this._timeLeftLabel.visible = left !== null;
        if (left) {
            let {hours, minutes} = left;
            if (hours === 0)
                this._timeLeftLabel.text = _('Time left: %d min').replace('%d', String(minutes));
            else if (minutes === 0)
                this._timeLeftLabel.text = _('Time left: %d h').replace('%d', String(hours));
            else
                this._timeLeftLabel.text = _('Time left: %d h %d min')
                    .replace('%d', String(hours)).replace('%d', String(minutes));
        }
    }

    // ---- settings lockdown -------------------------------------------------

    _applyLockdown() {
        try {
            GLib.mkdir_with_parents(GLib.path_get_dirname(LOCKDOWN_MARKER), 0o700);
            GLib.file_set_contents(LOCKDOWN_MARKER, 'preschool\n');
        } catch (e) {
            log(`Kancil: could not write ${LOCKDOWN_MARKER}: ${e.message}`);
        }
        for (let [schemaId, keys] of LOCKED_KEYBINDINGS) {
            let found = settingsFor(schemaId);
            if (!found)
                continue;
            for (let key of keys) {
                if (found.schema.has_key(key))
                    found.settings.set_strv(key, []);
            }
        }
        for (let [schemaId, key, value] of LOCKED_VALUES) {
            let found = settingsFor(schemaId);
            if (found && found.schema.has_key(key))
                found.settings.set_value(key, value());
        }
        setGtkCss(GTK_SCROLLBAR_CSS);
    }

    static _resetLockedSettings() {
        for (let [schemaId, keys] of LOCKED_KEYBINDINGS) {
            let found = settingsFor(schemaId);
            if (!found)
                continue;
            for (let key of keys) {
                if (found.schema.has_key(key))
                    found.settings.reset(key);
            }
        }
        for (let [schemaId, key] of LOCKED_VALUES) {
            let found = settingsFor(schemaId);
            if (!found || !found.schema.has_key(key))
                continue;
            // Kancil itself manages the button layout; hand it back its value.
            if (key === 'button-layout')
                found.settings.set_string(key, ':minimize,maximize,close');
            else
                found.settings.reset(key);
        }
        setGtkCss(null);
        try {
            GLib.unlink(LOCKDOWN_MARKER);
        } catch (e) {
            // Not there: nothing to do.
        }
    }

    // ---- windows -----------------------------------------------------------

    // A dialog of an app: file pickers, save dialogs, "are you sure?" and
    // the like. They keep their own close button.
    _isDialogWindow(window) {
        if (!window)
            return false;
        let type = window.get_window_type();
        return type === Meta.WindowType.DIALOG ||
            type === Meta.WindowType.MODAL_DIALOG ||
            (type === Meta.WindowType.NORMAL && Boolean(window.get_transient_for()));
    }

    _syncButtonLayout() {
        let layout = this._isDialogWindow(global.display.focus_window)
            ? DIALOG_BUTTON_LAYOUT : APP_BUTTON_LAYOUT;
        if (!this._wmSettings)
            this._wmSettings = settingsFor('org.gnome.desktop.wm.preferences')?.settings ?? null;
        if (this._wmSettings && this._wmSettings.get_string('button-layout') !== layout)
            this._wmSettings.set_string('button-layout', layout);
    }

    _isAppWindow(window) {
        return window.get_window_type() === Meta.WindowType.NORMAL &&
            !window.is_skip_taskbar() &&
            !window.get_transient_for();
    }

    _setupWindows() {
        this._windowCreatedId = global.display.connect('window-created',
            (_display, window) => this._trackWindow(window, true));
        this._focusId = global.display.connect('notify::focus-window', () => this._queueSync());
        for (let actor of global.get_window_actors())
            this._trackWindow(actor.meta_window, false);
    }

    _teardownWindows() {
        global.display.disconnect(this._windowCreatedId);
        global.display.disconnect(this._focusId);
        for (let [window, ids] of this._windowSignals) {
            for (let id of ids)
                window.disconnect(id);
        }
        this._windowSignals.clear();
    }

    _trackWindow(window, isNew) {
        if (this._windowSignals.has(window))
            return;
        let ids = [];
        ids.push(window.connect('unmanaged', () => {
            for (let id of this._windowSignals.get(window) ?? [])
                window.disconnect(id);
            this._windowSignals.delete(window);
            this._queueSync();
        }));

        if (this._isAppWindow(window)) {
            let keepMaximized = () => {
                if (!this._active || window.minimized || window.is_fullscreen())
                    return;
                if (!window.is_maximized() && window.can_maximize())
                    window.maximize();
            };
            // Never minimized, except by Kancil's own close button, which
            // puts an app in the background (_closeCurrentApp).
            ids.push(window.connect('notify::minimized', () => {
                if (!window.minimized)
                    this._backgrounded.delete(window);
                else if (!this._backgrounded.has(window))
                    window.unminimize();
                this._queueSync();
            }));
            ids.push(window.connect('notify::maximized-horizontally', () => this._idle(keepMaximized)));
            ids.push(window.connect('notify::maximized-vertically', () => this._idle(keepMaximized)));
            ids.push(window.connect('shown', () => {
                keepMaximized();
                this._queueSync();
            }));
            if (window.minimized)
                window.unminimize();
            this._idle(keepMaximized);
            if (isNew && this._home)
                this._hideHome(false);
        }
        this._windowSignals.set(window, ids);
        this._queueSync();
    }

    _idle(fn) {
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            if (this._active)
                fn();
            return GLib.SOURCE_REMOVE;
        });
    }

    _appWindows() {
        return [...this._windowSignals.keys()].filter(w => this._isAppWindow(w));
    }

    // The app on screen: apps put in the background (minimized) are not.
    _currentApp() {
        let shown = w => this._isAppWindow(w) && !w.minimized;
        let focus = this._tracker.focus_app;
        if (focus && focus.get_windows().some(shown))
            return focus;
        let windows = this._appWindows().filter(shown);
        return windows.length > 0 ? this._tracker.get_window_app(windows[0]) : null;
    }

    _queueSync() {
        if (this._syncIdleId)
            return;
        this._syncIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._syncIdleId = 0;
            if (this._active)
                this._sync();
            return GLib.SOURCE_REMOVE;
        });
    }

    _sync() {
        this._syncButtonLayout();
        let app = this._currentApp();
        // Most recently in front first, for closing the oldest (_launch).
        if (app)
            this._recentApps = touchRecent(this._recentApps, app.get_id());
        // Home never opens by itself, not even at start: children find the
        // logo on their own. Closing an app leaves the desktop showing.

        this._currentAppForBar = app;
        if (app) {
            this._appIcon.set_child(app.create_icon_texture(APP_TITLE_ICON_SIZE));
            this._appLabel.text = this._status?.appNames?.[app.get_id()] ?? app.get_name();
            // Keep long names from running into the bar's own items.
            this._appLabel.set_width(-1);
            let cap = Math.round(Main.panel.width * 0.35);
            let [, natural] = this._appLabel.get_preferred_width(-1);
            if (natural > cap)
                this._appLabel.set_width(cap);
            this._placeAppBox();
        }
        this._home.setCurrentApp(app ? app.get_id() : null);
        this._updateTopBar();
    }

    // Two states for the top bar:
    //   - an app on screen: its icon and name in the middle, the big close
    //     button on the right, and the quick-access icons hidden;
    //   - home open, or no app: the quick-access icons, and no app title or
    //     close button.
    _updateTopBar() {
        let showApp = Boolean(this._currentAppForBar) && !this._home.shown;
        this._appOnBar = showApp;
        this._updateTime();
        this._appBox.visible = showApp;
        this._closeButton.visible = showApp;
        this._setQuickAccessHidden(showApp);
        if (showApp)
            this._placeAppBox();
    }

    _setQuickAccessHidden(hidden) {
        if (hidden === Boolean(this._quickHidden))
            return;
        if (hidden) {
            this._quickHidden = [];
            let keep = [this._closeButton, this._rightBox];
            for (let child of Main.panel._rightBox.get_children()) {
                if (keep.includes(child))
                    continue;
                let wasVisible = child.visible;
                child.visible = false;
                let id = child.connect('notify::visible', () => {
                    if (child.visible)
                        child.visible = false;
                });
                this._quickHidden.push({actor: child, id, wasVisible});
            }
            for (let button of [this._volume, this._brightness, this._network]) {
                button.suppressed = true;
                button.syncVisibility();
            }
        } else {
            for (let {actor, id, wasVisible} of this._quickHidden) {
                actor.disconnect(id);
                actor.visible = wasVisible;
            }
            this._quickHidden = null;
            for (let button of [this._volume, this._brightness, this._network]) {
                button.suppressed = false;
                button.syncVisibility();
            }
        }
    }

    _placeAppBox() {
        let monitor = Main.layoutManager.primaryMonitor;
        if (!this._appBox || !monitor)
            return;
        // Natural size, so this does not depend on a finished layout.
        let [, w] = this._appBox.get_preferred_width(-1);
        let [, h] = this._appBox.get_preferred_height(w);
        // Centred on the bar itself, not on the strip around it: the bar
        // has a margin above it (#panel.kancil-preschool). Taken from the
        // stylesheet, as the bar's own position is briefly off while home
        // opens or closes.
        let panelBox = Main.layoutManager.panelBox;
        let theme = Main.panel.get_theme_node();
        let marginTop = theme.get_margin(St.Side.TOP);
        let marginBottom = theme.get_margin(St.Side.BOTTOM);
        let top = panelBox.y + marginTop;
        let height = panelBox.height - marginTop - marginBottom;
        this._appBox.set_position(
            Math.round(monitor.x + (monitor.width - w) / 2),
            Math.round(top + (height - h) / 2));
    }

    // ---- actions -----------------------------------------------------------

    _onLogo() {
        for (let button of this._barButtons())
            button.closePopup();
        if (!this._home.shown) {
            this._showHome();
            return;
        }
        this._hideHome();
    }

    _disconnectHomeOutside() {
        if (this._homeOutsideId) {
            global.stage.disconnect(this._homeOutsideId);
            this._homeOutsideId = 0;
        }
    }

    _showHome() {
        this._home.show();
        this._updateTopBar();
        if (this._homeOutsideId)
            return;
        // Close home on a tap anywhere outside it. The top bar is left out
        // (the logo toggles home itself; the volume, brightness and network
        // buttons open their popups over it), and so are those popups and
        // the layer that closes them.
        this._homeOutsideId = global.stage.connect('captured-event', (_actor, event) => {
            let type = event.type();
            if (type !== Clutter.EventType.BUTTON_PRESS && type !== Clutter.EventType.TOUCH_BEGIN)
                return Clutter.EVENT_PROPAGATE;
            let [x, y] = event.get_coords();
            let target = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
            if (target && !this._keepsHomeOpen(target))
                this._hideHome();
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _barButtons() {
        return [this._volume, this._brightness, this._network].filter(Boolean);
    }

    _keepsHomeOpen(target) {
        if (this._home.actor.contains(target) || this._power.actor.contains(target) ||
            this._ext._indicator.contains(target) ||
            Main.layoutManager.panelBox.contains(target))
            return true;
        return this._barButtons().some(button =>
            button._popup.contains(target) || target === button._scrim);
    }

    // Close home and, peek-style, go back to the running app if any
    // (@activate false when another app is about to open instead).
    _hideHome(activate = true) {
        this._power?.close();
        this._disconnectHomeOutside();
        this._home.hide();
        this._updateTopBar();
        if (!activate)
            return;
        let app = this._currentApp();
        let window = app?.get_windows().find(w => this._isAppWindow(w));
        if (window)
            Main.activateWindow(window);
    }

    _launch(appId) {
        // Its time for today is used up: say so instead of opening it.
        if (this._home.isTimeUp(appId)) {
            this._ext._kancilAppTimeUp?.show(appId);
            return;
        }
        let appSystem = Shell.AppSystem.get_default();
        let target = appSystem.lookup_app(appId);
        let current = this._currentApp();

        if (current && target && current === target) {
            this._hideHome();
            return;
        }

        // One app on screen at a time, but the others are not closed: they
        // wait behind it (windows are always maximized) and come back as
        // they were. To save memory, only the 10 most recently used stay;
        // older ones are closed, and may still ask to save their work.
        let running = appSystem.get_running()
            .filter(app => app.get_windows().some(w => this._isAppWindow(w)));
        let byId = new Map(running.map(app => [app.get_id(), app]));
        for (let id of appsToClose([...byId.keys()], this._recentApps, appId))
            this._closeApp(byId.get(id));
        this._recentApps = touchRecent(this._recentApps, appId);
        // One app at a time: the others go to the background first, so
        // closing this one later shows the desktop, not the app before it.
        for (let app of running) {
            if (app !== target)
                this._sendToBackground(app);
        }

        this._hideHome(false);
        let info = target ? target.get_app_info() : GioUnix.DesktopAppInfo.new(appId);
        this._ext._indicator._launchApp(target, info, appId);
    }

    // Bring an already running window back to the front, the way _launch
    // does for apps (the Control Center, from a long press on the face).
    bringForward(window) {
        let target = this._tracker.get_window_app(window);
        let running = Shell.AppSystem.get_default().get_running()
            .filter(app => app.get_windows().some(w => this._isAppWindow(w)));
        for (let app of running) {
            if (app !== target)
                this._sendToBackground(app);
        }
        if (target)
            this._recentApps = touchRecent(this._recentApps, target.get_id());
        this._hideHome(false);
        if (window.minimized)
            window.unminimize();
        Main.activateWindow(window);
    }

    // "Clear memory" on home: force close every open app at once, the one in
    // front and those waiting in the background (minimized). They are not
    // asked first: unsaved work is lost.
    _clearMemory() {
        let windows = global.get_window_actors()
            .map(actor => actor.meta_window)
            .filter(w => this._isAppWindow(w) || this._isDialogWindow(w));
        let pids = new Set();
        for (let window of windows) {
            let pid = window.get_pid();
            if (pid > 0 && pids.has(pid))
                continue; // kill() stops the whole client: once is enough.
            pids.add(pid);
            console.log(`Kancil: clearing memory, stopping ${window.get_wm_class() ?? 'a window'} (${pid})`);
            window.kill();
        }
        this._recentApps = [];
    }

    _closeCurrentApp() {
        // With a dialog in front (a save dialog, say), close only that: the
        // app may be asking about unsaved work.
        let focus = global.display.focus_window;
        if (this._isDialogWindow(focus)) {
            focus.delete(global.get_current_time());
            return;
        }
        let app = this._currentApp();
        if (app) {
            // The parents' Control Center really closes (it should not stay
            // open, unlocked, behind the child's apps). Other apps only go
            // to the background, as they were, and come back from home;
            // _launch keeps at most MAX_BACKGROUND_APPS of them.
            if (this._reallyCloses(app)) {
                this._closeApp(app);
                this._recentApps = this._recentApps.filter(id => id !== app.get_id());
            } else {
                this._sendToBackground(app);
            }
            // Home is not opened: the desktop shows.
            return;
        }
        let window = global.display.focus_window;
        if (window && this._isAppWindow(window))
            window.delete(global.get_current_time());
    }

    // Minimize @app's windows; it comes back as it was from home.
    _sendToBackground(app) {
        for (let window of app.get_windows()) {
            if (this._isAppWindow(window) && !window.minimized) {
                this._backgrounded.add(window);
                window.minimize();
            }
        }
    }

    _reallyCloses(app) {
        let id = app.get_id().replace(/\.desktop$/, '');
        return REALLY_CLOSE_APP_IDS.includes(id) ||
            app.get_windows().some(w => REALLY_CLOSE_APP_IDS.includes(w.get_gtk_application_id()));
    }

    // Close an app the way its own close button would: close its windows.
    // Some apps keep running in the background (Clocks, for alarms), which
    // is fine. If a window is still there a little later, ask the app to quit.
    _closeApp(app) {
        let time = global.get_current_time();
        for (let window of app.get_windows()) {
            if (this._isAppWindow(window))
                window.delete(time);
        }
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2000, () => {
            if (this._active && app.get_windows().some(w => this._isAppWindow(w)))
                app.request_quit();
            return GLib.SOURCE_REMOVE;
        });
    }
}
