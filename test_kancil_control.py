"""Unit tests for kancil_control.py (the Control Center's pure helpers)."""

import datetime
import os
import tempfile
import unittest

import kancil_control as kc


class PolicyEditTest(unittest.TestCase):
    def test_default_and_normalized(self):
        p = kc.default_policy('preschool')
        self.assertEqual(p['allowed_apps'], [])
        self.assertEqual(kc.default_policy('school')['allowed_apps'], None)
        n = kc.normalized_policy({'mode': 'school', 'colour': 'red', 'blocked_apps': None})
        self.assertNotIn('colour', n)
        self.assertEqual(n['blocked_apps'], [])
        self.assertEqual(n['app_limits'], {})
        self.assertEqual(kc.normalized_policy(None)['mode'], 'preschool')

    def test_app_names(self):
        p = kc.normalized_policy({'mode': 'school'})
        self.assertEqual(p['app_names'], {})
        self.assertIsNone(kc.app_name(p, 'drawy.desktop'))
        named = kc.set_app_name(p, 'drawy', '  Menggambar ')
        self.assertEqual(kc.app_name(named, 'drawy.desktop'), 'Menggambar')
        self.assertEqual(p['app_names'], {})  # a copy was changed
        self.assertEqual(kc.set_mode(named, 'preschool')['app_names'], {'drawy.desktop': 'Menggambar'})
        back = kc.set_app_name(named, 'drawy.desktop', '   ')
        self.assertIsNone(kc.app_name(back, 'drawy'))
        self.assertEqual(len(kc.app_name(kc.set_app_name(p, 'x', 'y' * 99), 'x')), 60)

    def test_show_time_left(self):
        self.assertTrue(kc.normalized_policy({'mode': 'school'})['show_time_left'])
        off = kc.normalized_policy({'mode': 'school', 'show_time_left': False})
        self.assertFalse(off['show_time_left'])
        self.assertFalse(kc.set_mode(off, 'preschool')['show_time_left'])

    def test_set_mode(self):
        p = kc.set_mode(kc.default_policy('school'), 'preschool')
        self.assertEqual(p['allowed_apps'], [])
        p = kc.set_app_enabled(p, 'tuxpaint', True)
        school = kc.set_mode(p, 'school')
        self.assertIsNone(school['allowed_apps'])
        with self.assertRaises(ValueError):
            kc.set_mode(p, 'toddler')

    def test_switching_back_keeps_each_mode(self):
        p = kc.default_policy('preschool')
        p = kc.set_app_enabled(p, 'tuxpaint', True)
        p = kc.set_app_limit(p, 'tuxpaint', 20)
        p['daily_limit_minutes'] = 45
        p['allowed_hours'] = {'start': '07:00', 'end': '18:00'}
        preschool = kc.normalized_policy(p)

        school = kc.set_mode(p, 'school')
        self.assertIsNone(school['allowed_apps'])
        school = kc.set_app_enabled(school, 'steam', False)
        school['daily_limit_minutes'] = 120
        school['allowed_hours'] = None
        school = kc.set_app_limit(school, 'tuxpaint', None)

        back = kc.set_mode(school, 'preschool')
        for key in kc.MODE_SETTINGS:
            self.assertEqual(back[key], preschool[key], key)
        again = kc.set_mode(back, 'school')
        self.assertEqual(again['blocked_apps'], ['steam.desktop'])
        self.assertEqual(again['daily_limit_minutes'], 120)
        self.assertIsNone(again['allowed_hours'])
        self.assertIn('preschool', again['saved_modes'])
        self.assertNotIn('school', again['saved_modes'])

    def test_saved_settings_are_copies(self):
        p = kc.set_app_enabled(kc.default_policy('preschool'), 'tuxpaint', True)
        school = kc.set_mode(p, 'school')
        back = kc.set_mode(school, 'preschool')
        back['allowed_apps'].append('x.desktop')
        self.assertEqual(school['saved_modes']['preschool']['allowed_apps'],
                         ['tuxpaint.desktop'])

    def test_enable_in_preschool_uses_allow_list(self):
        p = kc.default_policy('preschool')
        p = kc.set_app_enabled(p, 'tuxpaint', True)
        p = kc.set_app_enabled(p, 'gcompris.desktop', True)
        self.assertEqual(p['allowed_apps'], ['tuxpaint.desktop', 'gcompris.desktop'])
        self.assertTrue(kc.app_enabled(p, 'tuxpaint'))
        self.assertFalse(kc.app_enabled(p, 'firefox'))
        p = kc.set_app_enabled(p, 'tuxpaint', False)
        self.assertEqual(p['allowed_apps'], ['gcompris.desktop'])

    def test_enable_in_school_uses_block_list(self):
        p = kc.default_policy('school')
        p = kc.set_app_enabled(p, 'steam', False)
        self.assertEqual(p['blocked_apps'], ['steam.desktop'])
        self.assertFalse(kc.app_enabled(p, 'steam'))
        self.assertTrue(kc.app_enabled(p, 'firefox'))
        p = kc.set_app_enabled(p, 'steam', True)
        self.assertEqual(p['blocked_apps'], [])

    def test_app_limits(self):
        p = kc.set_app_limit(kc.default_policy(), 'tuxpaint', 30)
        self.assertEqual(p['app_limits'], {'tuxpaint.desktop': 30})
        p = kc.set_app_limit(p, 'tuxpaint', 0)
        self.assertEqual(p['app_limits'], {'tuxpaint.desktop': 0})
        p = kc.set_app_limit(p, 'tuxpaint', None)
        self.assertEqual(p['app_limits'], {})
        p = kc.set_app_limit(p, 'x', 99999)
        self.assertEqual(p['app_limits']['x.desktop'], 24 * 60)


