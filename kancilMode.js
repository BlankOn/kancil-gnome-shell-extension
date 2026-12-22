/* kancilMode.js
 *
 * Pure helpers for Kancil, the children's mode of Kancil. The parental
 * controls service (kancild, a separate system daemon) decides each child's
 * mode and limits; these helpers turn its status into what the desktop shows.
 *
 * No `gi://` imports, so this is unit tested with plain Node
 * (kancilMode.test.js). The D-Bus client lives in kancilClient.js and the
 * preschool interface in preschool.js.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

export const MODE_PRESCHOOL = 'preschool';
export const MODE_SCHOOL = 'school';

// Soft tile colours for the preschool home: [background, foreground]. Each
// app keeps the colour of its position, so a child learns "the green one".
export const TILE_COLORS = [
    ['#E1F5EE', '#085041'],
    ['#E6F1FB', '#0C447C'],
    ['#FAECE7', '#712B13'],
    ['#EEEDFE', '#3C3489'],
    ['#FBEAF0', '#72243E'],
    ['#EAF3DE', '#27500A'],
    ['#FAEEDA', '#633806'],
    ['#F1EFE8', '#444441'],
];

const UNMANAGED = Object.freeze({
    managed: false,
    mode: null,
    allowedApps: null,
    remainingSeconds: null,
    budgetSeconds: null,
    canUse: true,
    onTimeUp: 'rest',
    showTimeLeft: true,
    appNames: {},
    outsideHours: false,
    appsTimeUp: [],
    appRemaining: {},
});

function toCount(value) {
    // Number(null) and Number('') are 0, which would turn "no limit" into
    // "no time left".
    if (value === null || value === undefined || value === '' || typeof value === 'boolean')
        return null;
    let n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

/**
 * Turn kancild's GetStatus JSON (string or object) into the shape the
 * desktop uses. Anything unexpected falls back to "not managed", so a broken
 * reply never locks a child out of the normal desktop by mistake.
 */
export function parseKancilStatus(raw) {
    let data = raw;
    if (typeof raw === 'string') {
        try {
            data = JSON.parse(raw);
        } catch (e) {
            return {...UNMANAGED};
        }
    }
    if (!data || typeof data !== 'object' || !data.managed)
        return {...UNMANAGED};

    let mode = data.mode === MODE_PRESCHOOL || data.mode === MODE_SCHOOL
        ? data.mode : null;
    if (!mode)
        return {...UNMANAGED};

    let allowedApps = Array.isArray(data.allowed_apps)
        ? data.allowed_apps.filter(id => typeof id === 'string' && id.length > 0)
        : null;

    let limit = toCount(data.daily_limit_seconds);
    let extra = toCount(data.extra_seconds) || 0;
    return {
        managed: true,
        mode,
        allowedApps,
        remainingSeconds: toCount(data.remaining_seconds),
        budgetSeconds: limit === null ? null : limit + extra,
        canUse: data.can_use !== false,
        onTimeUp: data.on_time_up === 'logout' ? 'logout' : 'rest',
        // Parents may hide "Time left: 3 min" on the top bar (kancild 0.2.4+).
        showTimeLeft: data.show_time_left !== false,
        // Names a parent gave apps for the child's home (kancild 0.2.9+).
        appNames: parseAppNames(data.app_names),
        outsideHours: data.within_allowed_hours === false,
        // Apps whose own daily time is used up, and the time left of apps
        // with their own limit (seconds).
        appsTimeUp: Array.isArray(data.apps_time_up)
            ? data.apps_time_up.filter(id => typeof id === 'string') : [],
        appRemaining: parseAppRemaining(data.apps),
    };
}

function parseAppNames(names) {
    let result = {};
    if (!names || typeof names !== 'object' || Array.isArray(names))
        return result;
    for (let [id, name] of Object.entries(names)) {
        if (typeof name === 'string' && name.trim())
            result[id] = name.trim();
    }
    return result;
}

function parseAppRemaining(apps) {
    let result = {};
    if (!apps || typeof apps !== 'object')
        return result;
    for (let [id, info] of Object.entries(apps)) {
        let remaining = toCount(info?.remaining_seconds);
        if (remaining !== null)
            result[id] = remaining;
    }
    return result;
}

export function isPreschool(status) {
    return Boolean(status && status.managed && status.mode === MODE_PRESCHOOL);
}

