#!/usr/bin/env python3
"""Kancil Control Center: parental controls for Kancil (the BlankOn desktop for children).

Parents run it inside the child's session: from Kancil's menu, or with a long
press on the child's name on the preschool home. It talks to kancild, the
Kancil system service, which keeps the settings and enforces them.

There is no password until the parent sets one in the first-run setup; from
then on it asks for that parent PIN (never the account password, which is the
child's). A forgotten PIN is reset from a terminal: sudo kancilctl reset-pin.

Run with KANCIL_BUS=session to talk to a development kancild on the
session bus (python3 -m kancil.daemon --session).

SPDX-License-Identifier: GPL-2.0-or-later
"""

import datetime
import faulthandler
import gettext
import json
import locale
import math
import os
import re
import sys
import traceback

import gi
gi.require_version('Gtk', '4.0')
gi.require_version('Adw', '1')
from gi.repository import Adw, Gdk, Gio, GLib, Gtk  # noqa: E402

import kancil_control as kc  # noqa: E402

APP_ID = 'id.blankonlinux.KancilControlCenter'
# Warsi, the BlankOn app store: parents install more apps with it. Like the
# Control Center, kancild never stops it nor counts time in it.
WARSI_ID = 'id.blankonlinux.warsi.desktop'
BUS_NAME = 'id.blankonlinux.Kancil'
OBJECT_PATH = '/id/blankonlinux/Kancil'
INTERFACE = 'id.blankonlinux.Kancil1'

# Translations (same pattern as kancil-preferences.py).
try:
    locale.setlocale(locale.LC_ALL, '')
except locale.Error:
    pass
_script_dir = os.path.dirname(os.path.abspath(__file__))
try:
    _ = gettext.translation('kancil', localedir=os.path.join(_script_dir, 'locale')).gettext
except FileNotFoundError:
    _ = gettext.NullTranslations().gettext

# Per-app limit choices (minutes); None is "no limit", 0 "not today".
APP_LIMIT_CHOICES = [None, 0, 15, 30, 45, 60, 90, 120]
SAVE_DELAY_MS = 500
DASHBOARD_REFRESH_SECONDS = 60
CHART_COLOR = (0.498, 0.467, 0.867)   # #7F77DD
CHART_MUTED = (0.5, 0.5, 0.5)


def fmt_duration(seconds):
    hours, minutes = kc.split_duration(seconds)
    if hours:
        return _('%d h %d min') % (hours, minutes)
    return _('%d min') % minutes


def first_name():
    name = (GLib.get_real_name() or '').strip().split(' ')[0]
    return GLib.get_user_name() if not name or name == 'Unknown' else name


# ---------------------------------------------------------------------------
# kancild client
# ---------------------------------------------------------------------------
class KancilError(Exception):
    def __init__(self, message):
        # "GDBus.Error:id.blankonlinux.Kancil1.Error.PinRequired: the parent PIN …"
        match = re.match(r'^GDBus\.Error:[\w.]*\.Error\.(\w+): (.*)$', message, re.S)
        self.code = match.group(1) if match else None
        super().__init__(match.group(2) if match else message)


class Kancil:
    def __init__(self):
        bus_type = (Gio.BusType.SESSION if os.environ.get('KANCIL_BUS') == 'session'
                    else Gio.BusType.SYSTEM)
        self.bus = Gio.bus_get_sync(bus_type, None)
        self.user = GLib.get_user_name()

    def call(self, method, signature=None, values=(), reply=None):
        try:
            result = self.bus.call_sync(
                BUS_NAME, OBJECT_PATH, INTERFACE, method,
                GLib.Variant(signature, values) if signature else None,
                GLib.VariantType(reply) if reply else None,
                Gio.DBusCallFlags.NONE, 30000, None)
        except GLib.Error as e:
            raise KancilError(e.message) from None
        return result.unpack() if reply else None

    def json(self, method, signature=None, values=()):
        return json.loads(self.call(method, signature, values, '(s)')[0])

    def auth_state(self):
        return self.json('GetAuthState')

    def unlock(self, pin):
        return self.call('Unlock', '(s)', (pin,), '(b)')[0]

    def set_pin(self, pin):
        self.call('SetPin', '(s)', (pin,))

    def status(self):
        return self.json('GetUserStatus', '(s)', (self.user,))

    def policy(self):
        return self.json('GetPolicy', '(s)', (self.user,))

    def set_policy(self, policy):
        # Older kancild rejects keys it does not know: leave out saved_modes
        # (0.2.1) when empty, and show_time_left (0.2.4) when it is the
        # default.
        if not policy.get('saved_modes'):
            policy = {k: v for k, v in policy.items() if k != 'saved_modes'}
        if policy.get('show_time_left', True) is True:
            policy = {k: v for k, v in policy.items() if k != 'show_time_left'}
        if not policy.get('app_names'):  # kancild before 0.2.9
            policy = {k: v for k, v in policy.items() if k != 'app_names'}
        self.call('SetPolicy', '(ss)', (self.user, json.dumps(policy)))

    def remove_policy(self):
        self.call('RemovePolicy', '(s)', (self.user,))

    def usage(self, days):
        return self.json('GetUsage', '(su)', (self.user, days))

    def touchscreen(self):
        """{"present", "enabled"} for the computer, or None with a kancild
        before 0.2.8 (no touchscreen switch)."""
        try:
            return self.json('GetTouchscreen')
        except KancilError:
            return None

    def set_touchscreen(self, enabled):
        self.call('SetTouchscreen', '(b)', (enabled,))

    def grant(self, minutes):
        self.call('GrantExtraTime', '(su)', (self.user, minutes))

    def reset_usage(self):
        self.call('ResetUsage', '(s)', (self.user,))


# ---------------------------------------------------------------------------
# Installed apps
# ---------------------------------------------------------------------------
class AppEntry:
    def __init__(self, info):
        self.id = info.get_id()
        self.name = info.get_display_name() or info.get_name() or self.id
        self.icon = info.get_icon()


def installed_apps():
    apps = {}
    for info in Gio.AppInfo.get_all():
        if not info.should_show() or not info.get_id():
            continue
        if info.get_id() in (APP_ID + '.desktop', WARSI_ID):
            continue  # The parents' tools, always allowed.
        apps[info.get_id()] = AppEntry(info)
    return apps


def app_image(entry, size=32):
    image = Gtk.Image.new_from_gicon(entry.icon) if entry and entry.icon else \
        Gtk.Image.new_from_icon_name('application-x-executable-symbolic')
    image.set_pixel_size(size)
    return image


