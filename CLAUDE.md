# Kancil GNOME Shell Extension

Kancil is the BlankOn desktop for children, packaged as its own extension
(`kancil-gnome-shell-extension`, uuid `kancil@blankonlinux.id`, gettext
domain `kancil`). It started as a fork of the Praya extension
(github.com/BlankOn/praya-gnome-shell-extension) and has its own namespace:
files, CSS classes (`kancil-*`), the `~/.config/kancil` settings folder,
environment variables (`KANCIL_*`) and app ids. The only Praya names left are
those of Praya Service (`com.github.blankon.praya` on D-Bus, the `praya`
systemd user unit), a separate project used for posture monitoring and AI.
Kancil and Praya can be installed together, but only one is on at a time:
**`rivals.js`** (the same file is in Praya) keeps whichever was turned on
last, the one further down `enabled-extensions`, and turns the other off.
The per-user updater turns Kancil on at first install but, after updates,
leaves it off when the user chose Praya; Praya's updater does the same.

## Version Bumping

When bumping the version, update **all three** places:

1. **`constants.js`** — `export const VERSION = 'x.y.z';`
2. **`debian/changelog`** — add a new entry at the top with the new version `kancil-gnome-shell-extension (x.y.z-1)`
3. **`kancil-preferences.py`** — `VERSION = 'x.y.z'`

## Translations

When adding or modifying UI strings, always maintain both **English** and **Bahasa Indonesia** translations:

- Wrap strings with `_('...')` for translation support
- Update **`po/id.po`** with the corresponding Bahasa Indonesia translation

## Tests

Run the unit tests with:

```
make test
```

This runs the Node tests for the JS helpers (`*.test.js` via `node --test`)
and the Python `unittest` suite (`test_*.py`). The pure start-button logic
lives in **`startButton.js`** so it can be tested without GNOME Shell.

## Contributors

The "About Kancil" preferences page lists the project's contributors. The list
is generated from git history by **`tools/gen-contributors.py`** into the
committed module **`contributors.py`** (`make contributors`). Names and
e-mails are taken from the git author fields and ordered by commit count.
Regenerate and commit it whenever a new person contributes; packaging copies
the file as-is, so builds from a tarball (no `.git`) still work.

This is automated by the committed git hook **`.githooks/pre-commit`**, which
regenerates `contributors.py` and stages it on every commit. Enable it once
per clone with **`make hooks`**. Bypass a single commit with
`git commit --no-verify`.

Author names are normalized by **`.mailmap`** (for example the old `sendz`
now shows as `Sendy Aditya Suryana`). Update `.mailmap` when someone changes
their display name, then run `make contributors`.

## Build variants

The extension ships in two variants built from one source tree:

- **BlankOn** (default) — uuid `kancil@blankonlinux.id`, keeps the BlankOn
  branding, the "Default logo" start-button option, and the distro-specific
  packaging (gschema override, per-user updater, autostart).
- **Generic** — uuid `kancil-generic@blankonlinux.id`, no BlankOn branding, no
  "Default logo" option, start button defaults to an "Applications" icon+text.

Select the variant at build time with the `KANCIL_GENERIC=1` environment flag.

The variant is baked in by the generator **`tools/gen-distro.sh`**, which
renders the templates **`distro.js.in`**, **`distro.py.in`** and
**`metadata.json.in`** into the git-ignored **`distro.js`**, **`distro.py`**
and **`metadata.json`**. Source files import the variant values
(`IS_GENERIC`, `UUID`, `HAS_BLANKON_ABOUT`, `START_BUTTON_MODES`,
`DEFAULT_START_BUTTON`) from those generated modules.

Local development targets have `-generic` counterparts that set
`KANCIL_GENERIC=1`:

```
make run-generic
make run-mutter-devkit-generic
make install-user-generic
make install-system-generic
make test-generic
make distro / distro-generic
```

`make run` and `make run-mutter-devkit` first stop anything a previous run
left behind (its shell, the devkit viewer, gnome-remote-desktop, the RDP
client and apps opened inside), via **`tools/dev-cleanup.sh`**, so a frozen or
doubled-up run never leaves the next one blank.

Always run `make distro` (or `distro-generic`) before the `run*`/`install*`/
`test*` targets; they depend on it. Debian builds one binary package,
`kancil-gnome-shell-extension` (BlankOn variant only; Kancil is BlankOn-only),
via `debian/install-extension.sh`. It depends on `kancil-service` (>= 0.2.0)
and on GTK4/libadwaita for the Control Center.
## Installing for testing in a real session

- **`make install-user`** copies the working tree to
  `~/.local/share/gnome-shell/extensions/<uuid>` and stamps
  `.installed-version` with the installed package version. Without that stamp
  the packaged autostart updater (`debian/kancil-update-user.sh`) replaces the
  copy with the packaged one at the next login.
- **`make install-system`** (run as your normal user; it calls `sudo` itself,
  via **`tools/install-system.sh`**) installs over the Debian package's files
  in `/usr/share`, using `debian/install-extension.sh` for the same file set,
  plus the BlankOn updater and gschema override. It then refreshes the
  per-user copy, which GNOME Shell prefers over the system one. The next
  package upgrade overwrites these files.

## Kancil (children's mode)

Kancil is the BlankOn desktop for children. The mode of each child account (`preschool` or
`school`) and its limits come from **kancild**, a separate root system service
(`id.blankonlinux.Kancil` on the system bus, repository `kancil-service`),
which also enforces them. The extension only shapes the interface:

