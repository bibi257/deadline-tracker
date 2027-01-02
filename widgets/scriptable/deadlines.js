// 期日帳：iPhone のホーム画面ウィジェット（Scriptable 用）
// iPhone が購読しているカレンダー「期日帳」（旧名「締切トラッカー」のカレンダーも可）を端末内で読んで、予定と締切を日付・曜日つきで並べる。
// 通信・鍵・購読 URL は使わない。アプリの URL は、ウィジェットの Parameter に入れる（タップで開く）。

// 購読カレンダーの名前。新しい名前を先に探し、古い名前（締切トラッカー）のカレンダーも見つける（名前を直す前の購読のため）
const CAL_NAMES = ['期日帳', '締切トラッカー'];
const CAL_NAME = CAL_NAMES[0]; // 案内の文字（未購読）に出す名前
const DAY = 86400000;
// 表示する件数の上限。超えた分は最後の行に「ほかN件」
const COUNT = { small: 5, medium: 6, large: 16 };
const WD = ['日', '月', '火', '水', '木', '金', '土'];

// 色は「色だけに頼らない」ため、文字（超過／今日）も必ず出す。
// Color.dynamic(明るい時, 暗い時) は、端末の設定（ライト／ダーク）に合わせて色を切り替える
const COLOR = {
  over: Color.dynamic(new Color('#d83a3a'), new Color('#FF7A7A')),
  today: Color.dynamic(new Color('#e07a10'), new Color('#F0A050')),
  soon: Color.dynamic(new Color('#2f7d5b'), new Color('#6CCAAA')),
  normal: Color.dynamic(new Color('#3a3a3a'), new Color('#F0F0F9')),
  sub: Color.dynamic(new Color('#8a8a8a'), new Color('#ABABB3')),
  bg: Color.dynamic(new Color('#fbf7ee'), new Color('#101018')),
};

const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

/**
 * 締切の日時。予定の終了が締切。
 * 終日は終了の時刻で判別する：0:00 ちょうどなら翌日 0:00 なので前日が締切日、
 * 時刻があれば（iOS が 23:59:59 を渡す場合）その日自体が締切日。
 */
function dueOf(ev) {
  const end = ev.endDate;
  if (!ev.isAllDay) return end;
  const sod = startOfDay(end);
  return end.getTime() === sod.getTime() ? new Date(end.getFullYear(), end.getMonth(), end.getDate() - 1) : sod;
}

/**
 * 締切日を曜日つきで書く（0 埋めしない）。
 * 中・大は「M/D(曜)」（例: 11/22(日)）、小は「D(曜)」（例: 28(土)）
 */
function fmtDate(due, family) {
  const wd = WD[due.getDay()];
  if (family === 'small') return `${due.getDate()}(${wd})`;
  return `${due.getMonth() + 1}/${due.getDate()}(${wd})`;
}

/**
 * 残り日数（暦日の差）と締切日から、表示の文字と色を決める。
 * 2〜6日は曜日（例: 水曜）、7日以上は曜日つきの日付。7日目は今日と同じ曜日になるため日付にする。
 */
function label(days, due, family) {
  const wd = `${WD[due.getDay()]}曜`;
  if (days < 0) return { text: `超過${-days}日`, color: COLOR.over };
  if (days === 0) return { text: '今日', color: COLOR.today };
  if (days === 1) return { text: '明日', color: COLOR.soon };
  if (days <= 3) return { text: wd, color: COLOR.soon };
  if (days <= 6) return { text: wd, color: COLOR.normal };
  return { text: fmtDate(due, family), color: COLOR.normal };
}

