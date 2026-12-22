const { app, BrowserWindow, ipcMain, Menu, Notification } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { shouldShowReleaseNotes, isLegacyKairosElectronEntry, isDuplicateKairosStartupEntry, shouldAutoInstallUpdate } = require('./lib/update-policy');
const { dueReminderDays, reminderKey } = require('./lib/subscriptions');
const { getServerMonitorStatus, isWeecereServerUrl, classifyWeecereError } = require('./lib/server-monitor');
const { loadWeecerePage, readWeecereBilling, waitForWeecereBilling } = require('./lib/weecere-page');
const { FINANCE_URL, getRegCloudStatus, readRegCloudFinance, waitForRegCloudFinance } = require('./lib/regru-cloud');

const DEFAULT_ASSISTANT_API_URL = 'https://kairos-ai.kairos-stats-17184.workers.dev';

// Per-reminder runtime state: { [id]: { lastFiredAt, lastFiredDay } }
const reminderState = {};

function getDataDir() { return app.getPath('userData'); }
function remindersFile() { return path.join(getDataDir(), 'reminders.json'); }
function subscriptionsFile() { return path.join(getDataDir(), 'subscriptions.json'); }
function winPosFile()    { return path.join(getDataDir(), 'window-pos.json'); }
function installationIdFile() { return path.join(getDataDir(), 'installation-id.txt'); }
function ownerTokenFile() { return path.join(getDataDir(), 'owner-token.txt'); }
function assistantConfigFile() { return path.join(getDataDir(), 'assistant-config.json'); }
function updateStateFile() { return path.join(getDataDir(), 'update-state.json'); }

const DEFAULT_REMINDERS = [
  { id: 1,              type: 'time',     time: '15:00',       message: 'Лучшее время для пробежки! 🏃', enabled: true },
  { id: 2,              type: 'interval', intervalMinutes: 60, message: 'Три глотка воды',               enabled: true },
];

const DEFAULT_SUBSCRIPTIONS = { version: 1, subscriptions: [], notificationState: {}, cloudMonitor: { enabled: false } };

function loadJSON(file, fallback) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {}
  return fallback;
}

function saveJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

// === Reminder engine (runs in main process — not throttled by OS) ===
function fireMain(message) {
  if (Notification.isSupported()) new Notification({ title: 'Kairos', body: message }).show();
  if (mainWindow) mainWindow.webContents.send('reminder-fired', message);
}

function checkRemindersMain() {
  const reminders = loadJSON(remindersFile(), DEFAULT_REMINDERS);
  const now = new Date();
  const nowMs = now.getTime();
  const minuteKey = `${now.getHours()}:${String(now.getMinutes()).padStart(2,'0')}`;
  const todayStr = now.toDateString();

  reminders.forEach(r => {
    if (!r.enabled) return;
    if (!reminderState[r.id]) reminderState[r.id] = {};
    const st = reminderState[r.id];

    if (r.type === 'time') {
      if (minuteKey === r.time && st.lastFiredDay !== todayStr) {
        st.lastFiredDay = todayStr;
        fireMain(r.message);
      }
    } else if (r.type === 'once') {
      if (!r._fired && minuteKey === r.time) {
        r._fired = true;
        saveJSON(remindersFile(), reminders);
        if (mainWindow) mainWindow.webContents.send('reminders-updated');
        fireMain(r.message);
      }
    } else if (r.type === 'interval') {
      if (st.lastFiredAt === undefined) {
        st.lastFiredAt = nowMs;
        return;
      }
      if (nowMs - st.lastFiredAt >= r.intervalMinutes * 60000) {
        st.lastFiredAt = nowMs;
        fireMain(r.message);
      }
    }
  });
}