- **`kancilMode.js`**: pure helpers (status parsing, time left, tile colours),
  tested by `kancilMode.test.js`.
- **`kancilClient.js`**: reads `GetStatus` and follows kancild's signals.
- **`preschool.js`**: preschool mode. Bigger top bar with the BlankOn logo,
  app name and big close button, time left, brightness and volume; the Kancil
  panel becomes an almost full-screen home of big tiles, opened from the
  logo (never by itself, not even at start); windows stay maximized and only
  one app is on screen at a time: opening one puts the others in the
  background (minimized, as they were; up to 10, `MAX_BACKGROUND_APPS`, then
  the one used longest ago is closed), and the big close button does too,
  except for the Kancil Control Center, which really closes. Closing never
  opens home; the desktop shows.
  A search box after the greeting filters the tiles by name (`matchesSearch`;
  home takes the keyboard while it is in use, and moving tiles is off while
  searching). Children reorder the tiles by holding one (saved in
  `~/.config/kancil/home-order.json`). A power button at home's top right
  opens a big dialog to sleep (GNOME's suspend action, shown only when the
  computer can suspend), log out, restart or turn off, through gnome-session;
  GNOME's own end-session dialog is skipped unless an app has unsaved work.
  Shortcuts that move, minimize, switch apps or open the overview are turned
  off while it is active and reset to their defaults when it ends. App
  windows have no title bar buttons (`button-layout` is empty); while a
  dialog (file picker, save dialog) is in front it is `:close`, and the big
  top-bar close button closes only that dialog.
- **`restScreen.js`**: in both modes, the full-screen rest screen when the
  day's time is up (the GNOME lock screen would not hold: the account password
  is the child's), the card shown when one app's time is up, and the "minutes
  left" banner. Parents add time there with the parent PIN.
- **`kancil-control-center.py`** (with the pure **`kancil_control.py`**, tested
  by `test_kancil_control.py`): the parents' GTK4/libadwaita app, run inside
  the child's session from the Kancil menu or by pressing the face on the
  preschool home (it grows over everything while held; letting go opens it).
  First-run setup wizard, then a parent PIN (held by kancild, never the
  account password); dashboard, apps with per-app limits, "Watch" (Nonton:
  the YouTube allow-list), screen time, security.
  `id.blankonlinux.KancilControlCenter.desktop` gives it a name.
- **App names for the child** (Apps page, pencil button): `app_names` in the
  policy (kancild 0.2.9+), e.g. "Menggambar" for Drawy. The Control Center
  keeps the app's own name as the row title; the preschool tiles, top bar,
  search (which also finds the own name) and time-up messages use the new one.
- **Touchscreen** (Security page, shown only when the computer has one):
  `GetTouchscreen`/`SetTouchscreen` on kancild (0.2.8+), which writes or
  removes a udev rule telling libinput to ignore touchscreens, for every
  account, and replugs them so it applies at once.
- **YouTube allow-list** ("Watch"): channels (`@handle` or `UC…` id), videos
  and playlists, parsed from pasted links by `kc.parse_youtube`. kancild
  (0.2.2+) keeps it in the policy's `youtube` key, shared by both modes, with
  a default list of children's channels, and a video app for children reads
  it over the same D-Bus API with `GetYoutubeAllowList()` (re-read on
  `PolicyChanged`); entries switched off in the Control Center (`enabled`
  false) stay in the list but are not given out. kancild does not block YouTube itself.
- The extension reports the app in front and idle time to kancild
  (`ReportActivity`) for the per-app history and limits. It reports idle
  while the screen is dark or locked (GNOME's screen shield), so that is not
  screen time; kancild also stops counting while suspended, logged out,
  switched away, locked, and while the rest screen is up, the Control Center
  or Warsi (the parents' tools, never stopped by kancild) is in front.
- The Control Center's Apps page has a "More apps" button that opens Warsi
  (`id.blankonlinux.warsi.desktop`); the app lists follow
  `Gio.AppInfoMonitor`, so newly installed apps appear right away.
- `show_time_left` in the policy (Screen time page, default on) shows or
  hides "Time left: 3 min" next to the logo on the preschool top bar.
- **`displayScale.js`**: while preschool is on, the display scale is set to
  150% (or the closest scale the screen mode supports) as a temporary Mutter
  configuration, never saved to `monitors.xml`, and put back afterwards.

Without kancild (development), set the mode through the environment of the
shell, for example in a nested or headless test shell:

```
KANCIL_MODE=preschool \
KANCIL_APPS=org.gnome.Calculator,org.gnome.clocks \
KANCIL_LIMIT_MINUTES=45 make run
```

or simply `make run-preschool` (devkit window) / `make run-preschool-rdp`
(RDP), which set a default app list of twenty apps (override with
`KANCIL_APPS=...` and `KANCIL_LIMIT_MINUTES=...`).

The override is ignored whenever kancild is running. To try the whole stack (real kancild
on the session bus, PIN, Control Center, per-app limits, rest screen) without
installing anything: `make run-kancil` (needs `../kancil-service`; state in
`.kancil-dev-state`, delete it to see the setup wizard again), or
`make run-kancil-preschool` to start managed in preschool mode straight away
when there are no settings yet. Anything that
talks to such a development kancild needs `KANCIL_BUS=session`.
