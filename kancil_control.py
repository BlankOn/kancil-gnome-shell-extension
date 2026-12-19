"""Pure helpers for the Kancil Control Center (kancil-control-center.py).

No GTK or D-Bus here, so this is unit tested with plain Python
(test_kancil_control.py). Policies are the JSON objects kancild uses (see
DBUS.md in kancil-service).
"""

import copy
import datetime
import os
import re
import urllib.parse

MODES = ('preschool', 'school')
# Each mode keeps its own copy of these (kancild's saved_modes): switching a
# child to school and back to preschool brings the preschool apps and limits
# back.
MODE_SETTINGS = ('allowed_apps', 'blocked_apps', 'daily_limit_minutes',
                 'allowed_hours', 'app_limits', 'on_time_up')
MIN_PIN_LENGTH = 4
# Shown in the dashboard; the rest are summed as "other apps".
TOP_APPS = 8


def desktop_id(app_id):
    app_id = (app_id or '').strip()
    return app_id if not app_id or app_id.endswith('.desktop') else app_id + '.desktop'


def default_policy(mode='preschool'):
    return {
        'mode': mode,
        'allowed_apps': [] if mode == 'preschool' else None,
        'blocked_apps': [],
        'daily_limit_minutes': 60 if mode == 'preschool' else 120,
        'allowed_hours': None,
        'app_limits': {},
        'on_time_up': 'rest',
        'saved_modes': {},
    }


def normalized_policy(policy):
    """A full copy with every key present, so the UI can edit it freely."""
    base = default_policy((policy or {}).get('mode', 'preschool'))
    result = dict(base)
    for key, value in (policy or {}).items():
        if key in base:
            result[key] = value
    result['blocked_apps'] = list(result.get('blocked_apps') or [])
    if result.get('allowed_apps') is not None:
        result['allowed_apps'] = list(result['allowed_apps'])
    result['app_limits'] = dict(result.get('app_limits') or {})
    result['saved_modes'] = copy.deepcopy(result.get('saved_modes') or {})
    # The YouTube list comes from kancild (0.2.2 and later), which fills in
    # its default list; without it there is no list to edit.
    if isinstance((policy or {}).get('youtube'), list):
        result['youtube'] = copy.deepcopy(policy['youtube'])
    # Shown unless the parent turned it off (kancild 0.2.4 and later).
    result['show_time_left'] = (policy or {}).get('show_time_left') is not False
    # Names given to apps for the child's home (kancild 0.2.9 and later).
    result['app_names'] = dict((policy or {}).get('app_names') or {})
    return result


def set_mode(policy, mode):
    """Switch mode, keeping each mode's own settings.

    The settings in use are saved for the old mode and the new mode gets its
    saved settings back. A mode used for the first time starts from the
    current settings: preschool with an empty app list, school without one.
    """
    if mode not in MODES:
        raise ValueError(mode)
    policy = normalized_policy(policy)
    current = policy['mode']
    if mode == current:
        return policy
    saved = policy['saved_modes']
    saved[current] = {key: copy.deepcopy(policy[key]) for key in MODE_SETTINGS}
    restored = saved.pop(mode, None)
    if restored is not None:
        base = default_policy(mode)
        for key in MODE_SETTINGS:
            policy[key] = copy.deepcopy(restored.get(key, base[key]))
    elif mode == 'preschool':
        policy['allowed_apps'] = []
    else:
        policy['allowed_apps'] = None
    policy['mode'] = mode
    return policy


def app_enabled(policy, app_id):
    """Whether the app may be used under @policy (ignoring time limits)."""
    app = desktop_id(app_id)
    if app in policy.get('blocked_apps', []):
        return False
    allowed = policy.get('allowed_apps')
    return app in allowed if allowed is not None else True


def set_app_enabled(policy, app_id, enabled):
    """Allow or forbid one app: in preschool through the allow-list (new apps
    go last on home), in school through the block-list."""
    policy = normalized_policy(policy)
    app = desktop_id(app_id)
    blocked = [a for a in policy['blocked_apps'] if a != app]
    if policy.get('allowed_apps') is not None:
        allowed = [a for a in policy['allowed_apps'] if a != app]
        if enabled:
            allowed.append(app)
        policy['allowed_apps'] = allowed
    elif not enabled:
        blocked.append(app)
    policy['blocked_apps'] = blocked
    return policy