function loadSubscriptions() {
  const loaded = loadJSON(subscriptionsFile(), DEFAULT_SUBSCRIPTIONS);
  if (!loaded || !Array.isArray(loaded.subscriptions)) return DEFAULT_SUBSCRIPTIONS;
  return {
    version: 1,
    subscriptions: loaded.subscriptions,
    notificationState: loaded.notificationState && typeof loaded.notificationState === 'object' ? loaded.notificationState : {},
    cloudMonitor: loaded.cloudMonitor && typeof loaded.cloudMonitor === 'object' ? loaded.cloudMonitor : { enabled: false },
  };
}

function localDateKey(date) {
  const offset = date.getTimezoneOffset() * 60000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 10);
}

function checkSubscriptionReminders() {
  const now = new Date();
  if (now.getHours() !== 11 || now.getMinutes() !== 0) return;
  const data = loadSubscriptions();
  const today = localDateKey(now);
  let changed = false;

  data.subscriptions.forEach(subscription => {
    const daysBefore = dueReminderDays(subscription, today);
    if (daysBefore === null) return;
    const key = reminderKey(subscription.id, subscription.nextPaymentDate, daysBefore);
    if (data.notificationState[key]) return;
    data.notificationState[key] = true;
    changed = true;
    fireMain(`Подписка ${subscription.serviceName} (${subscription.accountLabel}): оплата ${subscription.nextPaymentDate}, через ${daysBefore} дн.`);
  });

  if (changed) saveJSON(subscriptionsFile(), data);
}

function trackedWeecereSubscription(data = loadSubscriptions()) {
  return data.subscriptions.find(subscription => subscription.monitor?.enabled && subscription.monitor.provider === 'weecere') || null;
}

function monitorLabel(subscription, status) {
  const name = subscription.serviceName || 'VDS Weecere';
  if (status.tone === 'gray') {
    if (subscription.monitor?.status === 'ok') return `${name} · баланс или цена сервера не найдены на странице`;
    const reason = {
      'auth-required': 'нужно войти в Weecere',
      'parse-failed': 'дата оплаты не найдена на странице',
      timeout: 'страница не загрузилась вовремя',
      network: 'ошибка загрузки страницы',
      unexpected: 'ошибка чтения страницы',
    }[subscription.monitor?.lastErrorCode] || 'не удалось проверить оплату';
    return `${name} · ${reason}`;
  }
  const [year, month, day] = subscription.nextPaymentDate.split('-');
  const balance = subscription.monitor.balanceRub;
  const price = subscription.monitor.priceRub;
  if (!Number.isFinite(balance) || !Number.isFinite(price) || price <= 0) return `${name} · оплачено до ${day}.${month}.${year}`;
  const periods = Math.floor(balance / price);
  return `${name} · оплачено до ${day}.${month}.${year} · баланс ${balance.toFixed(2).replace('.', ',')} ₽, цена ${price.toFixed(2).replace('.', ',')} ₽/мес., хватит на ${periods} полн. мес. при этой цене; автопродление не подтверждено`;
}

function getServerMonitorPayload() {
  const subscription = trackedWeecereSubscription();
  const status = getServerMonitorStatus(subscription, localDateKey(new Date()));
  if (status.tone === 'hidden') return status;
  return { ...status, label: monitorLabel(subscription, status) };
}

function publishServerMonitor() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('server-monitor-updated', getServerMonitorPayload());
}

function updateTrackedWeecereSubscription(subscriptionId, updater) {
  const data = loadSubscriptions();
  const index = data.subscriptions.findIndex(subscription => subscription.id === subscriptionId);
  if (index < 0) return;
  data.subscriptions[index] = updater(data.subscriptions[index]);
  saveJSON(subscriptionsFile(), data);
  if (subscriptionsWindow && !subscriptionsWindow.isDestroyed()) subscriptionsWindow.webContents.send('subscriptions-updated', data);
  publishServerMonitor();
}