# ---------------------------------------------------------------------------
# Apps editor (setup wizard and the Apps page)
# ---------------------------------------------------------------------------
class AppsEditor(Gtk.Box):
    """Allow or block apps and set per-app limits.

    Apps are listed alphabetically and stay put when switched on or off. The
    order of the preschool home is the child's: they move tiles there by
    holding them.

    @get_policy() returns the current policy; @on_change(policy) receives an
    edited copy.
    """

    def __init__(self, apps, get_policy, on_change, show_mode=True):
        super().__init__(orientation=Gtk.Orientation.VERTICAL, spacing=12)
        self._apps = apps
        self._get_policy = get_policy
        self._on_change = on_change
        self._rows = {}
        self._updating = False

        if show_mode:
            group = Adw.PreferencesGroup()
            self._mode_row = Adw.ComboRow(title=_('Mode'))
            self._mode_row.set_model(Gtk.StringList.new([_('Preschool'), _('School')]))
            self._mode_row.connect('notify::selected', self._on_mode)
            group.add(self._mode_row)
            self.append(group)
        else:
            self._mode_row = None

        self._hint = Gtk.Label(wrap=True, xalign=0)
        self._hint.add_css_class('dim-label')
        self.append(self._hint)

        top = Gtk.Box(spacing=12)
        self._search = Gtk.SearchEntry(placeholder_text=_('Search apps'), hexpand=True)
        self._search.connect('search-changed', lambda *_a: self._list.invalidate_filter())
        top.append(self._search)
        self._warsi = Gio.DesktopAppInfo.new(WARSI_ID)
        if self._warsi:
            more = Gtk.Button(tooltip_text=_('Install more apps with Warsi'))
            more.set_child(Adw.ButtonContent(icon_name='list-add-symbolic',
                                             label=_('More apps')))
            more.connect('clicked', lambda _b: self._open_warsi())
            top.append(more)
        self.append(top)

        self._list = Gtk.ListBox(selection_mode=Gtk.SelectionMode.NONE)
        self._list.add_css_class('boxed-list')
        self._list.set_filter_func(self._filter)
        self.append(self._list)
        self.set_apps(apps)

    def set_apps(self, apps):
        """Show @apps (installed apps changed, e.g. after Warsi)."""
        self._apps = apps
        for row in self._rows.values():
            self._list.remove(row)
        self._rows = {}
        for app_id, entry in sorted(apps.items(), key=lambda kv: kv[1].name.lower()):
            row = self._make_row(app_id, entry)
            self._rows[app_id] = row
            self._list.append(row)
        self.refresh()

    def _open_warsi(self):
        try:
            self._warsi.launch([], self.get_display().get_app_launch_context())
        except GLib.Error as e:
            print(f'kancil-control-center: cannot open Warsi: {e.message}', file=sys.stderr)

    # -- rows --

    def _make_row(self, app_id, entry):
        # The app's own name stays the title; a name given for the child's
        # home shows below it (refresh).
        row = Adw.ActionRow(title=GLib.markup_escape_text(entry.name), subtitle_lines=1)
        row.add_prefix(app_image(entry))
        row._app_id = app_id

        rename = Gtk.Button(icon_name='document-edit-symbolic', valign=Gtk.Align.CENTER,
                            tooltip_text=_('Name on the home screen'))
        rename.add_css_class('flat')
        rename.connect('clicked', lambda _b, a=app_id: self._rename(a))
        row.add_suffix(rename)

        labels = [_('No limit'), _('Not today')] + \
            [_('%d min a day') % m for m in APP_LIMIT_CHOICES[2:]]
        row._limit = Gtk.DropDown.new_from_strings(labels)
        row._limit.set_valign(Gtk.Align.CENTER)
        row._limit.set_tooltip_text(_('Daily time for this app'))
        row._limit.connect('notify::selected', lambda dd, _p, a=app_id: self._on_limit(a, dd))
        row.add_suffix(row._limit)

        row._switch = Gtk.Switch(valign=Gtk.Align.CENTER)
        row._switch.connect('notify::active', lambda sw, _p, a=app_id: self._on_enabled(a, sw))
        # Only the switch itself switches; a tap on the row does nothing.
        row.add_suffix(row._switch)
        return row

    def refresh(self):
        policy = self._get_policy()
        preschool = policy.get('mode') == 'preschool'
        self._updating = True
        if self._mode_row:
            self._mode_row.set_selected(0 if preschool else 1)
        self._hint.set_label(
            _('Switch on the apps shown on the home screen. Your child can '
              'hold an app there to move it.')
            if preschool else _('All apps can be used; switch off the ones to block.'))
        for app_id, row in self._rows.items():
            enabled = kc.app_enabled(policy, app_id)
            row._switch.set_active(enabled)
            limit = policy.get('app_limits', {}).get(app_id)
            row._limit.set_selected(APP_LIMIT_CHOICES.index(limit)
                                    if limit in APP_LIMIT_CHOICES else 0)
            row._limit.set_sensitive(enabled)
            name = kc.app_name(policy, app_id)
            row.set_subtitle(GLib.markup_escape_text(_('On the home screen: %s') % name)
                             if name else '')
        self._updating = False

    def _rename(self, app_id):
        own = self._apps[app_id].name
        dialog = Adw.AlertDialog.new(
            _('Name on the home screen'),
            _('The name your child sees for %s. Leave it empty to use the app\'s own name.')
            % own)
        entry = Gtk.Entry(text=kc.app_name(self._get_policy(), app_id) or '',
                          placeholder_text=own, max_length=kc.MAX_APP_NAME,
                          activates_default=True)
        dialog.set_extra_child(entry)
        dialog.add_response('cancel', _('Cancel'))
        dialog.add_response('save', _('Save'))
        dialog.set_response_appearance('save', Adw.ResponseAppearance.SUGGESTED)
        dialog.set_default_response('save')
        dialog.set_close_response('cancel')

        def on_response(_d, response):
            if response != 'save':
                return
            name = entry.get_text()
            if name.strip() == own:
                name = ''
            self._on_change(kc.set_app_name(self._get_policy(), app_id, name))
            self.refresh()
        dialog.connect('response', on_response)
        dialog.present(self.get_root())
        entry.grab_focus()

    def _filter(self, row):
        text = self._search.get_text().strip().lower()
        if not text:
            return True
        names = [self._apps[row._app_id].name, kc.app_name(self._get_policy(), row._app_id) or '']
        return any(text in name.lower() for name in names)

    # -- edits --

    def _on_mode(self, row, _pspec):
        if self._updating:
            return
        mode = 'preschool' if row.get_selected() == 0 else 'school'
        self._on_change(kc.set_mode(self._get_policy(), mode))
        self.refresh()

    def _on_enabled(self, app_id, switch):
        if self._updating:
            return
        self._on_change(kc.set_app_enabled(self._get_policy(), app_id, switch.get_active()))
        self.refresh()

    def _on_limit(self, app_id, dropdown):
        if self._updating:
            return
        minutes = APP_LIMIT_CHOICES[dropdown.get_selected()]
        self._on_change(kc.set_app_limit(self._get_policy(), app_id, minutes))


# ---------------------------------------------------------------------------
# YouTube allow-list ("Watch")
# ---------------------------------------------------------------------------
YOUTUBE_ICONS = {
    'channel': 'avatar-default-symbolic',
    'video': 'video-x-generic-symbolic',
    'playlist': 'view-list-symbolic',
}


