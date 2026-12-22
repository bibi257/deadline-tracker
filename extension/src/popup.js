import { MSG } from './constants.js';

const statusBox = document.getElementById('statusBox');
const btnSync = document.getElementById('btnSync');
const btnDry = document.getElementById('btnDry');
const btnFull = document.getElementById('btnFull');
const btnOpt = document.getElementById('btnOpt');

const COURSE_STATUS_JA = { partial: '一部取得エラー', failed: '取得失敗' };
const COURSE_REASON_JA = { parse_error: '形式解析エラー', partial_course: '一部詳細失敗', fetch_error: '通信エラー' };
let pollTimer = null;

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

function appendRunSummary(container, run, labelPrefix = '') {
  if (!run) return;
  const line = document.createElement('p');
  if (run.ok) {
    line.className = 'ok';
    const s = run.server?.summary || {};
    const countText = Array.isArray(run.courses) ? `${run.courses.length}科目・${run.itemCount}件確認` : `${run.itemCount}件確認`;
    line.textContent = `${labelPrefix}${run.dry ? '[試し実行] ' : ''}成功（${fmtTime(run.at)}）：${countText}（新規${s.added || 0}・更新${s.updated || 0}・追記${s.appended || 0}・完了${s.autoCompleted || 0}${s.reopened ? `・未完了に戻した${s.reopened}` : ''}）`;
  } else {
    line.className = 'err';
    line.textContent = `${labelPrefix}${run.dry ? '[試し実行] ' : ''}失敗（${fmtTime(run.at)}）：${run.error || run.reason}`;
  }
  container.appendChild(line);

  if (run.ok && run.itemCount === 0 && Array.isArray(run.courses) && run.courses.length > 0) {
    const warn = document.createElement('p');
    warn.className = 'warn';
    warn.textContent = '科目は確認できましたが教材が0件でした（ページ構造の違い、または未公開の可能性があります）。';
    container.appendChild(warn);
  }

  if (!run.ok && Array.isArray(run.problems) && run.problems.length) {
    const ul = document.createElement('ul');
    for (const p of run.problems.slice(0, 4)) {
      const li = document.createElement('li');
      li.className = 'err';
      li.textContent = p;
      ul.appendChild(li);
    }
    container.appendChild(ul);
  }

  if (run.ok && run.budgetExceeded) {
    const warn = document.createElement('p');
    warn.className = 'warn';
    warn.textContent = run.unvisitedCourses > 0
      ? `1回の上限に達したため、${run.unvisitedCourses}科目を確認できませんでした（登録済みの予定はそのままです）。もう一度「今すぐ同期」を押してください。`
      : '1回の上限に達したため一部詳細を次回へ繰り越しました。再度「今すぐ同期」で続きを取得できます。';
    container.appendChild(warn);
  }

  if (Array.isArray(run.courses) && run.courses.length) {
    const failed = run.courses.filter((c) => c.status !== 'ok');
    if (failed.length) {
      const ul = document.createElement('ul');
      for (const c of failed.slice(0, 6)) {
        const li = document.createElement('li');
        const stLabel = COURSE_STATUS_JA[c.status] || c.status;
        const reasonLabel = c.reason ? `・${COURSE_REASON_JA[c.reason] || c.reason}` : '';
        li.textContent = `${c.courseName}: ${stLabel}${reasonLabel}`;
        ul.appendChild(li);
      }
      container.appendChild(ul);
    }
  }
}

function renderState(st, immediateResult = null) {
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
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
  // 項目が無いのは、更新のあとに拡張を再読み込みしておらず、裏側で古い版が動いているとき（「オフ」と間違えて出さない）
  const auto = st.dailyEnabled === undefined ? '不明（拡張の一覧で再読み込みしてください）' : (st.dailyEnabled ? '毎日' : 'オフ');
  const head = document.createElement('div');
  head.className = 'meta';
  head.textContent = `対象学期：${st.term} ／ アダプター：${st.adapterId} ／ 自動取り込み：${auto}`;
  statusBox.appendChild(head);

  if (st.running) {
    const runningNote = document.createElement('p');
    runningNote.className = 'warn';
    runningNote.textContent = '同期を実行中です…（完了後に最新結果が表示されます）';
    statusBox.appendChild(runningNote);
    pollTimer = setTimeout(() => { refresh().catch(() => {}); }, 3000);
  }

  const latest = st.lastDryRun && (!st.lastRun || st.lastDryRun.at >= st.lastRun.at)
    ? st.lastDryRun
    : st.lastRun;

  if (immediateResult && !immediateResult.ok) {
    const immMsg = immediateResult.error || immediateResult.reason || '同期を開始できませんでした';
    if (!latest || latest.ok || (latest.error || latest.reason) !== immMsg) {
      const err = document.createElement('p');
      err.className = 'err';
      err.textContent = immMsg;
      statusBox.appendChild(err);
    }
  }

  if (latest) {
    appendRunSummary(statusBox, latest);
  } else if (!immediateResult && !st.running) {
    const p = document.createElement('p');
    p.textContent = 'まだ同期を実行していません。';
    statusBox.appendChild(p);
  }
}

async function refresh(immediateResult = null) {
  const st = await chrome.runtime.sendMessage({ type: MSG.getState });
  renderState(st, immediateResult);
}

async function trigger(opts) {
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  setBusy(true);
  statusBox.textContent = opts.dry ? '試し実行しています…' : '同期しています…';
  const res = await chrome.runtime.sendMessage({ type: MSG.runSync, ...opts });
  const modRes = res?.results?.find((r) => r.id === 'deadline-sync');
  const immediate = modRes?.ok ? modRes.result : (!res?.ok ? { ok: false, error: res?.error } : null);
  await refresh(immediate);
}

btnSync.onclick = () => trigger({ dry: false, forceDetail: false });
btnDry.onclick = () => trigger({ dry: true, forceDetail: false });
btnFull.onclick = () => trigger({ dry: false, forceDetail: true });
btnOpt.onclick = () => chrome.runtime.openOptionsPage();

refresh().catch((e) => { statusBox.textContent = e?.message || '読み込みエラー'; });