async function refreshWeecereMonitor() {
  if (weecereLoginWindow && !weecereLoginWindow.isDestroyed()) return;
  const subscription = trackedWeecereSubscription();
  if (!subscription || !isWeecereServerUrl(subscription.monitor.url)) return publishServerMonitor();

  const reader = new BrowserWindow({
    show: false,
    webPreferences: { partition: 'persist:weecere', nodeIntegration: false, contextIsolation: true, sandbox: true },
  });

  try {
    await loadWeecerePage(reader, subscription.monitor.url);
    const loadedUrl = new URL(reader.webContents.getURL());
    if (loadedUrl.hostname !== 'weecere.com' || loadedUrl.pathname.startsWith('/login')) {
      const error = new Error('auth-required'); error.code = 'auth-required'; throw error;
    }
    const billing = await waitForWeecereBilling(reader.webContents);
    if (!billing?.paidUntil) {
      const error = new Error('parse-failed'); error.code = 'parse-failed'; throw error;
    }
    updateTrackedWeecereSubscription(subscription.id, current => ({
      ...current,
      nextPaymentDate: billing.paidUntil,
      accessUntil: billing.paidUntil,
      monitor: { ...current.monitor, balanceRub: billing.balanceRub, priceRub: billing.priceRub, status: 'ok', lastErrorCode: null, lastCheckedAt: new Date().toISOString() },
    }));
  } catch (error) {
    updateTrackedWeecereSubscription(subscription.id, current => ({
      ...current,
      monitor: { ...current.monitor, status: error.code === 'auth-required' ? 'auth-required' : 'check-failed', lastErrorCode: classifyWeecereError(error), lastCheckedAt: new Date().toISOString() },
    }));
  } finally {
    if (!reader.isDestroyed()) reader.destroy();
  }
}

function getRegCloudPayload() {
  const monitor = loadSubscriptions().cloudMonitor;
  const status = getRegCloudStatus(monitor);
  if (status.tone === 'hidden') return status;
  if (status.tone === 'gray') {
    const reason = monitor.hourlyRub === 0 && monitor.status === 'ok' ? 'расход не определён' : 'не удалось проверить облачный счёт';
    return { ...status, label: `Reg.ru · ${reason}` };
  }
  const days = Math.floor(status.hoursLeft / 24);
  const hours = Math.floor(status.hoursLeft % 24);
  return { ...status, label: `Reg.ru · ${monitor.balanceRub.toFixed(2).replace('.', ',')} ₽ · прогноз: ${days} дн. ${hours} ч. при текущем расходе` };
}

function publishRegCloudMonitor() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('reg-cloud-updated', getRegCloudPayload());
}

function updateRegCloudMonitor(updater) {
  const data = loadSubscriptions();
  data.cloudMonitor = updater(data.cloudMonitor);
  saveJSON(subscriptionsFile(), data);
  if (subscriptionsWindow && !subscriptionsWindow.isDestroyed()) subscriptionsWindow.webContents.send('subscriptions-updated', data);
  publishRegCloudMonitor();
}

