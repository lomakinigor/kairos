const FINANCE_URL = 'https://cloud.reg.ru/panel/finance';

function isRegCloudFinanceUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'cloud.reg.ru' && url.pathname === '/panel/finance';
  } catch (_) { return false; }
}

function parseRubles(value) {
  const number = Number(value.replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function parseRegCloudFinance(text) {
  const balanceMatches = [...text.matchAll(/Облачный сч[её]т\s*([\d\s]+(?:[.,]\d+)?)\s*₽/gi)];
  const spendMatch = text.match(/Расход\s+денег\s+с\s+облачного\s+сч[её]та\s+в\s+текущий\s+момент\s*([\d\s]+(?:[.,]\d+)?)\s*₽\s*\/\s*час/i)
    || text.match(/Расход\s+средств\s+и\s+прогноз\s+потребления[\s\S]{0,100}?([\d\s]+[.,]\d+)\s*₽\s*\/\s*час/i);
  if (!balanceMatches.length || !spendMatch) return null;
  const balanceRub = parseRubles(balanceMatches.at(-1)[1]);
  const hourlyRub = parseRubles(spendMatch[1]);
  return balanceRub === null || hourlyRub === null ? null : { balanceRub, hourlyRub };
}

function getRegCloudStatus(monitor) {
  if (!monitor?.enabled) return { tone: 'hidden', blink: false };
  if (monitor.status !== 'ok' || !Number.isFinite(monitor.balanceRub) || !Number.isFinite(monitor.hourlyRub) || monitor.hourlyRub <= 0) {
    return { tone: 'gray', blink: false };
  }
  const hoursLeft = monitor.balanceRub / monitor.hourlyRub;
  const tone = hoursLeft <= 48 ? 'red' : hoursLeft <= 168 ? 'yellow' : 'green';
  return { tone, blink: hoursLeft <= 24, hoursLeft };
}

async function readRegCloudFinance(webContents) {
  if (!isRegCloudFinanceUrl(webContents.getURL())) return null;
  const text = await webContents.executeJavaScript('document.body ? document.body.innerText : ""');
  return parseRegCloudFinance(text);
}

async function waitForRegCloudFinance(webContents, timeoutMs = 15000, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  let rounded = null;
  do {
    try {
      const finance = await readRegCloudFinance(webContents);
      if (finance) {
        rounded = finance;
        if (Math.abs(finance.hourlyRub * 100 - Math.round(finance.hourlyRub * 100)) > 1e-8) return finance;
      }
    } catch (_) { /* The page may still be navigating. */ }
    if (Date.now() >= deadline) return rounded;
    await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, deadline - Date.now())));
  } while (true);
}

module.exports = { FINANCE_URL, isRegCloudFinanceUrl, parseRegCloudFinance, getRegCloudStatus, readRegCloudFinance, waitForRegCloudFinance };