class YoutubeEditor(Adw.PreferencesPage):
    """The YouTube channels, videos and playlists the child may watch.

    kancild keeps the list (with a default list of children's channels); a
    video app for children reads it with GetYoutubeAllowList.
    """

    def __init__(self, get_policy, on_change, toast):
        super().__init__()
        self._get_policy = get_policy
        self._on_change = on_change
        self._toast = toast
        self._rows = []

        add = Adw.PreferencesGroup(
            title=_('Add to the list'),
            description=_('Paste the YouTube link of a channel, a video or a playlist.'))
        self._link = Adw.EntryRow(title=_('YouTube link'))
        self._link.connect('entry-activated', lambda _r: self._add())
        self._name = Adw.EntryRow(title=_('Name (optional)'))
        self._name.connect('entry-activated', lambda _r: self._add())
        add.add(self._link)
        add.add(self._name)
        button = Gtk.Button(label=_('Add'), halign=Gtk.Align.END, margin_top=12)
        button.add_css_class('suggested-action')
        button.connect('clicked', lambda _b: self._add())
        add.add(button)
        self.add(add)

        self._group = Adw.PreferencesGroup(
            title=_('Allowed on YouTube'),
            description=_('Kancil video apps show only the channels, videos and playlists '
                          'switched on here.'))
        self._empty = Adw.ActionRow(
            title=_('Nothing yet'),
            subtitle=_('Nothing on YouTube can be watched.'))
        self._group.add(self._empty)
        self.add(self._group)

        self._unavailable = Adw.StatusPage(
            icon_name='software-update-available-symbolic',
            title=_('Update the Kancil service'),
            description=_('The YouTube list needs kancil-service 0.2.8 or later.'))

    def refresh(self):
        policy = self._get_policy()
        for row in self._rows:
            self._group.remove(row)
        self._rows = []
        items = policy.get('youtube')
        self._empty.set_visible(not items)
        for entry in items or []:
            row = self._make_row(entry)
            self._group.add(row)
            self._rows.append(row)

    def _make_row(self, entry):
        kind_names = {'channel': _('Channel'), 'video': _('Video'),
                      'playlist': _('Playlist')}
        title = entry.get('title') or entry['id']
        row = Adw.ActionRow(title=GLib.markup_escape_text(title),
                            subtitle=GLib.markup_escape_text(
                                f"{kind_names[entry['kind']]} · {entry['id']}"),
                            title_lines=1, subtitle_lines=1)
        row.add_prefix(Gtk.Image(icon_name=YOUTUBE_ICONS[entry['kind']]))

        open_button = Gtk.Button(icon_name='adw-external-link-symbolic',
                                 valign=Gtk.Align.CENTER,
                                 tooltip_text=_('Open on YouTube'))
        open_button.add_css_class('flat')
        open_button.connect('clicked', lambda _b: Gtk.UriLauncher.new(
            kc.youtube_url(entry)).launch(self.get_root(), None, None))
        row.add_suffix(open_button)

        remove = Gtk.Button(icon_name='user-trash-symbolic', valign=Gtk.Align.CENTER,
                            tooltip_text=_('Remove'))
        remove.add_css_class('flat')
        remove.connect('clicked', lambda _b: self._remove(entry))
        row.add_suffix(remove)

        # On or off, like the apps: off keeps it in the list but video apps
        # do not show it.
        switch = Gtk.Switch(valign=Gtk.Align.CENTER, active=kc.youtube_enabled(entry))
        switch.connect('notify::active', lambda sw, _p: self._on_enabled(entry, sw.get_active()))
        row.add_suffix(switch)  # Only the switch switches, not a tap on the row.
        return row

    def _on_enabled(self, entry, enabled):
        if kc.youtube_enabled(entry) == enabled:
            return
        policy = kc.set_youtube_enabled(self._get_policy(), entry, enabled)
        entry['enabled'] = enabled
        self._on_change(policy)

    def _add(self):
        entry = kc.parse_youtube(self._link.get_text())
        if not entry:
            self._toast(_('That is not a YouTube channel, video or playlist link.'))
            self._link.grab_focus()
            return
        self._on_change(kc.add_youtube(self._get_policy(), entry, self._name.get_text()))
        self._link.set_text('')
        self._name.set_text('')
        self.refresh()

    def _remove(self, entry):
        self._on_change(kc.remove_youtube(self._get_policy(), entry))
        self.refresh()


