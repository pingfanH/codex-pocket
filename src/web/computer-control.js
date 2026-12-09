const $ = id => document.getElementById(id);

const chinese = /^zh(?:-|$)/i.test(navigator.language);
const copy = chinese ? {
  title: '电脑控制', refresh: '刷新', device: '当前电脑', brightness: '屏幕亮度', volume: '输出音量',
  outputMute: '扬声器静音', microphoneMute: '麦克风静音', power: '电源模式',
  'power-saver': '省电', balanced: '平衡', performance: '性能',
  screenOff: '关闭显示器', off: '关闭', on: '开启', muted: '已静音', saving: '正在应用…',
  refreshFailed: '无法刷新电脑状态。', unavailable: '此电脑不支持这项控制。',
  brightnessMin: '最低 {{value}}%', builtin: '内置显示器', external: '外接显示器',
  backlight: '背光', defaultOutput: 'PipeWire · 默认输出',
  'wake': '移动鼠标或按键即可唤醒', 'waiting': '等待电脑状态',
} : {
  title: 'Computer', refresh: 'Refresh', device: 'Current computer', brightness: 'Display brightness', volume: 'Output volume',
  outputMute: 'Speaker mute', microphoneMute: 'Microphone mute', power: 'Power mode',
  'power-saver': 'Power saver', balanced: 'Balanced', performance: 'Performance',
  screenOff: 'Turn off display', off: 'Off', on: 'On', muted: 'Muted', saving: 'Applying…',
  refreshFailed: 'Could not refresh computer state.', unavailable: 'This control is unavailable on this computer.',
  brightnessMin: 'Minimum {{value}}%', builtin: 'Built-in display', external: 'External display',
  backlight: 'Backlight', defaultOutput: 'PipeWire · Default output',
  'wake': 'Move the mouse or press a key to wake it', 'waiting': 'Waiting for computer state',
};