def set_app_limit(policy, app_id, minutes):
    """Daily minutes for one app. None removes the limit; 0 is a real
    choice ("not today")."""
    policy = normalized_policy(policy)
    app = desktop_id(app_id)
    if minutes is None:
        policy['app_limits'].pop(app, None)
    else:
        policy['app_limits'][app] = max(0, min(24 * 60, int(minutes)))
    return policy


MAX_APP_NAME = 60


def app_name(policy, app_id):
    """The name a parent gave the app for the child's home, or None."""
    return (policy.get('app_names') or {}).get(desktop_id(app_id))


def set_app_name(policy, app_id, name):
    """Give the app a name on the child's home; an empty name (or the
    app's own @original name) goes back to the app's own."""
    policy = normalized_policy(policy)
    app = desktop_id(app_id)
    name = ' '.join((name or '').split())[:MAX_APP_NAME]
    if name:
        policy['app_names'][app] = name
    else:
        policy['app_names'].pop(app, None)
    return policy


def parse_hhmm(text):
    """"07:30" -> (7, 30); raises ValueError."""
    hours, minutes = text.split(':')
    hours, minutes = int(hours), int(minutes)
    if not (0 <= hours <= 23 and 0 <= minutes <= 59):
        raise ValueError(text)
    return hours, minutes


def hhmm(hours, minutes):
    return f'{int(hours):02d}:{int(minutes):02d}'


MAX_PIN_LENGTH = 64
# The on-screen PIN keypad: 1-9, then an empty cell, 0 and delete.
PIN_PAD_KEYS = ('1', '2', '3', '4', '5', '6', '7', '8', '9', None, '0', 'back')


def pin_pad_press(text, key):
    """@text after pressing @key on the PIN keypad ('0'..'9' or 'back')."""
    text = text or ''
    if key == 'back':
        return text[:-1]
    if isinstance(key, str) and len(key) == 1 and key.isdigit() and len(text) < MAX_PIN_LENGTH:
        return text + key
    return text


def check_pin(pin, repeat):
    """None when acceptable, else a short reason key: 'short' or 'mismatch'."""
    if len(pin or '') < MIN_PIN_LENGTH:
        return 'short'
    if pin != repeat:
        return 'mismatch'
    return None


def split_duration(seconds):
    """Seconds -> (hours, minutes), rounding to the nearest minute."""
    minutes = int(round((seconds or 0) / 60))
    return minutes // 60, minutes % 60


def day_series(report, today, days):
    """[(date, seconds)] for the @days days ending @today (datetime.date),
    oldest first, filling days without use with 0."""
    by_day = (report or {}).get('days', {})
    series = []
    for offset in range(days - 1, -1, -1):
        date = today - datetime.timedelta(days=offset)
        key = date.isoformat()
        series.append((date, int(by_day.get(key, {}).get('total', 0))))
    return series


def top_apps(apps, limit=TOP_APPS):
    """[(app_id, seconds)] most used first; the rest, and time not
    attributed to an app (''), summed as a final ('', seconds) entry."""
    items = sorted(((a, int(s)) for a, s in (apps or {}).items() if a and s > 0),
                   key=lambda kv: (-kv[1], kv[0]))
    head, tail = items[:limit], items[limit:]
    other = sum(s for _a, s in tail) + int((apps or {}).get('', 0))
    if other > 0:
        head.append(('', other))
    return head


# ---------------------------------------------------------------------------
# YouTube allow-list ("Watch"/"Nonton"). Entries are kancild's:
# {"kind": "channel" | "video" | "playlist", "id": ..., "title": ...}
# ---------------------------------------------------------------------------
YOUTUBE_HOSTS = ('youtube.com', 'www.youtube.com', 'm.youtube.com',
                 'music.youtube.com', 'youtube-nocookie.com',
                 'www.youtube-nocookie.com')
_CHANNEL_ID_RE = re.compile(r'^UC[A-Za-z0-9_-]{22}$')
_HANDLE_RE = re.compile(r'^@[A-Za-z0-9._-]{3,30}$')
_VIDEO_RE = re.compile(r'^[A-Za-z0-9_-]{11}$')
_PLAYLIST_RE = re.compile(r'^[A-Za-z0-9_-]{10,64}$')