async function refreshRegCloudMonitor() {
  if (regCloudLoginWindow && !regCloudLoginWindow.isDestroyed()) return;
  if (!loadSubscriptions().cloudMonitor.enabled) return publishRegCloudMonitor();
  const reader = new BrowserWindow({
    show: false,
    webPreferences: { partition: 'persist:reg-cloud', nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  try {
    await loadWeecerePage(reader, FINANCE_URL);
    const finance = await waitForRegCloudFinance(reader.webContents);
    if (!finance) {
      const error = new Error('parse-failed'); error.code = 'parse-failed'; throw error;
    }
    updateRegCloudMonitor(current => ({ ...current, ...finance, status: 'ok', lastErrorCode: null, lastCheckedAt: new Date().toISOString() }));
  } catch (error) {
    updateRegCloudMonitor(current => ({ ...current, status: 'check-failed', lastErrorCode: classifyWeecereError(error), lastCheckedAt: new Date().toISOString() }));
  } finally {
    if (!reader.isDestroyed()) reader.destroy();
  }
}

let mainWindow = null;
let settingsWindow = null;
let assistantWindow = null;
let subscriptionsWindow = null;
let updatesWindow = null;
let statsWindow = null;
let weecereLoginWindow = null;
let regCloudLoginWindow = null;
let downloadedUpdate = null;
let currentCanvasSize = 120;
let _resizeGuard = false;

function getOrCreateInstallationId() {
  const file = installationIdFile();
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (/^[A-Za-z0-9-]{8,128}$/.test(existing)) return existing;
  } catch (_) {}
  const id = crypto.randomUUID();
  fs.writeFileSync(file, id, 'utf8');
  return id;
}

function getAssistantConfig() {
  const stored = loadJSON(assistantConfigFile(), {});
  return {
    apiUrl: process.env.KAIROS_API_URL || stored.apiUrl || DEFAULT_ASSISTANT_API_URL,
    installationId: getOrCreateInstallationId(),
    ownerToken: (() => {
      try { return fs.readFileSync(ownerTokenFile(), 'utf8').trim(); } catch (_) { return ''; }
    })(),
  };
}

function createMainWindow() {
  const pos = loadJSON(winPosFile(), { x: 80, y: 80, canvasSize: 120 });
  const cs = pos.canvasSize || 120;
  currentCanvasSize = cs;

  mainWindow = new BrowserWindow({
    width:    cs * 2 + 34,
    height:   cs + 32 + 300,
    minWidth: cs * 2 + 34,
    maxWidth: cs * 2 + 34,
    x: pos.x,
    y: pos.y,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    resizable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
    },
  });

  // Watchdog: restore correct size if OS/DWM changes it unexpectedly.
  // Guard prevents feedback loop: our own setSize call would trigger another resize event.
  mainWindow.on('resize', () => {
    if (!mainWindow || _resizeGuard) return;
    const [w, h] = mainWindow.getSize();
    const expectedW = currentCanvasSize * 2 + 34;
    const expectedH = currentCanvasSize + 32 + 300;
    if (w !== expectedW || h !== expectedH) {
      _resizeGuard = true;
      mainWindow.setSize(expectedW, expectedH);
      setTimeout(() => { _resizeGuard = false; }, 100);
    }
  });

  mainWindow.setAlwaysOnTop(true, 'floating');
  mainWindow.setIgnoreMouseEvents(true, { forward: true });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow?.showInactive());

  // Re-assert always-on-top every 2s — Windows DWM can silently drop z-order on frameless windows
  setInterval(() => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setAlwaysOnTop(true, 'floating');
    }
  }, 2000);

  mainWindow.on('moved', () => {
    const [x, y] = mainWindow.getPosition();
    const saved = loadJSON(winPosFile(), { canvasSize: 120 });
    saveJSON(winPosFile(), { x, y, canvasSize: saved.canvasSize || 120 });
  });

  mainWindow.on('closed', () => { mainWindow = null; });
}

function getReleaseNotes(version = app.getVersion()) {
  const releases = loadJSON(path.join(__dirname, 'updates', 'releases.json'), {});
  return releases[version] || { title: `Kairos ${version}`, items: [] };
}

function openUpdatesWindow(mode = 'whats-new', updateInfo = null) {
  if (updatesWindow) { updatesWindow.focus(); return; }
  updatesWindow = new BrowserWindow({
    width: 460,
    height: 520,
    title: mode === 'ready' ? 'Kairos — Обновление готово' : 'Kairos — Что нового',
    resizable: false,
    alwaysOnTop: true,
    backgroundColor: '#0e0e1a',
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  updatesWindow.menuBarVisible = false;
  updatesWindow.loadFile(path.join(__dirname, 'updates', 'updates.html'));
  updatesWindow.webContents.once('did-finish-load', () => {
    const version = updateInfo?.version || app.getVersion();
    updatesWindow?.webContents.send('updates-data', {
      mode,
      version,
      notes: getReleaseNotes(version),
    });
  });
  updatesWindow.on('closed', () => { updatesWindow = null; });
}

function maybeShowReleaseNotes() {
  const state = loadJSON(updateStateFile(), {});
  if (!shouldShowReleaseNotes(app.getVersion(), state.lastSeenVersion)) return;
  if (getReleaseNotes().silent) {
    saveJSON(updateStateFile(), { lastSeenVersion: app.getVersion() });
    return;
  }
  openUpdatesWindow('whats-new');
}

async function sendInstallationTelemetry() {
  const config = getAssistantConfig();
  try {
    await fetch(`${config.apiUrl.replace(/\/$/, '')}/v1/telemetry`, {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installationId: config.installationId, version: app.getVersion() }),
    });
  } catch (_) {}
}

