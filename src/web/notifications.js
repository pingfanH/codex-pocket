const soundButton = document.getElementById('notification-sound');
const pushButton = document.getElementById('notification-push');
const status = document.getElementById('notification-status');
const chinese = /^zh(?:-|$)/i.test(navigator.language);
const copy = chinese ? {
  title: '设置',
  paired: '此设备已配对',
  unpaired: '此设备未配对',
  sound: '回复提示音',
  soundDetail: '回复结束时播放（前台）',
  push: '系统通知',
  pushDetail: '切到后台也能收到提醒',
  reload: '刷新页面',
  logout: '解除此设备配对',
  on: '已开启',
  off: '已关闭',
  checking: '检查中…',
  saving: '保存中…',
  unavailable: '不可用',
  unsupported: '当前浏览器不支持系统通知。iPhone 上请从主屏幕打开 Pocket。',
  loadFailed: '暂时无法读取通知设置。',
  allow: '请在设备设置中允许 Pocket 发送通知。',
  saved: '对你在 Pocket 打开过的会话生效。',
  saveFailed: '无法保存通知设置，请稍后重试。',
} : {
  title: 'Settings',
  paired: 'This device is paired',
  unpaired: 'This device is not paired',
  sound: 'Reply sound',
  soundDetail: 'Plays when a reply ends while Pocket is open.',
  push: 'System notifications',
  pushDetail: 'Receive updates while Pocket is in the background.',
  reload: 'Reload app',
  logout: 'Unpair this device',
  on: 'On',
  off: 'Off',
  checking: 'Checking…',
  saving: 'Saving…',
  unavailable: 'Unavailable',
  unsupported: 'This browser does not support push notifications. On iPhone, open Pocket from the Home Screen.',
  loadFailed: 'Could not load notification settings.',
  allow: 'Allow Pocket to send notifications in your device settings.',
  saved: 'Applies to chats you open in Pocket.',
  saveFailed: 'Could not save notification settings. Try again.',
};
const soundKey = 'pocket-completion-sound';
const AudioContextClass = window.AudioContext || window.webkitAudioContext;
const supportsPush = 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window;
let sound = false, context, pushSettings, worker, savingPush = false, pushRevision = 0;
const heard = new Set();

try { sound = localStorage.getItem(soundKey) === 'on'; } catch {}
function renderSoundSettings() {
  soundButton.disabled = !AudioContextClass;
  soundButton.setAttribute('aria-pressed', String(!!AudioContextClass && sound));
  document.getElementById('sound-state').textContent = !AudioContextClass ? copy.unavailable : sound ? copy.on : copy.off;
}

export function setSettingsPaired(paired) {
  document.getElementById('access-note').textContent = paired ? copy.paired : copy.unpaired;
  document.getElementById('logout').hidden = soundButton.hidden = pushButton.hidden = !paired;
  if (!paired) {
    ++pushRevision;
    pushSettings = undefined;
    status.textContent = '';
    renderPushSettings();
  }
}

function unlockAudio() {
  if (!sound || !AudioContextClass) return;
  context ??= new AudioContextClass();
  if (context.state !== 'running') void context.resume().catch(() => {});
}

export function playCompletionSound(threadId, turnId) {
  if (!sound || document.hidden || context?.state !== 'running') return;
  const key = threadId + '/' + turnId;
  if (heard.has(key)) return;
  heard.add(key);
  if (heard.size > 128) heard.delete(heard.values().next().value);
  for (const [frequency, delay] of [[523.25, 0], [659.25, .09]]) {
    const time = context.currentTime + delay;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(.001, time);
    gain.gain.exponentialRampToValueAtTime(.12, time + .018);
    gain.gain.exponentialRampToValueAtTime(.001, time + .19);
    oscillator.connect(gain).connect(context.destination);
    oscillator.start(time);
    oscillator.stop(time + .2);
  }
}

soundButton.onclick = () => {
  sound = !sound;
  try { localStorage.setItem(soundKey, sound ? 'on' : 'off'); } catch {}
  renderSoundSettings();
  unlockAudio();
  if (sound && context) {
    void context.resume().then(() => playCompletionSound('preview', Date.now())).catch(() => {});
  }
};

document.addEventListener('pointerdown', unlockAudio, { passive: true });
document.addEventListener('keydown', unlockAudio);

function renderPushSettings() {
  pushButton.setAttribute('aria-pressed', String(!!pushSettings?.enabled));
  pushButton.setAttribute('aria-busy', String(savingPush));
  pushButton.disabled = savingPush || !pushSettings;
  const label = savingPush ? copy.saving : pushSettings ? (pushSettings.enabled ? copy.on : copy.off)
    : pushSettings === null ? copy.unavailable : copy.checking;
  document.getElementById('push-state').textContent = label;
}

async function updateDevice(input) {
  const response = await fetch('/api/notifications', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Pocket-Request': '1' },
    body: JSON.stringify(input),
  });
  const value = await response.json();
  if (!response.ok) throw new Error((chinese ? copy.saveFailed : value.message) ?? copy.saveFailed);
  return value;
}

export function setupNotifications(getThreadId) {
  const settings = document.getElementById('settings');
  if (chinese) settings.lang = 'zh-CN';
  settings.querySelector('summary').setAttribute('aria-label', copy.title);
  for (const [id, label] of Object.entries({
    'settings-title': copy.title, 'access-note': copy.unpaired, 'sound-label': copy.sound,
    'sound-detail': copy.soundDetail, 'push-label': copy.push, 'push-detail': copy.pushDetail,
    reload: copy.reload, logout: copy.logout,
  })) document.getElementById(id).textContent = label;
  renderSoundSettings();
  renderPushSettings();

  settings.addEventListener('toggle', async () => {
    if (!settings.open || pushButton.hidden || savingPush) return;
    if (!supportsPush) {
      pushSettings = null;
      status.textContent = copy.unsupported;
      renderPushSettings();
      return;
    }
    const revision = ++pushRevision;
    try {
      const response = await fetch('/api/notifications', { cache: 'no-store' });
      if (!response.ok) throw new Error(copy.loadFailed);
      const value = await response.json();
      if (revision !== pushRevision) return;
      pushSettings = value;
      status.textContent = '';
    } catch {
      if (revision !== pushRevision) return;
      pushSettings = null;
      status.textContent = copy.loadFailed;
    }
    renderPushSettings();
  });

  pushButton.onclick = async () => {
    if (!pushSettings || pushButton.disabled) return;
    ++pushRevision;
    savingPush = true;
    renderPushSettings();
    status.textContent = '';
    try {
      if (pushSettings.enabled) {
        pushSettings = await updateDevice({ enabled: false });
        const registration = await navigator.serviceWorker.getRegistration('/');
        const subscription = await registration?.pushManager.getSubscription();
        if (subscription) await subscription.unsubscribe();
        return;
      }
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') { status.textContent = copy.allow; return; }
      worker ??= navigator.serviceWorker.register('/push-worker.js').then(() => navigator.serviceWorker.ready)
        .catch(error => { worker = undefined; throw error; });
      const registration = await worker;
      const key = Uint8Array.from(atob(pushSettings.publicKey.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
      const subscription = await registration.pushManager.getSubscription()
        ?? await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      pushSettings = await updateDevice({ enabled: true, subscription: subscription.toJSON(), threadId: getThreadId() });
      status.textContent = copy.saved;
    } catch (err) { status.textContent = chinese ? copy.saveFailed : err.message ?? copy.saveFailed; }
    finally { savingPush = false; renderPushSettings(); }
  };
}
