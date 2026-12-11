/* kancilMode.js
 *
 * Pure helpers for Kancil, the children's mode of Praya. The parental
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

// Remaining-time share below which the time bar turns amber, then red.
export const TIME_LOW_FRACTION = 0.25;
export const TIME_VERY_LOW_FRACTION = 0.1;

const UNMANAGED = Object.freeze({
    managed: false,
    mode: null,
    allowedApps: null,
    remainingSeconds: null,
    budgetSeconds: null,
    canUse: true,
    onTimeUp: 'rest',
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
        outsideHours: data.within_allowed_hours === false,
        // Apps whose own daily time is used up, and the time left of apps
        // with their own limit (seconds).
        appsTimeUp: Array.isArray(data.apps_time_up)
            ? data.apps_time_up.filter(id => typeof id === 'string') : [],
        appRemaining: parseAppRemaining(data.apps),
    };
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
 *   PRAYA_KANCIL_MODE=preschool
 *   PRAYA_KANCIL_APPS=org.gnome.Calculator.desktop,org.gnome.clocks.desktop
 *   PRAYA_KANCIL_LIMIT_MINUTES=30
 *
 * Returns a status object, or null when the override is not set.
 */
export function devOverrideStatus(getenv) {
    let mode = getenv('PRAYA_KANCIL_MODE');
    if (mode !== MODE_PRESCHOOL && mode !== MODE_SCHOOL)
        return null;

    let apps = (getenv('PRAYA_KANCIL_APPS') || '')
        .split(',')
        .map(s => s.trim())
        .filter(s => s.length > 0)
        .map(s => (s.endsWith('.desktop') ? s : `${s}.desktop`));

    let minutes = toCount(getenv('PRAYA_KANCIL_LIMIT_MINUTES'));
    return {
        managed: true,
        mode,
        allowedApps: apps.length > 0 ? apps : null,
        remainingSeconds: minutes === null ? null : minutes * 60,
        budgetSeconds: minutes === null ? null : minutes * 60,
        canUse: true,
        onTimeUp: 'rest',
        outsideHours: false,
        appsTimeUp: [],
        appRemaining: {},
    };
}

/**
 * Share of today's screen time still left, 0..1, for the sun-to-moon bar.
 * null when there is no daily limit (the bar is then hidden).
 */
export function remainingFraction(status) {
    if (!status || status.budgetSeconds === null || status.remainingSeconds === null)
        return null;
    if (status.budgetSeconds <= 0)
        return 0;
    return Math.max(0, Math.min(1, status.remainingSeconds / status.budgetSeconds));
}

/** 'ok', 'low' or 'very-low', to colour the time bar. */
export function timeLevel(fraction) {
    if (fraction === null || fraction === undefined)
        return 'ok';
    if (fraction <= TIME_VERY_LOW_FRACTION)
        return 'very-low';
    if (fraction <= TIME_LOW_FRACTION)
        return 'low';
    return 'ok';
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
 * The apps shown on the preschool home, in the parent's order. Unknown or
 * missing apps are skipped by the caller; this only normalizes the list.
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
