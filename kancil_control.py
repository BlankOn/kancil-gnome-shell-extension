"""Pure helpers for the Kancil Control Center (kancil-control-center.py).

No GTK or D-Bus here, so this is unit tested with plain Python
(test_kancil_control.py). Policies are the JSON objects kancild uses (see
DBUS.md in kancil-service).
"""

import datetime

MODES = ('preschool', 'school')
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
    return result


def set_mode(policy, mode):
    """Switch mode, keeping what still makes sense. Preschool always has an
    allow-list (kept from before when there was one); school has none."""
    if mode not in MODES:
        raise ValueError(mode)
    policy = normalized_policy(policy)
    if mode == 'preschool' and policy.get('allowed_apps') is None:
        policy['allowed_apps'] = []
    if mode == 'school':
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


def move_app(policy, app_id, delta):
    """Move an allowed app earlier (delta < 0) or later on the home screen."""
    policy = normalized_policy(policy)
    allowed = policy.get('allowed_apps')
    app = desktop_id(app_id)
    if not allowed or app not in allowed:
        return policy
    i = allowed.index(app)
    j = max(0, min(len(allowed) - 1, i + delta))
    allowed.insert(j, allowed.pop(i))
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


def parse_hhmm(text):
    """"07:30" -> (7, 30); raises ValueError."""
    hours, minutes = text.split(':')
    hours, minutes = int(hours), int(minutes)
    if not (0 <= hours <= 23 and 0 <= minutes <= 59):
        raise ValueError(text)
    return hours, minutes


def hhmm(hours, minutes):
    return f'{int(hours):02d}:{int(minutes):02d}'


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
