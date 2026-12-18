/* rivals.test.js
 *
 * Unit tests for rivals.js. Run with `node --test` or `make test`.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { extensionsToDisable, rivalsOf } from './rivals.js';

const PRAYA = 'praya@blankonlinux.id';
const KANCIL = 'kancil@blankonlinux.id';

test('rivalsOf', () => {
    assert.deepEqual(rivalsOf(KANCIL),
        ['praya@blankonlinux.id', 'praya-generic@blankonlinux.id', 'kancil-generic@blankonlinux.id']);
    assert.deepEqual(rivalsOf(PRAYA),
        ['kancil@blankonlinux.id', 'kancil-generic@blankonlinux.id', 'praya-generic@blankonlinux.id']);
    assert.deepEqual(rivalsOf('other@example.com'), []);
});

test('the one turned on last stays on', () => {
    // Kancil was turned on after Praya: Praya goes off, whichever asks.
    let enabled = ['dock@example.com', PRAYA, 'x@example.com', KANCIL];
    assert.deepEqual(extensionsToDisable(enabled, KANCIL, rivalsOf(KANCIL)), [PRAYA]);
    assert.deepEqual(extensionsToDisable(enabled, PRAYA, rivalsOf(PRAYA)), [PRAYA]);
    // And the other way round.
    enabled = [KANCIL, PRAYA];
    assert.deepEqual(extensionsToDisable(enabled, KANCIL, rivalsOf(KANCIL)), [KANCIL]);
    assert.deepEqual(extensionsToDisable(enabled, PRAYA, rivalsOf(PRAYA)), [KANCIL]);
});

test('nothing to do alone', () => {
    assert.deepEqual(extensionsToDisable([KANCIL, 'dock@example.com'], KANCIL, rivalsOf(KANCIL)), []);
    assert.deepEqual(extensionsToDisable([PRAYA], KANCIL, rivalsOf(KANCIL)), []);
    assert.deepEqual(extensionsToDisable(null, KANCIL, rivalsOf(KANCIL)), []);
});

test('several rivals: all but the newest go', () => {
    let generic = 'praya-generic@blankonlinux.id';
    assert.deepEqual(extensionsToDisable([PRAYA, KANCIL, generic], KANCIL, rivalsOf(KANCIL)),
        [KANCIL, PRAYA]);
});

test('an extension also in disabled-extensions counts as off', () => {
    // Praya is further down, but GNOME keeps it off: Kancil stays.
    assert.deepEqual(extensionsToDisable([KANCIL, PRAYA], KANCIL, rivalsOf(KANCIL), [PRAYA]), []);
    assert.deepEqual(extensionsToDisable([KANCIL, PRAYA], PRAYA, rivalsOf(PRAYA), [PRAYA]), []);
    assert.deepEqual(extensionsToDisable([PRAYA, KANCIL], KANCIL, rivalsOf(KANCIL), null), [PRAYA]);
});
