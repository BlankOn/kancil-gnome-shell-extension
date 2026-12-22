/* constants.js
 *
 * Shared constants for Kancil extension
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
import GLib from 'gi://GLib';

// Version
export const VERSION = '0.1.21';

// Panel dimensions
export const PANEL_WIDTH = 325;
export const HEADER_HEIGHT = 50;
export const ANIMATION_DURATION = 200;
export const MARGIN_LEFT = 8;
export const MARGIN_TOP = 8;
export const MARGIN_BOTTOM = 8;
export const MARGIN_BOTTOM_BAR = 16;

// Delay before the context menu re-opens for a new item after being closed
// while it was covering the clicked item. Gives a visible "blink" so the
// menu appears to move rather than silently stay in place.
export const CONTEXT_MENU_BLINK_MS = 120;

// How long to wait after the last keystroke before querying GNOME Shell's
// search providers. Coalesces typing into a single provider fan-out so every
// keypress does not spawn a fresh set of D-Bus calls (and autostart attempts).
// Mirrors the overview's own debounce.
export const SEARCH_DEBOUNCE_MS = 150;

// Chatbot dimensions
export const CHATBOT_PANEL_WIDTH = 400;
export const CHATBOT_HEADER_HEIGHT = 60;
export const CHATBOT_INPUT_HEIGHT = 80;

// File paths
export const FAVOURITES_FILE = GLib.build_filenamev([GLib.get_user_config_dir(), 'kancil', 'favourites.json']);
export const CHATBOT_SETTINGS_FILE = GLib.build_filenamev([GLib.get_user_config_dir(), 'kancil', 'chatbot.json']);

// AI Providers configuration (defined in the pure chatbotEndpoint.js so it
// can be unit tested with plain Node).
export { PROVIDERS } from './chatbotEndpoint.js';
