// SPDX-License-Identifier: GPL-2.0-or-later
//
// External monitor brightness over DDC/CI (VCP code 0x10) using ddcutil.
//
// GJS cannot ioctl /dev/i2c-*, so ddcutil runs as a separate process. A write
// takes tens to hundreds of ms, so each monitor has its own queue: while the
// slider is dragged only the latest value is sent.

import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

const VCP_BRIGHTNESS = '10';
const N_STEPS = 20;
// After our own write the monitor is still changing, so reads are skipped
const REFRESH_AFTER_WRITE_US = 3 * GLib.USEC_PER_SEC;

export function hasDdcutil() {
    return GLib.find_program_in_path('ddcutil') !== null;
}

async function run(args, cancellable) {
    const proc = Gio.Subprocess.new(['ddcutil', ...args],
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
    try {
        const [stdout, stderr] = await proc.communicate_utf8_async(null, cancellable);
        return {ok: proc.get_successful(), stdout: stdout ?? '', stderr: stderr ?? ''};
    } catch (e) {
        proc.force_exit();
        throw e;
    }
}

// Kernel name (card1-HDMI-A-1) -> Mutter name (HDMI-1); other types match
function drmToConnector(drm) {
    return drm.replace(/^card\d+-/, '').replace(/^HDMI-A-/, 'HDMI-');
}

/**
 * Finds monitors that answer DDC/CI.
 *
 * @param {Gio.Cancellable} cancellable
 * @returns {Promise<{displays: object[], denied: boolean}>}
 */
export async function detect(cancellable) {
    const {stdout, stderr} = await run(['detect', '--terse'], cancellable);
    const displays = [];

    // Blocks start with an unindented line: "Display 1", "Invalid display", ...
    for (const block of stdout.split(/\n(?=\S)/)) {
        if (!/^Display \d+/.test(block))
            continue;
        const bus = block.match(/\/dev\/i2c-(\d+)/)?.[1];
        if (bus === undefined)
            continue;
        const drm = block.match(/DRM[_ ]connector:\s*(\S+)/i)?.[1] ?? '';
        const [vendor = '', model = '', serial = ''] =
            (block.match(/Monitor:\s*(.*)/)?.[1] ?? '').split(':').map(s => s.trim());
        displays.push({
            bus: Number(bus),
            connector: drm ? drmToConnector(drm) : '',
            vendor, model, serial,
        });
    }

    const denied = displays.length === 0 &&
        /EACCES|Permission denied|permissions/i.test(stdout + stderr);
    return {displays, denied};
}

export const DdcMonitor = GObject.registerClass({
    Properties: {
        'value': GObject.ParamSpec.double(
            'value', null, null,
            GObject.ParamFlags.READWRITE,
            0, 1, 0),
    },
}, class DdcMonitor extends GObject.Object {
    constructor(info) {
        super();

        this.bus = info.bus;
        this.model = info.model;
        this._value = 0;
        this._max = 100;
        this._written = -1; // last value the monitor really has
        this._pending = null;
        this._busy = false;
        this._lastWrite = 0;
        this._cancellable = new Gio.Cancellable();
    }

    get value() {
        return this._value;
    }

    // Change from the user -> write it to the monitor
    set value(value) {
        value = Math.clamp(value, 0, 1);
        if (value === this._value)
            return;
        this._value = value;
        this.notify('value');
        this._queueWrite();
    }

    stepUp() {
        this.value = Math.min(1, this._value + 1 / N_STEPS);
    }

    stepDown() {
        this.value = Math.max(0, this._value - 1 / N_STEPS);
    }

    /**
     * Reads the current brightness from the monitor (e.g. after it was
     * changed with the monitor's own buttons).
     *
     * @param {boolean} force - read even right after our own write
     */
    async refresh(force = false) {
        if (!force && (this._busy ||
            GLib.get_monotonic_time() - this._lastWrite < REFRESH_AFTER_WRITE_US))
            return;

        const {ok, stdout, stderr} = await run(
            ['--bus', String(this.bus), 'getvcp', VCP_BRIGHTNESS, '--brief'],
            this._cancellable);
        // "VCP 10 C 50 100" = currently 50 out of 100
        const m = stdout.match(/VCP\s+10\s+C\s+(\d+)\s+(\d+)/i);
        if (!ok || !m || Number(m[2]) <= 0)
            throw new Error(`getvcp on /dev/i2c-${this.bus}: ${(stderr || stdout).trim()}`);

        this._max = Number(m[2]);
        this._written = Number(m[1]);

        // The user started dragging the slider meanwhile; their value wins
        if (this._busy || this._pending !== null)
            return;
        const value = Math.clamp(this._written / this._max, 0, 1);
        if (value !== this._value) {
            this._value = value;
            this.notify('value');
        }
    }

    _queueWrite() {
        this._pending = Math.round(this._value * this._max);
        if (!this._busy)
            this._flush().catch(e => logError(e, 'display-brightness'));
    }

    async _flush() {
        this._busy = true;
        try {
            while (this._pending !== null) {
                const value = this._pending;
                this._pending = null;
                if (value === this._written)
                    continue;

                // eslint-disable-next-line no-await-in-loop
                const {ok, stdout, stderr} = await run(
                    ['--bus', String(this.bus), 'setvcp', VCP_BRIGHTNESS, String(value), '--noverify'],
                    this._cancellable);
                if (!ok) {
                    console.warn(`display-brightness: setvcp on /dev/i2c-${this.bus}: ${(stderr || stdout).trim()}`);
                    break;
                }
                this._written = value;
            }
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                throw e;
        } finally {
            this._busy = false;
            this._lastWrite = GLib.get_monotonic_time();
        }
    }

    destroy() {
        this._cancellable.cancel();
    }
});