# ---------------------------------------------------------------------------
# Screen time editor
# ---------------------------------------------------------------------------
class TimeEditor(Adw.PreferencesPage):
    def __init__(self, get_policy, on_change, kancil=None, toast=None):
        super().__init__()
        self._get_policy = get_policy
        self._on_change = on_change
        self._kancil = kancil
        self._toast = toast
        self._updating = False

        group = Adw.PreferencesGroup(title=_('Daily screen time'),
                                     description=_('Time counts while the screen is in use.'))
        self._limit_switch = Adw.SwitchRow(title=_('Limit daily screen time'))
        self._limit_minutes = Adw.SpinRow.new_with_range(0, 24 * 60, 15)
        self._limit_minutes.set_title(_('Minutes per day'))
        self._limit_switch.connect('notify::active', self._changed)
        self._limit_minutes.connect('notify::value', self._changed)
        self._show_left = Adw.SwitchRow(
            title=_('Show the time left on the top bar'),
            subtitle=_('In preschool mode, next to the BlankOn logo: "Time left: 3 min".'))
        self._show_left.connect('notify::active', self._changed)
        group.add(self._limit_switch)
        group.add(self._limit_minutes)
        group.add(self._show_left)
        self.add(group)

        group = Adw.PreferencesGroup(title=_('Allowed hours'))
        self._hours_switch = Adw.SwitchRow(title=_('Only at certain hours'))
        self._hours_switch.connect('notify::active', self._changed)
        group.add(self._hours_switch)
        self._start = self._time_row(group, _('From'))
        self._end = self._time_row(group, _('Until'))
        self.add(group)

        group = Adw.PreferencesGroup(title=_('When time is up'))
        self._time_up = Adw.ComboRow(title=_('Then'))
        self._time_up.set_model(Gtk.StringList.new([_('Show the rest screen'), _('Log out')]))
        self._time_up.connect('notify::selected', self._changed)
        group.add(self._time_up)
        self.add(group)

        if kancil:
            group = Adw.PreferencesGroup(title=_('Today'))
            self._today = Adw.ActionRow(title=_('Used today'))
            group.add(self._today)
            row = Adw.ActionRow(title=_('Give extra time today'))
            for minutes in (15, 30, 60):
                button = Gtk.Button(label=_('+%d min') % minutes, valign=Gtk.Align.CENTER)
                button.connect('clicked', lambda _b, m=minutes: self._grant(m))
                row.add_suffix(button)
            group.add(row)
            row = Adw.ActionRow(title=_("Reset today's time"))
            reset = Gtk.Button(label=_('Reset'), valign=Gtk.Align.CENTER)
            reset.connect('clicked', lambda _b: self._reset())
            row.add_suffix(reset)
            group.add(row)
            self.add(group)
        self.refresh()

    def _time_row(self, group, title):
        row = Adw.ActionRow(title=title)
        box = Gtk.Box(spacing=4, valign=Gtk.Align.CENTER)
        hours = Gtk.SpinButton.new_with_range(0, 23, 1)
        minutes = Gtk.SpinButton.new_with_range(0, 55, 5)
        for spin in (hours, minutes):
            spin.set_wrap(True)
            spin.set_numeric(True)
            spin.connect('value-changed', self._changed)
        box.append(hours)
        box.append(Gtk.Label(label=':'))
        box.append(minutes)
        row.add_suffix(box)
        group.add(row)
        row._hours, row._minutes = hours, minutes
        return row

    def refresh(self, status=None):
        policy = self._get_policy()
        self._updating = True
        limit = policy.get('daily_limit_minutes')
        self._limit_switch.set_active(limit is not None)
        self._limit_minutes.set_value(limit if limit is not None else 60)
        self._limit_minutes.set_sensitive(limit is not None)
        self._show_left.set_active(policy.get('show_time_left', True) is not False)
        self._show_left.set_sensitive(limit is not None)
        hours = policy.get('allowed_hours')
        self._hours_switch.set_active(hours is not None)
        for row, key, default in ((self._start, 'start', '07:00'), (self._end, 'end', '19:00')):
            h, m = kc.parse_hhmm((hours or {}).get(key, default))
            row._hours.set_value(h)
            row._minutes.set_value(m - m % 5)
            row.set_sensitive(hours is not None)
        self._time_up.set_selected(1 if policy.get('on_time_up') == 'logout' else 0)
        self._updating = False
        if self._kancil and status:
            used = status.get('used_seconds', 0)
            remaining = status.get('remaining_seconds')
            self._today.set_subtitle(
                _('%(used)s used, %(left)s left') % {'used': fmt_duration(used),
                                                     'left': fmt_duration(remaining)}
                if remaining is not None else _('%s used') % fmt_duration(used))

    def _changed(self, *_args):
        if self._updating:
            return
        policy = kc.normalized_policy(self._get_policy())
        policy['daily_limit_minutes'] = (int(self._limit_minutes.get_value())
                                         if self._limit_switch.get_active() else None)
        if self._hours_switch.get_active():
            start = kc.hhmm(self._start._hours.get_value(), self._start._minutes.get_value())
            end = kc.hhmm(self._end._hours.get_value(), self._end._minutes.get_value())
            if start == end:
                end = kc.hhmm((self._end._hours.get_value() + 1) % 24, self._end._minutes.get_value())
            policy['allowed_hours'] = {'start': start, 'end': end}
        else:
            policy['allowed_hours'] = None
        policy['on_time_up'] = 'logout' if self._time_up.get_selected() == 1 else 'rest'
        policy['show_time_left'] = self._show_left.get_active()
        self._on_change(policy)
        self.refresh()

    def _grant(self, minutes):
        try:
            self._kancil.grant(minutes)
            self._toast(_('%d minutes added for today.') % minutes)
        except KancilError as e:
            self._toast(str(e))

    def _reset(self):
        try:
            self._kancil.reset_usage()
            self._toast(_("Today's time was reset."))
        except KancilError as e:
            self._toast(str(e))


# ---------------------------------------------------------------------------
# Dashboard
# ---------------------------------------------------------------------------
class BarChart(Gtk.DrawingArea):
    """Simple bars with labels under them."""

    def __init__(self, height=170):
        super().__init__(content_height=height, hexpand=True)
        self._values = []
        self._labels = []
        self.set_draw_func(self._draw)

    def set_data(self, values, labels):
        self._values = list(values)
        self._labels = list(labels)
        self.queue_draw()

    def _draw(self, _area, cr, width, height):
        if not self._values:
            return
        top = max(self._values) or 1
        n = len(self._values)
        label_h = 18
        gap = max(2, min(10, width / n * 0.25))
        bar_w = (width - gap * (n - 1)) / n
        cr.select_font_face('Sans')
        cr.set_font_size(11)
        fg = self.get_color()
        for i, (value, label) in enumerate(zip(self._values, self._labels)):
            x = i * (bar_w + gap)
            h = (height - label_h - 4) * value / top
            radius = min(6, bar_w / 2, h / 2) if h > 0 else 0
            y = height - label_h - h
            cr.set_source_rgb(*(CHART_COLOR if value else CHART_MUTED))
            if h > 0:
                cr.new_sub_path()
                cr.arc(x + bar_w - radius, y + radius, radius, -math.pi / 2, 0)
                cr.line_to(x + bar_w, y + h)
                cr.line_to(x, y + h)
                cr.arc(x + radius, y + radius, radius, math.pi, 3 * math.pi / 2)
                cr.close_path()
                cr.fill()
            if label:
                cr.set_source_rgba(fg.red, fg.green, fg.blue, 0.7)
                extents = cr.text_extents(label)
                cr.move_to(x + (bar_w - extents.width) / 2, height - 4)
                cr.show_text(label)


