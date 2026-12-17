import { MSG } from './constants.js';

const statusBox = document.getElementById('statusBox');
const btnSync = document.getElementById('btnSync');
const btnDry = document.getElementById('btnDry');
const btnFull = document.getElementById('btnFull');
const btnOpt = document.getElementById('btnOpt');

function fmtTime(ms) {
  if (!ms) return '未実行';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function setBusy(busy) {
  btnSync.disabled = busy;
  btnDry.disabled = busy;
  btnFull.disabled = busy;
}

function renderState(st) {
  statusBox.textContent = '';
  if (!st || !st.ok) {
    const p = document.createElement('p');
    p.className = 'err';
    p.textContent = st?.error || '状態を取得できませんでした';
    statusBox.appendChild(p);
    return;
  }
  if (!st.configured) {
    const p = document.createElement('p');
    p.textContent = '初期設定が未完了です。「設定を開く」から WebClass URL・期日帳 URL・同期トークン・対象学期を設定してください。';
    statusBox.appendChild(p);
    setBusy(true);
    return;
  }
  setBusy(!!st.running);
  const head = document.createElement('div');
  head.className = 'meta';
  head.textContent = `対象学期：${st.term} ／ アダプター：${st.adapterId}`;
  statusBox.appendChild(head);

  const last = st.lastRun;
  const line = document.createElement('p');
  if (!last) {
    line.textContent = 'まだ同期を実行していません。';
  } else if (last.ok) {
    line.className = 'ok';
    const s = last.server?.summary || {};
    line.textContent = `${last.dry ? '[試し実行] ' : ''}成功（${fmtTime(last.at)}）：${last.itemCount}件確認（新規${s.added || 0}・更新${s.updated || 0}・追記${s.appended || 0}・完了${s.autoCompleted || 0}）`;
  } else {
    line.className = 'err';
    line.textContent = `失敗（${fmtTime(last.at)}）：${last.error || last.reason}`;
  }
  statusBox.appendChild(line);

  if (last && Array.isArray(last.courses) && last.courses.length) {
    const failed = last.courses.filter((c) => c.status !== 'ok');
    if (failed.length) {
      const ul = document.createElement('ul');
      for (const c of failed.slice(0, 6)) {
        const li = document.createElement('li');
        li.textContent = `${c.courseName}: ${c.status}`;
        ul.appendChild(li);
      }
      statusBox.appendChild(ul);
    }
  }
}

async function refresh() {
  const st = await chrome.runtime.sendMessage({ type: MSG.getState });
  renderState(st);
}

async function trigger(opts) {
  setBusy(true);
  statusBox.textContent = opts.dry ? '試し実行しています…' : '同期しています…';
  await chrome.runtime.sendMessage({ type: MSG.runSync, ...opts });
  await refresh();
}

btnSync.onclick = () => trigger({ dry: false, forceDetail: false });
btnDry.onclick = () => trigger({ dry: true, forceDetail: false });
btnFull.onclick = () => trigger({ dry: false, forceDetail: true });
btnOpt.onclick = () => chrome.runtime.openOptionsPage();

refresh().catch((e) => { statusBox.textContent = e?.message || '読み込みエラー'; });