def parse_youtube(text):
    """A YouTube link (or a bare @handle or channel id) as
    {"kind", "id"}, or None when it is not one kancild can keep.

    Old /c/name and /user/name links have no id to keep without asking
    YouTube, so they are not accepted; the channel's @handle link is.
    """
    text = (text or '').strip()
    if not text:
        return None
    if _HANDLE_RE.match(text):
        return {'kind': 'channel', 'id': text}
    if _CHANNEL_ID_RE.match(text):
        return {'kind': 'channel', 'id': text}

    if '://' not in text:
        text = 'https://' + text
    try:
        url = urllib.parse.urlsplit(text)
    except ValueError:
        return None
    host = (url.hostname or '').lower()
    parts = [urllib.parse.unquote(p) for p in url.path.split('/') if p]
    query = urllib.parse.parse_qs(url.query)

    def video(value):
        return {'kind': 'video', 'id': value} if value and _VIDEO_RE.match(value) else None

    if host == 'youtu.be':
        return video(parts[0] if parts else '')
    if host not in YOUTUBE_HOSTS:
        return None
    if not parts:
        return None
    first = parts[0]
    if first == 'watch':
        found = video((query.get('v') or [''])[0])
        if found:
            return found
        first = 'playlist'
    if first == 'playlist':
        value = (query.get('list') or [''])[0]
        return {'kind': 'playlist', 'id': value} if _PLAYLIST_RE.match(value) else None
    if first in ('shorts', 'embed', 'live', 'v') and len(parts) > 1:
        return video(parts[1])
    if first == 'channel' and len(parts) > 1 and _CHANNEL_ID_RE.match(parts[1]):
        return {'kind': 'channel', 'id': parts[1]}
    if _HANDLE_RE.match(first):
        return {'kind': 'channel', 'id': first}
    return None


def youtube_key(entry):
    """What makes two entries the same (as kancild sees it)."""
    value = entry['id']
    if entry['kind'] == 'channel' and value.startswith('@'):
        value = value.lower()
    return entry['kind'], value


def youtube_url(entry):
    """The link to open an entry in a browser."""
    kind, value = entry['kind'], entry['id']
    if kind == 'video':
        return f'https://www.youtube.com/watch?v={value}'
    if kind == 'playlist':
        return f'https://www.youtube.com/playlist?list={value}'
    if value.startswith('@'):
        return f'https://www.youtube.com/{value}'
    return f'https://www.youtube.com/channel/{value}'


def add_youtube(policy, entry, title=''):
    """@policy with @entry ({"kind", "id"}) added at the top of the list.
    An entry already there only gets the new title (when one is given)."""
    policy = normalized_policy(policy)
    items = policy.setdefault('youtube', [])
    title = (title or '').strip()
    for item in items:
        if youtube_key(item) == youtube_key(entry):
            if title:
                item['title'] = title
            item['enabled'] = True  # Added again: switched on.
            return policy
    items.insert(0, {'kind': entry['kind'], 'id': entry['id'], 'title': title, 'enabled': True})
    return policy


def youtube_enabled(entry):
    return entry.get('enabled', True) is not False


def set_youtube_enabled(policy, entry, enabled):
    """Switch one entry on or off, keeping it in the list."""
    policy = normalized_policy(policy)
    for item in policy.get('youtube', []):
        if youtube_key(item) == youtube_key(entry):
            item['enabled'] = bool(enabled)
    return policy


def remove_youtube(policy, entry):
    policy = normalized_policy(policy)
    policy['youtube'] = [item for item in policy.get('youtube', [])
                         if youtube_key(item) != youtube_key(entry)]
    return policy


def network_panel(net_dir='/sys/class/net'):
    """The GNOME Settings panel for networks: "wifi" when the computer has a
    Wi-Fi device, else "network" (cable, VPN, proxy)."""
    try:
        names = os.listdir(net_dir)
    except OSError:
        return 'network'
    for name in names:
        if os.path.isdir(os.path.join(net_dir, name, 'wireless')) or \
                os.path.exists(os.path.join(net_dir, name, 'phy80211')):
            return 'wifi'
    return 'network'
