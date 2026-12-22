const test = require('node:test');
const assert = require('node:assert/strict');

const {
  getServerMonitorStatus,
  isWeecereServerUrl,
  parseWeecerePaymentDate,
  parseWeecereBalance,
  parseWeecereMonthlyPrice,
  classifyWeecereError,
} = require('../lib/server-monitor');

const server = { serviceName: 'VDS Weecere', amount: '995', currency: 'руб', monitor: { enabled: true, status: 'ok', balanceRub: 0, priceRub: 995, url: 'https://weecere.com/account/vds/125823/info' } };

test('maps server payment dates to the approved colours and blinking state', () => {
  assert.deepEqual(getServerMonitorStatus({ ...server, nextPaymentDate: '2026-12-10' }, '2026-12-01'), { tone: 'green', blink: false, daysUntil: 9 });
  assert.deepEqual(getServerMonitorStatus({ ...server, nextPaymentDate: '2026-12-08' }, '2026-12-01'), { tone: 'yellow', blink: false, daysUntil: 7 });
  assert.deepEqual(getServerMonitorStatus({ ...server, nextPaymentDate: '2026-12-03' }, '2026-12-01'), { tone: 'red', blink: false, daysUntil: 2 });
  assert.deepEqual(getServerMonitorStatus({ ...server, nextPaymentDate: '2026-12-02' }, '2026-12-01'), { tone: 'red', blink: true, daysUntil: 1 });
  assert.deepEqual(getServerMonitorStatus({ ...server, nextPaymentDate: '2026-12-01' }, '2026-12-01'), { tone: 'red', blink: true, daysUntil: 0 });
  assert.deepEqual(getServerMonitorStatus({ ...server, nextPaymentDate: '2026-11-30' }, '2026-12-01'), { tone: 'red', blink: true, daysUntil: -1 });
});

test('keeps an unverified server neutral instead of showing a paid status', () => {
  assert.deepEqual(getServerMonitorStatus({ ...server, monitor: { ...server.monitor, status: 'auth-required' }, nextPaymentDate: '2026-12-10' }, '2026-12-01'), { tone: 'gray', blink: false, daysUntil: null });
  assert.deepEqual(getServerMonitorStatus({ ...server, monitor: { enabled: false }, nextPaymentDate: '2026-12-10' }, '2026-12-01'), { tone: 'hidden', blink: false, daysUntil: null });
});

test('reads the Weecere account balance without confusing it with the server date', () => {
  const page = 'Баланс: 2585,00₽\nИНФОРМАЦИЯ\nстатус\tоплачен до\nВключен\t24 декабря 2026';
  assert.equal(parseWeecereBalance(page), 2585);
  assert.equal(parseWeecerePaymentDate(page), '2026-12-24');
  assert.equal(parseWeecereBalance('Баланс: —\nОплачен до 24 декабря 2026'), null);
});

test('reads the current monthly server price from the service details', () => {
  assert.equal(parseWeecereMonthlyPrice('ОБ УСЛУГЕ\nid\tтариф\tцена\n125823\tКастомный\t995,00₽/мес.'), 995);
  assert.equal(parseWeecereMonthlyPrice('ОБ УСЛУГЕ\nцена\n995,00 ₽/мес.'), 995);
  assert.equal(parseWeecereMonthlyPrice('Цена другого товара 995,00₽/мес.'), null);
});

test('sufficient balance prevents a false red warning before renewal is confirmed', () => {
  const funded = { ...server, nextPaymentDate: '2026-12-24', monitor: { ...server.monitor, balanceRub: 2585 } };
  assert.equal(getServerMonitorStatus(funded, '2026-12-22').tone, 'yellow');
  assert.equal(getServerMonitorStatus(funded, '2026-12-22').blink, false);
  assert.equal(getServerMonitorStatus(funded, '2026-12-25').tone, 'red');
  assert.equal(getServerMonitorStatus(funded, '2026-12-25').blink, true);
  assert.equal(getServerMonitorStatus({ ...funded, monitor: { ...funded.monitor, balanceRub: null } }, '2026-12-22').tone, 'gray');
});

test('accepts only the Weecere server page and parses labelled billing dates', () => {
  assert.equal(isWeecereServerUrl('https://weecere.com/account/vds/125823/info?'), true);
  assert.equal(isWeecereServerUrl('https://weecere.com.evil.example/account/vds/125823/info'), false);
  assert.equal(parseWeecerePaymentDate('Статус: активен\nОплачен до: 15.12.2026'), '2026-12-15');
  assert.equal(parseWeecerePaymentDate('Следующая оплата — 2026-12-15'), '2026-12-15');
  assert.equal(parseWeecerePaymentDate('Последний вход: 15.12.2026'), null);
});

test('reads the Russian date below the paid-through label on the Weecere server page', () => {
  const page = 'ИНФОРМАЦИЯ\nстатус\nВключен\nоплачен до\n24 декабря 2026\nПродлить';
  const date = parseWeecerePaymentDate(page);
  assert.equal(date, '2026-12-24');
  assert.equal(getServerMonitorStatus({ ...server, nextPaymentDate: date }, '2026-11-24').tone, 'green');
  assert.equal(parseWeecerePaymentDate('оплачен до: 1\u00a0января\u00a02027'), '2027-01-01');
});

test('reads paid-through date from the corresponding column of the Weecere info grid', () => {
  assert.equal(parseWeecerePaymentDate('ИНФОРМАЦИЯ\nстатус\tоплачен до\nВключен\t24 декабря 2026\nПродлить'), '2026-12-24');
  assert.equal(parseWeecerePaymentDate('статус\nоплачен до\nВключен\n24 декабря 2026'), '2026-12-24');
  assert.equal(parseWeecerePaymentDate('статус\tоплачен до\n24 декабря 2026\tВключен'), null);
});

test('rejects invalid dates and dates belonging to the next field', () => {
  assert.equal(parseWeecerePaymentDate('оплачен до\n31 февраля 2026'), null);
  assert.equal(parseWeecerePaymentDate('оплачен до: 2026-02-31'), null);
  assert.equal(parseWeecerePaymentDate('оплачен до\nПоследняя оплата: 24 декабря 2026'), null);
});

test('stores only safe diagnostic categories after a failed page check', () => {
  assert.equal(classifyWeecereError({ code: 'auth-required' }), 'auth-required');
  assert.equal(classifyWeecereError({ code: 'parse-failed' }), 'parse-failed');
  assert.equal(classifyWeecereError(new Error('timeout')), 'timeout');
  assert.equal(classifyWeecereError({ message: 'secret session token' }), 'unexpected');
});

test('widget and main process expose the Weecere monitor workflow', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'renderer', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'renderer', 'style.css'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const subscriptionsHtml = fs.readFileSync(path.join(root, 'subscriptions', 'subscriptions.html'), 'utf8');
  const subscriptionsApp = fs.readFileSync(path.join(root, 'subscriptions', 'subscriptions.js'), 'utf8');

  assert.match(html, /id="server-monitor"/);
  assert.match(css, /\.server-monitor\[hidden\]\s*\{\s*display:\s*none/);
  assert.match(app, /server-monitor-updated/);
  assert.match(main, /function refreshWeecereMonitor/);
  assert.match(main, /persist:weecere/);
  assert.match(main, /6 \* 60 \* 60 \* 1000/);
  assert.match(subscriptionsHtml, /id="monitorUrl"/);
  assert.match(subscriptionsHtml, /id="monitorEnabled"/);
  assert.match(subscriptionsApp, /open-weecere-login/);
  assert.match(main, /ipcMain\.on\('open-server-monitor', openWeecereLogin\)/);
});
