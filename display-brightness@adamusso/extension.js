// SPDX-License-Identifier: GPL-2.0-or-later
//
// One brightness slider per active screen in Quick Settings.
//
//   * laptop panel (eDP) -> backlight through Main.brightnessManager, the same
//                           one GNOME's own slider, OSD and dimming use
//   * external monitor   -> DDC/CI through ddcutil (ddc.js)
//
// GNOME's built-in slider is hidden while the extension is enabled.
// Brightness keys change all screens, the "-monitor" variants only the screen
// under the pointer. Without an external monitor they behave like stock GNOME.

import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import {QuickSlider} from 'resource:///org/gnome/shell/ui/quickSettings.js';

import {DdcMonitor, detect, hasDdcutil} from './ddc.js';

const ICONS = {
    laptop: ['laptop-symbolic', 'computer-laptop-symbolic', 'computer-symbolic'],
    external: ['video-display-symbolic', 'display-symbolic'],
};
const OSD_ICON = 'display-brightness-symbolic';

// A freshly connected monitor needs a moment before it answers DDC
const DETECT_DELAY_MS = 2000;
const RETRY_DELAYS_MS = [4000, 10000];

const KEYBINDINGS = {
    'screen-brightness-up': {dir: 1, current: false, orig: '_screenBrightnessUp'},
    'screen-brightness-down': {dir: -1, current: false, orig: '_screenBrightnessDown'},
    'screen-brightness-up-monitor': {dir: 1, current: true, orig: '_screenBrightnessUpCurrentMonitor'},
    'screen-brightness-down-monitor': {dir: -1, current: true, orig: '_screenBrightnessDownCurrentMonitor'},
};

// Notify once per session, not after every unlock
const notified = new Set();

function notifyOnce(id, title, body) {
    if (notified.has(id))
        return;
    notified.add(id);
    Main.notify(title, body);
}

const MonitorSlider = GObject.registerClass(
class MonitorSlider extends QuickSlider {
    _init(kind) {
        super._init({gicon: Gio.ThemedIcon.new_from_names(ICONS[kind])});

        this.kind = kind;
        this.scale = null;
        this.monitorIndex = -1;
        this._ddc = false;

        this.slider.connect('notify::value', () => {
            if (this._syncing || !this.scale)
                return;
            this.scale.value = this.slider.value;
            // brightnessManager shows the OSD for the laptop backlight itself
            if (this._ddc)
                this._showOsd();
        });

        this.connect('destroy', () => {
            this.scale?.disconnectObject(this);
            this.menu?.destroy();
        });
    }

    update({name, monitorIndex, scale, ddc}) {
        this.iconLabel = name;
        this.slider.accessible_name = name;
        this.monitorIndex = monitorIndex;
        this._ddc = ddc;

        if (scale === this.scale)
            return;
        this.scale?.disconnectObject(this);
        this.scale = scale;
        scale.connectObject('notify::value', () => this._syncFromScale(), this);
        this._syncFromScale();
    }

    _syncFromScale() {
        this._syncing = true;
        this.slider.value = this.scale.value;
        this._syncing = false;
    }

    _showOsd() {
        if (this.monitorIndex >= 0) {
            Main.osdWindowManager.showOne(this.monitorIndex,
                Gio.Icon.new_for_string(OSD_ICON), null, this.scale.value);
        }
    }
});

export default class DisplayBrightnessExtension extends Extension {
    enable() {
        this._qs = Main.panel.statusArea.quickSettings;
        this._manager = Main.brightnessManager;
        this._monitorManager = global.backend.get_monitor_manager();
        this._cancellable = new Gio.Cancellable();

        this._ddc = new Map(); // connector (HDMI-1) -> DdcMonitor
        this._sliders = new Map(); // connector -> MonitorSlider
        this._detectId = 0;
        this._detectGen = 0;
        this._retry = 0;

        this._hideBuiltinSlider();
        this._overrideKeybindings();

        // brightnessManager handles monitors-changed before us and then
        // emits "changed" with the new scales
        this._manager.connectObject('changed', () => this._rebuild(), this);
        this._monitorManager.connectObject('monitors-changed', () => {
            this._retry = 0;
            this._rebuild();
            this._scheduleDetect(DETECT_DELAY_MS);
        }, this);
        // Brightness may have been changed with the monitor's buttons
        this._qs.menu.connectObject('open-state-changed', (_menu, open) => {
            if (open)
                this._refreshDdc();
        }, this);

        this._rebuild();
        this._scheduleDetect(0);
    }