function findCalendar(cals, appUrl) {
  const byName = cals.find((c) => CAL_NAMES.includes(c.title));
  if (byName) return byName;
  // iOS は購読カレンダーの名前を、.ics の名前でなく購読 URL にすることがある。
  // Parameter にアプリ URL があれば同じホストの /ics/*.ics を優先し、無ければ長いトークン付き URL に絞って誤一致を防ぐ（#271）
  let host = '';
  const m = /^https?:\/\/([^/?#]+)/i.exec(appUrl || '');
  if (m) host = m[1].toLowerCase();
  if (host) {
    const byOrigin = cals.find((c) => {
      const u = /^https?:\/\/([^/?#]+)(\/ics\/[^/?#]+\.ics)(?:[?#].*)?$/i.exec(c.title || '');
      return !!(u && u[1].toLowerCase() === host);
    });
    if (byOrigin) return byOrigin;
  }
  return cals.find((c) => /^https?:\/\/[^/?#]+\/ics\/[A-Za-z0-9_-]{16,}\.ics(?:[?#].*)?$/i.test(c.title || '')) || null;
}

async function load(now, appUrl) {
  const cals = await Calendar.forEvents();
  const cal = findCalendar(cals, appUrl);
  if (!cal) return null;
  // 締切を過ぎた未完了の締切も購読に残るので、30日前から読む。
  // 先の 90 日までを読むので、遠い締切も件数（ヘッダー）と「ほかN件」の範囲に入る
  const events = await CalendarEvent.between(new Date(now.getTime() - 30 * DAY), new Date(now.getTime() + 90 * DAY), [cal]);
  return events
    .map((ev) => ({ title: ev.title, due: dueOf(ev), allDay: ev.isAllDay }))
    .sort((a, b) => a.due - b.due);
}

function message(text) {
  const w = new ListWidget();
  w.backgroundColor = COLOR.bg;
  const t = w.addText(text);
  t.font = Font.systemFont(13);
  t.textColor = COLOR.sub;
  return w;
}

async function build() {
  const now = new Date();
  const url = (args.widgetParameter || '').trim();
  let items;
  try {
    items = await load(now, url);
  } catch (e) {
    return message('カレンダーを読めませんでした。Scriptable にカレンダーへのアクセスを許可してください');
  }
  if (!items) return message(`カレンダー『${CAL_NAME}』を購読してください`);

  const family = config.widgetFamily || 'medium';
  const max = COUNT[family] || COUNT.medium;
  const small = family === 'small';
  const labelFont = small ? 11 : 12;
  const labelWidth = small ? 46 : 60;
  const titleFont = small ? 11 : 12;

  const today = startOfDay(now);
  const dayOf = (it) => Math.round((startOfDay(it.due) - today) / DAY);

  // 見出し：今日の日付・締切の件数。超過があれば「・超過N」を足す（件数は全体で数える）
  const overCount = items.filter((it) => dayOf(it) < 0).length;
  const overSuffix = overCount > 0 ? `・超過${overCount}` : '';
  const headText = small
    ? `${fmtDate(now, family)} ${items.length}件${overSuffix}`
    : `${fmtDate(now, family)}  予定  ${items.length}件${overSuffix}`;

  const w = new ListWidget();
  w.backgroundColor = COLOR.bg;
  w.setPadding(8, 12, 8, 12);

  const head = w.addText(headText);
  head.font = Font.boldSystemFont(11);
  head.textColor = COLOR.sub;
  head.lineLimit = 1;
  head.minimumScaleFactor = 0.8;
  w.addSpacer(3);

  if (!items.length) {
    const t = w.addText('未完了の予定はありません');
    t.font = Font.systemFont(13);
    t.textColor = COLOR.sub;
  }

  let prevText = null;
  // 「ほかN件」の行が出る場合は1行分を空け、小画面 iPhone で末尾が見切れないようにする（#271）
  const limit = items.length > max ? Math.max(1, max - 1) : max;
  const shown = items.slice(0, limit);
  for (let i = 0; i < shown.length; i++) {
    const it = shown[i];
    const days = dayOf(it);
    const l = label(days, it.due, family);
    if (i > 0) w.addSpacer(2);
    const row = w.addStack();
    row.centerAlignContent();

    // 日付の欄は幅を固定して、タイトルの位置をそろえる。同じ日の二行目は文字を出さず、欄だけ空ける
    const cell = row.addStack();
    cell.size = new Size(labelWidth, 0);
    if (l.text !== prevText) {
      const d = cell.addText(l.text);
      d.font = Font.boldSystemFont(labelFont);
      d.textColor = l.color;
      d.lineLimit = 1;
      d.minimumScaleFactor = 0.8;
    }
    prevText = l.text;

    row.addSpacer(6);
    // 時刻つきの締切が今日・明日なら、タイトルの前に締切の時刻（例: 17:00）を出す
    const name = it.title || '(無題)';
    const timed = !small && !it.allDay && (days === 0 || days === 1);
    const hh = String(it.due.getHours()).padStart(2, '0');
    const mm = String(it.due.getMinutes()).padStart(2, '0');
    const t = row.addText(timed ? `${hh}:${mm} ${name}` : name);
    t.font = Font.systemFont(titleFont);
    t.textColor = COLOR.normal;
    t.lineLimit = 1;
  }

  // 件数の上限を超えたら、最後に残りの件数と締切日の範囲を出す（隠れた中に超過があれば先頭に「超過含む」）
  const hidden = items.slice(limit);
  if (hidden.length) {
    const n = hidden.length;
    const first = fmtDate(hidden[0].due, family);
    const last = fmtDate(hidden[n - 1].due, family);
    const anyOver = hidden.some((it) => dayOf(it) < 0);
    let text;
    if (small) text = `ほか${n}件`;
    else if (first === last) text = `ほか${n}件 · ${first}`;
    else text = `ほか${n}件 · ${first}〜${last}`;
    if (anyOver) text = `超過含む ${text}`;
    w.addSpacer(2);
    const o = w.addText(text);
    o.font = Font.systemFont(10);
    o.textColor = anyOver ? COLOR.over : COLOR.sub;
    o.lineLimit = 1;
  }
  w.addSpacer();

  // 次の締切の時刻か 30 分後の早いほうに更新（実際の更新は iOS が決める）
  const next = items.map((i) => i.due.getTime()).find((t) => t > now.getTime());
  const soon = now.getTime() + 30 * 60000;
  w.refreshAfterDate = new Date(next ? Math.min(next, soon) : soon);

  // タップで開く先はスクリプトに書かず、Parameter で渡す。空なら何も開かない
  if (/^https?:\/\//.test(url)) w.url = url;
  return w;
}

const widget = await build();
if (config.runsInWidget) Script.setWidget(widget);
else await widget.presentMedium();
Script.complete();