class YoutubeTest(unittest.TestCase):
    def test_parse_links(self):
        cases = {
            'https://www.youtube.com/@SesameStreet': ('channel', '@SesameStreet'),
            'youtube.com/@SesameStreet/videos': ('channel', '@SesameStreet'),
            '@nussaofficialseries': ('channel', '@nussaofficialseries'),
            'https://www.youtube.com/channel/UCu0yQD7NFMyLu_-TmKa4Hqg':
                ('channel', 'UCu0yQD7NFMyLu_-TmKa4Hqg'),
            'UCu0yQD7NFMyLu_-TmKa4Hqg': ('channel', 'UCu0yQD7NFMyLu_-TmKa4Hqg'),
            'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s': ('video', 'dQw4w9WgXcQ'),
            'https://youtu.be/dQw4w9WgXcQ?si=abc': ('video', 'dQw4w9WgXcQ'),
            'https://m.youtube.com/shorts/dQw4w9WgXcQ': ('video', 'dQw4w9WgXcQ'),
            'https://www.youtube.com/playlist?list=PLx0sYbCqOb8TBPRdmBHs5Iftvv9TPboYG':
                ('playlist', 'PLx0sYbCqOb8TBPRdmBHs5Iftvv9TPboYG'),
            'https://www.youtube.com/watch?list=PLx0sYbCqOb8TBPRdmBHs5Iftvv9TPboYG':
                ('playlist', 'PLx0sYbCqOb8TBPRdmBHs5Iftvv9TPboYG'),
        }
        for text, (kind, ident) in cases.items():
            self.assertEqual(kc.parse_youtube(text), {'kind': kind, 'id': ident}, text)
        for text in ('', 'hello there', 'https://vimeo.com/123456',
                     'https://www.youtube.com/c/SesameStreet',
                     'https://www.youtube.com/user/sesamestreet',
                     'https://www.youtube.com/', 'https://evil.com/@SesameStreet',
                     'https://www.youtube.com/watch?v=short',
                     'dQw4w9WgXcQ', 'SesameStree'):
            self.assertIsNone(kc.parse_youtube(text), text)

    def test_switch_on_and_off(self):
        p = kc.normalized_policy({'mode': 'school', 'youtube': [
            {'kind': 'channel', 'id': '@SesameStreet', 'title': 'Sesame Street'}]})
        self.assertTrue(kc.youtube_enabled(p['youtube'][0]))
        off = kc.set_youtube_enabled(p, {'kind': 'channel', 'id': '@sesamestreet'}, False)
        self.assertFalse(kc.youtube_enabled(off['youtube'][0]))
        self.assertEqual(len(off['youtube']), 1)
        self.assertTrue(kc.youtube_enabled(p['youtube'][0]))  # a copy was changed
        again = kc.add_youtube(off, {'kind': 'channel', 'id': '@SesameStreet'})
        self.assertTrue(kc.youtube_enabled(again['youtube'][0]))

    def test_urls(self):
        self.assertEqual(kc.youtube_url({'kind': 'channel', 'id': '@a_b'}),
                         'https://www.youtube.com/@a_b')
        self.assertEqual(kc.youtube_url({'kind': 'video', 'id': 'dQw4w9WgXcQ'}),
                         'https://www.youtube.com/watch?v=dQw4w9WgXcQ')

    def test_normalized_keeps_the_list_only_when_there(self):
        self.assertNotIn('youtube', kc.normalized_policy({'mode': 'school'}))
        items = [{'kind': 'video', 'id': 'dQw4w9WgXcQ', 'title': ''}]
        n = kc.normalized_policy({'mode': 'school', 'youtube': items})
        self.assertEqual(n['youtube'], items)
        self.assertIsNot(n['youtube'][0], items[0])

    def test_add_and_remove(self):
        p = kc.normalized_policy({'mode': 'school', 'youtube': [
            {'kind': 'channel', 'id': '@SesameStreet', 'title': 'Sesame Street'}]})
        p = kc.add_youtube(p, {'kind': 'video', 'id': 'dQw4w9WgXcQ'}, ' Song ')
        self.assertEqual(p['youtube'][0], {'kind': 'video', 'id': 'dQw4w9WgXcQ', 'title': 'Song',
                                           'enabled': True})
        same = kc.add_youtube(p, {'kind': 'channel', 'id': '@sesamestreet'})
        self.assertEqual(len(same['youtube']), 2)
        self.assertEqual(same['youtube'][1]['title'], 'Sesame Street')
        renamed = kc.add_youtube(p, {'kind': 'channel', 'id': '@sesamestreet'}, 'Elmo')
        self.assertEqual(renamed['youtube'][1]['title'], 'Elmo')
        gone = kc.remove_youtube(p, {'kind': 'channel', 'id': '@SESAMESTREET'})
        self.assertEqual([e['kind'] for e in gone['youtube']], ['video'])
        # Switching mode keeps the list: it is shared by both modes.
        self.assertEqual(kc.set_mode(p, 'preschool')['youtube'], p['youtube'])


