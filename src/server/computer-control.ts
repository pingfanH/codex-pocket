import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readdir, readFile, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { PocketError } from '../daemon/types.js';

const execute = promisify(execFile);
const SOURCE = '@DEFAULT_AUDIO_SOURCE@';
const SINK = '@DEFAULT_AUDIO_SINK@';
const PROFILES = ['power-saver', 'balanced', 'performance'] as const;

export type ComputerSettingGroup = 'display' | 'output' | 'microphone' | 'power';
export type PowerProfile = typeof PROFILES[number];

export interface ComputerControlController {
  snapshot(refresh?: boolean): Promise<Record<string, unknown>>;
  screenOff(): Promise<Record<string, unknown>>;
  update(group: string, data: unknown): Promise<Record<string, unknown>>;
}

interface SettingReading {
  available: boolean;
  value?: number;
  min?: number;
  muted?: boolean;
  profile?: string;
  profiles?: string[];
  message?: string;
  device?: string;
  method?: string;
  node?: string;
}

interface BrightnessDevice {
  name?: string;
  path?: string;
  max: number;
  direct?: boolean;
}

const settingKinds = {
  display: { value: 'level' },
  output: { value: 'level', muted: 'boolean' },
  microphone: { muted: 'boolean' },
  power: { profile: 'profile' },
} as const;

function validate(group: string, data: unknown): [string, string | number | boolean] {
  if (!Object.hasOwn(settingKinds, group)) throw new PocketError('not-found', 'This computer setting is unavailable');
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 1) {
    throw new PocketError('input', 'Provide exactly one setting value');
  }
  const [requestedKey, value] = Object.entries(data)[0];
  // Human Use exposed range values as `level`; the internal readings call the
  // same field `value`. Keep the public Human Use contract while accepting the
  // internal spelling for existing native clients during rolling upgrades.
  const key = requestedKey === 'level' ? 'value' : requestedKey;
  const kinds = settingKinds[group as ComputerSettingGroup] as Record<string, string>;
  const kind = Object.hasOwn(kinds, key) ? kinds[key] : undefined;
  const valid = {
    level: typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100,
    boolean: typeof value === 'boolean',
    profile: typeof value === 'string' && PROFILES.includes(value as PowerProfile),
  } as Record<string, boolean>;
  if (!kind || !valid[kind]) throw new PocketError('input', 'Invalid computer setting value');
  return [key, value as string | number | boolean];
}

function run(command: string, args: string[], timeout = 2500, env = process.env) {
  return execute(command, args, {
    encoding: 'utf8', env: { ...env, LC_ALL: 'C' }, timeout, maxBuffer: 128 * 1024,
  });
}

function percent(current: number, max: number) {
  if (!Number.isFinite(current) || !Number.isFinite(max) || max <= 0 || current < 0) {
    throw new Error('Invalid device reading');
  }
  return Math.min(100, Math.round(current * 100 / max));
}

function unavailable(message: string): SettingReading {
  return { available: false, message };
}

export interface AudioNode { id: number; kind: 'Sink' | 'Source' }

export function parseAudioNode(stdout: string, wanted: AudioNode['kind']): AudioNode | undefined {
  const lines = stdout.split('\n');
  let section: AudioNode['kind'] | undefined;
  for (const line of lines) {
    const heading = /^\s*(?:[├└]─\s*)?(Sinks|Sources):\s*$/.exec(line);
    if (heading) { section = heading[1] === 'Sinks' ? 'Sink' : 'Source'; continue; }
    if (/^\s*[├└]─\s*(?:Filters|Streams|Devices):\s*$/.test(line) || /^\s*(?:Video|Settings)$/.test(line)) { section = undefined; continue; }
    const node = /^\s*│\s+(?:\*\s+)?(\d+)\.\s+/.exec(line);
    if (node && section === wanted) return { id: Number(node[1]), kind: section };
  }
  return undefined;
}

async function audioNode(target: string): Promise<AudioNode | undefined> {
  const { stdout } = await run('wpctl', ['status']);
  return parseAudioNode(stdout, target === SOURCE ? 'Source' : 'Sink');
}

async function readAudio(target: string): Promise<SettingReading> {
  let stdout = '', diagnostic = '';
  let resolvedTarget = target;
  try {
    const result = await run('wpctl', ['get-volume', resolvedTarget]);
    stdout = result.stdout; diagnostic = result.stderr;
  } catch (error) {
    const failure = error as { code?: string; stdout?: string; stderr?: string; message?: string };
    if (failure.code === 'ENOENT') return unavailable('wpctl is not installed');
    stdout = failure.stdout ?? ''; diagnostic = failure.message ?? failure.stderr ?? '';
  }
  if (diagnostic.includes("'-1' is not a valid ID") && diagnostic.includes('default-nodes-api')) {
    // WirePlumber can expose a working node without recording @DEFAULT_* aliases.
    // Use the first device of the matching direction as a stable fallback.
    const fallback = await audioNode(target);
    if (!fallback) return unavailable(target === SOURCE ? 'No microphone is available' : 'No audio output is available');
    resolvedTarget = String(fallback.id);
    try { const result = await run('wpctl', ['get-volume', resolvedTarget]); stdout = result.stdout; diagnostic = result.stderr; }
    catch (error) {
      const failure = error as { stdout?: string; stderr?: string; message?: string };
      stdout = failure.stdout ?? ''; diagnostic = failure.message ?? failure.stderr ?? '';
    }
  }
  const match = /^Volume:\s+(\d+(?:\.\d+)?)(?:\s+(\[MUTED\]))?\s*$/m.exec(stdout);
  if (!match || !Number.isFinite(Number(match[1]))) {
    return unavailable('The audio device could not be read; check the PipeWire desktop session');
  }
  return { available: true, value: percent(Number(match[1]), 1), muted: Boolean(match[2]), device: 'PipeWire', node: resolvedTarget };
}

