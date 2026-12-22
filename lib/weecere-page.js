const { isWeecereServerUrl, parseWeecerePaymentDate, parseWeecereBalance, parseWeecereMonthlyPrice } = require('./server-monitor');

function loadWeecerePage(window, url, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const webContents = window.webContents;
    let settled = false;
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      webContents.removeListener('dom-ready', onLoaded);
      webContents.removeListener('did-finish-load', onLoaded);
      webContents.removeListener('did-fail-load', onFailed);
      if (error) reject(error);
      else resolve();
    };
    const onLoaded = () => finish();
    const onFailed = (_event, code, _description, _url, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      const error = new Error('network');
      error.code = 'network';
      finish(error);
    };
    const timeout = setTimeout(() => {
      const error = new Error('timeout');
      error.code = 'timeout';
      finish(error);
    }, timeoutMs);
    webContents.on('dom-ready', onLoaded);
    webContents.on('did-finish-load', onLoaded);
    webContents.on('did-fail-load', onFailed);
    Promise.resolve().then(() => window.loadURL(url)).catch(error => {
      if (String(error?.message).includes('ERR_ABORTED')) return;
      const failure = new Error('network');
      failure.code = 'network';
      finish(failure);
    });
  });
}

async function readWeecereBilling(webContents) {
  if (!isWeecereServerUrl(webContents.getURL())) return null;
  const text = await webContents.executeJavaScript('document.body ? document.body.innerText : ""');
  return { paidUntil: parseWeecerePaymentDate(text), balanceRub: parseWeecereBalance(text), priceRub: parseWeecereMonthlyPrice(text) };
}

async function readWeecerePaymentDate(webContents) {
  return (await readWeecereBilling(webContents))?.paidUntil || null;
}

async function waitForWeecereBilling(webContents, timeoutMs = 15000, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  let partial = null;
  do {
    try {
      const billing = await readWeecereBilling(webContents);
      if (billing?.paidUntil) {
        partial = billing;
        if (Number.isFinite(billing.balanceRub) && Number.isFinite(billing.priceRub)) return billing;
      }
    } catch (_) {
      // Navigation may replace the page while its content is being read.
    }
    if (Date.now() >= deadline) return partial;
    await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, deadline - Date.now())));
  } while (true);
}

async function waitForWeecerePaymentDate(webContents, timeoutMs = 15000, intervalMs = 500) {
  return (await waitForWeecereBilling(webContents, timeoutMs, intervalMs))?.paidUntil || null;
}

module.exports = { loadWeecerePage, readWeecerePaymentDate, waitForWeecerePaymentDate, readWeecereBilling, waitForWeecereBilling };