/**
 * Development stand-in for kancild, read from the environment, used only
 * when no kancild is running on the system bus (see kancilClient.js):
 *
 *   KANCIL_MODE=preschool
 *   KANCIL_APPS=org.gnome.Calculator.desktop,org.gnome.clocks.desktop
 *   KANCIL_LIMIT_MINUTES=30
 *   KANCIL_SHOW_TIME_LEFT=0     (hide "Time left" on the top bar)
 *
 * Returns a status object, or null when the override is not set.
 */
export function devOverrideStatus(getenv) {
    let mode = getenv('KANCIL_MODE');
    if (mode !== MODE_PRESCHOOL && mode !== MODE_SCHOOL)
        return null;

    let apps = (getenv('KANCIL_APPS') || '')
        .split(',')
        .map(s => s.trim())
        .filter(s => s.length > 0)
        .map(s => (s.endsWith('.desktop') ? s : `${s}.desktop`));

    let minutes = toCount(getenv('KANCIL_LIMIT_MINUTES'));
    return {
        managed: true,
        mode,
        allowedApps: apps.length > 0 ? apps : null,
        remainingSeconds: minutes === null ? null : minutes * 60,
        budgetSeconds: minutes === null ? null : minutes * 60,
        canUse: true,
        onTimeUp: 'rest',
        showTimeLeft: getenv('KANCIL_SHOW_TIME_LEFT') !== '0',
        appNames: {},
        outsideHours: false,
        appsTimeUp: [],
        appRemaining: {},
    };
}

export function tileColors(index) {
    let n = TILE_COLORS.length;
    return TILE_COLORS[((index % n) + n) % n];
}

/**
 * Columns for the home grid: big tiles, at most 5 across, fewer on small
 * screens. @width is the usable home width in pixels.
 */
export function homeColumns(width, tileMinWidth = 200, maxColumns = 5) {
    if (!(width > 0))
        return 1;
    return Math.max(1, Math.min(maxColumns, Math.floor(width / tileMinWidth)));
}

/**
 * The order of the home tiles. Apps the child has moved keep the child's
 * order (@saved, a list of ids); apps never moved follow alphabetically by
 * name. @apps is a list of {id, name}. Returns the ids.
 */