async function readPower(): Promise<SettingReading> {
  try {
    const { stdout } = await run('powerprofilesctl', ['list']);
    const matches = [...stdout.matchAll(/^\s*(\*)?\s*(power-saver|balanced|performance):\s*$/gm)];
    const current = matches.find(match => match[1]);
    if (!current) throw new Error('Unexpected powerprofilesctl response');
    return { available: true, profile: current[2], profiles: matches.map(match => match[2]) };
  } catch (error) {
    return unavailable((error as NodeJS.ErrnoException).code === 'ENOENT'
      ? 'powerprofilesctl is not installed'
      : 'The power profile service is unavailable');
  }
}

function brightnessReading(value: number, device: string, method: string, max: number, minimum = 1): SettingReading {
  return { available: true, value, min: Math.max(1, Math.ceil(minimum * 100 / max)), device, method };
}

function runNiri(socket: string, args: string[]) {
  return run('niri', ['msg', ...args], 2500, { ...process.env, NIRI_SOCKET: socket });
}

async function findNiriSocket(): Promise<string | undefined> {
  const inherited = process.env.NIRI_SOCKET;
  const isLive = (socket: string) => runNiri(socket, ['version']).then(() => true, () => false);
  if (inherited && await isLive(inherited)) return inherited;

  // Pocket can start before graphical login or outlive a restarted compositor.
  // Ask the user manager for the current address instead of caching a PID-based path.
  try {
    const { stdout } = await run('busctl', ['--user', '--json=short', 'get-property',
      'org.freedesktop.systemd1', '/org/freedesktop/systemd1', 'org.freedesktop.systemd1.Manager', 'Environment']);
    const { data } = JSON.parse(stdout) as { data: string[] };
    const socket = data.find(entry => entry.startsWith('NIRI_SOCKET='))?.slice('NIRI_SOCKET='.length);
    if (socket && socket !== inherited && await isLive(socket)) return socket;
  } catch {
    // The user manager may not be available outside a systemd session.
  }
}

async function readScreenOff(): Promise<SettingReading> {
  return await findNiriSocket() ? { available: true }
    : unavailable('Screen off requires a running Niri desktop session');
}

export class LinuxComputerControl implements ComputerControlController {
  #pending = new Map<string, Promise<SettingReading>>();
  #readings = new Map<string, { state: SettingReading; time: number }>();
  #brightness: BrightnessDevice | undefined;
  readonly #displayArgs: string[];
  readonly #backlightRoot: string;

  constructor(options: { display?: string; backlightRoot?: string } = {}) {
    const display = options.display ?? process.env.CONTROL_DDC_DISPLAY ?? '1';
    if (!/^[1-9]\d{0,2}$/.test(display)) throw new Error('CONTROL_DDC_DISPLAY must be an integer from 1 to 999');
    this.#displayArgs = ['--display', display];
    this.#backlightRoot = options.backlightRoot ?? '/sys/class/backlight';
  }