function cleanupLegacyElectronAutostart() {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  const runKey = 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run';
  for (const name of ['Electron', 'electron.app.Electron', 'Kairos']) {
    execFile('reg.exe', ['query', runKey, '/v', name], { windowsHide: true }, (error, stdout) => {
      if (error || !(isLegacyKairosElectronEntry(name, stdout) || isDuplicateKairosStartupEntry(name, stdout, process.execPath))) return;
      execFile('reg.exe', ['delete', runKey, '/v', name, '/f'], { windowsHide: true }, () => {});
    });
  }
}

function configureUpdater() {
  if (!app.isPackaged) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('update-downloaded', info => {
    downloadedUpdate = info;
    const workWindowOpen = [settingsWindow, assistantWindow, subscriptionsWindow, statsWindow]
      .some(window => window && !window.isDestroyed());
    if (shouldAutoInstallUpdate(process.argv.includes('--autostart'), workWindowOpen)) {
      autoUpdater.quitAndInstall(false, true);
      return;
    }
    openUpdatesWindow('ready', info);
  });
  setTimeout(() => autoUpdater.checkForUpdates().catch(() => {}), 30000);
  setInterval(() => autoUpdater.checkForUpdates().catch(() => {}), 6 * 60 * 60 * 1000);
}

function openSettings() {
  if (settingsWindow) { settingsWindow.focus(); return; }
  settingsWindow = new BrowserWindow({
    width: 420,
    height: 580,
    title: 'Kairos — Напоминания',
    resizable: false,
    alwaysOnTop: true,
    backgroundColor: '#0f0f18',
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
    },
  });
  settingsWindow.menuBarVisible = false;
  settingsWindow.loadFile(path.join(__dirname, 'settings', 'settings.html'));
  settingsWindow.on('closed', () => { settingsWindow = null; });
}