export function orderHomeApps(apps, saved = []) {
    let known = new Map(apps.map(app => [app.id, app]));
    let ordered = [];
    for (let id of saved) {
        if (known.has(id) && !ordered.includes(id))
            ordered.push(id);
    }
    let rest = apps.filter(app => !ordered.includes(app.id))
        .sort((a, b) => String(a.name).localeCompare(String(b.name), undefined,
            {sensitivity: 'base'}) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return ordered.concat(rest.map(app => app.id));
}

/**
 * The order to save after the child moved a tile: the @shown ids, then the
 * saved ids of apps not on home right now (switched off by the parent), so
 * an app switched on again comes back to its old place.
 */
export function mergeHomeOrder(shown, saved = []) {
    return shown.concat(saved.filter(id => !shown.includes(id)));
}

/** The ids in a saved home order file's data; anything else is dropped. */
export function parseHomeOrder(data) {
    let order = data && Array.isArray(data.order) ? data.order : [];
    return [...new Set(order.filter(id => typeof id === 'string' && id))];
}

/** @list with the item at @from moved to @to (a new array). */
export function moveItem(list, from, to) {
    let result = [...list];
    if (from < 0 || from >= result.length)
        return result;
    to = Math.max(0, Math.min(result.length - 1, to));
    result.splice(to, 0, ...result.splice(from, 1));
    return result;
}

/** Top-left corner of home slot @index in a grid of @columns. */
export function slotPosition(index, {columns, tileWidth, tileHeight, gap}) {
    return [
        (index % columns) * (tileWidth + gap),
        Math.floor(index / columns) * (tileHeight + gap),
    ];
}

/**
 * The home slot under the point (@x, @y), in the grid's coordinates, clamped
 * to the @count slots there are.
 */
export function slotAt(x, y, {columns, tileWidth, tileHeight, gap, count}) {
    if (!(count > 0))
        return 0;
    let column = Math.max(0, Math.min(columns - 1, Math.floor(x / (tileWidth + gap))));
    let row = Math.max(0, Math.floor(y / (tileHeight + gap)));
    return Math.min(count - 1, row * columns + column);
}

/**
 * The apps the parent allowed on the preschool home (see orderHomeApps for
 * their order). Unknown or missing apps are skipped by the caller; this only
 * normalizes the list.
 */
export function homeAppIds(status) {
    if (!status || !Array.isArray(status.allowedApps))
        return [];
    let seen = new Set();
    let ids = [];
    for (let id of status.allowedApps) {
        let desktopId = id.endsWith('.desktop') ? id : `${id}.desktop`;
        if (!seen.has(desktopId)) {
            seen.add(desktopId);
            ids.push(desktopId);
        }
    }
    return ids;
}

// Display scale for children: everything 150% bigger (like Settings →
// Displays → Scale), when the screen mode supports it.
export const KANCIL_DISPLAY_SCALE = 1.5;

/**
 * The supported scale closest to @target (ties go to the smaller one, so a
 * small screen keeps enough room). Returns null when @supported is empty.
 */
export function pickScale(supported, target = KANCIL_DISPLAY_SCALE) {
    let best = null;
    for (let scale of supported || []) {
        if (!(scale > 0))
            continue;
        if (best === null ||
            Math.abs(scale - target) < Math.abs(best - target) - 1e-6 ||
            (Math.abs(Math.abs(scale - target) - Math.abs(best - target)) <= 1e-6 && scale < best))
            best = scale;
    }
    return best;
}

/**
 * New logical-monitor positions after a scale change, for Mutter's logical
 * layout mode. Monitors keep their arrangement: positions are scaled by
 * oldScale / newScale, which keeps edges touching when every monitor goes
 * from one scale to another.
 *
 * @param {Array<{x: number, y: number, scale: number}>} monitors - current
 * @param {Array<number>} newScales - the new scale of each, same order
 * @returns {Array<{x: number, y: number}>}
 */
export function rescaledPositions(monitors, newScales) {
    return monitors.map((m, i) => ({
        x: Math.round(m.x * m.scale / newScales[i]),
        y: Math.round(m.y * m.scale / newScales[i]),
    }));
}

/**
 * Size and position of the scrollbar thumb on the preschool home, from the
 * scroll view's adjustment. Returns null when everything fits (no scrolling,
 * so no scrollbar).
 *
 * @param {number} trackLength - the track's height in pixels
 * @param {{value: number, lower: number, upper: number, pageSize: number}} adj
 * @param {number} [minThumb=48] - smallest thumb, so it stays easy to see
 * @returns {{size: number, offset: number}|null}
 */
export function scrollThumb(trackLength, adj, minThumb = 48) {
    let range = adj.upper - adj.lower;
    if (!(trackLength > 0) || !(range > 0) || adj.pageSize >= range - 0.5)
        return null;
    let size = Math.max(Math.min(minThumb, trackLength),
        Math.round(trackLength * adj.pageSize / range));
    let maxValue = range - adj.pageSize;
    let fraction = Math.max(0, Math.min(1, (adj.value - adj.lower) / maxValue));
    return {size, offset: Math.round((trackLength - size) * fraction)};
}

/**
 * Whether GNOME's screen shield says nobody is using the screen: it has gone
 * dark (the shield is up after the session went idle) or it is locked. That
 * time is not screen time.
 *
 * @param {{active: boolean, locked: boolean}|null|undefined} shield
 */
export function isScreenOff(shield) {
    return Boolean(shield && (shield.active || shield.locked));
}

/**
 * Today's time left as {hours, minutes}, for "Time left: 3 min" on the top
 * bar; null without a daily limit, or when the parent hid it. Minutes are
 * rounded up, so "0 min" only shows when the time is really up.
 */
export function timeLeft(status) {
    if (!status || status.budgetSeconds === null || status.remainingSeconds === null)
        return null;
    if (status.showTimeLeft === false)
        return null;
    let minutes = Math.ceil(Math.max(0, status.remainingSeconds) / 60);
    return {hours: Math.floor(minutes / 60), minutes: minutes % 60};
}

/**
 * Whether an app name matches what a child typed in home's search box:
 * ignoring case, accents and extra spaces, every typed word is found in the
 * name ("kal" finds "Kalkulator", "foto ed" finds "Editor Foto").
 */
export function matchesSearch(name, query) {
    let fold = text => String(text ?? '').normalize('NFD')
        .replace(/[̀-ͯ]/g, '').toLowerCase();
    let words = fold(query).split(/\s+/).filter(w => w.length > 0);
    let haystack = fold(name);
    return words.every(word => haystack.includes(word));
}

/** How many apps preschool keeps open behind the one in front. */
export const MAX_BACKGROUND_APPS = 10;

/**
 * @recent (most recently in front first) with @appId moved to the front.
 */
export function touchRecent(recent, appId) {
    if (!appId)
        return [...recent];
    return [appId, ...recent.filter(id => id !== appId)];
}

/**
 * The apps to close when @frontId comes to the front, so that at most @max
 * other apps stay open behind it: the ones in front least recently. Apps
 * never seen in front count as the oldest.
 *
 * @param {string[]} running - ids of the apps with windows now
 * @param {string[]} recent - ids, most recently in front first
 */
export function appsToClose(running, recent, frontId, max = MAX_BACKGROUND_APPS) {
    let background = running.filter(id => id !== frontId);
    if (background.length <= max)
        return [];
    let rank = id => {
        let index = recent.indexOf(id);
        return index < 0 ? Infinity : index;
    };
    let byRecency = [...background].sort((a, b) => rank(a) - rank(b));
    return byRecency.slice(max);
}

// Wider scrollbars for small fingers, added to the child's GTK stylesheets
// (~/.config/gtk-{3,4}.0/gtk.css) between these markers while preschool is
// on; whatever else is in those files is kept.
export const GTK_CSS_BEGIN = '/* Kancil preschool: begin (added and removed by Kancil) */';
export const GTK_CSS_END = '/* Kancil preschool: end */';
export const GTK_SCROLLBAR_CSS = `scrollbar slider {
    min-width: 14px;
    min-height: 14px;
}`;

/** @text without Kancil's block (and the blank line before it). */
export function withoutKancilCss(text) {
    let start = text.indexOf(GTK_CSS_BEGIN);
    if (start < 0)
        return text;
    let end = text.indexOf(GTK_CSS_END, start);
    end = end < 0 ? text.length : end + GTK_CSS_END.length;
    let before = text.slice(0, start).replace(/\n*$/, '');
    let after = text.slice(end).replace(/^\n+/, '');
    if (!before)
        return after;
    return after ? `${before}\n\n${after}` : `${before}\n`;
}

/** @text with Kancil's block holding @css at the end (replacing an old one). */
export function withKancilCss(text, css) {
    let rest = withoutKancilCss(text).replace(/\n*$/, '');
    let block = `${GTK_CSS_BEGIN}\n${css}\n${GTK_CSS_END}\n`;
    return rest ? `${rest}\n\n${block}` : block;
}

// Whether a user service (xdg-desktop-portal) belongs to a previous session
// of this account: it is running, starting or stopping, and began starting
// before this shell did. @unit is {activeState, startedAt}, @shellStartedAt
// the shell's own start; both on systemd's monotonic clock. An inactive or
// failed unit is fine: D-Bus starts it again on demand, for this session.
export function isLeftoverUnit(unit, shellStartedAt) {
    if (!unit || unit.activeState === 'inactive' || unit.activeState === 'failed')
        return false;
    return Boolean(shellStartedAt) && unit.startedAt > 0 && unit.startedAt < shellStartedAt;
}

// ---- network indicator (preschool top bar) ---------------------------------

// GNOME's signal-strength icon names for a Wi-Fi strength (0-100).
export function signalLevel(strength) {
    if (strength >= 80)
        return 'excellent';
    if (strength >= 55)
        return 'good';
    if (strength >= 30)
        return 'ok';
    if (strength >= 5)
        return 'weak';
    return 'none';
}

// The top bar's network icon. @state: {kind: 'wifi' | 'ethernet' | 'other'
// | 'none', connecting, strength, hasWifi, wifiEnabled}.
export function networkIcon({kind, connecting, strength, hasWifi, wifiEnabled}) {
    if (kind === 'wifi') {
        return connecting ? 'network-wireless-acquiring-symbolic'
            : `network-wireless-signal-${signalLevel(strength ?? 0)}-symbolic`;
    }
    if (kind === 'ethernet' || kind === 'other')
        return connecting ? 'network-wired-acquiring-symbolic' : 'network-wired-symbolic';
    if (hasWifi)
        return wifiEnabled ? 'network-wireless-offline-symbolic' : 'network-wireless-disabled-symbolic';
    return 'network-wired-disconnected-symbolic';
}

// The Wi-Fi networks to list from the access points seen: one per name
// (the strongest), hidden networks (no name) left out, the one in use
// first, then by strength. @points: [{ssid, strength, ...}].
export function wifiNetworks(points, activeSsid = null, max = 12) {
    let best = new Map();
    for (let point of points) {
        if (!point.ssid)
            continue;
        let seen = best.get(point.ssid);
        if (!seen || point.strength > seen.strength)
            best.set(point.ssid, point);
    }
    return [...best.values()]
        .sort((a, b) => (b.ssid === activeSsid) - (a.ssid === activeSsid) ||
            b.strength - a.strength || a.ssid.localeCompare(b.ssid))
        .slice(0, max);
}