class Dashboard(Gtk.ScrolledWindow):
    def __init__(self, kancil, apps, toast):
        super().__init__(vexpand=True)
        self._kancil = kancil
        self._apps = apps
        self._toast = toast
        self._days = 1

        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=18,
                      margin_top=24, margin_bottom=24, margin_start=12, margin_end=12)
        self.set_child(Adw.Clamp(maximum_size=860, child=box))

        top = Gtk.Box(spacing=12)
        self._period = Adw.ToggleGroup()
        for name, label in (('1', _('Today')), ('7', _('7 days')), ('30', _('30 days'))):
            self._period.add(Adw.Toggle(name=name, label=label))
        self._period.set_active_name('1')
        self._period.connect('notify::active-name', self._on_period)
        top.append(self._period)
        refresh = Gtk.Button(icon_name='view-refresh-symbolic', tooltip_text=_('Refresh'),
                             halign=Gtk.Align.END, hexpand=True)
        refresh.connect('clicked', lambda _b: self.refresh())
        top.append(refresh)
        box.append(top)

        cards = Gtk.Box(spacing=12, homogeneous=True)
        self._total = self._card(cards, _('Screen time'))
        self._left = self._card(cards, _('Left today'))
        self._average = self._card(cards, _('Average a day'))
        box.append(cards)

        self._apps_group = Adw.PreferencesGroup(title=_('Apps'))
        box.append(self._apps_group)
        self._app_rows = []

        self._days_title = Gtk.Label(label=_('Per day'), xalign=0)
        self._days_title.add_css_class('heading')
        box.append(self._days_title)
        self._days_chart = BarChart()
        box.append(self._days_chart)

        title = Gtk.Label(label=_('Time of day'), xalign=0)
        title.add_css_class('heading')
        box.append(title)
        self._hours_chart = BarChart(140)
        box.append(self._hours_chart)

        GLib.timeout_add_seconds(DASHBOARD_REFRESH_SECONDS, self._auto_refresh)

    def _card(self, parent, title):
        frame = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4)
        frame.add_css_class('card')
        frame.set_margin_top(2)
        inner = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4,
                        margin_top=14, margin_bottom=14, margin_start=16, margin_end=16)
        caption = Gtk.Label(label=title, xalign=0)
        caption.add_css_class('dim-label')
        value = Gtk.Label(label='–', xalign=0)
        value.add_css_class('title-1')
        inner.append(caption)
        inner.append(value)
        frame.append(inner)
        parent.append(frame)
        return value

    def _on_period(self, *_args):
        self._days = int(self._period.get_active_name() or '1')
        self.refresh()

    def _auto_refresh(self):
        if self.get_mapped():
            self.refresh()
        return GLib.SOURCE_CONTINUE

    def refresh(self):
        try:
            report = self._kancil.usage(self._days)
            status = self._kancil.status()
        except KancilError as e:
            self._toast(str(e))
            return
        total = report.get('total', 0)
        self._total.set_label(fmt_duration(total))
        remaining = status.get('remaining_seconds')
        self._left.set_label(fmt_duration(remaining) if remaining is not None else _('No limit'))
        self._average.set_label(fmt_duration(total / self._days))

        for row in self._app_rows:
            self._apps_group.remove(row)
        self._app_rows = []
        top = kc.top_apps(report.get('apps', {}))
        biggest = max([s for _a, s in top], default=1) or 1
        for app_id, seconds in top:
            entry = self._apps.get(app_id)
            title = entry.name if entry else (_('Other') if not app_id else app_id)
            row = Adw.ActionRow(title=GLib.markup_escape_text(title), title_lines=1)
            if entry:
                icon = app_image(entry)
            else:
                icon = Gtk.Image.new_from_icon_name('view-more-horizontal-symbolic')
                icon.set_pixel_size(32)
            row.add_prefix(icon)
            # A fixed width, so every bar starts and ends in the same place
            # whatever the length of the app's name.
            bar = Gtk.LevelBar(min_value=0, max_value=biggest, value=seconds,
                               valign=Gtk.Align.CENTER, hexpand=False)
            bar.set_size_request(260, -1)
            row.add_suffix(bar)
            label = Gtk.Label(label=fmt_duration(seconds), width_chars=9, xalign=1)
            row.add_suffix(label)
            self._apps_group.add(row)
            self._app_rows.append(row)
        if not top:
            row = Adw.ActionRow(title=_('No screen time yet.'))
            self._apps_group.add(row)
            self._app_rows.append(row)

        multi = self._days > 1
        self._days_title.set_visible(multi)
        self._days_chart.set_visible(multi)
        if multi:
            series = kc.day_series(report, datetime.date.today(), self._days)
            step = 1 if self._days <= 7 else 5
            self._days_chart.set_data(
                [s / 60 for _d, s in series],
                [d.strftime('%a') if self._days <= 7 else (d.strftime('%d') if i % step == 0 else '')
                 for i, (d, _s) in enumerate(series)])
        hours = report.get('hours', [0] * 24)
        self._hours_chart.set_data([s / 60 for s in hours],
                                   [str(h) if h % 3 == 0 else '' for h in range(24)])


