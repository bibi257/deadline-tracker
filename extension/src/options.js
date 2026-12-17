import { DEFAULT_SETTINGS, MSG, STORAGE_KEYS } from './constants.js';
import { adapterRegistry } from './adapters/index.js';

const form = document.getElementById('optForm');
const msg = document.getElementById('msg');
const adapterSelect = document.getElementById('adapterId');

function normOrigin(raw) {
  const u = new URL(String(raw || '').trim());
  if (u.protocol !== 'https:') throw new Error('URL は https:// で指定してください');
  return u.origin;
}

async function init() {
  for (const a of adapterRegistry.list()) {
    const opt = document.createElement('option');
    opt.value = a.id;
    opt.textContent = `${a.name} (${a.id})`;
    adapterSelect.appendChild(opt);
  }
  const saved = await chrome.storage.local.get(STORAGE_KEYS.settings);
  const s = { ...DEFAULT_SETTINGS, ...(saved[STORAGE_KEYS.settings] || {}) };
  document.getElementById('webclassOrigin').value = s.webclassOrigin;
  document.getElementById('webclassTopPath').value = s.webclassTopPath;
  document.getElementById('trackerOrigin').value = s.trackerOrigin;
  document.getElementById('syncToken').value = s.syncToken;
  document.getElementById('term').value = s.term;
  document.getElementById('termLabel').value = s.termLabel;
  adapterSelect.value = s.adapterId;
  document.getElementById('dailyEnabled').checked = !!s.dailyEnabled;
  document.getElementById('dailyHourJst').value = String(s.dailyHourJst ?? 8);
  document.getElementById('pageTriggerEnabled').checked = !!s.pageTriggerEnabled;
  document.getElementById('excludedCourseIds').value = (s.excludedCourseIds || []).join('\n');
  const kindSet = new Set(s.detailKinds || []);
  for (const cb of document.querySelectorAll('#detailKinds input[type="checkbox"]')) {
    cb.checked = kindSet.has(cb.value);
  }
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  msg.textContent = '';
  try {
    const webclassOrigin = normOrigin(document.getElementById('webclassOrigin').value);
    const trackerOrigin = normOrigin(document.getElementById('trackerOrigin').value);
    const syncToken = document.getElementById('syncToken').value.trim();
    const term = document.getElementById('term').value.trim();
    if (syncToken.length < 24) throw new Error('同期トークンは 24 文字以上にしてください');
    if (!term) throw new Error('対象学期 ID を入力してください');

    const granted = await chrome.permissions.request({
      origins: [`${webclassOrigin}/*`, `${trackerOrigin}/*`],
    });
    if (!granted) throw new Error('接続先オリジンの権限が許可されませんでした');

    const saved = await chrome.storage.local.get(STORAGE_KEYS.settings);
    const prev = saved[STORAGE_KEYS.settings] || {};
    const detailKinds = [...document.querySelectorAll('#detailKinds input[type="checkbox"]:checked')].map((x) => x.value);
    const excludedCourseIds = document.getElementById('excludedCourseIds').value
      .split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    const rawHour = Number(document.getElementById('dailyHourJst').value);
    const dailyHourJst = Number.isInteger(rawHour) ? Math.min(23, Math.max(0, rawHour)) : 8;

    const next = {
      ...DEFAULT_SETTINGS,
      enabledModules: prev.enabledModules ?? null,
      webclassOrigin,
      webclassTopPath: document.getElementById('webclassTopPath').value.trim() || '/webclass/',
      trackerOrigin,
      syncToken,
      term,
      termLabel: document.getElementById('termLabel').value.trim(),
      adapterId: adapterSelect.value || DEFAULT_SETTINGS.adapterId,
      detailKinds,
      dailyEnabled: document.getElementById('dailyEnabled').checked,
      dailyHourJst,
      pageTriggerEnabled: document.getElementById('pageTriggerEnabled').checked,
      excludedCourseIds,
    };
    await chrome.storage.local.set({ [STORAGE_KEYS.settings]: next });
    await chrome.runtime.sendMessage({ type: MSG.settingsUpdated });
    msg.textContent = '保存しました（2 オリジンへの権限を許可済み）';
  } catch (err) {
    msg.textContent = err?.message || '保存に失敗しました';
  }
});

init().catch((e) => { msg.textContent = e?.message || '初期化エラー'; });
