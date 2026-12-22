const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { loadWeecerePage, readWeecerePaymentDate, waitForWeecerePaymentDate, readWeecereBilling, waitForWeecereBilling } = require('../lib/weecere-page');

const serverUrl = 'https://weecere.com/account/vds/125823/info';

test('reads the payment date from the authenticated VDS page', async () => {
  const page = {
    getURL: () => serverUrl,
    executeJavaScript: async () => 'статус\nВключен\nоплачен до\n24 декабря 2026',
  };
  assert.equal(await readWeecerePaymentDate(page), '2026-12-24');
});

test('reads paid-through date and balance from the same authenticated page', async () => {
  const page = {
    getURL: () => serverUrl,
    executeJavaScript: async () => 'Баланс: 2585,00₽\nстатус\tоплачен до\nВключен\t24 декабря 2026\nОБ УСЛУГЕ\nid\tтариф\tцена\n125823\tКастомный\t995,00₽/мес.',
  };
  assert.deepEqual(await readWeecereBilling(page), { paidUntil: '2026-12-24', balanceRub: 2585, priceRub: 995 });
});

test('waits for balance and price after the paid-through date appears', async () => {
  let reads = 0;
  const early = 'оплачен до\n24 декабря 2026';
  const complete = 'Баланс: 2585,00₽\nоплачен до\n24 декабря 2026\nОБ УСЛУГЕ\nцена\n995,00₽/мес.';
  const page = { getURL: () => serverUrl, executeJavaScript: async () => ++reads < 3 ? early : complete };
  assert.deepEqual(await waitForWeecereBilling(page, 100, 1), { paidUntil: '2026-12-24', balanceRub: 2585, priceRub: 995 });
});

test('does not inspect login or unrelated pages', async () => {
  let reads = 0;
  const page = {
    getURL: () => 'https://weecere.com/login',
    executeJavaScript: async () => { reads++; return 'оплачен до\n24 декабря 2026'; },
  };
  assert.equal(await readWeecerePaymentDate(page), null);
  assert.equal(reads, 0);
});

test('waits for asynchronous payment data and stops on timeout', async () => {
  let reads = 0;
  const page = {
    getURL: () => serverUrl,
    executeJavaScript: async () => ++reads < 3 ? 'Загрузка' : 'оплачен до\n24 декабря 2026',
  };
  assert.equal(await waitForWeecerePaymentDate(page, 100, 1), '2026-12-24');
  assert.ok(reads >= 3);

  const empty = { getURL: () => serverUrl, executeJavaScript: async () => 'Загрузка' };
  assert.equal(await waitForWeecerePaymentDate(empty, 5, 1), null);
});

test('waits through an aborted intermediate navigation to the final page', async () => {
  const webContents = new EventEmitter();
  const window = {
    webContents,
    loadURL: () => {
      setImmediate(() => {
        webContents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', serverUrl, true);
        webContents.emit('did-finish-load');
      });
      return Promise.reject(new Error('ERR_ABORTED'));
    },
  };
  await loadWeecerePage(window, serverUrl, 100);
});

test('continues when the document is ready but page resources never finish loading', async () => {
  const webContents = new EventEmitter();
  const window = {
    webContents,
    loadURL: () => {
      setImmediate(() => webContents.emit('dom-ready'));
      return new Promise(() => {});
    },
  };
  await loadWeecerePage(window, serverUrl, 100);
});

test('rejects a real main-frame network failure and timeout', async () => {
  const webContents = new EventEmitter();
  const failed = {
    webContents,
    loadURL: () => {
      setImmediate(() => webContents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', serverUrl, true));
      return new Promise(() => {});
    },
  };
  await assert.rejects(loadWeecerePage(failed, serverUrl, 100), { code: 'network' });
  await assert.rejects(loadWeecerePage({ webContents: new EventEmitter(), loadURL: () => new Promise(() => {}) }, serverUrl, 5), { code: 'timeout' });
});
