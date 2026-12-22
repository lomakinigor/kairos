const test = require('node:test');
const assert = require('node:assert/strict');
const { isRegCloudFinanceUrl, parseRegCloudFinance, getRegCloudStatus, readRegCloudFinance, waitForRegCloudFinance } = require('../lib/regru-cloud');

const page = `Финансы\nОсновной счет\n1,00 ₽\nОблачный счет\n431,74 ₽\nБаланс аккаунта Рег.ру 1,00 ₽\nРасход средств и прогноз потребления\n1,32 ₽/час\nили 963,05 ₽/месяц\nДетализация текущих расходов\nРасход денег с облачного счета в текущий момент\n1,31924 ₽/час\n963,05 ₽/месяц`;

test('reads the cloud balance and exact hourly spend, not the main account balance', () => {
  assert.deepEqual(parseRegCloudFinance(page), { balanceRub: 431.74, hourlyRub: 1.31924 });
  const status = getRegCloudStatus({ enabled: true, status: 'ok', balanceRub: 431.74, hourlyRub: 1.31924 });
  assert.equal(status.tone, 'green');
  assert.ok(status.hoursLeft > 327 && status.hoursLeft < 328);
});

test('uses the rounded hourly forecast when detailed expenses are not rendered', () => {
  const visiblePage = 'Основной счет\n1,00 ₽\nОблачный счет\n427,78 ₽\nРасход средств и прогноз\nпотребления\n1,32 ₽/час\nили 963,05 ₽/месяц';
  assert.deepEqual(parseRegCloudFinance(visiblePage), { balanceRub: 427.78, hourlyRub: 1.32 });
});

test('prefers the detailed hourly expense when its label wraps across lines', () => {
  const visiblePage = 'Облачный счет\n427,78 ₽\nРасход средств и прогноз\nпотребления\n1,32 ₽/час\nДетализация текущих расходов\nРасход денег с облачного счета\nв текущий момент\n1,31924 ₽/час';
  assert.deepEqual(parseRegCloudFinance(visiblePage), { balanceRub: 427.78, hourlyRub: 1.31924 });
});

test('rejects unrelated pages and does not claim a paid balance after failed checks', () => {
  assert.equal(isRegCloudFinanceUrl('https://cloud.reg.ru/panel/finance?utm_referrer=reg.ru'), true);
  assert.equal(isRegCloudFinanceUrl('https://reg.ru/user/account/balance'), false);
  assert.equal(parseRegCloudFinance('Основной счет\n1,00 ₽'), null);
  assert.equal(getRegCloudStatus({ enabled: true, status: 'check-failed', balanceRub: 431.74, hourlyRub: 1.31924 }).tone, 'gray');
});

test('applies balance depletion thresholds', () => {
  assert.equal(getRegCloudStatus({ enabled: true, status: 'ok', balanceRub: 200, hourlyRub: 1 }).tone, 'green');
  assert.equal(getRegCloudStatus({ enabled: true, status: 'ok', balanceRub: 100, hourlyRub: 1 }).tone, 'yellow');
  assert.equal(getRegCloudStatus({ enabled: true, status: 'ok', balanceRub: 40, hourlyRub: 1 }).tone, 'red');
  assert.equal(getRegCloudStatus({ enabled: true, status: 'ok', balanceRub: 20, hourlyRub: 1 }).blink, true);
  assert.equal(getRegCloudStatus({ enabled: true, status: 'ok', balanceRub: 20, hourlyRub: 0 }).tone, 'gray');
});

test('reads only the authenticated cloud finance page', async () => {
  let inspected = false;
  const pageContents = { getURL: () => 'https://cloud.reg.ru/panel/finance', executeJavaScript: async () => { inspected = true; return page; } };
  assert.deepEqual(await readRegCloudFinance(pageContents), { balanceRub: 431.74, hourlyRub: 1.31924 });
  assert.equal(inspected, true);
  inspected = false;
  pageContents.getURL = () => 'https://cloud.reg.ru/panel/servers';
  assert.equal(await readRegCloudFinance(pageContents), null);
  assert.equal(inspected, false);
});

test('waits for detailed hourly expense but keeps the rounded value if details never render', async () => {
  let reads = 0;
  const rounded = 'Облачный счет\n427,78 ₽\nРасход средств и прогноз потребления\n1,32 ₽/час';
  const detailed = `${rounded}\nРасход денег с облачного счета в текущий момент\n1,31924 ₽/час`;
  const page = { getURL: () => 'https://cloud.reg.ru/panel/finance', executeJavaScript: async () => ++reads < 3 ? rounded : detailed };
  assert.deepEqual(await waitForRegCloudFinance(page, 100, 1), { balanceRub: 427.78, hourlyRub: 1.31924 });
  assert.deepEqual(await waitForRegCloudFinance({ ...page, executeJavaScript: async () => rounded }, 5, 1), { balanceRub: 427.78, hourlyRub: 1.32 });
});
