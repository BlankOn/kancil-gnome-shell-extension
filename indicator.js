/* indicator.js
 *
 * Main panel indicator for Kancil extension
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import St from 'gi://St';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import Shell from 'gi://Shell';
import Clutter from 'gi://Clutter';
import GdkPixbuf from 'gi://GdkPixbuf';
import AccountsService from 'gi://AccountsService';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';

import { _ } from './translations.js';
import { ChatbotSettings, KancilChatbotPanel } from './chatbot.js';
import { connectClickHandler, enableTouchScroll } from './touch-helper.js';
import { SearchProviders } from './searchProviders.js';
import { queryTerms, flattenSections, rankAppMatches } from './searchResults.js';
import {
    normalizeStartButtonConfig,
    clampStartButtonHeight,
    maxImageWidth,
    imageWidthForHeight,
    escapeCssUrl,
    startButtonRenderKind,
} from './startButton.js';
import { UUID, HAS_BLANKON_ABOUT } from './distro.js';

import {
    PANEL_WIDTH,
    HEADER_HEIGHT,
    ANIMATION_DURATION,
    MARGIN_LEFT,
    MARGIN_TOP,
    MARGIN_BOTTOM,
    MARGIN_BOTTOM_BAR,
    CONTEXT_MENU_BLINK_MS,
    SEARCH_DEBOUNCE_MS,
    CHATBOT_PANEL_WIDTH,
    FAVOURITES_FILE
} from './constants.js';
import { resolveSearchUrl } from './searchEngine.js';

export const KancilIndicator = GObject.registerClass(
class KancilIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.0, 'Kancil Menu');

        // Track the start-button content so it can be rebuilt live from
        // preferences without recreating the whole indicator.
        this._servicesConfig = this._loadServicesConfig();
        this._startButtonBox = new St.BoxLayout({style_class: 'panel-status-menu-box'});
        this.add_child(this._startButtonBox);
        this._applyStartButtonConfig();

        // Track panel visibility
        this._panelVisible = false;
        this._isPanelTransitioning = false;
        this._panel = null;
        this._hoverZone = null;
        this._navigationStack = [];
        this._isAnimating = false;
        this._hoverTimeoutId = null;
        this._isSearchActive = false;
        this._searchEntry = null;
        this._keyPressId = null;

        // GNOME Shell search providers (Settings, Files, Calculator, …).
        // Created lazily on the first search so the extension's startup cost
        // stays low.
        this._searchProviders = null;
        this._searchSeq = 0;
        this._searchCancellable = null;
        this._searchDebounceId = null;
        this._searchDebounceResolve = null;
        this._searchClearId = null;
        this._currentSearchResults = [];

        // Keyboard navigation
        this._focusedIndex = -1;
        this._menuItems = [];
        this._screenNavItems = [];
        this._bottomSectionItems = null;
        this._keyboardGrab = null;
        this._menuBox = null;

        // Load applications data
        this._categories = {};
        this._appSystem = Shell.AppSystem.get_default();

        // Favourites
        this._favourites = [];
        this._loadFavourites();

        // Context menu for right-click
        this._contextMenu = null;
        this._contextMenuCaptureId = null;
        this._contextMenuReopenId = null;

        // System actions for power menu
        this._systemActions = SystemActions.getDefault();

        // Chatbot state
        this._chatbotSettings = new ChatbotSettings();
        this._isChatbotMode = false;
        this._chatbotPanel = null;
        this._chatbotMessages = []; // Preserve messages across panel hide/show
        this._isTransitioningChatbot = false; // Prevent panel hide during transition
        this._servicesConfig = this._loadServicesConfig(); // Load AI enabled state
        this._mainMenuHoverActivate = this._servicesConfig.mainMenuHoverActivate || false;

        // Multi-monitor support - track which monitor the panel is on
        this._currentMonitor = null;

        // Set by Kancil preschool mode (preschool.js): the start button and
        // the Super key then open its home view instead of this panel.
        this._homeOverride = null;

        // Delay initial load to ensure shell is ready (1 second)
        this._loadAppsTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
            this._loadApplicationsData();
            this._loadAppsTimeoutId = null;
            return GLib.SOURCE_REMOVE;
        });

        // Reload apps when installed apps change
        this._installedChangedId = this._appSystem.connect('installed-changed', () => {
            this._loadApplicationsData();
        });

        // Connect hover handler to show panel (only if enabled in config)
        this.connect('enter-event', () => {
            if (!this._mainMenuHoverActivate || this._homeOverride)
                return Clutter.EVENT_PROPAGATE;
            if (this._hoverTimeoutId) {
                GLib.source_remove(this._hoverTimeoutId);
                this._hoverTimeoutId = null;
            }
            if (!this._panelVisible) {
                this._showPanel();
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Click/touch handler for indicator button
        let onIndicatorClick = () => {
            if (this._homeOverride) {
                this._homeOverride();
                return;
            }
            // Cancel any pending hide timeout
            if (this._hoverTimeoutId) {
                GLib.source_remove(this._hoverTimeoutId);
                this._hoverTimeoutId = null;
            }
            if (!this._mainMenuHoverActivate) {
                // When hover is disabled, click toggles the panel
                if (this._panelVisible) {
                    this._hidePanel();
                } else {
                    this._showPanel();
                }
            } else {
                // When hover is active, click only opens (hover handles close)
                if (!this._panelVisible) {
                    this._showPanel();
                }
            }
        };

        // PanelMenu.Button is driven by a Clutter.ClickGesture, which claims
        // the event sequence, so 'button-press-event' is never emitted on this
        // actor. Take over the gesture: the built-in one only toggles the
        // default menu, which is hidden below.
        this._clickGesture.set_enabled(false);
        this._panelClickGesture = new Clutter.ClickGesture();
        this._panelClickGesture.set_recognize_on_press(true);
        this._panelClickGesture.connect('recognize', () => {
            onIndicatorClick();
        });
        this.add_action(this._panelClickGesture);

        // Disable the default menu
        this.menu.actor.hide();
    }

    // -----------------------------------------------------------------
    // Start button icon
    //
    // The panel start button can show the default Kancil logo, a user
    // supplied image (SVG/PNG/JPG), a GNOME icon-set icon, plain text, or
    // an icon combined with text. The configuration lives in
    // services.json under the "startButton" key and is applied live.
    // -----------------------------------------------------------------
    _defaultStartButtonConfig() {
        return normalizeStartButtonConfig(null);
    }

    _applyStartButtonConfig() {
        // Preschool mode always shows the BlankOn logo; the setting applies
        // again when the mode ends.
        if (this._homeOverride)
            return;
        let cfg = normalizeStartButtonConfig(
            (this._servicesConfig && this._servicesConfig.startButton) || {}
        );

        // Rebuild the box contents
        this._startButtonBox.destroy_all_children();
        this._startButtonBox.add_child(this._buildStartButtonContent(cfg));
    }

    _buildStartButtonContent(cfg) {
        let height = clampStartButtonHeight(cfg.imageHeight);
        let kind = startButtonRenderKind(cfg);

        // Default logo or an image mode without a chosen file.
        if (kind === 'logo') {
            return new St.Widget({
                style_class: 'kancil-panel-logo',
                y_align: Clutter.ActorAlign.CENTER,
            });
        }

        // Text only
        if (kind === 'text') {
            return new St.Label({
                text: cfg.text || _('Start'),
                style_class: 'kancil-panel-start-text',
                y_align: Clutter.ActorAlign.CENTER,
            });
        }

        // Icon only or icon + text
        if (kind === 'icon' || kind === 'icon_text') {
            let box = new St.BoxLayout({
                style_class: 'kancil-panel-start-box',
                y_align: Clutter.ActorAlign.CENTER,
            });
            box.add_child(new St.Icon({
                icon_name: cfg.iconName || 'start-here-symbolic',
                icon_size: height,
                style_class: 'kancil-panel-start-icon',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            if (kind === 'icon_text') {
                box.add_child(new St.Label({
                    text: cfg.text || _('Start'),
                    style_class: 'kancil-panel-start-text',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }
            return box;
        }

        // Custom image (SVG/PNG/JPG), scaled to fit the container height
        return this._buildStartButtonImage(Object.assign({}, cfg, { imageHeight: height }));
    }

    _buildStartButtonImage(cfg) {
        let height = cfg.imageHeight;

        // The panel button keeps the panel's logo height while the width
        // follows the image's natural aspect ratio, so a wide image is not
        // squished into a height×height square. This mirrors the default
        // logo, which is drawn as a CSS background-image with
        // `background-size: contain`.
        let width = this._getStartButtonImageWidth(cfg.imagePath, height);

        let image = new St.Widget({
            style_class: 'kancil-panel-start-image',
            y_align: Clutter.ActorAlign.CENTER,
            style: `background-image: url("${escapeCssUrl(this._fileUri(cfg.imagePath))}");` +
                `background-size: contain;` +
                `background-repeat: no-repeat;` +
                `background-position: center;` +
                `height: ${height}px;` +
                `width: ${width}px;`,
        });

        // Wrap in a box for consistent spacing with the other modes.
        let box = new St.BoxLayout({
            style_class: 'kancil-panel-start-box',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(image);
        return box;
    }

    _getStartButtonImageWidth(path, height) {
        // Measure the aspect ratio from the decoded image (SVG/PNG/JPG) and
        // derive the width at the requested height. Clamp to the available
        // panel width so the button can't grow across the whole panel.
        let cap = this._getStartButtonMaxImageWidth();
        try {
            let pixbuf = GdkPixbuf.Pixbuf.new_from_file_at_scale(path, -1, height, true);
            let size = imageWidthForHeight(
                pixbuf.get_width(), pixbuf.get_height(), height, cap);
            return size.width;
        } catch (e) {
            log(`Kancil: Could not measure start button image "${path}": ${e.message}`);
            return Math.min(cap, height);
        }
    }

    _fileUri(path) {
        // Prefer a file:// URI; St's CSS parser reliably resolves URIs and
        // absolute paths alike.
        try {
            return Gio.File.new_for_path(path).get_uri();
        } catch (e) {
            return path;
        }
    }

    _getStartButtonMaxImageWidth() {
        // Leave room for the panel's other items; the panel width is fixed.
        try {
            let monitor = Main.layoutManager.primaryMonitor;
            if (monitor && monitor.width > 0)
                return maxImageWidth(monitor.width);
        } catch (e) {
            // ignore
        }
        return maxImageWidth(null);
    }

    setStartButtonConfig(config) {
        this._servicesConfig = Object.assign({}, this._servicesConfig, {
            startButton: normalizeStartButtonConfig(config),
        });
        this._applyStartButtonConfig();
    }

    _loadApplicationsData() {
        this._categories = {};
        this._appSystem = Shell.AppSystem.get_default();

        // Use Gio.AppInfo.get_all() which reliably returns all desktop apps
        let allAppInfos = Gio.AppInfo.get_all();

        for (let appInfo of allAppInfos) {
            if (!appInfo)
                continue;

            // Skip apps that shouldn't be displayed
            if (typeof appInfo.should_show === 'function' && !appInfo.should_show())
                continue;

            // Get the app ID
            let appId = appInfo.get_id();
            if (!appId)
                continue;

            // Try to get Shell.App for icon support
            let app = this._appSystem.lookup_app(appId);

            // Get categories (only works on DesktopAppInfo)
            let categoriesStr = '';
            if (typeof appInfo.get_categories === 'function') {
                categoriesStr = appInfo.get_categories() || '';
            }

            let category = this._getMainCategory(categoriesStr);

            if (!this._categories[category])
                this._categories[category] = [];

            // Store both app and appInfo for flexibility
            this._categories[category].push({
                app: app,
                appInfo: appInfo,
                name: appInfo.get_name() || appId,
                id: appId,
            });
        }

        // Sort apps in each category
        for (let category in this._categories) {
            this._categories[category].sort((a, b) =>
                a.name.localeCompare(b.name));
        }
    }

    _isLiveSession() {
        try {
            // Check for live-boot marker directory
            let liveDir = Gio.File.new_for_path('/run/live');
            if (liveDir.query_exists(null))
                return true;

            // Check kernel command line for boot=live
            let cmdlineFile = Gio.File.new_for_path('/proc/cmdline');
            if (cmdlineFile.query_exists(null)) {
                let [success, contents] = cmdlineFile.load_contents(null);
                if (success) {
                    let decoder = new TextDecoder('utf-8');
                    let cmdline = decoder.decode(contents);
                    if (cmdline.includes('boot=live'))
                        return true;
                }
            }
        } catch (e) {
            log(`Kancil: Error detecting live session: ${e.message}`);
        }
        return false;
    }

    _loadFavourites() {
        try {
            let file = Gio.File.new_for_path(FAVOURITES_FILE);
            if (file.query_exists(null)) {
                let [success, contents] = file.load_contents(null);
                if (success) {
                    let decoder = new TextDecoder('utf-8');
                    let json = decoder.decode(contents);
                    this._favourites = JSON.parse(json);
                }
            } else {
                // Create file with default favourites
                let terminalOrInstaller = this._isLiveSession()
                    ? 'calamares-install-blankon.desktop'
                    : 'org.gnome.Ptyxis.desktop';
                this._favourites = [
                    'firefox.desktop',
                    'org.gnome.Nautilus.desktop',
                    terminalOrInstaller,
                ];
                this._saveFavourites();
            }
        } catch (e) {
            log(`Kancil: Error loading favourites: ${e.message}`);
            this._favourites = [];
        }
    }

    _saveFavourites() {
        try {
            let file = Gio.File.new_for_path(FAVOURITES_FILE);
            let parent = file.get_parent();
            if (!parent.query_exists(null)) {
                parent.make_directory_with_parents(null);
            }
            let json = JSON.stringify(this._favourites);
            let encoder = new TextEncoder();
            let contents = encoder.encode(json);
            file.replace_contents(contents, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        } catch (e) {
            log(`Kancil: Error saving favourites: ${e.message}`);
        }
    }

    _isFavourite(appId) {
        return this._favourites.includes(appId);
    }

    _addFavourite(appId) {
        if (!this._favourites.includes(appId)) {
            this._favourites.push(appId);
            this._saveFavourites();
        }
    }

    _removeFavourite(appId) {
        let index = this._favourites.indexOf(appId);
        if (index !== -1) {
            this._favourites.splice(index, 1);
            this._saveFavourites();
        }
    }

    _showContextMenu(appData, sourceActor) {
        // Tear down any existing menu first (removes chrome, disconnects the
        // capture handler and cancels pending timeouts).
        this._closeContextMenu();

        // Cancel any pending hide timeout
        if (this._hoverTimeoutId) {
            GLib.source_remove(this._hoverTimeoutId);
            this._hoverTimeoutId = null;
        }

        let isFav = this._isFavourite(appData.id);

        // Create context menu container
        this._contextMenu = new St.BoxLayout({
            style_class: 'kancil-context-menu',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            track_hover: true,
        });

        // Add hover handler to keep the panel open while interacting with the
        // context menu. The menu deliberately does NOT close when the pointer
        // leaves it: it is dismissed by clicking elsewhere (see the stage
        // capture handler below), by hiding the panel, or by running an action.
        this._contextMenu.connect('enter-event', () => {
            if (this._hoverTimeoutId) {
                GLib.source_remove(this._hoverTimeoutId);
                this._hoverTimeoutId = null;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Create menu item
        let menuItemText = isFav ? _('Unpin') : _('Pin to Menu');
        let menuItemIcon = isFav ? 'view-pin-symbolic' : 'view-pin-symbolic';

        let menuItem = new St.BoxLayout({
            style_class: 'kancil-context-menu-item',
            reactive: true,
            track_hover: true,
        });
        // Marks this actor as the menu's actionable row so the outside-press
        // handler can tell an action click apart from one on the background.
        menuItem._isContextMenuItem = true;

        let icon = new St.Icon({
            icon_name: menuItemIcon,
            icon_size: 16,
            style_class: 'kancil-context-menu-icon',
        });
        menuItem.add_child(icon);

        let label = new St.Label({
            text: menuItemText,
            y_align: Clutter.ActorAlign.CENTER,
        });
        menuItem.add_child(label);

        connectClickHandler(menuItem, () => {
            if (isFav) {
                this._removeFavourite(appData.id);
            } else {
                this._addFavourite(appData.id);
            }
            this._closeContextMenu();
            // Always reset to main menu after pin/unpin
            this._navigationStack = [];
            this._isSearchActive = false;
            if (this._searchEntry) {
                this._searchEntry.set_text('');
            }
            this._showMainMenu(false);
        });

        this._contextMenu.add_child(menuItem);

        // Add to chrome first so the menu is allocated its natural size,
        // which we need in order to fit it inside the monitor.
        Main.layoutManager.addTopChrome(this._contextMenu);

        // Position the context menu near the source actor, keeping it fully
        // on screen. For items on the left edge of the grid, anchoring the
        // menu to the item's left edge would push it off the screen, so we
        // clamp it to the monitor's work area instead.
        let [x, y] = sourceActor.get_transformed_position();
        let [width, height] = sourceActor.get_size();

        let monitor = Main.layoutManager.findMonitorForActor(sourceActor)
            || this._currentMonitor
            || Main.layoutManager.primaryMonitor;

        // Prefer the actual allocated size, but fall back to the preferred
        // size in case layout has not run yet when the menu was just added.
        let menuWidth = this._contextMenu.width || this._contextMenu.get_preferred_width(-1)[1];
        let menuHeight = this._contextMenu.height || this._contextMenu.get_preferred_height(-1)[1];

        // Prefer aligning the menu's right edge with the item's right edge
        // (the original behaviour), then clamp into the monitor.
        let menuX = x + width - menuWidth;
        let menuY = y + height / 2;

        if (monitor) {
            let minX = monitor.x + MARGIN_LEFT;
            let maxX = monitor.x + monitor.width - menuWidth - MARGIN_LEFT;
            let minY = monitor.y + MARGIN_TOP;
            let maxY = monitor.y + monitor.height - menuHeight - MARGIN_TOP;

            menuX = Math.max(minX, Math.min(menuX, maxX));
            menuY = Math.max(minY, Math.min(menuY, maxY));
        }

        this._contextMenu.set_position(menuX, menuY);

        // Handle presses while the menu is showing. The menu is drawn as top
        // chrome and can overlap the grid items, so a right-click on an item
        // in a covered column would otherwise be swallowed by the menu. We
        // also let a right-click re-target the menu at whatever app sits
        // under the cursor, closing and re-opening with a short blink so the
        // menu visibly follows the new selection.
        this._contextMenuCaptureId = global.stage.connect('captured-event', (actor, event) => {
            let isPress = event.type() === Clutter.EventType.BUTTON_PRESS ||
                event.type() === Clutter.EventType.TOUCH_BEGIN;
            if (!isPress)
                return Clutter.EVENT_PROPAGATE;

            let [eventX, eventY] = event.get_coords();

            // A left press on the menu's own action row runs the action.
            let reactivePicked = global.stage.get_actor_at_pos(
                Clutter.PickMode.REACTIVE, eventX, eventY);
            let onMenuItem = this._isContextMenuItemActor(reactivePicked);
            let isRightClick = event.type() === Clutter.EventType.BUTTON_PRESS &&
                event.get_button() === 3;

            if (onMenuItem && !isRightClick)
                return Clutter.EVENT_PROPAGATE;

            let allPicked = global.stage.get_actor_at_pos(
                Clutter.PickMode.ALL, eventX, eventY);
            let dominated = this._contextMenu.contains(allPicked);

            // A right-click re-targets the menu at the app under the cursor,
            // closing and re-opening with a short blink so the menu visibly
            // follows the new selection.
            if (isRightClick) {
                let underneath = this._pickUnderMenu(eventX, eventY);
                let appData = this._findAppDataForActor(underneath);
                if (appData) {
                    this._closeContextMenu();
                    this._contextMenuReopenId = GLib.timeout_add(
                        GLib.PRIORITY_DEFAULT, CONTEXT_MENU_BLINK_MS, () => {
                            this._contextMenuReopenId = null;
                            this._showContextMenu(appData, underneath);
                            return GLib.SOURCE_REMOVE;
                        });
                    return Clutter.EVENT_STOP;
                }
            }

            if (dominated) {
                // Press on the menu over something that is not one of our
                // items: just close it and swallow the press.
                this._closeContextMenu();
                return Clutter.EVENT_STOP;
            }

            // Press elsewhere: close and let the press reach the item.
            this._closeContextMenu();
            return Clutter.EVENT_PROPAGATE;
        });
    }

    // Pick the actor under the given stage coordinates while temporarily
    // hiding the context menu, so we can see what it covers.
    _pickUnderMenu(x, y) {
        let menu = this._contextMenu;
        let wasReactive = false;
        if (menu) {
            wasReactive = menu.reactive;
            menu.reactive = false;
            menu.visible = false;
        }
        let actor = global.stage.get_actor_at_pos(Clutter.PickMode.ALL, x, y);
        if (menu) {
            menu.visible = true;
            menu.reactive = wasReactive;
        }
        return actor;
    }

    // Walk up the actor tree looking for an app item created by the grid /
    // app list (they store their data on the actor). Returns null if the
    // picked actor is not one of our app items.
    _findAppDataForActor(actor) {
        while (actor) {
            if (actor._appData)
                return actor._appData;
            actor = actor.get_parent();
        }
        return null;
    }

    // True when the actor is the context menu's actionable row (or one of its
    // children, e.g. the icon or label).
    _isContextMenuItemActor(actor) {
        while (actor && actor !== this._contextMenu) {
            if (actor._isContextMenuItem)
                return true;
            actor = actor.get_parent();
        }
        return false;
    }

    _closeContextMenu() {
        if (this._contextMenuReopenId) {
            GLib.source_remove(this._contextMenuReopenId);
            this._contextMenuReopenId = null;
        }
        if (this._contextMenuCaptureId) {
            global.stage.disconnect(this._contextMenuCaptureId);
            this._contextMenuCaptureId = null;
        }
        if (this._contextMenu) {
            Main.layoutManager.removeChrome(this._contextMenu);
            this._contextMenu.destroy();
            this._contextMenu = null;
        }
    }

    _getFavouriteApps() {
        let favouriteApps = [];
        for (let appId of this._favourites) {
            let appInfo = GioUnix.DesktopAppInfo.new(appId);
            if (appInfo) {
                let app = this._appSystem.lookup_app(appId);
                favouriteApps.push({
                    app: app,
                    appInfo: appInfo,
                    name: appInfo.get_name() || appId,
                    id: appId,
                });
            }
        }
        return favouriteApps;
    }

    _getMainCategory(categoriesStr) {
        let categories = categoriesStr.split(';');

        const mainCategories = [
            'AudioVideo', 'Audio', 'Video', 'Development', 'Education',
            'Game', 'Graphics', 'Network', 'Office', 'Science', 'Settings',
            'System', 'Utility'
        ];

        for (let cat of categories) {
            if (mainCategories.includes(cat))
                return cat;
        }

        return 'Other';
    }

    _togglePanel() {
        if (this._homeOverride) {
            this._homeOverride();
            return;
        }
        if (this._panelVisible) {
            this._hidePanel();
        } else {
            this._showPanel();
        }
    }

    // Take the keyboard for the panel. Chrome actors do not hold it on their
    // own, so without this the focused window keeps the keyboard and no key
    // ever reaches our handlers -- which is why navigation used to work only
    // when the panel was opened with the Super key.
    //
    // The grab is on the stage itself, not on _panel: grabbing an actor
    // confines input to its subtree, and the hover zone, the menu button hover
    // area, the indicator and the context menu are all separate chrome actors
    // that would stop receiving clicks. ActionMode NORMAL keeps keybinding
    // filtering identical to no grab at all; POPUP would make mutter filter the
    // overlay key and Super would stop closing the panel.
    _takeKeyboard() {
        if (this._keyboardGrab)
            return;

        if (global.display.is_grabbed())
            return;

        try {
            this._keyboardGrab = Main.pushModal(global.stage, {
                actionMode: Shell.ActionMode.NORMAL,
            });
        } catch (e) {
            // A failed grab must never stop the panel from opening; the user
            // just falls back to mouse interaction.
            log(`Kancil: could not take keyboard grab: ${e.message}`);
            this._keyboardGrab = null;
        }
    }

    _releaseKeyboard() {
        if (!this._keyboardGrab)
            return;

        try {
            Main.popModal(this._keyboardGrab);
        } catch (e) {
            log(`Kancil: could not release keyboard grab: ${e.message}`);
        }
        this._keyboardGrab = null;
    }

    _showPanel() {
        // Prevent overlapping show/hide transitions
        if (this._isPanelTransitioning) return;
        this._isPanelTransitioning = true;

        // Clean up any existing hover zone first to prevent orphaned zones
        if (this._hoverZone) {
            try {
                Main.layoutManager.removeChrome(this._hoverZone);
            } catch (e) {
                // Ignore if already removed
            }
            this._hoverZone.destroy();
            this._hoverZone = null;
        }

        if (this._panel) {
            try {
                Main.layoutManager.removeChrome(this._panel);
            } catch (e) {
                // Ignore if already removed
            }
            this._panel.destroy();
            this._panel = null;
        }

        // Clean up existing menu button hover area
        this._removeMenuButtonHoverArea();

        // Always open on the primary monitor (as configured in GNOME Settings),
        // regardless of which monitor the pointer is on.
        this._currentMonitor = Main.layoutManager.primaryMonitor;
        let monitor = this._currentMonitor;
        if (!monitor) {
            this._isPanelTransitioning = false;
            return;
        }
        let panelHeight = Main.panel.height;
        let isBottomBar = this._servicesConfig.panelPosition === 'bottom';
        let bottomMargin = isBottomBar ? MARGIN_BOTTOM_BAR : MARGIN_BOTTOM;
        let availableHeight = monitor.height - panelHeight - MARGIN_TOP - bottomMargin;

        let effectiveWidth = this._getEffectivePanelWidth();

        // Create invisible hover zone that includes margins
        // Position relative to the current monitor's coordinates
        let hoverZoneY = isBottomBar ? monitor.y : monitor.y + panelHeight;
        this._hoverZone = new St.Widget({
            reactive: true,
            track_hover: true,
            x: monitor.x,
            y: hoverZoneY,
            width: effectiveWidth + MARGIN_LEFT * 2,
            height: availableHeight + MARGIN_TOP + bottomMargin,
        });

        // Create the main panel container - position depends on bar location
        // Position relative to the current monitor's coordinates
        let panelY = isBottomBar ? monitor.y + MARGIN_TOP : monitor.y + panelHeight + MARGIN_TOP;
        this._panel = new St.BoxLayout({
            style_class: 'kancil-panel',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            track_hover: true,
            x: monitor.x + MARGIN_LEFT,
            y: panelY,
            width: effectiveWidth,
            height: availableHeight,
        });

        // Create header (will be populated by _showMainMenu -> _updateHeader)
        this._header = new St.BoxLayout({
            style_class: 'kancil-panel-header',
            height: HEADER_HEIGHT,
            x_expand: true,
        });

        this._panel.add_child(this._header);

        // Create persistent bottom section first to measure its height
        this._bottomSection = this._createBottomSection();

        // Base height for bottom section when collapsed (User ~72 + Lock 52 + LogOut 52 + Power 52 + separator ~17 + padding)
        this._bottomSectionBaseHeight = 260;
        // Additional height when power menu is expanded
        this._powerOptionsHeight = 150;

        // Create sliding container for navigation with clipping
        this._slidingContainer = new St.Widget({
            style_class: 'kancil-sliding-container',
            x_expand: true,
            clip_to_allocation: true,
        });
        this._slidingContainer.set_size(effectiveWidth, availableHeight - HEADER_HEIGHT - this._bottomSectionBaseHeight);

        this._panel.add_child(this._slidingContainer);
        this._panel.add_child(this._bottomSection);

        // Apply transparency to backgrounds only; labels and icons stay opaque.
        this._applyPanelBackgroundOpacity();

        // Check if we should restore chatbot mode
        if (this._isChatbotMode) {
            // Restore chatbot mode
            this._restoreChatbotMode();
        } else {
            // Show main menu
            this._navigationStack = [];
            this._showMainMenu(false);
        }

        // Start with opacity 0 and off-screen to the left for slide-in animation
        this._panel.opacity = 0;
        this._panel.x = monitor.x + MARGIN_LEFT - effectiveWidth;

        // The slide starts left of the monitor's edge; clip whatever lies
        // past that edge so it never bleeds onto a monitor placed to the left.
        this._panel.connect('notify::x', () => this._clipPanelToMonitor());
        this._panel.connect('notify::width', () => this._clipPanelToMonitor());
        this._panel.connect('notify::height', () => this._clipPanelToMonitor());
        this._clipPanelToMonitor();

        this._takeKeyboard();

        Main.layoutManager.addTopChrome(this._hoverZone);
        Main.layoutManager.addTopChrome(this._panel);
        this._stackBelowKeyboard(this._hoverZone);
        this._stackBelowKeyboard(this._panel);
        this._panelVisible = true;

        // Fade in + slide to right animation
        let targetWidth = this._isChatbotMode ? CHATBOT_PANEL_WIDTH : effectiveWidth;
        this._panel.ease({
            opacity: 255,
            x: monitor.x + MARGIN_LEFT,
            duration: 200,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                this._isPanelTransitioning = false;
                if (this._panelVisible)
                    this._takeKeyboard();
                // Grab keyboard focus
                if (this._isChatbotMode && this._chatbotPanel) {
                    this._chatbotPanel.focusInput();
                } else if (this._searchEntry) {
                    this._searchEntry.grab_key_focus();
                }
            }
        });

        // Add key capture for navigation and search. The heavy lifting lives in
        // _handleKeyPress() so the search entry can share it: this is a
        // bubble-phase handler, so it never sees keys the focused ClutterText
        // already consumed (Left/Right, notably).
        this._keyPressId = global.stage.connect('key-press-event', (actor, event) => {
            if (!this._panelVisible)
                return Clutter.EVENT_PROPAGATE;

            let keyval = event.get_key_symbol();
            let keychar = String.fromCharCode(Clutter.keysym_to_unicode(keyval));
            return this._handleKeyPress(keyval, keychar, false, event.get_time());
        });

        // Add hover handler on the panel to keep it open
        this._panelEnterId = this._panel.connect('enter-event', () => {
            if (this._hoverTimeoutId) {
                GLib.source_remove(this._hoverTimeoutId);
                this._hoverTimeoutId = null;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._panelLeaveId = this._panel.connect('leave-event', () => {
            if (this._mainMenuHoverActivate) {
                this._scheduleHidePanel();
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Add hover handler on the hover zone (includes margins)
        this._hoverZoneEnterId = this._hoverZone.connect('enter-event', () => {
            if (this._hoverTimeoutId) {
                GLib.source_remove(this._hoverTimeoutId);
                this._hoverTimeoutId = null;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._hoverZoneLeaveId = this._hoverZone.connect('leave-event', () => {
            if (this._mainMenuHoverActivate) {
                this._scheduleHidePanel();
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Also handle leaving the indicator button
        this._indicatorLeaveId = this.connect('leave-event', () => {
            if (this._mainMenuHoverActivate) {
                this._scheduleHidePanel();
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Add click/touch-outside handler for stage (desktop background)
        this._captureEventId = global.stage.connect('captured-event', (actor, event) => {
            if (event.type() === Clutter.EventType.BUTTON_PRESS || event.type() === Clutter.EventType.TOUCH_BEGIN) {
                let [x, y] = event.get_coords();

                // Check if click is on the indicator button or menu button hover area (don't hide)
                let clickedActor = global.stage.get_actor_at_pos(Clutter.PickMode.ALL, x, y);

                // Typing on the on-screen keyboard is part of using the panel
                if (this._isOnScreenKeyboardActor(clickedActor)) {
                    return Clutter.EVENT_PROPAGATE;
                }

                let dominated = this.contains(clickedActor);
                if (dominated) {
                    return Clutter.EVENT_PROPAGATE;
                }
                if (this._menuButtonHoverArea && (this._menuButtonHoverArea === clickedActor || this._menuButtonHoverArea.contains(clickedActor))) {
                    return Clutter.EVENT_PROPAGATE;
                }

                // Check if click is outside the panel (with margins)
                // Use actual panel width to handle chatbot mode (400px) vs normal mode (325px)
                // Account for monitor offset for multi-monitor setups
                let monitor = this._currentMonitor;
                let currentPanelWidth = this._panel ? this._panel.width : PANEL_WIDTH;
                let panelLeft = monitor.x + MARGIN_LEFT;
                let panelRight = panelLeft + currentPanelWidth;
                let isBottomBar = this._servicesConfig.panelPosition === 'bottom';
                let panelTop = isBottomBar ? monitor.y + MARGIN_TOP : monitor.y + Main.panel.height + MARGIN_TOP;
                let panelBottom = panelTop + this._panel.height;

                if (x < panelLeft || x > panelRight || y < panelTop || y > panelBottom) {
                    this._hidePanel();
                    return Clutter.EVENT_STOP;
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Add focus change handler to close when clicking on windows
        this._focusWindowId = global.display.connect('notify::focus-window', () => {
            // Only hide if a window gets focus (user clicked on a window)
            // Don't hide just because our panel got focus
            if (this._panelVisible && global.display.focus_window) {
                // Small delay to allow our panel to process focus first
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
                    if (this._panelVisible && global.display.focus_window) {
                        this._hidePanel();
                    }
                    return GLib.SOURCE_REMOVE;
                });
            }
        });

        // Create the menu button hover area
        this._setupMenuButtonHoverArea();
    }

    // Clip the panel at the left edge of its monitor (in panel-local
    // coordinates). Extra room is left on the other sides so the box-shadow
    // is kept everywhere except across the monitor edge.
    _clipPanelToMonitor() {
        let panel = this._panel;
        let monitor = this._currentMonitor;
        if (!panel || !monitor)
            return;

        const SHADOW_PAD = 64;
        let left = Math.max(monitor.x - panel.x, -SHADOW_PAD);
        panel.set_clip(
            left,
            -SHADOW_PAD,
            panel.width + SHADOW_PAD - left,
            panel.height + SHADOW_PAD * 2);
    }

    _setupMenuButtonHoverArea() {
        let monitor = this._currentMonitor || Main.layoutManager.primaryMonitor;
        if (!monitor) return;

        let isBottomBar = this._servicesConfig.panelPosition === 'bottom';
        let triggerX = monitor.x;
        let triggerY = isBottomBar
            ? monitor.y + monitor.height - 25
            : monitor.y;

        this._menuButtonHoverArea = new St.Widget({
            reactive: true,
            track_hover: true,
            x: triggerX,
            y: triggerY,
            width: 95,
            height: 25,
            style: 'background-color: transparent;',
        });

        connectClickHandler(this._menuButtonHoverArea, () => {
            if (this._panelVisible) {
                this._hidePanel();
            } else {
                this._showPanel();
            }
        });

        // Hover behavior same as indicator button
        this._menuButtonHoverArea.connect('enter-event', () => {
            if (!this._mainMenuHoverActivate) return Clutter.EVENT_PROPAGATE;
            if (this._hoverTimeoutId) {
                GLib.source_remove(this._hoverTimeoutId);
                this._hoverTimeoutId = null;
            }
            if (!this._panelVisible) {
                this._showPanel();
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._menuButtonHoverArea.connect('leave-event', () => {
            if (this._mainMenuHoverActivate) {
                this._scheduleHidePanel();
            }
            return Clutter.EVENT_PROPAGATE;
        });

        global.stage.add_child(this._menuButtonHoverArea);
    }

    _removeMenuButtonHoverArea() {
        if (this._menuButtonHoverArea) {
            if (this._menuButtonHoverArea.get_parent()) {
                this._menuButtonHoverArea.get_parent().remove_child(this._menuButtonHoverArea);
            }
            this._menuButtonHoverArea.destroy();
            this._menuButtonHoverArea = null;
        }
    }

    // addTopChrome() appends to uiGroup, and the on-screen keyboard's
    // keyboardBox was added the same way at shell startup, so a freshly added
    // panel would cover the keyboard. Keep the panel just beneath it.
    _stackBelowKeyboard(actor) {
        let keyboardBox = Main.layoutManager.keyboardBox;
        if (!actor || !keyboardBox || actor.get_parent() !== keyboardBox.get_parent())
            return;

        actor.get_parent().set_child_below_sibling(actor, keyboardBox);
    }

    // Keys live in keyboardBox; the long-press extended-key popups are separate
    // chrome and are recognised the same way gnome-shell's keyboard does.
    _isOnScreenKeyboardActor(actor) {
        let keyboardBox = Main.layoutManager.keyboardBox;
        if (keyboardBox && keyboardBox.contains(actor))
            return true;

        for (let a = actor; a; a = a.get_parent()) {
            if (a._extendedKeys || a.extendedKey)
                return true;
        }
        return false;
    }

    _scheduleHidePanel() {
        // Don't schedule hide if context menu is open or transitioning chatbot
        if (this._contextMenu || this._isTransitioningChatbot) {
            return;
        }

        // Moving onto the on-screen keyboard leaves the hover zone, but the
        // user is still typing into the panel.
        if (Main.keyboard?.visible) {
            return;
        }

        if (this._hoverTimeoutId) {
            GLib.source_remove(this._hoverTimeoutId);
        }
        this._hoverTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
            this._hoverTimeoutId = null;
            // Double-check context menu isn't open and not transitioning when timeout fires
            if (!this._contextMenu && !this._isTransitioningChatbot) {
                this._hidePanel();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _hidePanel() {
        // Release the keyboard before any early return can strand it, and
        // synchronously rather than in the fade-out callback, so an app
        // launched from the menu can take focus immediately. The focus-window
        // auto-hide is disconnected first so popping the grab cannot re-enter
        // here.
        if (this._focusWindowId) {
            global.display.disconnect(this._focusWindowId);
            this._focusWindowId = null;
        }
        this._releaseKeyboard();

        // Prevent overlapping show/hide transitions
        if (this._isPanelTransitioning) return;
        this._isPanelTransitioning = true;

        // Close context menu first
        this._closeContextMenu();

        // Preserve chatbot messages before destroying panel (keep _isChatbotMode flag)
        if (this._chatbotPanel) {
            this._chatbotMessages = this._chatbotPanel.getMessages();
            this._chatbotPanel.destroy();
            this._chatbotPanel = null;
        }

        if (this._hoverTimeoutId) {
            GLib.source_remove(this._hoverTimeoutId);
            this._hoverTimeoutId = null;
        }

        if (this._captureEventId) {
            global.stage.disconnect(this._captureEventId);
            this._captureEventId = null;
        }

        if (this._keyPressId) {
            global.stage.disconnect(this._keyPressId);
            this._keyPressId = null;
        }

        if (this._indicatorLeaveId) {
            this.disconnect(this._indicatorLeaveId);
            this._indicatorLeaveId = null;
        }

        if (this._panel && this._panelEnterId) {
            this._panel.disconnect(this._panelEnterId);
            this._panelEnterId = null;
        }

        if (this._panel && this._panelLeaveId) {
            this._panel.disconnect(this._panelLeaveId);
            this._panelLeaveId = null;
        }

        if (this._hoverZone && this._hoverZoneEnterId) {
            this._hoverZone.disconnect(this._hoverZoneEnterId);
            this._hoverZoneEnterId = null;
        }

        if (this._hoverZone && this._hoverZoneLeaveId) {
            this._hoverZone.disconnect(this._hoverZoneLeaveId);
            this._hoverZoneLeaveId = null;
        }

        this._panelVisible = false;
        this._navigationStack = [];
        this._isSearchActive = false;
        this._isAnimating = false;
        this._searchEntry = null;

        // Abandon any in-flight provider search: the entry it belonged to is
        // about to be destroyed.
        this._cancelSearch();

        this._focusedIndex = -1;
        this._menuItems = [];
        this._screenNavItems = [];
        this._currentScrollView = null;
        this._menuBox = null;
        this._bottomSection = null;
        // Rebuilt with the panel; holding stale actors would resurrect
        // destroyed rows in _getBottomNavItems().
        this._bottomSectionItems = null;

        // Remove menu button hover area
        this._removeMenuButtonHoverArea();

        // Get the monitor offset for animation (use stored monitor or fall back to current)
        let monitorX = this._currentMonitor ? this._currentMonitor.x : 0;

        // Immediately disable reactivity to prevent blocking clicks during animation
        if (this._hoverZone) {
            this._hoverZone.reactive = false;
        }
        if (this._panel) {
            this._panel.reactive = false;
        }

        // Clean up hover zone immediately if panel doesn't exist
        if (this._hoverZone && !this._panel) {
            Main.layoutManager.removeChrome(this._hoverZone);
            this._hoverZone.destroy();
            this._hoverZone = null;
        }

        if (!this._panel) {
            this._isPanelTransitioning = false;
            return;
        }

        if (this._panel) {
            // Fade out + slide to left animation
            this._panel.ease({
                opacity: 0,
                x: monitorX + MARGIN_LEFT - this._getEffectivePanelWidth(),
                duration: 150,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    if (this._hoverZone) {
                        try {
                            Main.layoutManager.removeChrome(this._hoverZone);
                        } catch (e) {
                            // Ignore if already removed
                        }
                        this._hoverZone.destroy();
                        this._hoverZone = null;
                    }
                    if (this._panel) {
                        try {
                            Main.layoutManager.removeChrome(this._panel);
                        } catch (e) {
                            // Ignore if already removed
                        }
                        this._panel.destroy();
                        this._panel = null;
                    }
                    // Clear the stored monitor reference
                    this._currentMonitor = null;
                    this._isPanelTransitioning = false;
                }
            });
        }
    }

    _createScrollView(height = null) {
        let scrollView = new St.ScrollView({
            style_class: 'kancil-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            x_expand: true,
            y_expand: true,
        });
        // Use sliding container height which already accounts for bottom section
        let containerHeight = this._slidingContainer ? this._slidingContainer.height : 400;
        scrollView.set_size(this._getEffectivePanelWidth(), height || containerHeight);
        enableTouchScroll(scrollView);
        return scrollView;
    }

    // Shared key handling for the panel. Called both from the stage
    // bubble-phase handler and from the search entry's own key handler, which
    // has to intercept Left/Right before ClutterText turns them into cursor
    // movement. `fromEntry` marks the latter.
    _handleKeyPress(keyval, keychar, fromEntry, eventTime) {
        // St.Entry relays key events to its ClutterText, which also receives
        // them directly, so a single keypress can arrive here twice carrying
        // the same event time. Acting on both would move the focus two steps.
        if (eventTime !== undefined &&
            eventTime === this._lastKeyEventTime &&
            keyval === this._lastKeyEventSym) {
            return this._lastKeyEventResult;
        }
        this._lastKeyEventTime = eventTime;
        this._lastKeyEventSym = keyval;
        this._lastKeyEventResult = Clutter.EVENT_PROPAGATE;

        let result = this._handleKeyPressUnfiltered(keyval, keychar, fromEntry);
        this._lastKeyEventResult = result;
        return result;
    }

    _handleKeyPressUnfiltered(keyval, keychar, fromEntry) {
        if (keyval === Clutter.KEY_Down) {
            this._navigateVertical(1);
            return Clutter.EVENT_STOP;
        } else if (keyval === Clutter.KEY_Up) {
            this._navigateVertical(-1);
            return Clutter.EVENT_STOP;
        } else if (keyval === Clutter.KEY_Escape) {
            if (this._focusedIndex >= 0) {
                // Drop the highlight first, so Escape never feels like a no-op.
                this._setFocusedIndex(-1);
                if (this._searchEntry)
                    this._searchEntry.grab_key_focus();
            } else if (this._searchEntry && this._searchEntry.get_text() !== '') {
                this._searchEntry.set_text('');
            } else if (this._navigationStack.length > 0) {
                if (!this._isAnimating) this._goBack();
            } else {
                this._hidePanel();
            }
            return Clutter.EVENT_STOP;
        } else if (keyval === Clutter.KEY_Return || keyval === Clutter.KEY_KP_Enter) {
            // If search entry has focus and has text, launch first result
            if (this._searchEntryHasFocus() && this._searchEntry.get_text().trim() !== '') {
                this._launchFirstSearchResult();
                return Clutter.EVENT_STOP;
            }
            // Otherwise activate focused menu item
            if (this._focusedIndex >= 0 && this._focusedIndex < this._menuItems.length) {
                this._activateMenuItem(this._focusedIndex);
                return Clutter.EVENT_STOP;
            }
        } else if (keyval === Clutter.KEY_Right) {
            return this._navigateHorizontal(1);
        } else if (keyval === Clutter.KEY_Left) {
            return this._navigateHorizontal(-1);
        } else if (keyval === Clutter.KEY_BackSpace) {
            // Go back if in nested menu (but not if typing in search)
            if (this._navigationStack.length > 0) {
                if (this._searchEntryHasFocus()) {
                    return Clutter.EVENT_PROPAGATE;
                }
                if (!this._isAnimating) this._goBack();
                return Clutter.EVENT_STOP;
            }
        }

        // Typing a letter or digit anywhere jumps straight into search. The
        // entry handles its own typing, so skip this when called from there.
        if (!fromEntry && /^[a-zA-Z0-9]$/.test(keychar)) {
            // If we're in a nested menu (no search entry), go back to main first
            if (!this._searchEntry || this._navigationStack.length > 0) {
                this._navigationStack = [];
                this._isSearchActive = false;
                this._showMainMenu(false);
            }

            // Now we should have a search entry
            if (this._searchEntry) {
                // Check if search entry already has focus
                if (!this._searchEntryHasFocus()) {
                    this._searchEntry.grab_key_focus();
                    // Insert the character into the search entry
                    this._searchEntry.set_text(keychar);
                    // Move cursor to end
                    this._searchEntry.clutter_text.set_cursor_position(-1);
                }
            }
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    // St.Entry hands its key focus to the inner ClutterText, so
    // St.Entry.has_key_focus() is false while the user is typing. Check both.
    _searchEntryHasFocus() {
        if (!this._searchEntry)
            return false;
        let focus = global.stage.get_key_focus();
        return focus === this._searchEntry || focus === this._searchEntry.clutter_text;
    }

    _navigateMenu(direction) {
        if (this._menuItems.length === 0)
            return;

        // Remove focus from search entry if navigating
        if (this._searchEntryHasFocus()) {
            global.stage.set_key_focus(null);
        }

        let newIndex = this._focusedIndex + direction;

        // Wrap around
        if (newIndex < 0)
            newIndex = this._menuItems.length - 1;
        else if (newIndex >= this._menuItems.length)
            newIndex = 0;

        this._setFocusedIndex(newIndex);
    }

    // Vertical movement. Inside an app grid this steps a whole row; anywhere
    // else it is the plain linear walk.
    _navigateVertical(direction) {
        let item = this._focusedIndex >= 0 && this._focusedIndex < this._menuItems.length
            ? this._menuItems[this._focusedIndex]
            : null;
        let container = item ? item._gridContainer : null;

        if (!container || !container._columns) {
            this._navigateMenu(direction);
            return;
        }

        let columns = container._columns;
        let total = container._gridCount;
        let gridIndex = item._gridIndex;
        // navItems are pushed in the same order the tiles are added, so the
        // grid's first tile sits at this offset in _menuItems.
        let base = this._focusedIndex - gridIndex;
        let target = gridIndex + direction * columns;

        if (target >= 0 && target < total) {
            this._focusIndex(base + target);
            return;
        }

        if (direction > 0) {
            let lastRow = Math.floor((total - 1) / columns);
            if (Math.floor(gridIndex / columns) < lastRow) {
                // Short last row: land on its final tile rather than overshoot.
                this._focusIndex(base + total - 1);
                return;
            }
            // Out of the grid downwards, wrapping around the whole menu.
            this._focusIndex(base + total >= this._menuItems.length ? 0 : base + total);
            return;
        }

        // Out of the grid upwards, wrapping around the whole menu.
        this._focusIndex(base - 1 < 0 ? this._menuItems.length - 1 : base - 1);
    }

    // Horizontal movement. On a grid tile this walks the flat item list, which
    // is row-major and therefore reads as left/right. On anything else it keeps
    // the old meaning: Right descends into a submenu, Left goes back.
    _navigateHorizontal(direction) {
        let item = this._focusedIndex >= 0 && this._focusedIndex < this._menuItems.length
            ? this._menuItems[this._focusedIndex]
            : null;

        if (item && item._gridContainer) {
            this._navigateMenu(direction);
            return Clutter.EVENT_STOP;
        }

        if (!item) {
            if (this._menuItems.length === 0)
                return Clutter.EVENT_PROPAGATE;

            // Fresh screen with nothing highlighted. Right steps in at the
            // start; Left goes back when there is somewhere to go back to,
            // otherwise it wraps in at the end.
            if (direction < 0 && this._navigationStack.length > 0) {
                if (!this._isAnimating) this._goBack();
                return Clutter.EVENT_STOP;
            }
            this._navigateMenu(direction);
            return Clutter.EVENT_STOP;
        }

        if (direction > 0) {
            if (item._hasChildren) {
                this._activateMenuItem(this._focusedIndex);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        }

        if (this._navigationStack.length > 0) {
            if (!this._isAnimating) this._goBack();
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    // Focus an index directly, dropping search-entry focus the way
    // _navigateMenu() does.
    _focusIndex(index) {
        if (index < 0 || index >= this._menuItems.length)
            return;

        if (this._searchEntryHasFocus()) {
            global.stage.set_key_focus(null);
        }

        this._setFocusedIndex(index);
    }

    _setFocusedIndex(index) {
        // Remove highlight from previous item
        if (this._focusedIndex >= 0 && this._focusedIndex < this._menuItems.length) {
            this._menuItems[this._focusedIndex].remove_style_class_name('kancil-menu-item-focused');
        }

        this._focusedIndex = index;

        // Add highlight to new item
        if (this._focusedIndex >= 0 && this._focusedIndex < this._menuItems.length) {
            let item = this._menuItems[this._focusedIndex];
            item.add_style_class_name('kancil-menu-item-focused');

            // Scroll item into view if needed
            if (this._currentScrollView) {
                let adjustment = this._currentScrollView.get_vadjustment();
                let [itemX, itemY] = item.get_transformed_position();
                let [scrollX, scrollY] = this._currentScrollView.get_transformed_position();
                let relativeY = itemY - scrollY;
                let scrollHeight = this._currentScrollView.height;
                let itemHeight = item.height;

                if (relativeY < 0) {
                    adjustment.value += relativeY;
                } else if (relativeY + itemHeight > scrollHeight) {
                    adjustment.value += (relativeY + itemHeight - scrollHeight);
                }
            }
        }
    }

    _activateMenuItem(index) {
        if (index < 0 || index >= this._menuItems.length)
            return;

        let item = this._menuItems[index];
        if (item._activateCallback) {
            item._activateCallback();
        }
    }

    _registerMenuItems(items, scrollView) {
        this._screenNavItems = items;
        this._currentScrollView = scrollView;
        this._focusedIndex = -1;
        this._menuItems = items.concat(this._getBottomNavItems());
    }

    // The bottom section (Lock / Log Out / Power) lives outside the sliding
    // container and outlives screen changes, so it is appended to whatever the
    // current screen registered.
    _getBottomNavItems() {
        let items = this._bottomSectionItems;
        if (!items)
            return [];

        let navItems = [items.lock, items.logout, items.power];
        if (items.powerOptionsBox && items.powerOptionsBox._expanded)
            navItems.push(items.suspend, items.restart, items.powerOff);

        return navItems.filter(item => item);
    }

    // Re-append the bottom items after the power submenu expands or collapses,
    // keeping the highlight on whichever actor currently holds it.
    _refreshBottomNavItems() {
        let focused = this._focusedIndex >= 0 && this._focusedIndex < this._menuItems.length
            ? this._menuItems[this._focusedIndex]
            : null;

        this._menuItems = (this._screenNavItems || []).concat(this._getBottomNavItems());
        this._focusedIndex = focused ? this._menuItems.indexOf(focused) : -1;
    }

    _animateSlide(newContent, direction) {
        if (this._isAnimating) return;
        this._isAnimating = true;

        let panelWidth = this._getEffectivePanelWidth();

        // Use sliding container's actual height (already accounts for bottom section)
        let containerHeight = this._slidingContainer.height;

        // Get current content
        let currentContent = this._slidingContainer.get_first_child();

        // Set initial position for new content
        newContent.set_position(direction === 'forward' ? panelWidth : -panelWidth, 0);
        newContent.set_size(panelWidth, containerHeight);
        this._slidingContainer.add_child(newContent);

        // Animate current content out
        if (currentContent) {
            currentContent.ease({
                x: direction === 'forward' ? -panelWidth : panelWidth,
                duration: ANIMATION_DURATION,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    currentContent.destroy();
                }
            });
        }

        // Animate new content in
        newContent.ease({
            x: 0,
            duration: ANIMATION_DURATION,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                this._isAnimating = false;
            }
        });
    }

    _showMainMenu(animate = true) {
        this._updateHeader(_('Menu'), false);

        // Use stored monitor from when panel was opened
        let monitor = this._currentMonitor || Main.layoutManager.primaryMonitor;

        // Create a container for the whole view
        let contentContainer = new St.BoxLayout({
            style_class: 'kancil-content-container',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
        });

        // Scroll view takes remaining space (y_expand)
        let scrollView = new St.ScrollView({
            style_class: 'kancil-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            x_expand: true,
            y_expand: true,
        });
        enableTouchScroll(scrollView);

        let menuBox = new St.BoxLayout({
            style_class: 'kancil-menu-box',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        let navItems = [];

        // Read layout preference
        this._servicesConfig = this._loadServicesConfig();
        let useGrid = this._servicesConfig.appMenuLayout === 'grid';

        // Show favourite apps above Applications
        let favouriteApps = this._getFavouriteApps();
        if (favouriteApps.length > 0) {
            if (useGrid) {
                let gridContainer = this._createAppGridContainer();
                for (let appData of favouriteApps) {
                    let gridItem = this._createAppGridItem(appData, true);
                    gridItem._hasChildren = false;
                    gridItem._appData = appData;
                    gridItem._activateCallback = ((data) => () => {
                        this._launchAppFromData(data);
                        this._hidePanel();
                    })(appData);
                    connectClickHandler(gridItem, () => {
                        gridItem._activateCallback();
                    }, {
                        onRightClick: (actor) => {
                            this._showContextMenu(appData, actor);
                        },
                    });
                    gridContainer._addGridItem(gridItem);
                    navItems.push(gridItem);
                }
                menuBox.add_child(gridContainer);
            } else {
                for (let appData of favouriteApps) {
                    let appItem = this._createAppMenuItemFromData(appData, true);
                    appItem._hasChildren = false;
                    appItem._appData = appData;
                    appItem._activateCallback = ((data) => () => {
                        this._launchAppFromData(data);
                        this._hidePanel();
                    })(appData);
                    connectClickHandler(appItem, () => {
                        appItem._activateCallback();
                    }, {
                        onRightClick: (actor) => {
                            this._showContextMenu(appData, actor);
                        },
                    });
                    menuBox.add_child(appItem);
                    navItems.push(appItem);
                }
            }
            // Separator after favourites
            menuBox.add_child(new St.Widget({style_class: 'kancil-separator', height: 1, x_expand: true}));
        }

        // Applications item (has children)
        let appsItem = this._createMenuItem(_('Applications'), 'view-app-grid-symbolic', true);
        appsItem._hasChildren = true;
        appsItem._activateCallback = () => {
            if (!this._isAnimating) this._showApplicationsList();
        };
        connectClickHandler(appsItem, () => {
            appsItem._activateCallback();
        });
        menuBox.add_child(appsItem);
        navItems.push(appsItem);

        // Places item (has children)
        let placesItem = this._createMenuItem(_('Places'), 'folder-symbolic', true);
        placesItem._hasChildren = true;
        placesItem._activateCallback = () => {
            if (!this._isAnimating) this._showPlaces();
        };
        connectClickHandler(placesItem, () => {
            placesItem._activateCallback();
        });
        menuBox.add_child(placesItem);
        navItems.push(placesItem);

        // Separator
        menuBox.add_child(new St.Widget({style_class: 'kancil-separator', height: 1, x_expand: true}));

        // System Settings item (opens GNOME Settings directly)
        let settingsItem = this._createMenuItem(_('System Settings'), 'preferences-system-symbolic', false);
        settingsItem._hasChildren = false;
        settingsItem._activateCallback = () => {
            let appInfo = GioUnix.DesktopAppInfo.new('gnome-control-center.desktop');
            if (appInfo) {
                appInfo.launch([], null);
            } else {
                appInfo = GioUnix.DesktopAppInfo.new('org.gnome.Settings.desktop');
                if (appInfo)
                    appInfo.launch([], null);
            }
            this._hidePanel();
        };
        connectClickHandler(settingsItem, () => {
            settingsItem._activateCallback();
        });
        menuBox.add_child(settingsItem);
        navItems.push(settingsItem);

        // Kancil Control Center (parental controls), when kancild is there.
        let kancilExt = Main.extensionManager.lookup(UUID)?.stateObj;
        if (kancilExt?.kancilAvailable) {
            let kancilItem = this._createMenuItem(_('Kancil Control Center'),
                'preferences-system-parental-controls-symbolic', false);
            kancilItem._hasChildren = false;
            kancilItem._activateCallback = () => {
                this._hidePanel();
                kancilExt.openKancilControlCenter();
            };
            connectClickHandler(kancilItem, () => kancilItem._activateCallback());
            menuBox.add_child(kancilItem);
            navItems.push(kancilItem);
        }

        // Kancil Preferences item (opens preferences dialog)
        let prefsItem = this._createMenuItem(_('Kancil Preferences'), 'preferences-other-symbolic', false);
        prefsItem._hasChildren = false;
        prefsItem._activateCallback = () => {
            this._hidePanel();

            let ext = Main.extensionManager.lookup(UUID);
            if (ext?.stateObj?.pausePosturePolling) {
                ext.stateObj.pausePosturePolling();
            }

            let scriptPath = GLib.build_filenamev([ext.path, 'kancil-preferences.py']);
            try {
                let launcher = new Gio.SubprocessLauncher({
                    flags: Gio.SubprocessFlags.NONE,
                });
                let waylandDisplay = GLib.getenv('WAYLAND_DISPLAY');
                let display = GLib.getenv('DISPLAY');
                let xdgRuntime = GLib.getenv('XDG_RUNTIME_DIR');
                if (waylandDisplay) launcher.setenv('WAYLAND_DISPLAY', waylandDisplay, true);
                if (display) launcher.setenv('DISPLAY', display, true);
                if (xdgRuntime) launcher.setenv('XDG_RUNTIME_DIR', xdgRuntime, true);
                launcher.setenv('GDK_BACKEND', waylandDisplay ? 'wayland' : 'x11', true);

                let proc = launcher.spawnv(['python3', scriptPath]);
                proc.wait_async(null, () => {
                    if (ext?.stateObj?.resumePosturePolling) {
                        ext.stateObj.resumePosturePolling();
                    }
                });
            } catch (e) {
                log(`Kancil: Error launching preferences: ${e.message}`);
                if (ext?.stateObj?.resumePosturePolling) {
                    ext.stateObj.resumePosturePolling();
                }
            }
        };
        connectClickHandler(prefsItem, () => {
            prefsItem._activateCallback();
        });
        menuBox.add_child(prefsItem);
        navItems.push(prefsItem);

        // About BlankOn (has children). Not shown in the generic build.
        if (HAS_BLANKON_ABOUT) {
            let aboutItem = this._createMenuItem(_('About BlankOn'), 'help-about-symbolic', true);
            aboutItem._hasChildren = true;
            aboutItem._activateCallback = () => {
                if (!this._isAnimating) this._showAboutBlankOn();
            };
            connectClickHandler(aboutItem, () => {
                aboutItem._activateCallback();
            });
            menuBox.add_child(aboutItem);
            navItems.push(aboutItem);
        }

        scrollView.add_child(menuBox);
        contentContainer.add_child(scrollView);

        // Register menu items for keyboard navigation
        this._registerMenuItems(navItems, scrollView);

        if (animate) {
            this._animateSlide(contentContainer, 'back');
        } else {
            // Use sliding container's actual height (already accounts for bottom section)
            let containerHeight = this._slidingContainer.height;
            this._slidingContainer.destroy_all_children();
            contentContainer.set_position(0, 0);
            contentContainer.set_size(this._getEffectivePanelWidth(), containerHeight);
            this._slidingContainer.add_child(contentContainer);
        }
    }

    _getCategoryInfo(categoryId) {
        // Map category IDs to display names and icons
        const categoryMap = {
            'AudioVideo': {name: _('Sound & Video'), icon: 'applications-multimedia-symbolic'},
            'Audio': {name: _('Audio'), icon: 'audio-x-generic-symbolic'},
            'Video': {name: _('Video'), icon: 'video-x-generic-symbolic'},
            'Development': {name: _('Development'), icon: 'applications-engineering-symbolic'},
            'Education': {name: _('Education'), icon: 'applications-science-symbolic'},
            'Game': {name: _('Games'), icon: 'applications-games-symbolic'},
            'Graphics': {name: _('Graphics'), icon: 'applications-graphics-symbolic'},
            'Network': {name: _('Internet'), icon: 'web-browser-symbolic'},
            'Office': {name: _('Office'), icon: 'x-office-document-symbolic'},
            'Science': {name: _('Science'), icon: 'applications-science-symbolic'},
            'Settings': {name: _('Settings'), icon: 'preferences-system-symbolic'},
            'System': {name: _('System Tools'), icon: 'applications-system-symbolic'},
            'Utility': {name: _('Accessories'), icon: 'applications-utilities-symbolic'},
            'Other': {name: _('Other'), icon: 'view-grid-symbolic'},
        };
        return categoryMap[categoryId] || {name: categoryId, icon: 'application-x-executable-symbolic'};
    }

    _showApplicationsList() {
        this._navigationStack.push({type: 'main'});
        this._updateHeader(_('Applications'), true);

        // Reload apps if categories are empty
        if (Object.keys(this._categories).length === 0) {
            this._loadApplicationsData();
        }

        let useGrid = this._servicesConfig.appMenuLayout === 'grid';

        let scrollView = this._createScrollView();

        let menuBox = new St.BoxLayout({
            style_class: 'kancil-menu-box',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        let navItems = [];

        if (useGrid) {
            // Grid mode: flatten all apps, sort alphabetically, render as grid
            let allApps = [];
            for (let categoryId in this._categories) {
                for (let appData of this._categories[categoryId]) {
                    allApps.push(appData);
                }
            }
            // Deduplicate by app id
            let seen = new Set();
            allApps = allApps.filter(app => {
                if (seen.has(app.id)) return false;
                seen.add(app.id);
                return true;
            });
            allApps.sort((a, b) => a.name.localeCompare(b.name));

            if (allApps.length > 0) {
                let gridContainer = this._createAppGridContainer();
                for (let appData of allApps) {
                    let gridItem = this._createAppGridItem(appData);
                    gridItem._hasChildren = false;
                    gridItem._appData = appData;
                    gridItem._activateCallback = ((data) => () => {
                        this._launchAppFromData(data);
                        this._hidePanel();
                    })(appData);
                    connectClickHandler(gridItem, () => {
                        gridItem._activateCallback();
                    }, {
                        onRightClick: (actor) => {
                            this._showContextMenu(appData, actor);
                        },
                    });
                    gridContainer._addGridItem(gridItem);
                    navItems.push(gridItem);
                }
                menuBox.add_child(gridContainer);
            } else {
                let noAppsLabel = new St.Label({
                    text: _('No applications found.'),
                    style_class: 'kancil-no-results',
                    x_align: Clutter.ActorAlign.CENTER,
                });
                menuBox.add_child(noAppsLabel);
            }
        } else {
            // List mode: show category tree (original behavior)
            const categoryOrder = [
                'Network', 'Office', 'Graphics', 'AudioVideo', 'Video', 'Audio',
                'Development', 'Game', 'Education', 'Science', 'System',
                'Utility', 'Settings', 'Other'
            ];

            for (let categoryId of categoryOrder) {
                if (this._categories[categoryId] && this._categories[categoryId].length > 0) {
                    let info = this._getCategoryInfo(categoryId);
                    let categoryItem = this._createMenuItem(
                        info.name,
                        info.icon,
                        true
                    );
                    categoryItem._hasChildren = true;
                    categoryItem._activateCallback = ((catId) => () => {
                        if (!this._isAnimating) this._showCategoryApps(catId);
                    })(categoryId);
                    connectClickHandler(categoryItem, () => {
                        categoryItem._activateCallback();
                    });
                    menuBox.add_child(categoryItem);
                    navItems.push(categoryItem);
                }
            }

            // Check for any categories not in the predefined order
            for (let categoryId in this._categories) {
                if (!categoryOrder.includes(categoryId) && this._categories[categoryId].length > 0) {
                    let info = this._getCategoryInfo(categoryId);
                    let categoryItem = this._createMenuItem(
                        info.name,
                        info.icon,
                        true
                    );
                    categoryItem._hasChildren = true;
                    categoryItem._activateCallback = ((catId) => () => {
                        if (!this._isAnimating) this._showCategoryApps(catId);
                    })(categoryId);
                    connectClickHandler(categoryItem, () => {
                        categoryItem._activateCallback();
                    });
                    menuBox.add_child(categoryItem);
                    navItems.push(categoryItem);
                }
            }

            // Show message if no categories found
            if (menuBox.get_n_children() === 0) {
                let noAppsLabel = new St.Label({
                    text: _('No applications found.') + '\nCategories: ' + Object.keys(this._categories).length,
                    style_class: 'kancil-no-results',
                    x_align: Clutter.ActorAlign.CENTER,
                });
                menuBox.add_child(noAppsLabel);
            }
        }

        scrollView.add_child(menuBox);
        this._registerMenuItems(navItems, scrollView);
        this._animateSlide(scrollView, 'forward');
    }

    _showCategoryApps(categoryId) {
        let info = this._getCategoryInfo(categoryId);
        this._navigationStack.push({type: 'applications'});
        this._updateHeader(info.name, true);

        let scrollView = this._createScrollView();

        let menuBox = new St.BoxLayout({
            style_class: 'kancil-menu-box',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        let navItems = [];
        let apps = this._categories[categoryId] || [];

        for (let appData of apps) {
            let appItem = this._createAppMenuItemFromData(appData);
            appItem._hasChildren = false;
            appItem._activateCallback = ((data) => () => {
                this._launchAppFromData(data);
                this._hidePanel();
            })(appData);
            connectClickHandler(appItem, () => {
                appItem._activateCallback();
            }, {
                onRightClick: (actor) => {
                    this._showContextMenu(appData, actor);
                },
            });
            menuBox.add_child(appItem);
            navItems.push(appItem);
        }

        scrollView.add_child(menuBox);
        this._registerMenuItems(navItems, scrollView);
        this._animateSlide(scrollView, 'forward');
    }

    _showPlaces() {
        this._navigationStack.push({type: 'main'});
        this._updateHeader(_('Places'), true);

        let scrollView = this._createScrollView();

        let menuBox = new St.BoxLayout({
            style_class: 'kancil-menu-box',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        let navItems = [];

        // Home
        let homeItem = this._createMenuItem(_('Home'), 'user-home-symbolic', false);
        homeItem._hasChildren = false;
        homeItem._activateCallback = () => this._openPlace(GLib.get_home_dir());
        connectClickHandler(homeItem, () => {
            homeItem._activateCallback();
        });
        menuBox.add_child(homeItem);
        navItems.push(homeItem);

        // Documents
        let docsPath = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOCUMENTS);
        if (docsPath) {
            let docsItem = this._createMenuItem(_('Documents'), 'folder-documents-symbolic', false);
            docsItem._hasChildren = false;
            docsItem._activateCallback = () => this._openPlace(docsPath);
            connectClickHandler(docsItem, () => {
                docsItem._activateCallback();
            });
            menuBox.add_child(docsItem);
            navItems.push(docsItem);
        }

        // Downloads
        let downloadsPath = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD);
        if (downloadsPath) {
            let downloadsItem = this._createMenuItem(_('Downloads'), 'folder-download-symbolic', false);
            downloadsItem._hasChildren = false;
            downloadsItem._activateCallback = () => this._openPlace(downloadsPath);
            connectClickHandler(downloadsItem, () => {
                downloadsItem._activateCallback();
            });
            menuBox.add_child(downloadsItem);
            navItems.push(downloadsItem);
        }

        // Pictures
        let picturesPath = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_PICTURES);
        if (picturesPath) {
            let picturesItem = this._createMenuItem(_('Pictures'), 'folder-pictures-symbolic', false);
            picturesItem._hasChildren = false;
            picturesItem._activateCallback = () => this._openPlace(picturesPath);
            connectClickHandler(picturesItem, () => {
                picturesItem._activateCallback();
            });
            menuBox.add_child(picturesItem);
            navItems.push(picturesItem);
        }

        // Music
        let musicPath = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_MUSIC);
        if (musicPath) {
            let musicItem = this._createMenuItem(_('Music'), 'folder-music-symbolic', false);
            musicItem._hasChildren = false;
            musicItem._activateCallback = () => this._openPlace(musicPath);
            connectClickHandler(musicItem, () => {
                musicItem._activateCallback();
            });
            menuBox.add_child(musicItem);
            navItems.push(musicItem);
        }

        // Videos
        let videosPath = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_VIDEOS);
        if (videosPath) {
            let videosItem = this._createMenuItem(_('Videos'), 'folder-videos-symbolic', false);
            videosItem._hasChildren = false;
            videosItem._activateCallback = () => this._openPlace(videosPath);
            connectClickHandler(videosItem, () => {
                videosItem._activateCallback();
            });
            menuBox.add_child(videosItem);
            navItems.push(videosItem);
        }

        scrollView.add_child(menuBox);
        this._registerMenuItems(navItems, scrollView);
        this._animateSlide(scrollView, 'forward');
    }

    _onSearchTextChanged() {
        // Replacing a selection emits two 'text-changed' signals in one
        // keypress: one when the selection is deleted (empty text) and one
        // when the new character is inserted. Tearing the header down on the
        // first one destroys the ClutterText mid-edit and swallows the typed
        // character, so defer the "cleared" handling; it is cancelled if text
        // comes back immediately.
        if (this._searchClearId) {
            GLib.source_remove(this._searchClearId);
            this._searchClearId = null;
        }

        let searchText = this._searchEntry.get_text().trim();

        if (searchText === '') {
            // Drop any in-flight provider query; its results belong to the
            // text that was just cleared.
            this._cancelSearch();

            this._searchClearId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 0, () => {
                this._searchClearId = null;

                // Text came back (selection replaced) or the panel is gone.
                if (!this._panelVisible || !this._searchEntry ||
                    this._searchEntry.get_text().trim() !== '')
                    return GLib.SOURCE_REMOVE;

                // Show main menu when search is cleared
                if (this._navigationStack.length > 0 || this._isSearchActive) {
                    this._isSearchActive = false;
                    this._navigationStack = [];
                    this._showMainMenu(true);
                    // Maintain focus on search entry after reset
                    GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                        if (this._searchEntry) {
                            this._searchEntry.grab_key_focus();
                        }
                        return GLib.SOURCE_REMOVE;
                    });
                }
                return GLib.SOURCE_REMOVE;
            });
            return;
        }

        this._isSearchActive = true;
        this._showSearchResults(searchText);
    }

    // Invalidate any in-flight provider search: bump the sequence number so
    // late results are ignored, cancel the pending D-Bus queries, and release
    // a queued debounce so its awaiting search can bail out.
    _cancelSearch() {
        this._searchSeq++;
        if (this._searchClearId) {
            GLib.source_remove(this._searchClearId);
            this._searchClearId = null;
        }
        if (this._searchDebounceId) {
            GLib.source_remove(this._searchDebounceId);
            this._searchDebounceId = null;
        }
        if (this._searchDebounceResolve) {
            const resolve = this._searchDebounceResolve;
            this._searchDebounceResolve = null;
            resolve();
        }
        if (this._searchCancellable) {
            this._searchCancellable.cancel();
            this._searchCancellable = null;
        }
        this._currentSearchResults = [];
    }

    _getSearchProviders() {
        if (!this._searchProviders)
            this._searchProviders = new SearchProviders();
        return this._searchProviders;
    }

    // Collect the apps matching @query, in the order they are displayed.
    //
    // GioUnix.DesktopAppInfo.search() returns groups of desktop ids ordered by
    // relevance, including entries that are not meant to be shown to the user
    // (NoDisplay=true), such as URL handlers. Those are filtered out here so
    // that every caller agrees on what "the results" are.
    _getMatchedApps(query) {
        let searchResults = GioUnix.DesktopAppInfo.search(query);

        // Flatten the array of arrays and create app data objects, deduplicating by appId
        let matchedApps = [];
        let seenIds = new Set();
        for (let group of searchResults) {
            for (let appId of group) {
                if (seenIds.has(appId))
                    continue;
                seenIds.add(appId);

                // Get the desktop app info
                let appInfo = GioUnix.DesktopAppInfo.new(appId);
                if (!appInfo)
                    continue;

                // Skip apps marked as NoDisplay
                if (appInfo.get_nodisplay())
                    continue;

                // Try to get Shell.App
                let app = this._appSystem.lookup_app(appId);

                matchedApps.push({
                    app: app,
                    appInfo: appInfo,
                    name: appInfo.get_name() || appId,
                    id: appId,
                });
            }
        }

        return rankAppMatches(matchedApps, this._getEnglishNameCandidates(), query);
    }

    // Every visible app with its untranslated English name (the plain
    // `Name=` key of its .desktop file), so search can also match by the
    // English name when the session runs in another language.
    _getEnglishNameCandidates() {
        let candidates = [];
        for (let appInfo of Gio.AppInfo.get_all()) {
            if (!appInfo || typeof appInfo.get_string !== 'function')
                continue;
            if (typeof appInfo.should_show === 'function' && !appInfo.should_show())
                continue;

            let appId = appInfo.get_id();
            let englishName = appInfo.get_string('Name');
            let name = appInfo.get_name() || appId;
            // Nothing to add when the shown name already is the English one.
            if (!appId || !englishName || englishName === name)
                continue;

            candidates.push({
                app: this._appSystem.lookup_app(appId),
                appInfo: appInfo,
                name: name,
                id: appId,
                englishName: englishName,
            });
        }
        return candidates;
    }

    _launchFirstSearchResult() {
        let searchText = this._searchEntry.get_text().trim();
        if (searchText === '')
            return;

        // Applications are shown first, so Enter launches the same entry the
        // results list shows first.
        let matchedApps = this._getMatchedApps(searchText);
        if (matchedApps.length > 0) {
            this._launchAppFromData(matchedApps[0]);
            this._hidePanel();
            return;
        }

        // No application matched: fall back to the first result from the
        // shell's providers (Settings, Files, Calculator, a system action…).
        if (this._currentSearchResults.length > 0) {
            this._activateProviderResult(
                this._currentSearchResults[0], queryTerms(searchText));
            return;
        }

        // Nothing at all: offer the AI chatbot when it is enabled and set up.
        // Reload settings to pick up any recent changes.
        this._chatbotSettings.reload();
        if (this._isAIEnabled() && this._chatbotSettings.isConfigured()) {
            this._enterChatbotMode(searchText);
            return;
        }

        // Dead end (no apps, no provider results, no AI): search the web for
        // the query, matching the suggestion shown in the results.
        this._openWebSearch(searchText);
    }

    // Activate a result coming from one of the shell's search providers.
    _activateProviderResult(result, terms) {
        this._getSearchProviders().activate(result, terms);
        this._hidePanel();
    }

    async _showSearchResults(query) {
        // Each keystroke supersedes the previous search. Bump the sequence
        // and cancel any pending provider queries so late results are dropped.
        this._cancelSearch();
        const seq = this._searchSeq;
        this._searchCancellable = new Gio.Cancellable();
        const cancellable = this._searchCancellable;

        const terms = queryTerms(query);
        let matchedApps = this._getMatchedApps(query);

        // Create results view
        // Use sliding container's actual height (already accounts for bottom section)
        let containerHeight = this._slidingContainer.height;

        let scrollView = new St.ScrollView({
            style_class: 'kancil-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            x_expand: true,
            y_expand: true,
        });
        enableTouchScroll(scrollView);
        scrollView.set_size(this._getEffectivePanelWidth(), containerHeight);

        let menuBox = new St.BoxLayout({
            style_class: 'kancil-menu-box',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        let navItems = [];

        // Applications come from Kancil itself, so pinning, the context menu
        // and the grid/list layout all keep working.
        let useGrid = this._servicesConfig.appMenuLayout === 'grid';
        let gridContainer = useGrid ? this._createAppGridContainer() : null;

        for (let i = 0; i < matchedApps.length; i++) {
            let appData = matchedApps[i];
            let appItem;

            if (useGrid) {
                appItem = this._createAppGridItem(appData);
            } else {
                appItem = this._createAppMenuItemFromData(appData);
            }
            appItem._hasChildren = false;
            appItem._activateCallback = ((data) => () => {
                this._launchAppFromData(data);
                this._hidePanel();
            })(appData);
            connectClickHandler(appItem, () => {
                appItem._activateCallback();
            }, {
                onRightClick: (actor) => {
                    this._showContextMenu(appData, actor);
                },
            });

            // Start with opacity 0 and slide in from left
            appItem.opacity = 0;
            appItem.translation_x = -20;

            if (useGrid) {
                gridContainer._addGridItem(appItem);
            } else {
                menuBox.add_child(appItem);
            }
            navItems.push(appItem);

            // Staggered fade-in and slide animation
            this._scheduleSearchItemSlideIn(appItem, i * 30);
        }

        if (useGrid && gridContainer && matchedApps.length > 0)
            menuBox.add_child(gridContainer);

        // When no application matches, show a placeholder while the shell's
        // providers (which may need to autostart) answer.
        let loadingLabel = null;
        if (navItems.length === 0) {
            loadingLabel = new St.Label({
                text: _('Searching…'),
                style_class: 'kancil-no-results',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            loadingLabel.clutter_text.set_line_alignment(1);
            menuBox.add_child(loadingLabel);
        }

        scrollView.add_child(menuBox);

        // Replace content without animation for smooth search experience
        this._slidingContainer.destroy_all_children();
        scrollView.set_position(0, 0);
        this._slidingContainer.add_child(scrollView);

        // Register the application results now so keyboard navigation works
        // while the providers are still answering.
        this._registerMenuItems(navItems, scrollView);

        // Wait for a short pause in typing before fanning out to the
        // providers. GNOME Shell's overview debounces the same way; without
        // it every keystroke re-queries every provider, repeatedly
        // D-Bus-activating services like Photos or Firefox.
        await new Promise(resolve => {
            const debounceId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT, SEARCH_DEBOUNCE_MS, () => {
                    this._searchDebounceId = null;
                    this._searchDebounceResolve = null;
                    resolve();
                    return GLib.SOURCE_REMOVE;
                });
            if (debounceId) {
                this._searchDebounceId = debounceId;
                this._searchDebounceResolve = resolve;
            } else {
                // Could not schedule (should not happen): search immediately.
                this._searchDebounceResolve = null;
                resolve();
            }
        });

        // The debounce may have been released because a newer search started.
        if (seq !== this._searchSeq || cancellable.is_cancelled())
            return;

        // Query GNOME Shell's search providers. Results are streamed: each
        // provider's section is rendered as soon as it answers, so one slow
        // provider (e.g. GNOME Software) cannot hold up the others.
        this._currentSearchResults = [];
        let renderIndex = 0;

        const appendSection = (section) => {
            // The search may have been superseded or cancelled while we
            // waited, or the panel/entry may be gone.
            if (seq !== this._searchSeq || cancellable.is_cancelled() ||
                !this._panelVisible || !this._isSearchActive ||
                !this._searchEntry ||
                this._searchEntry.get_text().trim() !== query)
                return;

            const results = flattenSections([section]);
            if (results.length === 0)
                return;

            // First real result: drop the "Searching…" placeholder.
            if (loadingLabel) {
                loadingLabel.destroy();
                loadingLabel = null;
            }

            for (const result of results) {
                let item = this._createProviderResultItem(result, terms);
                item._hasChildren = false;
                item._activateCallback = () => {
                    this._activateProviderResult(result, terms);
                };
                connectClickHandler(item, () => {
                    item._activateCallback();
                });

                item.opacity = 0;
                item.translation_x = -20;
                menuBox.add_child(item);
                navItems.push(item);
                this._currentSearchResults.push(result);

                // Staggered fade-in and slide animation, continuing the app
                // items.
                this._scheduleSearchItemSlideIn(item, renderIndex * 30);
                renderIndex++;
            }

            // Make the freshly added rows available to keyboard navigation.
            this._registerMenuItems(navItems, scrollView);
        };

        try {
            await this._getSearchProviders().query(terms, cancellable, appendSection);
        } catch (e) {
            log(`Kancil: search provider query failed: ${e.message}`);
        }

        // A newer search superseded this one, the query was cancelled, the
        // entry changed, or the panel closed: drop these results.
        if (seq !== this._searchSeq || cancellable.is_cancelled() ||
            !this._panelVisible || !this._isSearchActive ||
            !this._searchEntry || this._searchEntry.get_text().trim() !== query)
            return;

        if (loadingLabel) {
            loadingLabel.destroy();
            loadingLabel = null;
        }

        // Neither an application nor a provider matched.
        if (navItems.length === 0) {
            // Reload settings to pick up any recent changes
            this._chatbotSettings.reload();
            let isChatbotAvailable = this._isAIEnabled() && this._chatbotSettings.isConfigured();
            let noResultsText = isChatbotAvailable
                ? _('No results found.') + '\n' + _('Press Enter to chat with AI...')
                : _('No results found.');
            let noResultsLabel = new St.Label({
                text: noResultsText,
                style_class: 'kancil-no-results',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            noResultsLabel.clutter_text.set_line_alignment(1); // Center alignment
            noResultsLabel.opacity = 0;
            menuBox.add_child(noResultsLabel);
            noResultsLabel.ease({
                opacity: 255,
                duration: 150,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }

        // Offer a web search when the shell's search providers are missing,
        // or as a last resort when nothing matched, so the search box is
        // never a dead end.
        let searchApiAvailable = !!(this._searchProviders && this._searchProviders.available);
        if (!searchApiAvailable || navItems.length === 0) {
            let webItem = this._createWebSearchItem(query);
            menuBox.add_child(webItem);
            navItems.push(webItem);
        }

        // Register menu items for keyboard navigation
        this._registerMenuItems(navItems, scrollView);
    }

    // A result row that hands the query to the user's browser / search engine.
    _createWebSearchItem(query) {
        let item = new St.BoxLayout({
            style_class: 'kancil-menu-item',
            reactive: true,
            track_hover: true,
            height: 48,
            x_expand: true,
        });

        item.add_child(new St.Icon({
            icon_name: 'web-browser-symbolic',
            style_class: 'kancil-menu-item-icon',
            icon_size: 24,
        }));

        let label = new St.Label({
            text: _('Search the web for “%s”').replace('%s', query),
            style_class: 'kancil-menu-item-label',
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });
        label.clutter_text.set_ellipsize(3); // Pango.EllipsizeMode.END
        item.add_child(label);

        item._hasChildren = false;
        item._activateCallback = () => {
            this._openWebSearch(query);
        };
        connectClickHandler(item, () => {
            item._activateCallback();
        });

        item.opacity = 0;
        item.translation_x = -20;
        this._scheduleSearchItemSlideIn(item, 0);

        return item;
    }

    // Open the configured search engine for @query.
    _openWebSearch(query) {
        // Reload so a change in preferences takes effect immediately.
        this._servicesConfig = this._loadServicesConfig();
        let url = resolveSearchUrl(
            this._servicesConfig.searchEngine,
            this._servicesConfig.searchEngineCustomUrl,
            query);
        this._openUrl(url);
        this._hidePanel();
    }

    // Fade and slide a freshly created result row into view after @delay ms.
    //
    // A new search can replace the whole result list before the delay
    // elapses, destroying @item. Animating a disposed actor logs a critical
    // (and cannot be probed safely from JS), so cancel the pending timeout
    // as soon as the row is destroyed.
    _scheduleSearchItemSlideIn(item, delay) {
        let sourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            sourceId = 0;
            item.ease({
                opacity: 255,
                translation_x: 0,
                duration: 150,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            return GLib.SOURCE_REMOVE;
        });

        if (sourceId) {
            item.connect('destroy', () => {
                if (sourceId) {
                    GLib.source_remove(sourceId);
                    sourceId = 0;
                }
            });
        }
    }

    // Build a row for a result coming from a GNOME Shell search provider.
    // Applications are rendered by the app-item helpers instead.
    _createProviderResultItem(result, terms) {
        let item = new St.BoxLayout({
            style_class: 'kancil-menu-item',
            reactive: true,
            track_hover: true,
            height: 48,
            x_expand: true,
        });

        let icon = null;
        try {
            if (result.createIcon)
                icon = result.createIcon(24);
        } catch (e) {
            icon = null;
        }
        if (!icon) {
            icon = new St.Icon({
                icon_name: 'system-search-symbolic',
                icon_size: 24,
            });
        }
        icon.style_class = 'kancil-menu-item-icon';
        item.add_child(icon);

        let textBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        let label = new St.Label({
            text: result.name || result.id,
            style_class: 'kancil-menu-item-label',
            x_expand: true,
        });
        label.clutter_text.set_ellipsize(3); // Pango.EllipsizeMode.END
        textBox.add_child(label);

        if (result.description) {
            let description = new St.Label({
                text: result.description,
                style_class: 'kancil-result-description',
                x_expand: true,
            });
            description.clutter_text.set_ellipsize(3);
            textBox.add_child(description);
        }

        item.add_child(textBox);

        // Show which provider a result came from. When the provider supports
        // it, the tag doubles as a way to open its full search UI.
        if (result.providerName) {
            let providerLabel = new St.Label({
                text: result.providerName,
                style_class: 'kancil-result-provider',
                y_align: Clutter.ActorAlign.CENTER,
            });

            if (result.provider && result.provider.canLaunchSearch) {
                providerLabel.reactive = true;
                providerLabel.track_hover = true;
                providerLabel.add_style_class_name('kancil-result-provider-link');
                connectClickHandler(providerLabel, () => {
                    if (this._getSearchProviders().launchSearch(result, terms))
                        this._hidePanel();
                    return Clutter.EVENT_STOP;
                });
            }

            item.add_child(providerLabel);
        }

        return item;
    }

    _createMenuItem(text, iconName, hasChildren) {
        let item = new St.BoxLayout({
            style_class: 'kancil-menu-item',
            reactive: true,
            track_hover: true,
            height: 48,
            x_expand: true,
        });

        let icon = new St.Icon({
            icon_name: iconName,
            style_class: 'kancil-menu-item-icon',
            icon_size: 24,
        });
        item.add_child(icon);

        let label = new St.Label({
            text: text,
            style_class: 'kancil-menu-item-label',
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });
        item.add_child(label);

        if (hasChildren) {
            let arrow = new St.Icon({
                icon_name: 'go-next-symbolic',
                style_class: 'kancil-menu-item-arrow',
                icon_size: 16,
            });
            item.add_child(arrow);
        }

        return item;
    }

    _createAppMenuItem(app) {
        let item = new St.BoxLayout({
            style_class: 'kancil-menu-item',
            reactive: true,
            track_hover: true,
            height: 48,
            x_expand: true,
        });

        let icon = app.create_icon_texture(24);
        icon.style_class = 'kancil-menu-item-icon';
        item.add_child(icon);

        let label = new St.Label({
            text: app.get_name(),
            style_class: 'kancil-menu-item-label',
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });
        item.add_child(label);

        return item;
    }

    _createAppMenuItemFromData(appData, showFavStar = false) {
        let item = new St.BoxLayout({
            style_class: 'kancil-menu-item',
            reactive: true,
            track_hover: true,
            height: 48,
            x_expand: true,
        });

        // Try to get icon from Shell.App first, fallback to AppInfo icon
        let icon;
        if (appData.app) {
            icon = appData.app.create_icon_texture(24);
        } else if (appData.appInfo) {
            let gicon = appData.appInfo.get_icon();
            icon = new St.Icon({
                gicon: gicon,
                icon_size: 24,
            });
        } else {
            icon = new St.Icon({
                icon_name: 'application-x-executable-symbolic',
                icon_size: 24,
            });
        }
        icon.style_class = 'kancil-menu-item-icon';
        item.add_child(icon);

        let label = new St.Label({
            text: appData.name,
            style_class: 'kancil-menu-item-label',
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });
        item.add_child(label);

        // Show pin icon for favourites
        if (showFavStar && this._isFavourite(appData.id)) {
            let pinIcon = new St.Icon({
                icon_name: 'view-pin-symbolic',
                icon_size: 16,
                style_class: 'kancil-favourite-pin',
            });
            pinIcon.set_pivot_point(0.5, 0.5);
            pinIcon.rotation_angle_z = 45;
            item.add_child(pinIcon);
        }

        // Store appData for context menu
        item._appData = appData;

        return item;
    }

    _createAppGridItem(appData, showFavStar = false) {
        // Tiles are sized by _createAppGridContainer() so that the chosen
        // number of columns fits the panel width.
        let itemWidth = this._appGridItemWidth || 96;

        let item = new St.BoxLayout({
            style_class: 'kancil-grid-item',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            track_hover: true,
            x_align: Clutter.ActorAlign.CENTER,
        });
        item.set_style(`width: ${itemWidth}px;`);

        // Keep a little breathing room around the icon on narrower tiles.
        let iconSize = itemWidth >= 88 ? 64 : 56;

        // Create icon
        let icon;
        if (appData.app) {
            icon = appData.app.create_icon_texture(iconSize);
        } else if (appData.appInfo) {
            let gicon = appData.appInfo.get_icon();
            icon = new St.Icon({
                gicon: gicon,
                icon_size: iconSize,
            });
        } else {
            icon = new St.Icon({
                icon_name: 'application-x-executable-symbolic',
                icon_size: iconSize,
            });
        }
        icon.style_class = 'kancil-grid-item-icon';
        item.add_child(icon);

        let label = new St.Label({
            text: appData.name,
            style_class: 'kancil-grid-item-label',
            x_align: Clutter.ActorAlign.CENTER,
        });
        label.clutter_text.set_line_wrap(false);
        label.clutter_text.set_ellipsize(3); // Pango.EllipsizeMode.END
        label.set_style(`width: ${Math.max(0, itemWidth - 8)}px;`);
        item.add_child(label);

        if (showFavStar && this._isFavourite(appData.id)) {
            let pinIcon = new St.Icon({
                icon_name: 'view-pin-symbolic',
                icon_size: 12,
                style_class: 'kancil-favourite-pin',
            });
            pinIcon.set_pivot_point(0.5, 0.5);
            pinIcon.rotation_angle_z = 45;
            item.add_child(pinIcon);
        }

        item._appData = appData;
        return item;
    }

    _createAppGridContainer() {
        let maxItemWidth = 96;
        let spacing = 4;
        let hPadding = 8; // .kancil-grid-item horizontal padding (4px each side)
        let padding = 16; // menu-box + grid-container padding
        let availableWidth = this._getEffectivePanelWidth() - padding;

        // The number of columns is a user preference (3 or 4). An invalid or
        // missing value falls back to auto-fitting the panel width.
        let configuredColumns = parseInt(this._servicesConfig.appGridColumns, 10);
        let columns;
        if (configuredColumns === 3 || configuredColumns === 4)
            columns = configuredColumns;
        else
            columns = Math.max(1, Math.floor((availableWidth + spacing) / (maxItemWidth + spacing)));

        // Shrink the tiles just enough that the chosen number of columns fits
        // inside the panel width. With 3 columns they keep their original size.
        let fittedWidth = Math.floor(
            (availableWidth - (columns - 1) * spacing - columns * hPadding) / columns);
        let itemWidth = Math.max(1, Math.min(maxItemWidth, fittedWidth));
        this._appGridItemWidth = itemWidth;

        // Vertical box that holds horizontal rows
        let container = new St.BoxLayout({
            style_class: 'kancil-grid-container',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        container._gridRow = null;
        container._gridCount = 0;
        container._columns = columns;

        // Auto-arrange items into rows
        container._addGridItem = function(child) {
            if (this._gridCount % this._columns === 0) {
                this._gridRow = new St.BoxLayout({
                    x_expand: true,
                    x_align: Clutter.ActorAlign.START,
                });
                St.BoxLayout.prototype.add_child.call(this, this._gridRow);
            }
            this._gridRow.add_child(child);
            // Remember where the tile sits, so the arrow keys can move through
            // the grid in two dimensions. See _navigateVertical().
            child._gridContainer = this;
            child._gridIndex = this._gridCount;
            this._gridCount++;
        };

        return container;
    }

    _launchAppFromData(appData) {
        this._launchApp(appData.app, appData.appInfo, appData.id);
    }

    // Launch an application, given a Shell.App and/or a Gio.AppInfo for it.
    //
    // Shell.App.activate() is preferred because it handles DBusActivatable
    // apps (e.g. GNOME Software) and sets up the startup notification and
    // systemd scope. It is not usable in every case though: when the app is
    // not in the STOPPED state it degrades to activating an existing window,
    // which silently does nothing when the shell has not matched any window
    // to the app. Apps that are slow to map their first window, or whose
    // window is never matched back to their desktop entry, get stuck in that
    // state and stop launching entirely. Fall back to launching the desktop
    // entry directly whenever activation is not applicable or fails.
    _launchApp(app, appInfo, appId) {
        if (app) {
            let windows = app.get_windows();
            if (windows.length > 0) {
                Main.activateWindow(windows[0]);
                return;
            }
        }

        if (app && app.state === Shell.AppState.STOPPED) {
            try {
                app.activate();
                return;
            } catch (e) {
                log(`Kancil: Shell.App.activate() failed for ${appId}: ${e.message}`);
            }
        }

        if (!appInfo && appId)
            appInfo = GioUnix.DesktopAppInfo.new(appId);

        if (appInfo) {
            try {
                appInfo.launch([], global.create_app_launch_context(0, -1));
                return;
            } catch (e) {
                log(`Kancil: Failed to launch ${appId}: ${e.message}`);
            }
        }

        // Last resort: let the shell try, even though it may be a no-op.
        if (app) {
            try {
                app.activate();
            } catch (e) {
                log(`Kancil: Failed to activate ${appId}: ${e.message}`);
            }
        }
    }

    _createExpandableMenuItem(text, iconName) {
        let item = new St.BoxLayout({
            style_class: 'kancil-menu-item',
            reactive: true,
            track_hover: true,
            height: 48,
            x_expand: true,
        });

        let icon = new St.Icon({
            icon_name: iconName,
            style_class: 'kancil-menu-item-icon',
            icon_size: 24,
        });
        item.add_child(icon);

        let label = new St.Label({
            text: text,
            style_class: 'kancil-menu-item-label',
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });
        item.add_child(label);

        // Up arrow (collapsed state)
        let arrow = new St.Icon({
            icon_name: 'go-up-symbolic',
            style_class: 'kancil-menu-item-arrow',
            icon_size: 16,
        });
        item.add_child(arrow);

        return item;
    }

    _createSubMenuItem(text) {
        let item = new St.BoxLayout({
            style_class: 'kancil-submenu-item',
            reactive: true,
            track_hover: true,
            height: 42,
            x_expand: true,
        });

        let label = new St.Label({
            text: text,
            style_class: 'kancil-menu-item-label',
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });
        item.add_child(label);

        return item;
    }

    _createUserItem() {
        // Get current user info
        let userManager = AccountsService.UserManager.get_default();
        let user = userManager.get_user(GLib.get_user_name());

        let item = new St.BoxLayout({
            style_class: 'kancil-user-item',
            reactive: true,
            track_hover: true,
            x_expand: true,
        });

        // Avatar
        let avatarFile = user.get_icon_file();
        let avatar;
        if (avatarFile && GLib.file_test(avatarFile, GLib.FileTest.EXISTS)) {
            avatar = new St.Bin({
                style_class: 'kancil-user-avatar',
                style: `background-image: url("${avatarFile}");`,
            });
        } else {
            avatar = new St.Bin({
                style_class: 'kancil-user-avatar',
                child: new St.Icon({
                    icon_name: 'avatar-default-symbolic',
                    icon_size: 32,
                }),
            });
        }
        item.add_child(avatar);

        // Name container (full name + username)
        let nameBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });

        let fullName = user.get_real_name() || GLib.get_user_name();
        let fullNameLabel = new St.Label({
            text: fullName,
            style_class: 'kancil-user-fullname',
        });
        nameBox.add_child(fullNameLabel);

        let username = GLib.get_user_name();
        let usernameLabel = new St.Label({
            text: username,
            style_class: 'kancil-user-username',
        });
        nameBox.add_child(usernameLabel);

        item.add_child(nameBox);

        // Click/touch to open Settings -> System -> Users
        connectClickHandler(item, () => {
            this._hidePanel();
            try {
                let subprocess = Gio.Subprocess.new(
                    ['gnome-control-center', 'users'],
                    Gio.SubprocessFlags.NONE
                );
            } catch (e) {
                // Fallback: try to open settings app
                let appInfo = GioUnix.DesktopAppInfo.new('gnome-control-center.desktop');
                if (appInfo)
                    appInfo.launch([], null);
            }
        });

        return item;
    }

    _createBottomSection() {
        // Bottom section - sticks to bottom (User + Lock + Log Out + Power)
        let bottomSection = new St.BoxLayout({
            style_class: 'kancil-bottom-section',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        // User component
        let userItem = this._createUserItem();
        bottomSection.add_child(userItem);

        // Separator between user and session actions
        bottomSection.add_child(new St.Widget({style_class: 'kancil-separator', height: 1, x_expand: true}));

        // Lock item (same level as Power)
        let lockItem = this._createMenuItem(_('Lock'), 'system-lock-screen-symbolic', false);
        lockItem._hasChildren = false;
        lockItem._activateCallback = () => {
            Main.screenShield.lock(true);
            this._hidePanel();
        };
        connectClickHandler(lockItem, () => {
            lockItem._activateCallback();
        });
        bottomSection.add_child(lockItem);

        // Log Out item (same level as Power)
        let logoutItem = this._createMenuItem(_('Log Out'), 'system-log-out-symbolic', false);
        logoutItem._hasChildren = false;
        logoutItem._activateCallback = () => {
            this._hidePanel();
            this._systemActions.activateLogout();
        };
        connectClickHandler(logoutItem, () => {
            logoutItem._activateCallback();
        });
        bottomSection.add_child(logoutItem);

        // Power item (expandable)
        let powerItem = this._createExpandableMenuItem(_('Power'), 'system-shutdown-symbolic');
        bottomSection.add_child(powerItem);

        // Power options container (initially hidden with 0 height for animation)
        let powerOptionsBox = new St.BoxLayout({
            style_class: 'kancil-power-options',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            clip_to_allocation: true,
        });
        powerOptionsBox.set_height(0);
        powerOptionsBox._expanded = false;
        powerOptionsBox._targetHeight = 150; // 3 items * 42px height + margins + padding

        // Suspend
        let suspendItem = this._createSubMenuItem(_('Suspend'));
        suspendItem._hasChildren = false;
        suspendItem._activateCallback = () => {
            this._hidePanel();
            this._systemActions.activateSuspend();
        };
        connectClickHandler(suspendItem, () => {
            suspendItem._activateCallback();
        });
        powerOptionsBox.add_child(suspendItem);

        // Restart
        let restartItem = this._createSubMenuItem(_('Restart'));
        restartItem._hasChildren = false;
        restartItem._activateCallback = () => {
            this._hidePanel();
            this._systemActions.activateRestart();
        };
        connectClickHandler(restartItem, () => {
            restartItem._activateCallback();
        });
        powerOptionsBox.add_child(restartItem);

        // Power Off
        let powerOffItem = this._createSubMenuItem(_('Power Off'));
        powerOffItem._hasChildren = false;
        powerOffItem._activateCallback = () => {
            this._hidePanel();
            this._systemActions.activatePowerOff();
        };
        connectClickHandler(powerOffItem, () => {
            powerOffItem._activateCallback();
        });
        powerOptionsBox.add_child(powerOffItem);

        bottomSection.add_child(powerOptionsBox);

        // Toggle power options on click/touch with slide animation
        powerItem._hasChildren = true;
        powerItem._activateCallback = () => {
            let arrow = powerItem.get_last_child();
            if (powerOptionsBox._expanded) {
                // Collapse with animation
                powerOptionsBox.ease({
                    height: 0,
                    duration: ANIMATION_DURATION,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
                // Expand sliding container
                if (this._slidingContainer) {
                    this._slidingContainer.ease({
                        height: this._slidingContainer.height + this._powerOptionsHeight,
                        duration: ANIMATION_DURATION,
                        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    });
                }
                arrow.icon_name = 'go-up-symbolic';
                powerOptionsBox._expanded = false;
            } else {
                // Expand with animation
                powerOptionsBox.ease({
                    height: powerOptionsBox._targetHeight,
                    duration: ANIMATION_DURATION,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
                // Shrink sliding container to make room
                if (this._slidingContainer) {
                    this._slidingContainer.ease({
                        height: this._slidingContainer.height - this._powerOptionsHeight,
                        duration: ANIMATION_DURATION,
                        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    });
                }
                arrow.icon_name = 'go-down-symbolic';
                powerOptionsBox._expanded = true;
            }

            // Suspend/Restart/Power Off are only reachable by keyboard while
            // the submenu is open.
            this._refreshBottomNavItems();
        };
        connectClickHandler(powerItem, () => {
            powerItem._activateCallback();
        });

        this._bottomSectionItems = {
            lock: lockItem,
            logout: logoutItem,
            power: powerItem,
            powerOptionsBox,
            suspend: suspendItem,
            restart: restartItem,
            powerOff: powerOffItem,
        };

        return bottomSection;
    }

    _updateHeader(title, showBack) {
        // destroy_all_children() disposes the search entry when there is one.
        // Anything still holding the reference would be touching a disposed
        // St.Entry, which crashes the shell rather than just throwing.
        this._searchEntry = null;
        this._header.destroy_all_children();

        if (showBack) {
            // Show back button with title label (no search entry)
            let backButton = new St.Button({
                style_class: 'kancil-back-button',
                child: new St.Icon({
                    icon_name: 'go-previous-symbolic',
                    icon_size: 20,
                }),
                width: 50,
                height: 50,
            });
            backButton.connect('clicked', () => {
                if (!this._isAnimating) this._goBack();
            });
            this._header.add_child(backButton);

            let headerLabel = new St.Label({
                text: title,
                style_class: 'kancil-header-label',
                y_align: Clutter.ActorAlign.CENTER,
                x_expand: true,
            });
            this._header.add_child(headerLabel);

            // These views have no search entry, so hint that typing still
            // jumps straight into search
            let headerHint = new St.Label({
                text: _('Type to search...'),
                style_class: 'kancil-header-hint',
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._header.add_child(headerHint);
        } else {
            // Show search entry (main menu view) - entry first, icon on right.
            // Only mention asking when the AI chatbot is usable (enabled and
            // an LLM API key is set); otherwise it is plain search.
            this._chatbotSettings.reload();
            let canAsk = this._isAIEnabled() && this._chatbotSettings.isConfigured();
            this._searchEntry = new St.Entry({
                style_class: 'kancil-search-entry',
                hint_text: canAsk ? _('Search or ask...') : _('Search...'),
                can_focus: true,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._searchEntry.clutter_text.connect('text-changed', () => {
                this._onSearchTextChanged();
            });
            this._searchEntry.clutter_text.connect('key-press-event', (actor, event) => {
                let symbol = event.get_key_symbol();
                if (symbol === Clutter.KEY_Escape) {
                    if (this._searchEntry.get_text() !== '') {
                        this._searchEntry.set_text('');
                        return Clutter.EVENT_STOP;
                    } else if (this._navigationStack.length === 0) {
                        this._hidePanel();
                        return Clutter.EVENT_STOP;
                    }
                } else if (symbol === Clutter.KEY_Return || symbol === Clutter.KEY_KP_Enter) {
                    // With text in the box, Enter launches the top result. With
                    // an empty box _launchFirstSearchResult() is a no-op, and
                    // swallowing the key here would stop Enter from activating
                    // whatever the arrow keys have highlighted.
                    if (this._searchEntry.get_text().trim() === '')
                        return this._handleKeyPress(symbol, '', true, event.get_time());

                    this._launchFirstSearchResult();
                    return Clutter.EVENT_STOP;
                } else if (symbol === Clutter.KEY_Left || symbol === Clutter.KEY_Right) {
                    // ClutterText would swallow these as cursor movement, and
                    // the stage handler is bubble-phase so it would never see
                    // them. With text in the box the cursor wins; with an empty
                    // box they belong to the menu.
                    if (this._searchEntry.get_text() !== '')
                        return Clutter.EVENT_PROPAGATE;
                    return this._handleKeyPress(symbol, '', true, event.get_time());
                }
                return Clutter.EVENT_PROPAGATE;
            });
            this._header.add_child(this._searchEntry);

            let searchIcon = new St.Icon({
                icon_name: 'edit-find-symbolic',
                style_class: 'kancil-search-icon',
                icon_size: 16,
            });
            this._header.add_child(searchIcon);
            // Note: Focus is handled by _showPanel's onComplete callback
        }
    }

    _goBack() {
        if (this._navigationStack.length === 0) {
            this._showMainMenu(true);
            return;
        }

        let previous = this._navigationStack.pop();

        if (previous.type === 'main') {
            this._showMainMenu(true);
        } else if (previous.type === 'applications') {
            // Go back to applications categories list
            this._navigationStack.push({type: 'main'});
            this._updateHeader(_('Applications'), true);

            let scrollView = this._createScrollView();
            let menuBox = new St.BoxLayout({
                style_class: 'kancil-menu-box',
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
            });

            const categoryOrder = [
                'Network', 'Office', 'Graphics', 'AudioVideo', 'Video', 'Audio',
                'Development', 'Game', 'Education', 'Science', 'System',
                'Utility', 'Settings', 'Other'
            ];

            let navItems = [];

            let addCategoryItem = (categoryId) => {
                let info = this._getCategoryInfo(categoryId);
                let categoryItem = this._createMenuItem(
                    info.name,
                    info.icon,
                    true
                );
                categoryItem._hasChildren = true;
                categoryItem._activateCallback = ((catId) => () => {
                    if (!this._isAnimating) this._showCategoryApps(catId);
                })(categoryId);
                connectClickHandler(categoryItem, () => {
                    categoryItem._activateCallback();
                });
                menuBox.add_child(categoryItem);
                navItems.push(categoryItem);
            };

            for (let categoryId of categoryOrder) {
                if (this._categories[categoryId] && this._categories[categoryId].length > 0) {
                    addCategoryItem(categoryId);
                }
            }

            for (let categoryId in this._categories) {
                if (!categoryOrder.includes(categoryId) && this._categories[categoryId].length > 0) {
                    addCategoryItem(categoryId);
                }
            }

            scrollView.add_child(menuBox);
            this._animateSlide(scrollView, 'back');

            // Without this the arrow keys would keep driving the category
            // screen we just left, whose actors are being destroyed.
            this._registerMenuItems(navItems, scrollView);
        }
    }

    _openPlace(path) {
        let file = Gio.File.new_for_path(path);
        let uri = file.get_uri();
        Gio.app_info_launch_default_for_uri(uri, null);
        this._hidePanel();
    }

    _openUrl(url) {
        Gio.app_info_launch_default_for_uri(url, null);
        this._hidePanel();
    }

    _showSettingsMenu() {
        this._navigationStack.push({type: 'main'});
        this._updateHeader(_('Settings'), true);

        let scrollView = this._createScrollView();

        let menuBox = new St.BoxLayout({
            style_class: 'kancil-menu-box',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        let navItems = [];

        // System Settings
        let systemSettingsItem = this._createMenuItem(_('System Settings'), 'preferences-system-symbolic', false);
        systemSettingsItem._hasChildren = false;
        systemSettingsItem._activateCallback = () => {
            let appInfo = GioUnix.DesktopAppInfo.new('gnome-control-center.desktop');
            if (appInfo) {
                appInfo.launch([], null);
            } else {
                appInfo = GioUnix.DesktopAppInfo.new('org.gnome.Settings.desktop');
                if (appInfo)
                    appInfo.launch([], null);
            }
            this._hidePanel();
        };
        connectClickHandler(systemSettingsItem, () => {
            systemSettingsItem._activateCallback();
        });
        menuBox.add_child(systemSettingsItem);
        navItems.push(systemSettingsItem);

        scrollView.add_child(menuBox);
        this._registerMenuItems(navItems, scrollView);
        this._animateSlide(scrollView, 'forward');
    }

    _showAboutBlankOn() {
        this._navigationStack.push({type: 'main'});
        this._updateHeader(_('About BlankOn'), true);

        let scrollView = this._createScrollView();

        let menuBox = new St.BoxLayout({
            style_class: 'kancil-menu-box',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        let navItems = [];

        // BlankOn Linux
        let blankonItem = this._createMenuItem(_('BlankOn Linux'), 'help-about-symbolic', false);
        blankonItem._hasChildren = false;
        blankonItem._activateCallback = () => {
            this._openUrl('http://blankonlinux.id/');
        };
        connectClickHandler(blankonItem, () => {
            blankonItem._activateCallback();
        });
        menuBox.add_child(blankonItem);
        navItems.push(blankonItem);

        // BlankOn Foundation
        let foundationItem = this._createMenuItem(_('BlankOn Foundation'), 'help-about-symbolic', false);
        foundationItem._hasChildren = false;
        foundationItem._activateCallback = () => {
            this._openUrl('https://blankon.id/en');
        };
        connectClickHandler(foundationItem, () => {
            foundationItem._activateCallback();
        });
        menuBox.add_child(foundationItem);
        navItems.push(foundationItem);

        // Kancil Shell Extension
        let kancilItem = this._createMenuItem(_('Kancil Shell Extension'), 'help-about-symbolic', false);
        kancilItem._hasChildren = false;
        kancilItem._activateCallback = () => {
            this._openUrl('https://github.com/BlankOn/kancil-gnome-shell-extension');
        };
        connectClickHandler(kancilItem, () => {
            kancilItem._activateCallback();
        });
        menuBox.add_child(kancilItem);
        navItems.push(kancilItem);

        // Donate
        let donateItem = this._createMenuItem(_('Donate'), 'help-about-symbolic', false);
        donateItem._hasChildren = false;
        donateItem._activateCallback = () => {
            this._openUrl('https://blankon.id/en/donate');
        };
        connectClickHandler(donateItem, () => {
            donateItem._activateCallback();
        });
        menuBox.add_child(donateItem);
        navItems.push(donateItem);

        scrollView.add_child(menuBox);
        this._registerMenuItems(navItems, scrollView);
        this._animateSlide(scrollView, 'forward');
    }

    _enterChatbotMode(initialMessage) {
        if (this._isChatbotMode) return;

        this._isChatbotMode = true;

        // Hide header search and bottom section
        if (this._header) {
            this._header.hide();
        }
        if (this._bottomSection) {
            this._bottomSection.hide();
        }

        // Clear the sliding container
        if (this._slidingContainer) {
            this._slidingContainer.destroy_all_children();
        }

        // Get available height for chatbot panel
        // Use stored monitor from when panel was opened
        let monitor = this._currentMonitor || Main.layoutManager.primaryMonitor;
        let panelHeight = Main.panel.height;
        let isBottomBar = this._servicesConfig.panelPosition === 'bottom';
        let bottomMargin = isBottomBar ? MARGIN_BOTTOM_BAR : MARGIN_BOTTOM;
        let availableHeight = monitor.height - panelHeight - MARGIN_TOP - bottomMargin;

        // Create chatbot panel with calculated height
        this._chatbotPanel = new KancilChatbotPanel(this._chatbotSettings, () => {
            this._exitChatbotMode();
        }, availableHeight);

        // Hide sliding container
        this._slidingContainer.hide();

        // Animate panel width from 325px to 400px with slow slide animation
        let chatbotAnimationDuration = 400;
        this._panel.ease({
            width: CHATBOT_PANEL_WIDTH,
            duration: chatbotAnimationDuration,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });

        // Update hover zone width
        if (this._hoverZone) {
            this._hoverZone.ease({
                width: CHATBOT_PANEL_WIDTH + MARGIN_LEFT * 2,
                duration: chatbotAnimationDuration,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }

        // Add chatbot panel directly to main panel (after header, which is hidden)
        this._chatbotPanel.set_width(CHATBOT_PANEL_WIDTH);
        this._panel.add_child(this._chatbotPanel);

        // Send initial message if provided
        if (initialMessage) {
            this._chatbotPanel.sendInitialMessage(initialMessage);
        } else {
            // Focus input
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                if (this._chatbotPanel) {
                    this._chatbotPanel.focusInput();
                }
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _restoreChatbotMode() {
        // Hide header and bottom section
        if (this._header) {
            this._header.hide();
        }
        if (this._bottomSection) {
            this._bottomSection.hide();
        }

        // Hide sliding container
        if (this._slidingContainer) {
            this._slidingContainer.hide();
        }

        // Get available height for chatbot panel
        // Use stored monitor from when panel was opened
        let monitor = this._currentMonitor || Main.layoutManager.primaryMonitor;
        let panelHeight = Main.panel.height;
        let isBottomBar = this._servicesConfig.panelPosition === 'bottom';
        let bottomMargin = isBottomBar ? MARGIN_BOTTOM_BAR : MARGIN_BOTTOM;
        let availableHeight = monitor.height - panelHeight - MARGIN_TOP - bottomMargin;

        // Create chatbot panel with calculated height
        this._chatbotPanel = new KancilChatbotPanel(this._chatbotSettings, () => {
            this._exitChatbotMode();
        }, availableHeight);

        // Set panel width immediately (no animation on restore)
        this._panel.width = CHATBOT_PANEL_WIDTH;
        if (this._hoverZone) {
            this._hoverZone.width = CHATBOT_PANEL_WIDTH + MARGIN_LEFT * 2;
        }

        // Add chatbot panel directly to main panel
        this._chatbotPanel.set_width(CHATBOT_PANEL_WIDTH);
        this._panel.add_child(this._chatbotPanel);

        // Restore previous messages
        if (this._chatbotMessages && this._chatbotMessages.length > 0) {
            this._chatbotPanel.restoreMessages(this._chatbotMessages);
        }
    }

    _exitChatbotMode() {
        if (!this._isChatbotMode) return;

        // Set flag to prevent panel from hiding during transition
        this._isTransitioningChatbot = true;

        this._isChatbotMode = false;
        this._chatbotMessages = []; // Clear saved messages

        // Destroy chatbot panel
        if (this._chatbotPanel) {
            this._chatbotPanel.destroy();
            this._chatbotPanel = null;
        }

        // Show header and bottom section
        if (this._header) {
            this._header.show();
        }
        if (this._bottomSection) {
            this._bottomSection.show();
        }

        // Get available height
        // Use stored monitor from when panel was opened
        let monitor = this._currentMonitor || Main.layoutManager.primaryMonitor;
        let panelHeight = Main.panel.height;
        let isBottomBar = this._servicesConfig.panelPosition === 'bottom';
        let bottomMargin = isBottomBar ? MARGIN_BOTTOM_BAR : MARGIN_BOTTOM;
        let availableHeight = monitor.height - panelHeight - MARGIN_TOP - bottomMargin;

        let effectiveWidth = this._getEffectivePanelWidth();

        // Animate panel width back to menu width
        this._panel.ease({
            width: effectiveWidth,
            duration: ANIMATION_DURATION,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });

        // Update hover zone width
        if (this._hoverZone) {
            this._hoverZone.ease({
                width: effectiveWidth + MARGIN_LEFT * 2,
                duration: ANIMATION_DURATION,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }

        // Show and reset sliding container
        this._slidingContainer.show();
        this._slidingContainer.set_size(effectiveWidth, availableHeight - HEADER_HEIGHT - this._bottomSectionBaseHeight);

        // Show main menu (this will recreate the search entry)
        this._navigationStack = [];
        this._isSearchActive = false;
        this._showMainMenu(false);

        // Focus search entry and clear transition flag after transition
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._isTransitioningChatbot = false;
            if (this._searchEntry) {
                this._searchEntry.grab_key_focus();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _loadServicesConfig() {
        let homeDir = GLib.get_home_dir();
        let configPath = GLib.build_filenamev([homeDir, '.config', 'kancil', 'services.json']);

        let defaultConfig = { ai: false, posture: false, appMenuLayout: 'grid', appGridColumns: 3, mainMenuHoverActivate: false, taskbarHoverActivate: false, showDesktopHoverActivate: false, panelPosition: 'top', panelOpacity: 100, searchEngine: 'google', searchEngineCustomUrl: '', startButton: { mode: 'default', imagePath: '', iconName: 'start-here-symbolic', text: 'Start', imageHeight: 16 } };

        try {
            let configFile = Gio.File.new_for_path(configPath);
            if (configFile.query_exists(null)) {
                let [success, contents] = configFile.load_contents(null);
                if (success) {
                    let decoder = new TextDecoder('utf-8');
                    let jsonStr = decoder.decode(contents);
                    let config = JSON.parse(jsonStr);
                    if (config.panelOpacity == null) config.panelOpacity = 100;
                    // Ensure appMenuLayout has a default
                    if (!config.appMenuLayout) config.appMenuLayout = 'grid';
                    // Ensure appGridColumns has a default
                    if (!config.appGridColumns) config.appGridColumns = 3;
                    // Ensure the search engine has a default
                    if (!config.searchEngine) config.searchEngine = 'google';
                    if (typeof config.searchEngineCustomUrl !== 'string')
                        config.searchEngineCustomUrl = '';
                    return config;
                }
            }
        } catch (e) {
            log(`Kancil: Error loading services config: ${e.message}`);
        }
        return defaultConfig;
    }

    // Return the effective transparency as a 0.0 - 1.0 alpha value.
    _getPanelAlpha() {
        if (this._servicesConfig?.lowspecEnabled)
            return 1.0;
        let percent = Number(this._servicesConfig?.panelOpacity ?? 100);
        if (!Number.isFinite(percent)) percent = 100;
        return Math.min(100, Math.max(20, percent)) / 100;
    }

    _findActorsWithClass(actor, styleClass, found = []) {
        if (!actor) return found;
        if (actor.has_style_class_name?.(styleClass))
            found.push(actor);
        for (let child of actor.get_children?.() || [])
            this._findActorsWithClass(child, styleClass, found);
        return found;
    }

    // Apply alpha to panel backgrounds only, never to text or icons.
    _applyPanelBackgroundOpacity() {
        if (!this._panel) return;
        let alpha = this._getPanelAlpha();
        let targets = [
            [this._panel, '45, 45, 45'],
            [this._header, '56, 56, 56'],
            [this._bottomSection, '45, 45, 45'],
        ];
        for (let actor of this._findActorsWithClass(this._panel, 'kancil-user-item'))
            targets.push([actor, '45, 45, 45']);

        for (let [actor, rgb] of targets) {
            if (!actor) continue;
            if (alpha >= 1) {
                actor.set_style(null);
            } else {
                actor.set_style(
                    `background-color: rgba(${rgb}, ${alpha.toFixed(2)});`
                );
            }
        }
    }

    setPanelOpacity(value) {
        this._servicesConfig = this._servicesConfig || {};
        this._servicesConfig.panelOpacity = value;
        this._applyPanelBackgroundOpacity();
    }

    setMainMenuHoverActivate(enabled) {
        this._mainMenuHoverActivate = enabled;
    }

    _isAIEnabled() {
        // Reload config to get latest state
        this._servicesConfig = this._loadServicesConfig();
        return this._servicesConfig.ai || false;
    }

    _getEffectivePanelWidth() {
        return this._servicesConfig.appMenuLayout === 'grid'
            ? PANEL_WIDTH + 20
            : PANEL_WIDTH;
    }

    destroy() {
        if (this._loadAppsTimeoutId) {
            GLib.source_remove(this._loadAppsTimeoutId);
            this._loadAppsTimeoutId = null;
        }
        if (this._installedChangedId && this._appSystem) {
            this._appSystem.disconnect(this._installedChangedId);
            this._installedChangedId = null;
        }
        // Force cleanup regardless of transition state
        this._isPanelTransitioning = false;
        this._hidePanel();
        this._releaseKeyboard();
        if (this._searchProviders) {
            this._searchProviders.destroy();
            this._searchProviders = null;
        }
        super.destroy();
    }
});
