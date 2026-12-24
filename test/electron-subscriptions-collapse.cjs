const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');

app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'kairos-subscriptions-')));
const subscription = { id: 'one', serviceName: 'ChatGPT Plus', accountLabel: 'test@example.com', nextPaymentDate: '2026-12-24', status: 'active', amount: '20', currency: 'USD', remindersEnabled: true };
const server = { id: 'server', serviceName: 'Сервер US', accountLabel: 'srv_125823', nextPaymentDate: '2027-02-24', status: 'active', monitor: { provider: 'weecere', url: 'https://weecere.com/account/vds/125823/info', enabled: true, status: 'ok', balanceRub: 595 } };
const store = { version: 1, subscriptions: [subscription, server], cloudMonitor: { enabled: true, status: 'ok', balanceRub: 351.69, hourlyRub: 1.32 }, notificationState: {} };
ipcMain.on('get-subscriptions', event => { event.returnValue = store; });

app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, width: 680, height: 760, webPreferences: { nodeIntegration: true, contextIsolation: false } });
  await window.loadFile(path.join(__dirname, '..', 'subscriptions', 'subscriptions.html'));
  const initial = await window.webContents.executeJavaScript(`(() => {
    const card = document.querySelector('#subscriptionList details');
    return { exists: Boolean(card), open: card?.open, summary: card?.querySelector('summary')?.innerText, actions: card?.querySelector('.card-actions')?.children.length };
  })()`);
  assert.equal(initial.exists, true);
  assert.equal(initial.open, false);
  assert.match(initial.summary, /ChatGPT Plus/);
  assert.match(initial.summary, /test@example\.com/);
  assert.match(initial.summary, /24\.12\.2026/);
  assert.equal(initial.actions, 5);
  const pinned = await window.webContents.executeJavaScript(`(() => ({
    regClosed: !document.querySelector('#regCloudCard').open,
    regSummary: document.querySelector('#regCloudCard summary').innerText,
    server: document.querySelector('#pinnedSubscription summary').innerText,
    otherCount: document.querySelectorAll('#subscriptionList details').length
  }))()`);
  assert.equal(pinned.regClosed, true);
  assert.match(pinned.regSummary, /351,69 ₽/);
  assert.match(pinned.regSummary, /11 дн\. 2 ч\./);
  assert.match(pinned.server, /Сервер US/);
  assert.match(pinned.server, /595,00 ₽/);
  assert.equal(pinned.otherCount, 1);
  window.webContents.send('subscriptions-updated', { ...store, cloudMonitor: { ...store.cloudMonitor, hourlyRub: 0 } });
  await new Promise(resolve => setTimeout(resolve, 50));
  const noSpend = await window.webContents.executeJavaScript(`document.querySelector('#regCloudState').innerText`);
  assert.match(noSpend, /351,69 ₽/);
  assert.doesNotMatch(noSpend, /дн\./);
  window.webContents.send('subscriptions-updated', store);
  await new Promise(resolve => setTimeout(resolve, 50));
  await window.webContents.executeJavaScript(`document.querySelector('#regCloudCard summary').click()`);
  assert.equal(await window.webContents.executeJavaScript(`document.querySelector('#regCloudCard').open`), true);
  await window.webContents.executeJavaScript(`document.querySelector('#regCloudCard summary').click()`);
  await window.webContents.executeJavaScript(`document.querySelector('#addSubscription').click()`);
  assert.equal(await window.webContents.executeJavaScript(`document.querySelector('#weecereFields').hidden`), true);
  await window.webContents.executeJavaScript(`document.querySelector('#pinnedSubscription summary').click(); document.querySelector('#pinnedSubscription .card-actions button').click()`);
  assert.equal(await window.webContents.executeJavaScript(`document.querySelector('#weecereFields').hidden`), false);
  for (const width of [680, 560]) {
    window.setSize(width, 760);
    const layout = await window.webContents.executeJavaScript(`(() => {
      const summaries = [...document.querySelectorAll('#regCloudCard summary, #pinnedSubscription summary, #subscriptionList summary')];
      const regState = document.querySelector('#regCloudState');
      return { heights: summaries.map(node => node.getBoundingClientRect().height), regTextFits: regState.scrollWidth <= regState.clientWidth, overflow: document.documentElement.scrollWidth > window.innerWidth };
    })()`);
    assert.equal(layout.overflow, false);
    assert.equal(layout.regTextFits, true);
    assert.ok(layout.heights.every(height => height < 40), `Summaries should fit on one line at ${width}px`);
  }
  await window.webContents.executeJavaScript(`document.querySelector('#subscriptionList summary').click()`);
  assert.equal(await window.webContents.executeJavaScript(`document.querySelector('#subscriptionList details').open`), true);
  window.webContents.send('subscriptions-updated', store);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(await window.webContents.executeJavaScript(`document.querySelector('#subscriptionList details').open`), true);
  window.webContents.send('subscriptions-updated', { ...store, subscriptions: [subscription, { ...server, monitor: { ...server.monitor, status: 'auth-required' } }] });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.doesNotMatch(await window.webContents.executeJavaScript(`document.querySelector('#pinnedSubscription summary').innerText`), /595,00 ₽/);
  window.webContents.send('subscriptions-updated', { ...store, subscriptions: [subscription] });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(await window.webContents.executeJavaScript(`document.querySelector('#addWeecereServer').hidden`), false);
  await window.webContents.executeJavaScript(`document.querySelector('#addWeecereServer').click()`);
  assert.equal(await window.webContents.executeJavaScript(`document.querySelector('#weecereFields').hidden`), false);
  window.destroy();
  console.log('Subscription row starts collapsed, expands, and stays open after update.');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