function openSubscriptions() {
  if (subscriptionsWindow) { subscriptionsWindow.focus(); return; }
  subscriptionsWindow = new BrowserWindow({
    width: 680,
    height: 760,
    minWidth: 560,
    minHeight: 580,
    title: 'Kairos — Подписки',
    resizable: true,
    backgroundColor: '#0e0e1a',
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  subscriptionsWindow.menuBarVisible = false;
  subscriptionsWindow.webContents.on('context-menu', (_event, params) => {
    if (!params.isEditable) return;
    Menu.buildFromTemplate([
      { label: 'Отменить', role: 'undo' },
      { label: 'Повторить', role: 'redo' },
      { type: 'separator' },
      { label: 'Вырезать', role: 'cut' },
      { label: 'Копировать', role: 'copy' },
      { label: 'Вставить', role: 'paste' },
      { label: 'Удалить', role: 'delete' },
      { type: 'separator' },
      { label: 'Выделить всё', role: 'selectAll' },
    ]).popup({ window: subscriptionsWindow });
  });
  subscriptionsWindow.loadFile(path.join(__dirname, 'subscriptions', 'subscriptions.html'));
  subscriptionsWindow.on('closed', () => { subscriptionsWindow = null; });
}

function openWeecereLogin() {
  const subscription = trackedWeecereSubscription();
  if (!subscription || !isWeecereServerUrl(subscription.monitor.url)) return;
  if (weecereLoginWindow) { weecereLoginWindow.focus(); return; }
  weecereLoginWindow = new BrowserWindow({
    width: 980,
    height: 760,
    title: 'Kairos — Вход в Weecere',
    webPreferences: { partition: 'persist:weecere', nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  const loginWindow = weecereLoginWindow;
  loginWindow.menuBarVisible = false;
  let checking = false;
  let verifiedFromVisiblePage = false;
  const checkVisiblePage = async () => {
    if (checking || loginWindow.isDestroyed()) return;
    checking = true;
    try {
      const billing = await readWeecereBilling(loginWindow.webContents);
      if (!billing?.paidUntil || loginWindow.isDestroyed()) return;
      verifiedFromVisiblePage = true;
      const current = trackedWeecereSubscription();
      if (current?.id === subscription.id && current.nextPaymentDate === billing.paidUntil && current.monitor.status === 'ok'
        && current.monitor.balanceRub === billing.balanceRub && current.monitor.priceRub === billing.priceRub) return;
      updateTrackedWeecereSubscription(subscription.id, current => ({
        ...current,
        nextPaymentDate: billing.paidUntil,
        accessUntil: billing.paidUntil,
        monitor: { ...current.monitor, balanceRub: billing.balanceRub, priceRub: billing.priceRub, status: 'ok', lastErrorCode: null, lastCheckedAt: new Date().toISOString() },
      }));
    } catch (_) {
      // The browser may be navigating between login and the server page.
    } finally {
      checking = false;
    }
  };
  const visibleCheckTimer = setInterval(checkVisiblePage, 1500);
  loginWindow.loadURL(subscription.monitor.url);
  loginWindow.on('closed', () => {
    clearInterval(visibleCheckTimer);
    weecereLoginWindow = null;
    if (!verifiedFromVisiblePage) refreshWeecereMonitor();
  });
}
function openRegCloudLogin() {
  if (!loadSubscriptions().cloudMonitor.enabled) return;
  if (regCloudLoginWindow) { regCloudLoginWindow.focus(); return; }
  regCloudLoginWindow = new BrowserWindow({
    width: 1050,
    height: 760,
    title: 'Kairos — Reg.ru Облако',
    webPreferences: { partition: 'persist:reg-cloud', nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  const loginWindow = regCloudLoginWindow;
  loginWindow.menuBarVisible = false;
  let checking = false;
  const checkVisiblePage = async () => {
    if (checking || loginWindow.isDestroyed()) return;
    checking = true;
    try {
      const finance = await readRegCloudFinance(loginWindow.webContents);
      if (finance && !loginWindow.isDestroyed()) {
        const current = loadSubscriptions().cloudMonitor;
        if (current.status === 'ok' && current.balanceRub === finance.balanceRub && current.hourlyRub === finance.hourlyRub) return;
        updateRegCloudMonitor(current => ({ ...current, ...finance, status: 'ok', lastErrorCode: null, lastCheckedAt: new Date().toISOString() }));
      }
    } catch (_) { /* The browser may still be navigating. */ }
    finally { checking = false; }
  };
  const visibleCheckTimer = setInterval(checkVisiblePage, 1500);
  loginWindow.loadURL(FINANCE_URL).catch(() => {});
  loginWindow.on('closed', () => {
    clearInterval(visibleCheckTimer);
    regCloudLoginWindow = null;
  });
}
function openAssistant() {
  if (assistantWindow) { assistantWindow.focus(); return; }
  assistantWindow = new BrowserWindow({
    width: 520,
    height: 600,
    minWidth: 520,
    minHeight: 600,
    title: 'Kairos Assistant',
    resizable: false,
    backgroundColor: '#0e0e1a',
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
    },
  });
  assistantWindow.menuBarVisible = false;
  assistantWindow.loadFile(path.join(__dirname, 'assistant', 'assistant.html'));
  assistantWindow.on('closed', () => { assistantWindow = null; });
}

function openStatsWindow() {
  const config = getAssistantConfig();
  if (!config.ownerToken) return;
  if (statsWindow) { statsWindow.focus(); return; }
  statsWindow = new BrowserWindow({
    width: 560,
    height: 610,
    minWidth: 560,
    minHeight: 610,
    title: 'Kairos — Статистика установок',
    resizable: false,
    backgroundColor: '#0e0e1a',
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  statsWindow.menuBarVisible = false;
  statsWindow.loadFile(path.join(__dirname, 'stats', 'stats.html'));
  statsWindow.on('closed', () => { statsWindow = null; });
}

app.setAppUserModelId('com.kairos.widget');
cleanupLegacyElectronAutostart();
if (app.isPackaged) {
  app.setLoginItemSettings({ openAtLogin: true, path: process.execPath, args: ['--autostart'] });
} else {
  app.setLoginItemSettings({ openAtLogin: false });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) mainWindow.focus();
  });

  app.whenReady().then(() => {
    createMainWindow();
    setInterval(checkRemindersMain, 20000);
    setInterval(checkSubscriptionReminders, 20000);
    setTimeout(refreshWeecereMonitor, 4000);
    setInterval(refreshWeecereMonitor, 6 * 60 * 60 * 1000);
    setTimeout(refreshRegCloudMonitor, 5000);
    setInterval(refreshRegCloudMonitor, 6 * 60 * 60 * 1000);
    configureUpdater();
    setTimeout(maybeShowReleaseNotes, 1200);
    setTimeout(sendInstallationTelemetry, 5000);
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

// IPC
ipcMain.on('move-window', (_, { dx, dy }) => {
  if (!mainWindow) return;
  const [x, y] = mainWindow.getPosition();
  mainWindow.setPosition(x + dx, y + dy);
});

ipcMain.on('show-notification', (_, { title, body }) => {
  if (Notification.isSupported()) new Notification({ title, body }).show();
});

ipcMain.on('get-reminders', (event) => {
  event.returnValue = loadJSON(remindersFile(), DEFAULT_REMINDERS);
});

ipcMain.on('save-reminders', (_, reminders) => {
  saveJSON(remindersFile(), reminders);
  for (const k in reminderState) delete reminderState[k]; // reset all interval timers
  if (mainWindow) mainWindow.webContents.send('reminders-updated');
});

ipcMain.on('get-subscriptions', (event) => {
  event.returnValue = loadSubscriptions();
});

ipcMain.on('save-subscriptions', (_, nextData) => {
  if (!nextData || !Array.isArray(nextData.subscriptions)) return;
  const previous = loadSubscriptions();
  saveJSON(subscriptionsFile(), {
    version: 1,
    subscriptions: nextData.subscriptions,
    notificationState: previous.notificationState,
    cloudMonitor: previous.cloudMonitor,
  });
  publishServerMonitor();
});
ipcMain.on('get-server-monitor', event => { event.returnValue = getServerMonitorPayload(); });
ipcMain.on('open-server-monitor', openWeecereLogin);
ipcMain.on('open-weecere-login', openWeecereLogin);
ipcMain.on('get-reg-cloud', event => { event.returnValue = getRegCloudPayload(); });
ipcMain.on('open-reg-cloud', openRegCloudLogin);
ipcMain.on('open-reg-cloud-login', openRegCloudLogin);
ipcMain.on('set-reg-cloud-enabled', (_, enabled) => {
  updateRegCloudMonitor(current => ({ ...current, enabled: Boolean(enabled), status: 'auth-required' }));
  if (enabled) openRegCloudLogin();
});

ipcMain.on('get-reminder-state', (event) => { event.returnValue = reminderState; });

ipcMain.on('set-ignore-mouse', (_, ignore) => {
  if (mainWindow) mainWindow.setIgnoreMouseEvents(ignore, { forward: true });
});

ipcMain.on('get-canvas-size', (event) => {
  const pos = loadJSON(winPosFile(), { canvasSize: 120 });
  event.returnValue = pos.canvasSize || 120;
});

ipcMain.on('resize-window', (_, { canvasSize }) => {
  if (!mainWindow) return;
  currentCanvasSize = canvasSize;
  const w = canvasSize * 2 + 34;
  const h = canvasSize + 32 + 300;
  mainWindow.setMinimumSize(w, canvasSize + 32);
  mainWindow.setMaximumSize(w, h);
  mainWindow.setSize(w, h);
  const [x, y] = mainWindow.getPosition();
  saveJSON(winPosFile(), { x, y, canvasSize });
});

ipcMain.on('show-context-menu', (event) => {
  const config = getAssistantConfig();
  const menu = Menu.buildFromTemplate([
    { label: 'Переводчик и IT-помощник', click: openAssistant },
    { label: 'Подписки', click: openSubscriptions },
    { label: 'Настройки напоминаний', click: openSettings },
    ...(config.ownerToken ? [{ label: 'Статистика установок', click: openStatsWindow }] : []),
    { type: 'separator' },
    { label: 'Выйти', click: () => app.quit() },
  ]);
  menu.popup({ window: BrowserWindow.fromWebContents(event.sender) });
});

ipcMain.on('get-app-version', (event) => { event.returnValue = app.getVersion(); });

ipcMain.on('stats-request', async event => {
  const config = getAssistantConfig();
  if (!config.ownerToken) return;
  try {
    const response = await fetch(`${config.apiUrl.replace(/\/$/, '')}/v1/stats`, {
      signal: AbortSignal.timeout(10000),
      headers: { 'x-kairos-owner': config.ownerToken },
    });
    const payload = await response.json().catch(() => ({}));
    event.sender.send('stats-response', response.ok
      ? { ok: true, stats: payload }
      : { ok: false, message: 'Не удалось загрузить статистику' });
  } catch (_) {
    event.sender.send('stats-response', { ok: false, message: 'Нет соединения со статистикой' });
  }
});

ipcMain.on('updates-action', (_, action) => {
  if (action === 'install' && downloadedUpdate) {
    autoUpdater.quitAndInstall(false, true);
    return;
  }
  if (action === 'acknowledge') {
    saveJSON(updateStateFile(), { lastSeenVersion: app.getVersion() });
  }
  updatesWindow?.close();
});

ipcMain.on('assistant-init', (event) => {
  const config = getAssistantConfig();
  event.sender.send('assistant-ready', {
    configured: Boolean(config.apiUrl),
    unlimited: Boolean(config.ownerToken),
    remaining: config.ownerToken ? null : 5,
  });
});

ipcMain.on('assistant-request', async (event, { requestId, mode, text }) => {
  const config = getAssistantConfig();
  if (!config.apiUrl) {
    event.sender.send('assistant-response', {
      requestId,
      ok: false,
      message: 'AI-сервис не настроен. Укажите адрес backend в assistant-config.json.',
    });
    return;
  }

  try {
    const response = await fetch(`${config.apiUrl.replace(/\/$/, '')}/v1/assistant`, {
      method: 'POST',
      signal: AbortSignal.timeout(30000),
      headers: {
        'content-type': 'application/json',
        ...(config.ownerToken ? { 'x-kairos-owner': config.ownerToken } : {}),
      },
      body: JSON.stringify({ mode, text, installationId: config.installationId }),
    });
    const payload = await response.json().catch(() => ({}));
    event.sender.send('assistant-response', {
      requestId,
      ok: response.ok,
      result: payload.result,
      remaining: payload.remaining,
      unlimited: payload.unlimited,
      message: payload.message || (response.ok ? '' : 'AI-сервис временно недоступен'),
    });
  } catch (_) {
    event.sender.send('assistant-response', {
      requestId,
      ok: false,
      message: 'Не удалось подключиться к AI-сервису. Проверьте интернет-соединение.',
    });
  }
});
