DOMAIN = kancil
POTFILES_JS = $(shell grep '\.js$$' po/POTFILES.in)
POTFILES_PY = $(shell grep '\.py$$' po/POTFILES.in)
LINGUAS = $(shell cat po/LINGUAS)

# Variant selection: KANCIL_GENERIC=1 builds the generic (other-distro)
# variant. Unset (0) builds the BlankOn variant (the default).
KANCIL_GENERIC ?= 0
export KANCIL_GENERIC

# Generate the variant module, then read the uuid from it.
distro:
	@tools/gen-distro.sh

# The uuid depends on the variant; ask the generator directly (no Node needed).
UUID = $(shell tools/gen-distro.sh --print-uuid 2>/dev/null)
EXT_DIR = $(HOME)/.local/share/gnome-shell/extensions/$(UUID)
EXT_FILES = extension.js indicator.js constants.js chatbot.js chatbotEndpoint.js taskbar.js \
	translations.js touch-helper.js startButton.js searchProviders.js \
	searchResults.js searchEngine.js powerIndicator.js rivals.js kancilMode.js kancilClient.js preschool.js displayScale.js restScreen.js sessionRepair.js distro.js metadata.json \
	contributors.py stylesheet.css lowspec-dialog.py kancil-preferences.py distro.py assets locale \
	kancil_control.py kancil-control-center.py

# Install the working tree over the user's real installed extension, for
# trying it in an actual desktop session. `make run` does not need this.
# Deliberately a copy and not a symlink: the packaged autostart updater
# (kancil-update-user.sh) replaces this directory, which through a symlink
# would overwrite the git working tree.
#
# Remove the old directory first instead of copying over it. GNOME Shell
# mmaps the extension's gettext catalog, and overwriting it in place makes
# the running shell read the new catalog through the old mapping, which
# corrupts translated strings until the next shell start.
install-user: distro build-mo
	@rm -rf "$(EXT_DIR)"
	@mkdir -p "$(EXT_DIR)"
	@cp -r $(EXT_FILES) "$(EXT_DIR)"/
	@# Stamp the installed package version, or the packaged autostart updater
	@# sees no .installed-version at the next login and swaps this copy back
	@# for the packaged one in /usr/share. A later package upgrade still wins.
	@v=$$(dpkg-query -W -f='$${Version}' kancil-gnome-shell-extension 2>/dev/null); \
		if [ -n "$$v" ]; then echo "$$v" > "$(EXT_DIR)/.installed-version"; fi
	@echo "Installed working tree to $(EXT_DIR)"

# Generic variant of install-user.
install-user-generic:
	@$(MAKE) install-user KANCIL_GENERIC=1

# Install the working tree over the Debian package's files in /usr/share
# (and, for BlankOn, the updater and gschema override), then refresh the
# per-user copy the updater keeps. Run as your normal user: the script calls
# sudo itself. The next package upgrade replaces these files.
install-system: build-mo
	@tools/install-system.sh

# Generic variant of install-system.
install-system-generic:
	@$(MAKE) install-system KANCIL_GENERIC=1

# Runs the extension straight from the working tree (see tools/run-rdp.sh);
# nothing is copied into ~/.local/share. Use install-user for that.
run: distro build-mo
	dbus-run-session -- ./tools/run-rdp.sh

# Generic variant of run.
run-generic:
	@$(MAKE) run KANCIL_GENERIC=1

# Runs a nested GNOME Shell via GNOME 50's `--devkit`, also straight from the
# working tree (see tools/run-devkit.sh). Unlike `run` it needs no RDP client,
# but it does need /usr/libexec/mutter-devkit, which Debian/BlankOn lacks.
run-mutter-devkit: distro build-mo
	dbus-run-session -- ./tools/run-devkit.sh

# Generic variant of run-mutter-devkit.
run-mutter-devkit-generic:
	@$(MAKE) run-mutter-devkit KANCIL_GENERIC=1

# Kancil preschool mode without kancild, through its development override
# (see kancilClient.js). Override the app list or the limit on the command
# line, e.g. `make run-preschool KANCIL_LIMIT_MINUTES=5`.
# Twenty apps, enough for home to scroll. Written space-separated so it can
# span lines; joined with commas below.
KANCIL_APP_LIST ?= org.gnome.Calculator org.gnome.clocks org.gnome.Characters \
	org.gnome.Weather org.gnome.Snapshot org.gnome.Loupe org.gnome.Maps \
	ca.vtrlx.Parchment org.gnome.Sudoku io.github.bgrabitmap.LazPaint \
	org.kde.krita org.gnome.Rhythmbox3 org.gnome.Calendar org.gnome.Contacts \
	org.gnome.font-viewer org.gnome.TextEditor org.gnome.Papers \
	io.github.vallabhvidy.CubeTimer io.github.amit9838.mousam com.github.hugolabe.Wike