class PinPadTest(unittest.TestCase):
    def test_press(self):
        self.assertEqual(kc.pin_pad_press('', '1'), '1')
        self.assertEqual(kc.pin_pad_press('12', '0'), '120')
        self.assertEqual(kc.pin_pad_press('ab', 'back'), 'a')
        self.assertEqual(kc.pin_pad_press('', 'back'), '')
        self.assertEqual(kc.pin_pad_press(None, '7'), '7')
        self.assertEqual(kc.pin_pad_press('1', None), '1')
        self.assertEqual(kc.pin_pad_press('1', 'x'), '1')
        self.assertEqual(kc.pin_pad_press('9' * 64, '1'), '9' * 64)

    def test_keys(self):
        self.assertEqual(len(kc.PIN_PAD_KEYS), 12)
        self.assertEqual([k for k in kc.PIN_PAD_KEYS if k and k != 'back'],
                         list('1234567890'))


class NetworkPanelTest(unittest.TestCase):
    def test_wifi_or_network(self):
        with tempfile.TemporaryDirectory() as net:
            os.makedirs(os.path.join(net, 'lo'))
            os.makedirs(os.path.join(net, 'enp3s0'))
            self.assertEqual(kc.network_panel(net), 'network')
            os.makedirs(os.path.join(net, 'wlp2s0', 'wireless'))
            self.assertEqual(kc.network_panel(net), 'wifi')
        self.assertEqual(kc.network_panel('/nonexistent/kancil'), 'network')


class SmallHelpersTest(unittest.TestCase):
    def test_hhmm(self):
        self.assertEqual(kc.parse_hhmm('07:30'), (7, 30))
        self.assertEqual(kc.hhmm(7, 5), '07:05')
        for bad in ['24:00', '7', 'aa:bb', '07:60']:
            with self.assertRaises(ValueError):
                kc.parse_hhmm(bad)

    def test_check_pin(self):
        self.assertEqual(kc.check_pin('12', '12'), 'short')
        self.assertEqual(kc.check_pin('1234', '1235'), 'mismatch')
        self.assertIsNone(kc.check_pin('1234', '1234'))

    def test_split_duration(self):
        self.assertEqual(kc.split_duration(0), (0, 0))
        self.assertEqual(kc.split_duration(89), (0, 1))
        self.assertEqual(kc.split_duration(3900), (1, 5))
        self.assertEqual(kc.split_duration(None), (0, 0))


class DashboardDataTest(unittest.TestCase):
    def test_day_series_fills_gaps(self):
        report = {'days': {'2026-12-10': {'total': 600}, '2026-12-12': {'total': 1200}}}
        series = kc.day_series(report, datetime.date(2026, 12, 12), 3)
        self.assertEqual([(d.isoformat(), s) for d, s in series],
                         [('2026-12-10', 600), ('2026-12-11', 0), ('2026-12-12', 1200)])
        self.assertEqual(len(kc.day_series(None, datetime.date(2026, 12, 12), 7)), 7)

    def test_top_apps(self):
        apps = {'a': 10, 'b': 300, 'c': 200, '': 50, 'd': 0}
        self.assertEqual(kc.top_apps(apps, limit=2), [('b', 300), ('c', 200), ('', 60)])
        self.assertEqual(kc.top_apps({}), [])
        self.assertEqual(kc.top_apps({'a': 5}), [('a', 5)])


if __name__ == '__main__':
    unittest.main()
