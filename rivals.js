/* rivals.js
 *
 * Praya and Kancil (Praya for children) both take over the top bar, the
 * panel and the start button, so only one of them may be on at a time.
 * Turning one on turns the other off; this module decides which. The same
 * file is in both extensions.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

export const PRAYA_UUIDS = ['praya@blankonlinux.id', 'praya-generic@blankonlinux.id'];
export const KANCIL_UUIDS = ['kancil@blankonlinux.id', 'kancil-generic@blankonlinux.id'];

/** The extensions that cannot be on together with @uuid. */
export function rivalsOf(uuid) {
    if (PRAYA_UUIDS.includes(uuid))
        return [...KANCIL_UUIDS, ...PRAYA_UUIDS.filter(u => u !== uuid)];
    if (KANCIL_UUIDS.includes(uuid))
        return [...PRAYA_UUIDS, ...KANCIL_UUIDS.filter(u => u !== uuid)];
    return [];
}

/**
 * Which of @self and its @rivals to turn off, given the org.gnome.shell
 * enabled-extensions list @enabled (and disabled-extensions, @disabled: GNOME
 * treats an extension in both as off). GNOME adds an extension to the end of
 * enabled-extensions when it is turned on, so the one furthest down was
 * chosen last: it stays on and the others are turned off.
 */
export function extensionsToDisable(enabled, self, rivals, disabled = []) {
    let off = Array.isArray(disabled) ? disabled : [];
    let list = (Array.isArray(enabled) ? enabled : []).filter(uuid => !off.includes(uuid));
    let selfIndex = list.lastIndexOf(self);
    let present = rivals.filter(uuid => uuid !== self && list.includes(uuid));
    if (selfIndex < 0 || present.length === 0)
        return [];
    let newest = [self, ...present].reduce((a, b) =>
        list.lastIndexOf(b) > list.lastIndexOf(a) ? b : a);
    return [self, ...present].filter(uuid => uuid !== newest);
}