    disable() {
        this._cancellable.cancel();
        if (this._detectId)
            GLib.source_remove(this._detectId);
        this._detectId = 0;

        this._manager.disconnectObject(this);
        this._monitorManager.disconnectObject(this);
        this._qs.menu.disconnectObject(this);

        for (const slider of this._sliders.values())
            slider.destroy();
        for (const monitor of this._ddc.values())
            monitor.destroy();
        this._sliders = null;
        this._ddc = null;

        this._restoreKeybindings();
        this._restoreBuiltinSlider();

        this._cancellable = null;
        this._monitorManager = null;
        this._manager = null;
        this._qs = null;
    }

    // --- GNOME's built-in slider ---

    _hideBuiltinSlider() {
        this._builtin = this._qs._brightness?.quickSettingsItems?.[0] ?? null;
        if (!this._builtin)
            return;
        // GNOME shows it again on every monitor change
        this._builtin.connectObject('notify::visible', () => {
            if (this._builtin.visible)
                this._builtin.hide();
        }, this);
        this._builtin.hide();
    }

    _restoreBuiltinSlider() {
        if (!this._builtin)
            return;
        this._builtin.disconnectObject(this);
        this._builtin.visible = !!this._manager?.globalScale;
        this._builtin = null;
    }

    // --- Sliders ---

    // Active screens and what controls their brightness
    _collectScreens() {
        const screens = [];
        const usedScales = new Set();

        for (const lm of this._monitorManager.get_logical_monitors()) {
            const monitorIndex = lm.get_number();
            const x = Main.layoutManager.monitors[monitorIndex]?.x ?? 0;

            for (const monitor of lm.get_monitors()) {
                if (!monitor.is_active())
                    continue;

                const connector = monitor.get_connector();
                const kind = monitor.is_builtin() ? 'laptop' : 'external';
                const ddc = !monitor.get_backlight();
                const scale = ddc
                    ? this._ddc.get(connector)
                    : this._manager.scales.find(s => s.monitor === lm);
                if (!scale || usedScales.has(scale))
                    continue;
                usedScales.add(scale);

                screens.push({
                    connector, kind, ddc, scale, monitorIndex, x,
                    name: monitor.get_display_name(),
                });
            }
        }

        // Laptop first, then monitors from left to right
        const rank = s => (s.kind === 'laptop' ? 0 : 1);
        return screens.sort((a, b) => rank(a) - rank(b) || a.x - b.x);
    }

    _rebuild() {
        if (!this._sliders)
            return;

        const screens = this._collectScreens();
        const keep = new Set(screens.map(s => s.connector));

        for (const [connector, slider] of this._sliders) {
            if (!keep.has(connector)) {
                slider.destroy();
                this._sliders.delete(connector);
            }
        }

        // In place of the hidden built-in slider, in list order
        const anchor = this._builtin?.get_parent() ? this._builtin : null;
        const grid = this._qs.menu._grid;
        for (const screen of screens) {
            let slider = this._sliders.get(screen.connector);
            if (slider && slider.kind !== screen.kind) {
                slider.destroy();
                slider = null;
            }
            if (!slider) {
                slider = new MonitorSlider(screen.kind);
                this._sliders.set(screen.connector, slider);
                this._qs.menu.insertItemBefore(slider, anchor, 2);
            } else if (anchor) {
                grid.set_child_below_sibling(slider, anchor);
            }
            slider.update(screen);
        }
    }

    // --- DDC/CI ---

    // Active external monitors without their own backlight
    _externalConnectors() {
        return this._monitorManager.get_logical_monitors()
            .flatMap(lm => lm.get_monitors())
            .filter(m => m.is_active() && !m.is_builtin() && !m.get_backlight())
            .map(m => m.get_connector());
    }

