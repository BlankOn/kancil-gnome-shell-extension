/* kancilMode.test.js
 *
 * Unit tests for the pure Kancil helpers. Run with `node --test` or
 * `make test`.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    networkIcon,
    signalLevel,
    wifiNetworks,
    isLeftoverUnit,
    isScreenOff,
    withKancilCss,
    withoutKancilCss,
    GTK_CSS_BEGIN,
    appsToClose,
    touchRecent,
    MAX_BACKGROUND_APPS,
    matchesSearch,
    timeLeft,
    TILE_COLORS,
    devOverrideStatus,
    homeAppIds,
    pickScale,
    rescaledPositions,
    scrollThumb,
    homeColumns,
    isPreschool,
    mergeHomeOrder,
    moveItem,
    orderHomeApps,
    parseHomeOrder,
    slotAt,
    slotPosition,
    parseKancilStatus,
    tileColors,
} from './kancilMode.js';

const PRESCHOOL_REPLY = JSON.stringify({
    user: 'ani',
    managed: true,
    mode: 'preschool',
    allowed_apps: ['org.gnome.Calculator.desktop', 'tuxpaint.desktop'],
    blocked_apps: [],
    daily_limit_seconds: 3600,
    extra_seconds: 600,
    used_seconds: 1200,
    remaining_seconds: 3000,
    can_use: true,
    on_time_up: 'rest',
    apps: {'tuxpaint.desktop': {limit_seconds: 600, remaining_seconds: 0},
        'org.gnome.Calculator.desktop': {limit_seconds: 900, remaining_seconds: 300}},
    apps_time_up: ['tuxpaint.desktop'],
});

test('parseKancilStatus reads a preschool reply', () => {
    assert.deepEqual(parseKancilStatus(PRESCHOOL_REPLY), {
        managed: true,
        mode: 'preschool',
        allowedApps: ['org.gnome.Calculator.desktop', 'tuxpaint.desktop'],
        remainingSeconds: 3000,
        budgetSeconds: 4200,
        canUse: true,
        onTimeUp: 'rest',
        showTimeLeft: true,
        appNames: {},
        outsideHours: false,
        appsTimeUp: ['tuxpaint.desktop'],
        appRemaining: {'tuxpaint.desktop': 0, 'org.gnome.Calculator.desktop': 300},
    });
});

test('parseKancilStatus falls back to unmanaged on anything odd', () => {
    for (let raw of [null, '', '{broken', '[]', '{"managed": false}',
        '{"managed": true, "mode": "toddler"}', 42]) {
        let status = parseKancilStatus(raw);
        assert.equal(status.managed, false, `for ${raw}`);
        assert.equal(status.canUse, true);
        assert.equal(isPreschool(status), false);
    }
});

test('parseKancilStatus handles no limit and junk numbers', () => {
    let status = parseKancilStatus({
        managed: true, mode: 'school', allowed_apps: null,
        daily_limit_seconds: null, remaining_seconds: null, can_use: true,
    });
    assert.equal(status.budgetSeconds, null);
    assert.equal(status.remainingSeconds, null);
    assert.equal(status.allowedApps, null);

    let junk = parseKancilStatus({
        managed: true, mode: 'school', daily_limit_seconds: 'x',
        remaining_seconds: -5, allowed_apps: ['ok.desktop', 3, ''],
    });
    assert.equal(junk.budgetSeconds, null);
    assert.equal(junk.remainingSeconds, null);
    assert.deepEqual(junk.allowedApps, ['ok.desktop']);
});

test('can_use false is kept', () => {
    let status = parseKancilStatus({managed: true, mode: 'school', can_use: false});
    assert.equal(status.canUse, false);
});

test('isPreschool', () => {
    assert.equal(isPreschool(parseKancilStatus(PRESCHOOL_REPLY)), true);
    assert.equal(isPreschool({managed: true, mode: 'school'}), false);
    assert.equal(isPreschool(null), false);
});

test('devOverrideStatus reads the environment', () => {
    let env = {
        KANCIL_MODE: 'preschool',
        KANCIL_APPS: ' org.gnome.Calculator , tuxpaint.desktop,, ',
        KANCIL_LIMIT_MINUTES: '30',
    };
    let status = devOverrideStatus(key => env[key] ?? null);
    assert.deepEqual(status, {
        managed: true,
        mode: 'preschool',
        allowedApps: ['org.gnome.Calculator.desktop', 'tuxpaint.desktop'],
        remainingSeconds: 1800,
        budgetSeconds: 1800,
        canUse: true,
        onTimeUp: 'rest',
        showTimeLeft: true,
        appNames: {},
        outsideHours: false,
        appsTimeUp: [],
        appRemaining: {},
    });

    assert.equal(devOverrideStatus(() => null), null);
    assert.equal(devOverrideStatus(key => (key === 'KANCIL_MODE' ? 'other' : null)), null);
    let noLimit = devOverrideStatus(key => (key === 'KANCIL_MODE' ? 'school' : null));
    assert.equal(noLimit.budgetSeconds, null);
    assert.equal(noLimit.allowedApps, null);
});

test('tileColors cycles through the palette', () => {
    assert.deepEqual(tileColors(0), TILE_COLORS[0]);
    assert.deepEqual(tileColors(TILE_COLORS.length + 2), TILE_COLORS[2]);
    assert.deepEqual(tileColors(-1), TILE_COLORS[TILE_COLORS.length - 1]);
});

test('homeColumns keeps tiles big', () => {
    assert.equal(homeColumns(0), 1);
    assert.equal(homeColumns(150), 1);
    assert.equal(homeColumns(800), 4);
    assert.equal(homeColumns(1900), 5);
    assert.equal(homeColumns(NaN), 1);
});

test('homeAppIds normalizes and deduplicates', () => {
    assert.deepEqual(homeAppIds({allowedApps: ['a', 'a.desktop', 'b.desktop']}),
        ['a.desktop', 'b.desktop']);
    assert.deepEqual(homeAppIds({allowedApps: null}), []);
    assert.deepEqual(homeAppIds(null), []);
});

test('pickScale picks the supported scale closest to 150%', () => {
    assert.equal(pickScale([1, 1.25, 1.3333333730697632, 1.5, 2]), 1.5);
    assert.equal(pickScale([1, 1.25, 1.3333333730697632]), 1.3333333730697632);
    assert.equal(pickScale([1, 1.25, 1.75, 2]), 1.25);
    assert.equal(pickScale([1]), 1);
    assert.equal(pickScale([]), null);
    assert.equal(pickScale(null), null);
    assert.equal(pickScale([1, 2], 1.5), 1);
});

test('rescaledPositions keeps monitors side by side', () => {
    assert.deepEqual(rescaledPositions(
        [{x: 0, y: 0, scale: 1}, {x: 1920, y: 0, scale: 1}], [1.5, 1.5]),
    [{x: 0, y: 0}, {x: 1280, y: 0}]);
    assert.deepEqual(rescaledPositions(
        [{x: 0, y: 0, scale: 1.5}, {x: 0, y: 720, scale: 1.5}], [1, 1]),
    [{x: 0, y: 0}, {x: 0, y: 1080}]);
});

test('scrollThumb', () => {
    assert.equal(scrollThumb(400, {value: 0, lower: 0, upper: 500, pageSize: 500}), null);
    assert.equal(scrollThumb(0, {value: 0, lower: 0, upper: 1000, pageSize: 500}), null);
    assert.deepEqual(scrollThumb(400, {value: 0, lower: 0, upper: 1000, pageSize: 500}),
        {size: 200, offset: 0});
    assert.deepEqual(scrollThumb(400, {value: 500, lower: 0, upper: 1000, pageSize: 500}),
        {size: 200, offset: 200});
    assert.deepEqual(scrollThumb(400, {value: 250, lower: 0, upper: 1000, pageSize: 500}),
        {size: 200, offset: 100});
    // Very long list: the thumb keeps a usable size.
    assert.deepEqual(scrollThumb(400, {value: 0, lower: 0, upper: 100000, pageSize: 500}),
        {size: 48, offset: 0});
    // Overscroll is clamped.
    assert.deepEqual(scrollThumb(400, {value: 900, lower: 0, upper: 1000, pageSize: 500}),
        {size: 200, offset: 200});
});

test('on_time_up logout and junk per-app data', () => {
    let status = parseKancilStatus({managed: true, mode: 'school', on_time_up: 'logout',
        apps: {'a.desktop': {remaining_seconds: 'x'}, 'b.desktop': null}, apps_time_up: [1, 'b.desktop']});
    assert.equal(status.onTimeUp, 'logout');
    assert.deepEqual(status.appRemaining, {});
    assert.deepEqual(status.appsTimeUp, ['b.desktop']);
});

test('orderHomeApps: child order first, the rest by name', () => {
    let apps = [{id: 'z', name: 'zebra'}, {id: 'c', name: 'Clock'},
        {id: 'a', name: 'apple'}, {id: 'b', name: 'Bear'}];
    assert.deepEqual(orderHomeApps(apps), ['a', 'b', 'c', 'z']);
    assert.deepEqual(orderHomeApps(apps, ['z', 'gone', 'c', 'z']), ['z', 'c', 'a', 'b']);
});

test('mergeHomeOrder keeps the places of hidden apps', () => {
    assert.deepEqual(mergeHomeOrder(['b', 'a'], ['a', 'x', 'b']), ['b', 'a', 'x']);
});

test('parseHomeOrder', () => {
    assert.deepEqual(parseHomeOrder({order: ['a', 1, '', 'b', 'a']}), ['a', 'b']);
    assert.deepEqual(parseHomeOrder(null), []);
    assert.deepEqual(parseHomeOrder({order: 'a'}), []);
});

test('moveItem', () => {
    assert.deepEqual(moveItem(['a', 'b', 'c', 'd'], 0, 2), ['b', 'c', 'a', 'd']);
    assert.deepEqual(moveItem(['a', 'b', 'c', 'd'], 3, 0), ['d', 'a', 'b', 'c']);
    assert.deepEqual(moveItem(['a', 'b'], 0, 9), ['b', 'a']);
    assert.deepEqual(moveItem(['a', 'b'], 5, 0), ['a', 'b']);
});

test('slotPosition and slotAt', () => {
    let grid = {columns: 3, tileWidth: 100, tileHeight: 80, gap: 20, count: 7};
    assert.deepEqual(slotPosition(0, grid), [0, 0]);
    assert.deepEqual(slotPosition(4, grid), [120, 100]);
    assert.equal(slotAt(50, 40, grid), 0);
    assert.equal(slotAt(250, 150, grid), 5);
    assert.equal(slotAt(-30, -30, grid), 0);
    assert.equal(slotAt(999, 40, grid), 2);
    // Past the last tile: the last slot.
    assert.equal(slotAt(250, 250, grid), 6);
    assert.equal(slotAt(0, 0, {...grid, count: 0}), 0);
});

test('isScreenOff: dark or locked screen is not screen time', () => {
    assert.equal(isScreenOff(null), false);
    assert.equal(isScreenOff(undefined), false);
    assert.equal(isScreenOff({active: false, locked: false}), false);
    assert.equal(isScreenOff({active: true, locked: false}), true);
    assert.equal(isScreenOff({active: false, locked: true}), true);
});

test('timeLeft: minutes rounded up, with hours', () => {
    assert.equal(timeLeft(null), null);
    assert.equal(timeLeft({budgetSeconds: null, remainingSeconds: null}), null);
    assert.deepEqual(timeLeft({budgetSeconds: 3600, remainingSeconds: 150}), {hours: 0, minutes: 3});
    assert.deepEqual(timeLeft({budgetSeconds: 3600, remainingSeconds: 180}), {hours: 0, minutes: 3});
    assert.deepEqual(timeLeft({budgetSeconds: 3600, remainingSeconds: 1}), {hours: 0, minutes: 1});
    assert.deepEqual(timeLeft({budgetSeconds: 3600, remainingSeconds: 0}), {hours: 0, minutes: 0});
    assert.deepEqual(timeLeft({budgetSeconds: 9000, remainingSeconds: 4800}), {hours: 1, minutes: 20});
    assert.deepEqual(timeLeft({budgetSeconds: 9000, remainingSeconds: 7200}), {hours: 2, minutes: 0});
});

test('timeLeft: hidden when the parent turned it off', () => {
    assert.equal(timeLeft({budgetSeconds: 3600, remainingSeconds: 150, showTimeLeft: false}), null);
    assert.deepEqual(timeLeft({budgetSeconds: 3600, remainingSeconds: 150, showTimeLeft: true}),
        {hours: 0, minutes: 3});
});

test('parseKancilStatus: show_time_left defaults to shown', () => {
    let base = {managed: true, mode: 'preschool', allowed_apps: []};
    assert.equal(parseKancilStatus(base).showTimeLeft, true);
    assert.equal(parseKancilStatus({...base, show_time_left: false}).showTimeLeft, false);
    assert.equal(parseKancilStatus({...base, show_time_left: true}).showTimeLeft, true);
});

test('matchesSearch: case, accents and words', () => {
    assert.equal(matchesSearch('Kalkulator', 'kal'), true);
    assert.equal(matchesSearch('Kalkulator', 'KALK'), true);
    assert.equal(matchesSearch('Editor Foto', 'foto ed'), true);
    assert.equal(matchesSearch('Éditeur', 'edit'), true);
    assert.equal(matchesSearch('Jam', 'kal'), false);
    assert.equal(matchesSearch('Jam', '   '), true);
    assert.equal(matchesSearch('Jam', ''), true);
    assert.equal(matchesSearch(null, 'a'), false);
});

test('touchRecent moves an app to the front', () => {
    assert.deepEqual(touchRecent([], 'a'), ['a']);
    assert.deepEqual(touchRecent(['a', 'b', 'c'], 'c'), ['c', 'a', 'b']);
    assert.deepEqual(touchRecent(['a', 'b'], null), ['a', 'b']);
});

test('appsToClose keeps the 10 most recent apps behind the front one', () => {
    let ids = Array.from({length: 12}, (_, i) => `app${i}`);
    // app0 was in front most recently, app11 longest ago.
    assert.deepEqual(appsToClose(ids.slice(0, 11), ids, 'app0'), []);
    assert.deepEqual(appsToClose(ids, ids, 'new'), ['app10', 'app11']);
    assert.deepEqual(appsToClose(ids, ids, 'app0'), ['app11']);
    // Never in front (opened some other way): closed first.
    assert.deepEqual(appsToClose([...ids.slice(0, 10), 'stray'], ids, 'new'), ['stray']);
    assert.equal(MAX_BACKGROUND_APPS, 10);
    assert.deepEqual(appsToClose(['a', 'b', 'c'], ['a', 'b', 'c'], 'x', 2), ['c']);
});

test('withKancilCss / withoutKancilCss keep the rest of gtk.css', () => {
    let css = 'scrollbar slider { min-width: 14px; }';
    let added = withKancilCss('', css);
    assert.ok(added.startsWith(GTK_CSS_BEGIN));
    assert.equal(withoutKancilCss(added), '');

    let own = 'window { color: red; }\n';
    let both = withKancilCss(own, css);
    assert.ok(both.startsWith('window { color: red; }\n\n' + GTK_CSS_BEGIN));
    assert.equal(withoutKancilCss(both), own);
    // Added twice: still one block.
    assert.equal(withKancilCss(both, css), both);
    assert.equal(withoutKancilCss('nothing of ours\n'), 'nothing of ours\n');
});

test('parseKancilStatus: app_names', () => {
    let base = {managed: true, mode: 'preschool', allowed_apps: []};
    assert.deepEqual(parseKancilStatus(base).appNames, {});
    assert.deepEqual(parseKancilStatus({...base, app_names: {'drawy.desktop': ' Menggambar ',
        'x.desktop': '', 'y.desktop': 3}}).appNames, {'drawy.desktop': 'Menggambar'});
    assert.deepEqual(parseKancilStatus({...base, app_names: ['a']}).appNames, {});
});

test('isLeftoverUnit: a portal from before this shell is left over', () => {
    const shell = 5_000_000;
    // Started at logout, before this shell; still starting or running.
    assert.equal(isLeftoverUnit({activeState: 'activating', startedAt: 4_000_000}, shell), true);
    assert.equal(isLeftoverUnit({activeState: 'active', startedAt: 4_000_000}, shell), true);
    // Started by this session.
    assert.equal(isLeftoverUnit({activeState: 'active', startedAt: 6_000_000}, shell), false);
    assert.equal(isLeftoverUnit({activeState: 'activating', startedAt: 6_000_000}, shell), false);
    // Not running: D-Bus starts it again when needed.
    assert.equal(isLeftoverUnit({activeState: 'inactive', startedAt: 4_000_000}, shell), false);
    assert.equal(isLeftoverUnit({activeState: 'failed', startedAt: 4_000_000}, shell), false);
    // Unknown times: leave it alone.
    assert.equal(isLeftoverUnit({activeState: 'active', startedAt: 0}, shell), false);
    assert.equal(isLeftoverUnit({activeState: 'active', startedAt: 4_000_000}, 0), false);
    assert.equal(isLeftoverUnit(null, shell), false);
});

test('signalLevel follows GNOME\'s steps', () => {
    assert.equal(signalLevel(100), 'excellent');
    assert.equal(signalLevel(60), 'good');
    assert.equal(signalLevel(40), 'ok');
    assert.equal(signalLevel(10), 'weak');
    assert.equal(signalLevel(0), 'none');
});

test('networkIcon: Wi-Fi, cable, connecting, offline', () => {
    assert.equal(networkIcon({kind: 'wifi', strength: 90}), 'network-wireless-signal-excellent-symbolic');
    assert.equal(networkIcon({kind: 'wifi', connecting: true}), 'network-wireless-acquiring-symbolic');
    assert.equal(networkIcon({kind: 'ethernet'}), 'network-wired-symbolic');
    assert.equal(networkIcon({kind: 'ethernet', connecting: true}), 'network-wired-acquiring-symbolic');
    assert.equal(networkIcon({kind: 'none', hasWifi: true, wifiEnabled: true}), 'network-wireless-offline-symbolic');
    assert.equal(networkIcon({kind: 'none', hasWifi: true, wifiEnabled: false}), 'network-wireless-disabled-symbolic');
    assert.equal(networkIcon({kind: 'none', hasWifi: false}), 'network-wired-disconnected-symbolic');
});

test('wifiNetworks: one per name, current first, then strongest', () => {
    const list = wifiNetworks([
        {ssid: 'Rumah', strength: 40},
        {ssid: 'Rumah', strength: 70},
        {ssid: '', strength: 99},
        {ssid: 'Kantor', strength: 90},
        {ssid: 'Tetangga', strength: 20},
    ], 'Tetangga');
    assert.deepEqual(list.map(n => [n.ssid, n.strength]),
        [['Tetangga', 20], ['Kantor', 90], ['Rumah', 70]]);
    assert.equal(wifiNetworks([{ssid: 'a', strength: 1}, {ssid: 'b', strength: 2}], null, 1).length, 1);
});