  async #readDisplay(): Promise<SettingReading> {
    this.#brightness = undefined;
    const devices = await readdir(this.#backlightRoot).catch(() => []);
    for (const name of devices.sort()) {
      const path = join(this.#backlightRoot, name, 'brightness');
      try {
        const [current, highest] = await Promise.all([
          readFile(path, 'utf8'),
          readFile(join(this.#backlightRoot, name, 'max_brightness'), 'utf8'),
        ]);
        const max = Number(highest);
        const value = percent(Number(current), max);
        const direct = await access(path, constants.W_OK).then(() => true, () => false);
        this.#brightness = { name, path, max, direct };
        return brightnessReading(value, 'Built-in display', 'Backlight', max);
      } catch {
        // Try another backlight device or the external display.
      }
    }
    try {
      const { stdout } = await run('ddcutil', [...this.#displayArgs, '--terse', 'getvcp', '10'], 5000);
      const match = /^VCP\s+10\s+C\s+(\d+)\s+(\d+)\s*$/im.exec(stdout);
      if (!match) throw new Error('Unexpected ddcutil response');
      const max = Number(match[2]);
      this.#brightness = { max };
      return brightnessReading(percent(Number(match[1]), max), 'External display', 'DDC/CI', max);
    } catch (error) {
      return unavailable((error as NodeJS.ErrnoException).code === 'ENOENT'
        ? 'No backlight device was found; install ddcutil for an external display'
        : 'No controllable display was detected; check DDC/CI and I2C permissions');
    }
  }

  #queue(group: string, action: () => Promise<SettingReading>) {
    const previous = this.#pending.get(group) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(action);
    this.#pending.set(group, task);
    return task.finally(() => { if (this.#pending.get(group) === task) this.#pending.delete(group); });
  }

  async #read(group: string): Promise<SettingReading> {
    const state = group === 'display' ? await this.#readDisplay()
      : group === 'output' ? await readAudio(SINK)
        : group === 'microphone' ? await readAudio(SOURCE)
          : await readPower();
    this.#readings.set(group, { state, time: Date.now() });
    return state;
  }

  async snapshot(refresh = false): Promise<Record<string, unknown>> {
    const groups: ComputerSettingGroup[] = ['display', 'output', 'microphone', 'power'];
    const [screenOff, ...values] = await Promise.all([
      readScreenOff(),
      ...groups.map(group => this.#queue(group, () => {
        const cached = this.#readings.get(group);
        const maxAge = group === 'display' ? 8000 : 1000;
        return !refresh && cached && Date.now() - cached.time < maxAge ? Promise.resolve(cached.state) : this.#read(group);
      })),
    ]);
    return {
      device: { name: hostname(), platform: process.platform },
      demo: false,
      actions: { screenOff },
      settings: Object.fromEntries(groups.map((group, index) => [group, values[index]])),
    };
  }

  async screenOff(): Promise<Record<string, unknown>> {
    try {
      const socket = await findNiriSocket();
      if (socket) {
        await runNiri(socket, ['action', 'power-off-monitors']);
        return { ok: true, demo: false };
      }
    } catch {
      // Do not retry a command that might already have reached the compositor.
    }
    throw new PocketError('unsupported', 'Could not turn off the display; check the Niri desktop session');
  }

  async #setDisplay(value: number) {
    const device = this.#brightness;
    if (!device) throw new Error('Display reading is unavailable');
    const raw = Math.max(1, Math.round(value * device.max / 100));
    if (device.direct && device.path) await writeFile(device.path, String(raw));
    else if (device.path && device.name) await run('brightnessctl', ['--device', device.name, 'set', String(raw)]);
    else await run('ddcutil', [...this.#displayArgs, 'setvcp', '10', String(raw)], 8000);
  }

  async update(group: string, data: unknown): Promise<Record<string, unknown>> {
    const [key, value] = validate(group, data);
    return { ...await this.#queue(group, async (): Promise<SettingReading> => {
      const cached = this.#readings.get(group);
      const current = cached && Date.now() - cached.time < 8000 ? cached.state : await this.#read(group);
      if (!current.available) throw new PocketError('unsupported', current.message ?? 'This computer setting is unavailable');
      if (group === 'display' && typeof value === 'number' && value < (current.min ?? 1)) {
        throw new PocketError('input', `Brightness cannot be lower than ${current.min ?? 1}%`);
      }
      if (group === 'power' && typeof value === 'string' && !current.profiles?.includes(value)) {
        throw new PocketError('conflict', 'The device does not support this power profile');
      }
      try {
        if (group === 'display') await this.#setDisplay(value as number);
        if (group === 'output' || group === 'microphone') {
          const target = current.node ?? (group === 'output' ? SINK : SOURCE);
          if (key === 'value') await run('wpctl', ['set-volume', target, `${value}%`]);
          else await run('wpctl', ['set-mute', target, value ? '1' : '0']);
        }
        if (group === 'power') await run('powerprofilesctl', ['set', String(value)]);
      } catch {
        this.#readings.delete(group);
        throw new PocketError('unsupported', 'The device rejected the setting; check device access and user permissions');
      }
      const state = await this.#read(group);
      if (!state.available) throw new PocketError('conflict', 'The setting was sent, but the device did not return a reading');
      return { ...state };
    }) };
  }
}

export class DemoComputerControl implements ComputerControlController {
  #state: Record<ComputerSettingGroup, SettingReading> = {
    display: { available: true, device: 'External display', value: 72, min: 1, method: 'DDC/CI' },
    output: { available: true, device: 'PipeWire', value: 46, muted: false },
    microphone: { available: true, device: 'PipeWire', muted: false },
    power: { available: true, profile: 'balanced', profiles: [...PROFILES] },
  };

  async snapshot(): Promise<Record<string, unknown>> {
    return { device: { name: 'Linux desktop', platform: 'Linux' }, demo: true,
      actions: { screenOff: { available: true } }, settings: structuredClone(this.#state) };
  }

  async screenOff(): Promise<Record<string, unknown>> { return { ok: true, demo: true }; }

  async update(group: string, data: unknown): Promise<Record<string, unknown>> {
    const [key, value] = validate(group, data);
    const state = this.#state[group as ComputerSettingGroup];
    if (group === 'display' && typeof value === 'number' && value < (state.min ?? 1)) {
      throw new PocketError('input', `Brightness cannot be lower than ${state.min ?? 1}%`);
    }
    (state as unknown as Record<string, unknown>)[key] = value;
    return { ...state };
  }
}