_kancil_comma := ,
_kancil_empty :=
_kancil_space := $(_kancil_empty) $(_kancil_empty)
KANCIL_APPS ?= $(subst $(_kancil_space),$(_kancil_comma),$(strip $(KANCIL_APP_LIST)))
KANCIL_LIMIT_MINUTES ?= 45
KANCIL_ENV = KANCIL_MODE=preschool KANCIL_APPS=$(KANCIL_APPS) \
	KANCIL_LIMIT_MINUTES=$(KANCIL_LIMIT_MINUTES)

# Preschool in a devkit window (the default), or over RDP. GNOME turns all
# animations off during remote-desktop sessions, so use the devkit one to see
# them.
run-preschool:
	@$(KANCIL_ENV) $(MAKE) run-mutter-devkit

run-preschool-rdp:
	@$(KANCIL_ENV) $(MAKE) run

# The whole Kancil stack in a devkit window: a development kancild from
# ../kancil-service (session bus, nothing installed, no enforcement), the
# extension following it, and the Kancil Control Center (Kancil menu, or a long
# press on the child's name). Settings and the parent PIN persist in
# .kancil-dev-state; delete it to start over with the setup wizard.
KANCIL_SERVICE ?= $(abspath $(CURDIR)/../kancil-service)
run-kancil:
	@test -d "$(KANCIL_SERVICE)/kancil" || { echo "kancil-service not found at $(KANCIL_SERVICE)"; exit 1; }
	@KANCIL_SERVICE_DIR="$(KANCIL_SERVICE)" KANCIL_STATE_DIR="$(CURDIR)/.kancil-dev-state" \
		$(MAKE) run-mutter-devkit

# Same, but when there are no settings yet the test account starts managed in
# preschool mode with the default test apps, skipping the setup wizard.
run-kancil-preschool:
	@KANCIL_SEED_APPS="$(KANCIL_APPS)" KANCIL_SEED_LIMIT="$(KANCIL_LIMIT_MINUTES)" \
		$(MAKE) run-kancil

# Generate the variant files without building.
distro-generic:
	@$(MAKE) distro KANCIL_GENERIC=1

# Regenerate contributors.py from git history. The result is committed, so a
# package built from a tarball (no .git) still ships the same list.
contributors:
	tools/gen-contributors.py

# Enable the repository's committed git hooks (see .githooks/). The pre-commit
# hook regenerates and stages contributors.py automatically.
hooks:
	git config core.hooksPath .githooks
	@echo "Git hooks enabled (core.hooksPath=.githooks)"

pot:
	xgettext --from-code=UTF-8 --language=JavaScript \
		--keyword=_ --keyword=N_ \
		--output=po/$(DOMAIN).pot \
		--package-name=$(DOMAIN) \
		$(POTFILES_JS)
	xgettext --from-code=UTF-8 --language=Python \
		--keyword=_ --keyword=N_ \
		--output=po/$(DOMAIN).pot \
		--join-existing \
		--package-name=$(DOMAIN) \
		$(POTFILES_PY)

update-po:
	@for lang in $(LINGUAS); do \
		if [ -f po/$$lang.po ]; then \
			msgmerge --update --backup=none po/$$lang.po po/$(DOMAIN).pot; \
		else \
			msginit --no-translator --locale=$$lang --input=po/$(DOMAIN).pot --output=po/$$lang.po; \
		fi; \
	done

build-mo:
	@for lang in $(LINGUAS); do \
		mkdir -p locale/$$lang/LC_MESSAGES; \
		msgfmt po/$$lang.po -o locale/$$lang/LC_MESSAGES/$(DOMAIN).mo; \
	done

i18n: pot update-po build-mo

# Run the unit tests: Node tests for the JS helpers and Python's unittest
# for the preferences/generator helpers. Requires a generated distro.js/py.
test: distro
	node --test
	python3 -m unittest -v test_kancil_preferences test_gen_distro test_gen_contributors test_kancil_update_user test_kancil_control

# Run the test suite against the generic variant.
test-generic:
	@$(MAKE) test KANCIL_GENERIC=1
	@$(MAKE) distro >/dev/null

.PHONY: distro distro-generic contributors hooks run run-generic run-mutter-devkit \
	run-mutter-devkit-generic run-preschool run-preschool-rdp run-kancil run-kancil-preschool \
	install-user install-user-generic \
	install-system install-system-generic \
	pot update-po build-mo i18n test test-generic