    _scheduleDetect(delay) {
        if (this._detectId)
            GLib.source_remove(this._detectId);
        this._detectId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._detectId = 0;
            this._detect().catch(e => logError(e, 'display-brightness'));
            return GLib.SOURCE_REMOVE;
        });
    }

    async _detect() {
        const externals = this._externalConnectors();
        if (externals.length === 0)
            return;

        if (!hasDdcutil()) {
            notifyOnce('no-ddcutil', 'Display Brightness',
                'Install ddcutil to control external monitors: sudo apt install ddcutil');
            return;
        }

        const gen = ++this._detectGen;
        const cancellable = this._cancellable;
        let result;
        try {
            result = await detect(cancellable);
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                logError(e, 'display-brightness: ddcutil detect');
            return;
        }
        if (cancellable.is_cancelled() || gen !== this._detectGen)
            return;

        if (result.denied) {
            notifyOnce('denied', 'Display Brightness',
                'No access to /dev/i2c-*. Reinstall ddcutil or log out and back in.');
        }

        const found = new Map();
        for (const info of result.displays) {
            const connector = this._matchConnector(info);
            if (connector)
                found.set(connector, info);
        }

        for (const [connector, monitor] of this._ddc) {
            if (found.get(connector)?.bus !== monitor.bus) {
                monitor.destroy();
                this._ddc.delete(connector);
            }
        }

        // A monitor only counts if its brightness can actually be read
        await Promise.all([...found].map(async ([connector, info]) => {
            const monitor = this._ddc.get(connector) ?? new DdcMonitor(info);
            try {
                await monitor.refresh(true);
                this._ddc?.set(connector, monitor);
            } catch (e) {
                if (!cancellable.is_cancelled())
                    console.warn(`display-brightness: ${connector}: ${e.message}`);
                monitor.destroy();
                this._ddc?.delete(connector);
            }
        }));
        if (cancellable.is_cancelled() || gen !== this._detectGen)
            return;

        this._rebuild();

        const missing = this._externalConnectors().filter(c => !this._ddc.has(c));
        if (missing.length > 0 && this._retry < RETRY_DELAYS_MS.length)
            this._scheduleDetect(RETRY_DELAYS_MS[this._retry++]);
    }

    // ddcutil and Mutter name connectors slightly differently; fall back to EDID
    _matchConnector(info) {
        const monitors = this._monitorManager.get_logical_monitors()
            .flatMap(lm => lm.get_monitors())
            .filter(m => !m.is_builtin());

        const byConnector = monitors.find(m => m.get_connector() === info.connector);
        if (byConnector)
            return info.connector;

        const byEdid = monitors.find(m =>
            m.get_vendor() === info.vendor &&
            m.get_product() === info.model &&
            (!info.serial || m.get_serial() === info.serial));
        return byEdid?.get_connector() ?? null;
    }

    _refreshDdc() {
        for (const [connector, monitor] of this._ddc) {
            monitor.refresh().catch(e => {
                if (!this._cancellable?.is_cancelled())
                    console.warn(`display-brightness: ${connector}: ${e.message}`);
            });
        }
    }

    // --- Brightness keys ---

    _overrideKeybindings() {
        const settings = new Gio.Settings({schema_id: 'org.gnome.shell.keybindings'});
        for (const [name, {dir, current, orig}] of Object.entries(KEYBINDINGS)) {
            Main.wm.removeKeybinding(name);
            Main.wm.addKeybinding(name, settings,
                Meta.KeyBindingFlags.NONE, Shell.ActionMode.ALL,
                () => this._step(dir, current, orig));
        }
    }

    _restoreKeybindings() {
        const settings = new Gio.Settings({schema_id: 'org.gnome.shell.keybindings'});
        const manager = Main.brightnessManager;
        for (const [name, {orig}] of Object.entries(KEYBINDINGS)) {
            Main.wm.removeKeybinding(name);
            if (typeof manager[orig] === 'function') {
                Main.wm.addKeybinding(name, settings,
                    Meta.KeyBindingFlags.NONE, Shell.ActionMode.ALL,
                    manager[orig].bind(manager));
            }
        }
    }

    _step(dir, currentOnly, orig) {
        let sliders = [...this._sliders.values()];
        if (currentOnly) {
            const index = global.backend.get_current_logical_monitor()?.get_number();
            sliders = sliders.filter(s => s.monitorIndex === index);
        }

        // Nothing of ours (e.g. a monitor without DDC) -> stock GNOME behaviour
        if (sliders.length === 0) {
            this._manager[orig]?.();
            return;
        }

        const levels = {};
        for (const slider of sliders) {
            if (dir > 0)
                slider.scale.stepUp();
            else
                slider.scale.stepDown();
            levels[slider.monitorIndex] = {level: slider.scale.value};
        }
        // One OSD for all screens (show() hides the OSD on the others)
        Main.osdWindowManager.show(Gio.Icon.new_for_string(OSD_ICON), null, levels);
    }
}