# ---------------------------------------------------------------------------
# The window
# ---------------------------------------------------------------------------
# ---------------------------------------------------------------------------
# PIN keypad
# ---------------------------------------------------------------------------
class PinPad(Gtk.Grid):
    """Number buttons for PIN fields, to enter a PIN by touch or mouse.

    Types into whichever of @editables last had the focus (the first one
    until then). The keyboard keeps working, for PINs with letters.
    """

    def __init__(self, editables):
        super().__init__(row_spacing=8, column_spacing=8, halign=Gtk.Align.CENTER,
                         margin_top=6, margin_bottom=6)
        self._editables = list(editables)
        self._target = self._editables[0]
        for editable in self._editables:
            focus = Gtk.EventControllerFocus()
            focus.connect('enter', lambda _c, e=editable: self._set_target(e))
            editable.add_controller(focus)
        for index, key in enumerate(kc.PIN_PAD_KEYS):
            if key is None:
                continue
            if key == 'back':
                button = Gtk.Button(icon_name='edit-clear-symbolic',
                                    tooltip_text=_('Delete'))
                button.update_property([Gtk.AccessibleProperty.LABEL], [_('Delete')])
            else:
                button = Gtk.Button(label=key)
                button.add_css_class('title-3')
            # The PIN field keeps the focus (and so the keyboard).
            button.set_focus_on_click(False)
            button.set_size_request(72, 48)
            button.connect('clicked', lambda _b, k=key: self._press(k))
            self.attach(button, index % 3, index // 3, 1, 1)

    def _set_target(self, editable):
        self._target = editable

    def _press(self, key):
        editable = self._target
        editable.set_text(kc.pin_pad_press(editable.get_text(), key))
        editable.set_position(-1)


class ControlCenterWindow(Adw.ApplicationWindow):
    def __init__(self, app, start_page=None):
        super().__init__(application=app, title=_('Kancil Control Center'),
                         default_width=980, default_height=760)
        self._start_page = start_page
        self._apps = installed_apps()
        # Apps installed or removed meanwhile (with Warsi): update the lists.
        self._app_monitor = Gio.AppInfoMonitor.get()
        self._app_monitor.connect('changed', lambda _m: self._apps_changed())
        self._policy = kc.default_policy('preschool')
        self._save_id = 0

        self._toasts = Adw.ToastOverlay()
        self._stack = Gtk.Stack(transition_type=Gtk.StackTransitionType.CROSSFADE)
        self._toasts.set_child(self._stack)
        self.set_content(self._toasts)

        try:
            self._kancil = Kancil()
        except GLib.Error as e:
            self._kancil = None
            print(f'kancil-control-center: {e.message}', file=sys.stderr)
        self._built = set()
        self.start()

    def toast(self, text):
        self._toasts.add_toast(Adw.Toast.new(text))

    # -- flow --

    def start(self):
        try:
            if not self._kancil:
                raise KancilError('no bus')
            state = self._kancil.auth_state()
        except KancilError:
            self._show_error()
            return
        if state['pin_set'] and not state['unlocked']:
            self._show_unlock()
        elif not state['pin_set']:
            self._load_policy()
            self._show_setup()
        else:
            self._load_policy()
            self._show_main()

    def _load_policy(self):
        try:
            self._policy = kc.normalized_policy(self._kancil.policy() or
                                                kc.default_policy('preschool'))
        except KancilError as e:
            self.toast(str(e))

    def _page(self, name, build):
        if name not in self._built:
            self._stack.add_named(build(), name)
            self._built.add(name)
        self._stack.set_visible_child_name(name)

    def _with_header(self, content, title_widget=None):
        view = Adw.ToolbarView()
        header = Adw.HeaderBar()
        if title_widget:
            header.set_title_widget(title_widget)
        view.add_top_bar(header)
        view.set_content(content)
        return view

    # -- error --

    def _show_error(self):
        def build():
            page = Adw.StatusPage(
                icon_name='dialog-warning-symbolic',
                title=_('Kancil service is not running'),
                description=_('Install the kancil-service package, then try again.'))
            retry = Gtk.Button(label=_('Try again'), halign=Gtk.Align.CENTER)
            retry.add_css_class('pill')
            retry.add_css_class('suggested-action')
            retry.connect('clicked', lambda _b: self.start())
            page.set_child(retry)
            return self._with_header(page)
        self._page('error', build)

    # -- unlock --

    def _show_unlock(self):
        def build():
            # The lock sits in the title line, as tall as the text.
            title = Gtk.Box(spacing=12, halign=Gtk.Align.CENTER)
            lock = Gtk.Image(icon_name='system-lock-screen-symbolic', valign=Gtk.Align.CENTER)
            lock.add_css_class('kancil-title-icon')
            label = Gtk.Label(label=_('Parent PIN'))
            label.add_css_class('title-1')
            title.append(lock)
            title.append(label)
            description = Gtk.Label(
                label=_('Enter the parent PIN to open Kancil Control Center.'),
                wrap=True, justify=Gtk.Justification.CENTER, margin_bottom=12)
            page = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12,
                           halign=Gtk.Align.CENTER, valign=Gtk.Align.CENTER,
                           margin_top=24, margin_bottom=24)
            page.append(title)
            page.append(description)
            box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12,
                          halign=Gtk.Align.CENTER, width_request=280)
            self._pin_entry = Gtk.PasswordEntry(show_peek_icon=True,
                                                placeholder_text=_('Parent PIN'))
            self._pin_entry.connect('activate', lambda _e: self._unlock())
            button = Gtk.Button(label=_('Unlock'))
            button.add_css_class('pill')
            button.add_css_class('suggested-action')
            button.connect('clicked', lambda _b: self._unlock())
            self._pin_error = Gtk.Label()
            self._pin_error.add_css_class('error')
            box.append(self._pin_entry)
            box.append(PinPad([self._pin_entry]))
            box.append(button)
            box.append(self._pin_error)
            page.append(box)
            scroll = Gtk.ScrolledWindow(child=page, vexpand=True,
                                        hscrollbar_policy=Gtk.PolicyType.NEVER)
            return self._with_header(scroll)
        self._page('unlock', build)
        self._pin_entry.set_text('')
        self._pin_error.set_label('')
        self._pin_entry.grab_focus()

    def _unlock(self):
        try:
            ok = self._kancil.unlock(self._pin_entry.get_text())
        except KancilError as e:
            self._pin_error.set_label(str(e))
            return
        if not ok:
            self._pin_entry.set_text('')
            self._pin_error.set_label(_('Wrong PIN.'))
            return
        self._load_policy()
        self._show_main()

    # -- first-run setup --

    def _show_setup(self):
        self._page('setup', self._build_setup)

    def _build_setup(self):
        name = first_name()
        steps = Gtk.Stack(transition_type=Gtk.StackTransitionType.SLIDE_LEFT_RIGHT, vexpand=True)
        order = ['welcome', 'mode', 'apps', 'time', 'pin']

        steps.add_named(self._build_welcome(name), 'welcome')

        mode_page = Adw.PreferencesPage()
        group = Adw.PreferencesGroup(title=_('How should the computer look for %s?') % name)
        first = None
        self._mode_checks = {}
        for mode, title, subtitle in (
                ('preschool', _('Preschool'), _('A very simple screen with big pictures. '
                                                'For about 3 to 6 years old.')),
                ('school', _('School'), _('The normal desktop, with limits. '
                                          'For older children.'))):
            row = Adw.ActionRow(title=title, subtitle=subtitle)
            check = Gtk.CheckButton(valign=Gtk.Align.CENTER)
            if first:
                check.set_group(first)
            first = first or check
            check.set_active(self._policy['mode'] == mode)
            check.connect('toggled', lambda c, m=mode: c.get_active() and self._set_policy(
                kc.set_mode(self._policy, m), save=False))
            row.add_prefix(check)
            row.set_activatable_widget(check)
            group.add(row)
            self._mode_checks[mode] = check
        mode_page.add(group)
        steps.add_named(mode_page, 'mode')

        apps_scroll = Gtk.ScrolledWindow(vexpand=True)
        self._setup_apps = AppsEditor(self._apps, lambda: self._policy,
                                      lambda p: self._set_policy(p, save=False), show_mode=False)
        self._setup_apps.set_margin_top(18)
        apps_scroll.set_child(Adw.Clamp(maximum_size=760, child=self._setup_apps))
        steps.add_named(apps_scroll, 'apps')

        self._setup_time = TimeEditor(lambda: self._policy, lambda p: self._set_policy(p, save=False))
        steps.add_named(self._setup_time, 'time')

        pin_page = Adw.PreferencesPage()
        group = Adw.PreferencesGroup(
            title=_('Parent PIN'),
            description=_('From now on, Kancil Control Center and extra time need this PIN. '
                          'Use at least 4 characters, and keep it away from %s.') % name)
        self._new_pin = Adw.PasswordEntryRow(title=_('New PIN'))
        self._new_pin_again = Adw.PasswordEntryRow(title=_('Repeat the PIN'))
        group.add(self._new_pin)
        group.add(self._new_pin_again)
        pin_page.add(group)
        group = Adw.PreferencesGroup()
        group.add(PinPad([self._new_pin, self._new_pin_again]))
        pin_page.add(group)
        self._setup_error = Gtk.Label(wrap=True)
        self._setup_error.add_css_class('error')
        group2 = Adw.PreferencesGroup()
        group2.add(self._setup_error)
        pin_page.add(group2)
        steps.add_named(pin_page, 'pin')

        back = Gtk.Button(label=_('Back'))
        nxt = Gtk.Button(label=_('Get started'))
        nxt.add_css_class('suggested-action')
        bar = Gtk.Box(spacing=12, margin_top=12, margin_bottom=12, margin_start=12, margin_end=12)
        bar.append(back)
        bar.append(Gtk.Box(hexpand=True))
        bar.append(nxt)

        def show(index):
            name_ = order[index]
            steps.set_visible_child_name(name_)
            back.set_visible(index > 0)
            nxt.set_label(_('Get started') if index == 0 else
                          (_('Finish') if index == len(order) - 1 else _('Next')))
            if name_ == 'apps':
                self._setup_apps.refresh()
            elif name_ == 'time':
                self._setup_time.refresh()
            elif name_ == 'pin':
                self._new_pin.grab_focus()

        def current():
            return order.index(steps.get_visible_child_name())

        def on_next(_b):
            i = current()
            if order[i] == 'apps' and self._policy['mode'] == 'preschool' \
                    and not self._policy.get('allowed_apps'):
                self.toast(_('Choose at least one app for the home screen.'))
                return
            if i == len(order) - 1:
                self._finish_setup()
                return
            show(i + 1)

        back.connect('clicked', lambda _b: show(max(0, current() - 1)))
        nxt.connect('clicked', on_next)
        show(0)

        view = Adw.ToolbarView()
        view.add_top_bar(Adw.HeaderBar(title_widget=Adw.WindowTitle(
            title=_('Kancil Control Center'), subtitle=_('Setup'))))
        view.set_content(steps)
        view.add_bottom_bar(bar)
        return view

    def _build_welcome(self, name):
        """The kancil illustration, a title and a short explanation."""
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12,
                      halign=Gtk.Align.CENTER, valign=Gtk.Align.CENTER,
                      margin_top=24, margin_bottom=24, margin_start=24, margin_end=24)
        picture_path = os.path.join(_script_dir, 'assets', 'kancil.png')
        if os.path.exists(picture_path):
            # A fixed size (it fits inside a 240 px square): a Gtk.Picture
            # would grow with the window.
            picture = Gtk.Image.new_from_file(picture_path)
            picture.set_pixel_size(240)
            picture.update_property([Gtk.AccessibleProperty.LABEL],
                                    [_('A smiling baby kancil')])
            box.append(picture)
        else:
            icon = Gtk.Image.new_from_icon_name('preferences-system-parental-controls-symbolic')
            icon.set_pixel_size(128)
            icon.add_css_class('dim-label')
            box.append(icon)
        title = Gtk.Label(label=_('Welcome to Kancil'), wrap=True, justify=Gtk.Justification.CENTER)
        title.add_css_class('title-1')
        box.append(title)
        description = Gtk.Label(
            label=_('Set up how %s uses this computer. It takes a minute; you can '
                    'change everything later.') % name,
            wrap=True, justify=Gtk.Justification.CENTER, max_width_chars=60)
        box.append(description)
        scroll = Gtk.ScrolledWindow(vexpand=True, hscrollbar_policy=Gtk.PolicyType.NEVER)
        scroll.set_child(box)
        return scroll

    def _finish_setup(self):
        pin = self._new_pin.get_text()
        problem = kc.check_pin(pin, self._new_pin_again.get_text())
        if problem == 'short':
            self._setup_error.set_label(_('The PIN needs at least 4 characters.'))
            return
        if problem == 'mismatch':
            self._setup_error.set_label(_('The two PINs are not the same.'))
            return
        try:
            self._kancil.set_policy(self._policy)
            self._kancil.set_pin(pin)
        except KancilError as e:
            self._setup_error.set_label(str(e))
            return
        self.toast(_('Kancil is set up.'))
        self._show_main()

    # -- main --

    def _apps_changed(self):
        # The dashboard keeps the same dict, so update it in place.
        self._apps.clear()
        self._apps.update(installed_apps())
        for editor in (getattr(self, '_apps_editor', None), getattr(self, '_setup_apps', None)):
            if editor:
                editor.set_apps(self._apps)

    def _show_main(self):
        self._page('main', self._build_main)
        self._refresh_main()
        if self._start_page:
            self._views.set_visible_child_name(self._start_page)
            self._start_page = None

    def _build_main(self):
        self._views = Adw.ViewStack(vexpand=True)

        self._dashboard = Dashboard(self._kancil, self._apps, self.toast)
        self._views.add_titled_with_icon(self._dashboard, 'dashboard', _('Dashboard'),
                                         'org.gnome.Settings-wellbeing-symbolic')

        apps_scroll = Gtk.ScrolledWindow(vexpand=True)
        self._apps_editor = AppsEditor(self._apps, lambda: self._policy, self._set_policy)
        self._apps_editor.set_margin_top(24)
        self._apps_editor.set_margin_bottom(24)
        apps_scroll.set_child(Adw.Clamp(maximum_size=860, child=self._apps_editor))
        self._views.add_titled_with_icon(apps_scroll, 'apps', _('Apps'),
                                         'view-app-grid-symbolic')

        self._youtube_editor = YoutubeEditor(lambda: self._policy, self._set_policy, self.toast)
        self._watch = Gtk.Stack()
        self._watch.add_named(self._youtube_editor, 'list')
        self._watch.add_named(self._youtube_editor._unavailable, 'unavailable')
        self._views.add_titled_with_icon(self._watch, 'watch', _('Watch'),
                                         'video-x-generic-symbolic')

        self._time_editor = TimeEditor(lambda: self._policy, self._set_policy,
                                       kancil=self._kancil, toast=self.toast)
        self._views.add_titled_with_icon(self._time_editor, 'time', _('Screen time'),
                                         'preferences-system-time-symbolic')

        self._views.add_titled_with_icon(self._build_security(), 'security', _('Security'),
                                         'system-lock-screen-symbolic')
        self._views.connect('notify::visible-child-name', lambda *_a: self._refresh_main())

        switcher = Adw.ViewSwitcher(stack=self._views, policy=Adw.ViewSwitcherPolicy.WIDE)
        return self._with_header(self._views, switcher)

    def _build_security(self):
        page = Adw.PreferencesPage()

        # Wi-Fi and other networks: GNOME's own Settings, which kancild
        # lets run (and does not count) like the Control Center itself. The
        # Wi-Fi menu of the top bar stays hidden in preschool mode.
        group = Adw.PreferencesGroup(title=_('This computer'))
        row = Adw.ActionRow(title=_('Wi-Fi and network'),
                            subtitle=_('Connect to Wi-Fi and change network settings.'))
        row.add_prefix(Gtk.Image(icon_name='network-wireless-symbolic'))
        button = Gtk.Button(label=_('Open'), valign=Gtk.Align.CENTER)
        button.connect('clicked', lambda _b: self._open_network())
        row.add_suffix(button)
        row.set_activatable_widget(button)
        group.add(row)
        # Always shown; greyed out, with the reason, when it cannot be used
        # (see _refresh_touchscreen).
        self._touch_row = Adw.SwitchRow(title=_('Touchscreen'), sensitive=False)
        self._touch_row.add_prefix(Gtk.Image(icon_name='tablet-symbolic'))
        self._touch_row.connect('notify::active', lambda *_a: self._touchscreen_changed())
        group.add(self._touch_row)
        page.add(group)

        group = Adw.PreferencesGroup(title=_('Change the parent PIN'))
        self._change_pin = Adw.PasswordEntryRow(title=_('New PIN'))
        self._change_pin_again = Adw.PasswordEntryRow(title=_('Repeat the PIN'))
        group.add(self._change_pin)
        group.add(self._change_pin_again)
        page.add(group)
        group = Adw.PreferencesGroup()
        group.add(PinPad([self._change_pin, self._change_pin_again]))
        button = Gtk.Button(label=_('Change PIN'), halign=Gtk.Align.CENTER, margin_top=6)
        button.add_css_class('pill')
        button.add_css_class('suggested-action')
        button.connect('clicked', lambda _b: self._change_pin_clicked())
        group.add(button)
        page.add(group)

        group = Adw.PreferencesGroup(
            title=_('Forgot the PIN?'),
            description=_('In a terminal, with administrator rights, run: '
                          'sudo kancilctl reset-pin. Then set a new one here.'))
        page.add(group)

        group = Adw.PreferencesGroup(title=_('Stop Kancil'))
        row = Adw.ActionRow(title=_('Stop Kancil for this account'),
                            subtitle=_('Removes all limits. The history stays.'))
        button = Gtk.Button(label=_('Stop'), valign=Gtk.Align.CENTER)
        button.add_css_class('destructive-action')
        button.connect('clicked', lambda _b: self._confirm_stop())
        row.add_suffix(button)
        group.add(row)
        page.add(group)
        return page

    def _refresh_main(self):
        name = self._views.get_visible_child_name()
        if name == 'dashboard':
            self._dashboard.refresh()
        elif name == 'apps':
            self._apps_editor.refresh()
        elif name == 'watch':
            self._refresh_watch()
        elif name == 'security':
            self._refresh_touchscreen()
        elif name == 'time':
            try:
                status = self._kancil.status()
            except KancilError:
                status = None
            self._time_editor.refresh(status)

    def _refresh_watch(self):
        if 'youtube' not in self._policy:
            # kancild gives a policy its default list when it is saved (a
            # policy made in this window, or one from before the list
            # existed): save now and read it back.
            if self._save_id:
                GLib.source_remove(self._save_id)
            self._save()
            try:
                stored = self._kancil.policy() or {}
            except KancilError:
                stored = {}
            if isinstance(stored.get('youtube'), list):
                self._policy['youtube'] = stored['youtube']
        available = 'youtube' in self._policy
        self._watch.set_visible_child_name('list' if available else 'unavailable')
        if available:
            self._youtube_editor.refresh()

    def _refresh_touchscreen(self):
        state = self._kancil.touchscreen() if self._kancil else None
        self._touch_updating = True
        if state is None:
            subtitle = _('Update kancil-service to use this switch.')
        elif not state.get('present'):
            subtitle = _('No touchscreen found on this computer.')
        else:
            subtitle = _('When off, only the mouse and keyboard work. '
                         'For every account on this computer.')
        self._touch_row.set_subtitle(subtitle)
        self._touch_row.set_sensitive(bool(state and state.get('present')))
        self._touch_row.set_active(bool(state.get('enabled', True)) if state else True)
        self._touch_updating = False

    def _touchscreen_changed(self):
        if getattr(self, '_touch_updating', False):
            return
        enabled = self._touch_row.get_active()
        try:
            self._kancil.set_touchscreen(enabled)
        except KancilError as e:
            self._handle_error(e)
            self._refresh_touchscreen()
            return
        self.toast(_('Touchscreen on.') if enabled else _('Touchscreen off.'))

    def _open_network(self):
        try:
            Gio.Subprocess.new(['gnome-control-center', kc.network_panel()],
                               Gio.SubprocessFlags.NONE)
        except GLib.Error as e:
            print(f'kancil-control-center: cannot open GNOME Settings: {e.message}',
                  file=sys.stderr)
            self.toast(_('GNOME Settings could not be opened.'))

    def _change_pin_clicked(self):
        pin = self._change_pin.get_text()
        problem = kc.check_pin(pin, self._change_pin_again.get_text())
        if problem:
            self.toast(_('The PIN needs at least 4 characters.') if problem == 'short'
                       else _('The two PINs are not the same.'))
            return
        try:
            self._kancil.set_pin(pin)
        except KancilError as e:
            self._handle_error(e)
            return
        self._change_pin.set_text('')
        self._change_pin_again.set_text('')
        self.toast(_('Parent PIN changed.'))

    def _confirm_stop(self):
        dialog = Adw.AlertDialog.new(_('Stop Kancil?'),
                                     _('All limits for this account are removed.'))
        dialog.add_response('cancel', _('Cancel'))
        dialog.add_response('stop', _('Stop'))
        dialog.set_response_appearance('stop', Adw.ResponseAppearance.DESTRUCTIVE)
        dialog.connect('response', lambda _d, r: r == 'stop' and self._stop())
        dialog.present(self)

    def _stop(self):
        try:
            self._kancil.remove_policy()
        except KancilError as e:
            self._handle_error(e)
            return
        self.close()

    # -- saving --

    def _set_policy(self, policy, save=True):
        self._policy = kc.normalized_policy(policy)
        if not save:
            return
        if self._save_id:
            GLib.source_remove(self._save_id)
        self._save_id = GLib.timeout_add(SAVE_DELAY_MS, self._save)

    def _save(self):
        self._save_id = 0
        try:
            self._kancil.set_policy(self._policy)
        except KancilError as e:
            self._handle_error(e)
        return GLib.SOURCE_REMOVE

    def _handle_error(self, error):
        if error.code == 'PinRequired':
            self.toast(_('Enter the parent PIN again.'))
            self._show_unlock()
        else:
            self.toast(str(error))


