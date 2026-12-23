const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');

app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'kairos-subscriptions-')));
const subscription = { id: 'one', serviceName: 'ChatGPT Plus', accountLabel: 'test@example.com', nextPaymentDate: '2026-12-24', status: 'active', amount: '20', currency: 'USD', remindersEnabled: true };
ipcMain.on('get-subscriptions', event => { event.returnValue = { version: 1, subscriptions: [subscription], cloudMonitor: { enabled: false }, notificationState: {} }; });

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
  for (const width of [680, 560]) {
    window.setSize(width, 760);
    const layout = await window.webContents.executeJavaScript(`(() => {
      const summary = document.querySelector('#subscriptionList summary');
      return { height: summary.getBoundingClientRect().height, overflow: document.documentElement.scrollWidth > window.innerWidth };
    })()`);
    assert.equal(layout.overflow, false);
    assert.ok(layout.height < 40, `Summary should fit on one line at ${width}px`);
  }
  await window.webContents.executeJavaScript(`document.querySelector('#subscriptionList summary').click()`);
  assert.equal(await window.webContents.executeJavaScript(`document.querySelector('#subscriptionList details').open`), true);
  window.webContents.send('subscriptions-updated', { version: 1, subscriptions: [subscription], cloudMonitor: { enabled: false }, notificationState: {} });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(await window.webContents.executeJavaScript(`document.querySelector('#subscriptionList details').open`), true);
  window.destroy();
  console.log('Subscription row starts collapsed, expands, and stays open after update.');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