let state, loaded = false, loading, revision = 0;
const writes = new Map();
const defaults = () => ({
  display: { available: false, message: copy.waiting }, output: { available: false, message: copy.waiting },
  microphone: { available: false, message: copy.waiting }, power: { available: false, message: copy.waiting },
});
function setText(id, value) { $(id).textContent = value; }
function message(id, value) { const node = $(id); node.textContent = value ?? ''; node.hidden = !value; }
function busy(group) { return writes.has(group); }
function applySnapshot(value) {
  state = {
    device: value?.device ?? {}, demo: value?.demo === true,
    actions: { screenOff: value?.actions?.screenOff ?? { available: false, message: copy.waiting } },
    settings: { ...defaults(), ...(value?.settings ?? {}) },
  };
}
async function request(path, options = {}) {
  const response = await fetch(path, { cache: 'no-store', ...options, headers: { ...options.headers, ...(options.method && { 'Content-Type': 'application/json', 'X-Pocket-Request': '1' }) } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.message || copy.refreshFailed);
  return body;
}
async function load(force = false) {
  if (loading) return loading;
  const run = revision;
  loading = request('/api/computer-control' + (force ? '?refresh=1' : '')).then(value => {
    if (run === revision) { applySnapshot(value); loaded = true; render(); }
  }).catch(error => { if (run === revision) message('computer-status', error.message); }).finally(() => { loading = undefined; });
  return loading;
}
async function save(group, patch) {
  if (busy(group)) return;
  const run = revision;
  writes.set(group, true); render(); message('computer-status', copy.saving);
  try {
    const value = await request(`/api/computer-control/settings/${group}`, { method: 'PATCH', body: JSON.stringify(patch) });
    if (run !== revision) return;
    if (value?.state) state.settings[group] = value.state;
    message('computer-status', '');
  } catch (error) {
    if (run === revision) message('computer-status', error.message);
  } finally {
    if (run === revision) { writes.delete(group); render(); }
  }
}
function renderRange(group) {
  const reading = state?.settings?.[group] ?? defaults()[group];
  const enabled = loaded && reading.available && !busy(group);
  const input = $('computer-' + group), output = $('computer-' + group + '-value');
  input.disabled = !enabled;
  if (group === 'display') input.min = String(reading.min ?? 1);
  if (reading.available && Number.isFinite(reading.value)) { input.value = String(reading.value); output.textContent = reading.value + '%'; }
  else output.textContent = '—';
  const detail = reading.available
    ? (group === 'display'
      ? `${reading.device === 'Built-in display' ? copy.builtin : reading.device === 'External display' ? copy.external : reading.device ?? copy.external} · ${reading.method === 'Backlight' ? copy.backlight : reading.method ?? 'DDC/CI'}`
      : copy.defaultOutput)
    : reading.message ?? copy.unavailable;
  setText('computer-' + group + '-detail', detail);
}
function render() {
  const panel = $('computer-control');
  if (!panel) return;
  setText('computer-control-title', copy.title); setText('computer-refresh', copy.refresh);
  setText('computer-global-device', state?.device?.name ?? '');
  renderRange('display'); renderRange('output');
  for (const group of ['output', 'microphone']) {
    const reading = state?.settings?.[group] ?? defaults()[group];
    const button = $('computer-' + group + '-mute');
    button.disabled = !loaded || !reading.available || busy(group);
    button.setAttribute('aria-pressed', String(Boolean(reading.muted)));
    button.textContent = (group === 'output' ? copy.outputMute : copy.microphoneMute) + (reading.muted ? ' · ' + copy.muted : '');
  }
  const power = state?.settings?.power ?? defaults().power;
  for (const button of panel.querySelectorAll('[data-power-profile]')) {
    const profile = button.dataset.powerProfile;
    button.textContent = copy[profile] ?? profile;
    button.disabled = !loaded || !power.available || !power.profiles?.includes(profile) || busy('power');
    button.setAttribute('aria-pressed', String(power.available && power.profile === profile));
  }
  setText('computer-power-detail', power.available ? copy[power.profile] ?? power.profile : power.message ?? copy.unavailable);
  const screen = state?.actions?.screenOff ?? { available: false, message: copy.waiting };
  $('computer-screen-off').disabled = !loaded || !screen.available || busy('screenOff');
  setText('computer-screen-off', copy.screenOff);
  setText('computer-screen-off-detail', screen.available ? copy.wake : screen.message ?? copy.unavailable);
}
function valuesFor(group, input) {
  if (group === 'display' || group === 'output') return { value: Number(input.value) };
}

export function setupComputerControl() {
  if (chinese) { $('settings').lang = 'zh-CN'; setText('computer-control-title', copy.title); }
  for (const group of ['display', 'output']) {
    const input = $('computer-' + group);
    input.addEventListener('input', () => setText('computer-' + group + '-value', input.value + '%'));
    input.addEventListener('change', () => save(group, valuesFor(group, input)));
  }
  $('computer-output-mute').onclick = () => save('output', { muted: !state?.settings?.output?.muted });
  $('computer-microphone-mute').onclick = () => save('microphone', { muted: !state?.settings?.microphone?.muted });
  for (const button of document.querySelectorAll('[data-power-profile]')) button.onclick = () => save('power', { profile: button.dataset.powerProfile });
  $('computer-refresh').onclick = () => void load(true);
  $('computer-screen-off').onclick = async () => {
    if (busy('screenOff')) return;
    writes.set('screenOff', true); render();
    try { await request('/api/computer-control/screen-off', { method: 'POST', body: '{}' }); message('computer-status', copy.wake); }
    catch (error) { message('computer-status', error.message); }
    finally { writes.delete('screenOff'); render(); }
  };
  $('settings').addEventListener('toggle', () => {
    const panel = $('computer-control');
    panel.hidden = !$('settings').open;
    if ($('settings').open) void load();
  });
  render();
}

export function setComputerControlPaired(paired) {
  if (!paired) { ++revision; loaded = false; writes.clear(); state = undefined; render(); }
}