# A few tweaks to libadwaita's look.
CSS = '''
/* The lock before the PIN page's title: as tall as the title's text. */
.kancil-title-icon {
    -gtk-icon-size: 26px;
}
'''


def add_css():
    provider = Gtk.CssProvider()
    if hasattr(provider, 'load_from_string'):
        provider.load_from_string(CSS)
    else:  # GTK before 4.12
        provider.load_from_data(CSS, -1)
    Gtk.StyleContext.add_provider_for_display(
        Gdk.Display.get_default(), provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)


class ControlCenterApp(Adw.Application):
    def __init__(self, start_page):
        super().__init__(application_id=APP_ID)
        self._start_page = start_page

    def do_activate(self):
        win = self.get_active_window()
        if not win:
            add_css()
            win = ControlCenterWindow(self, self._start_page)
        win.present()


# Crashes and errors go to this file as well as to the terminal: started
# from the desktop, the Control Center has no terminal to show them in.
LOG_PATH = os.path.join(GLib.get_user_state_dir(), 'kancil', 'control-center.log')
LOG_MAX_BYTES = 256 * 1024


def _open_log():
    try:
        os.makedirs(os.path.dirname(LOG_PATH), exist_ok=True)
        if os.path.exists(LOG_PATH) and os.path.getsize(LOG_PATH) > LOG_MAX_BYTES:
            os.replace(LOG_PATH, LOG_PATH + '.old')
        log = open(LOG_PATH, 'a', buffering=1, encoding='utf-8')
    except OSError:
        return None
    log.write(f'--- {datetime.datetime.now().isoformat(timespec="seconds")} '
              f'kancil-control-center, GTK {Gtk.get_major_version()}.'
              f'{Gtk.get_minor_version()}.{Gtk.get_micro_version()}, libadwaita '
              f'{Adw.get_major_version()}.{Adw.get_minor_version()}.'
              f'{Adw.get_micro_version()}, GSK_RENDERER='
              f'{os.environ.get("GSK_RENDERER", "")}\n')
    return log


def _log_errors(log):
    """Record Python errors (also those in GTK callbacks, which do not stop
    the app) and fatal crashes (segmentation faults and the like)."""
    faulthandler.enable(file=log, all_threads=True)
    default_hook = sys.excepthook

    def hook(kind, value, tb):
        log.write(''.join(traceback.format_exception(kind, value, tb)))
        default_hook(kind, value, tb)
    sys.excepthook = hook


def main():
    log = _open_log()
    if log:
        _log_errors(log)
    page = None
    for arg in sys.argv[1:]:
        if arg.startswith('--page='):
            page = arg.split('=', 1)[1]
    app = ControlCenterApp(page)
    return app.run([sys.argv[0]])


if __name__ == '__main__':
    sys.exit(main())
