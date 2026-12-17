// 締切トラッカーの画面（app.js から分けたもの）：検索と一覧・クイック入力・今日のサマリー・超過。即時関数で包まず、名前は全ファイルで共有する。
// 読み込み順は scripts/build.mjs の APP_SCRIPTS（index.html と同じ）。ファイルの先頭で実行する文は、読み込み順で前のファイルの名前しか使えない。
"use strict";

/* タイトル・場所・メモの部分一致で絞り込む検索欄 */
var searchOpen=false;
function searchBar(){
  var bar=h('<div class="search-row"><input type="text" id="searchBox" placeholder="タイトル・場所・メモで検索" aria-label="タイトル・場所・メモで検索"><button type="button" class="btn">閉じる</button></div>');
  var input=bar.querySelector("input");
  input.value=searchKw;
  input.oninput=function(){
    searchKw=input.value;
    renderListBody(); // 欄自体は再描画せず、結果だけ差し替えてIME入力中の欠落を防ぐ
  };
  bar.querySelector("button").onclick=function(){ searchOpen=false; searchKw=""; render(); };
  return bar;
}
/* 一覧の絞り込みの列：カテゴリの右に「↻ 定期」（定期予定も出すか）と虫めがね（検索欄を開く）を置く */
function listFilterRow(){
  var showRoutine=store.get("list-show-routine")!=="0";
  return filterRow(function(tools){
    var routine=h('<button type="button" class="chip rt-chip" aria-pressed="'+showRoutine+'" title="定期予定も一覧に出す"><i aria-hidden="true">↻</i>定期</button>');
    var search=h('<button type="button" class="chip icon-chip" aria-label="タイトル・場所・メモで検索" aria-expanded="'+searchOpen+'"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6"/><path d="M15 15l5 5"/></svg></button>');
    routine.onclick=function(){ store.set("list-show-routine", showRoutine?"0":"1"); render(); };
    search.onclick=function(){
    searchOpen=!searchOpen;
    if(!searchOpen) searchKw="";
    render();
    var box=document.getElementById("searchBox"); if(box) box.focus();
    };
    tools.appendChild(routine);
    if(db.items.some(isAiAdded)) tools.appendChild(aiFilterChip());
    tools.appendChild(search);
  });
}
/* タイトル・場所・メモに検索語が含まれるか（空の検索語は全部に一致） */
function matchesKw(it,kw){
  if(!kw.trim()) return true;
  var k=kw.trim().toLowerCase();
  return (it.title||"").toLowerCase().indexOf(k)>=0 || (it.place||"").toLowerCase().indexOf(k)>=0 || (it.memo||"").toLowerCase().indexOf(k)>=0;
}
/* 一覧を絞る理由（定期予定・カテゴリ・AI・検索）。on は効いているか、pass は項目が通るかを表す。
   一覧もこの条件で絞り、「ほかN件」の案内も同じ条件で数えるので、両者がずれない */
function listConds(st){
  var ai=st.ai||"all";
  return [
    {key:"routine", on:!st.showRoutine, pass:function(i){ return !isRepeating(i); }},
    {key:"cat", label:"「"+st.filter+"」以外に", on:st.filter!=="ALL", pass:function(i){ return i.cat===st.filter; }},
    {key:"ai", label:ai==="only"?"AIの追加以外に":"AIが追加した予定", on:ai!=="all", pass:function(i){ return ai==="only"?isAiAdded(i):!isAiAdded(i); }},
    {key:"search", label:"「"+st.kw.trim()+"」に合わない", on:!!st.kw.trim(), pass:function(i){ return matchesKw(i,st.kw); }}
  ];
}
/* 隠れた項目の中で、いちばん近い締切。まだ先のものがあれば一番早いもの、すべて期限切れなら一番最近のもの */
function nearestDue(items,now){
  var dues=items.map(function(i){ return parseItemDate(i); });
  var up=dues.filter(function(d){ return d>=now; });
  if(up.length) return new Date(Math.min.apply(null,up));
  return new Date(Math.max.apply(null,dues));
}
/* 理由ごとに、隠れている件数と最も近い締切を数える。
   その理由だけを外したときに出てくる項目の数（ほかの理由で隠れている項目は含めない） */
function hiddenNotes(items,conds,now){
  var out=[];
  conds.forEach(function(c){
    if(!c.on) return;
    var rest=conds.filter(function(o){ return o!==c && o.on; });
    var hidden=items.filter(function(i){ return !c.pass(i) && rest.every(function(o){ return o.pass(i); }); });
    if(!hidden.length) return;
    out.push({key:c.key, label:c.label, n:hidden.length, due:nearestDue(hidden,now)});
  });
  return out;
}
/* 「ほかN件」の案内の文言。締切が今より前（すべて期限切れ）なら「次は」を使わず、期限切れと言う */
function hiddenNoteText(note,now){
  var when=fmtDay(note.due), over=note.due<now;
  if(note.key==="routine") return over
    ? "ほかに定期予定 "+note.n+"件（直近は "+when+"・期限切れ）"
    : "ほかに定期予定 "+note.n+"件（次は "+when+"）";
  return note.label+" "+note.n+"件（最も近いのは "+when+(over?"・期限切れ":"")+"）";
}
/* 一覧が空のときの案内。締切が1件もなければ「登録されていない」と言う。締切はあるのに表示が空なら、絞り込みで隠れていることを言う
   hasItems: 有効な締切（完了していないもの）が1件以上ある。hasNotes: 隠している理由の案内（ほかN件）が出ている。
   2つの理由で隠れた締切は案内が出ないので、hasItems と hasNotes を分けて持つ */
function emptyListHtml(kw,hasItems,hasNotes){
  var k=kw.trim();
  if(!hasItems){
    return k
      ? '<div class="empty mt-18"><b>見つかりませんでした</b>「'+escHtml(kw)+'」に一致する予定はありません。</div>'
      : '<div class="empty mt-18"><b>登録された予定はありません</b>下のボタンから最初の予定を登録してください。</div>';
  }
  var body;
  if(k) body='この絞り込みでは「'+escHtml(kw)+'」に一致する予定はありません。'+(hasNotes?'下の案内から表示できます。':'');
  else if(hasNotes) body='絞り込みで隠れている予定があります（下の案内から表示できます）。';
  else body='絞り込みを解除すると表示されます。';
  return '<div class="empty mt-18"><b>表示中の予定はありません</b>'+body+'</div>';
}
/* 一覧のグループの見出し。項目の日付の範囲を付ける（これからは終わりがないので「〜」）。
   日付は dateOf で取る（期限切れは締切、ほかは残り日数の基準日）。グループの判定と同じ日付にそろえる */
function groupTitle(label,items,openEnded,dateOf){
  var days=items.map(function(i){ return (dateOf||refDate)(i); });
  var first=new Date(Math.min.apply(null,days)), last=new Date(Math.max.apply(null,days));
  var span=fmtDay(first);
  if(openEnded) span+="〜";
  else if(first.toDateString()!==last.toDateString()) span+="〜"+fmtDay(last);
  return label+" · "+span;
}

function renderList(){
  if(needsKeyCard(CF, !!store.get("cf-key"), _cfAuthStopped, _cfKeyOk)) main.appendChild(keyCard());
  main.appendChild(quickBar());
  main.appendChild(picksSection());
  main.appendChild(todaySummary());
  main.appendChild(listFilterRow());
  if(searchOpen||searchKw.trim()) main.appendChild(searchBar());
  var body=h('<div id="listBody"></div>');
  main.appendChild(body);
  renderListBody();
}

/* ========== 自然文クイック入力（案C） ==========
   「明日 17時 レポート提出」のような1行から日時・繰り返し・カテゴリ・テンプレートを読み取り、
   登録ダイアログに下書きとして入れて開く。読み取れなかった部分はダイアログで直してもらう */
var quickText="", quickHelpOpen=false, fromQuick=false;
var QUICK_DOW={"日":0,"月":1,"火":2,"水":3,"木":4,"金":5,"土":6};
function parseQuick(text, now){
  now=now||new Date();
  var t=" "+toHalfWidth(text)+" ";
  var today=startOfDay(now);
  var r={title:"", date:null, time:null, allDay:false, rep:"none", cat:null, tpl:null};
  function take(re, fn){
    var m=t.match(re);
    if(!m) return false;
    if(fn(m)===false) return false;
    t=t.slice(0,m.index)+" "+t.slice(m.index+m[0].length);
    return true;
  }
  function addDays(n){ return new Date(today.getFullYear(),today.getMonth(),today.getDate()+n); }

  take(/(毎週|隔週|毎月|毎年)/, function(m){ r.rep={"毎週":"weekly","隔週":"biweekly","毎月":"monthly","毎年":"yearly"}[m[1]]; });
  take(/終日/, function(){ r.allDay=true; });
  take(/#(\S+)/, function(m){ if(db.categories.indexOf(m[1])<0) return false; r.cat=m[1]; });

  // 日付（先に年つき→月日→相対表現→曜日の順で試す）
  take(/(\d{4})[\/\-年](\d{1,2})[\/\-月](\d{1,2})日?/, function(m){
    var d=new Date(+m[1],+m[2]-1,+m[3]); if(d.getMonth()!==+m[2]-1) return false; r.date=d; })
  || take(/(\d{1,2})月(\d{1,2})日|(\d{1,2})\/(\d{1,2})(?![\d:])/, function(m){
    var mo=+(m[1]||m[3]), da=+(m[2]||m[4]);
    var d=new Date(today.getFullYear(),mo-1,da);
    if(d.getMonth()!==mo-1) return false;
    if(d<today) d=new Date(today.getFullYear()+1,mo-1,da); // 過ぎた日付は来年とみなす（12月に「1/5」など）
    r.date=d; })
  || take(/(明後日|あさって)/, function(){ r.date=addDays(2); })
  || take(/(明日|あした|あす)/, function(){ r.date=addDays(1); })
  || take(/(今日|きょう)/, function(){ r.date=addDays(0); })
  || take(/(\d{1,3})日後/, function(m){ r.date=addDays(+m[1]); })
  || take(/(再来週|来週|今週)?の?([日月火水木金土])曜日?/, function(m){
    var wd=QUICK_DOW[m[2]], dow=today.getDay();
    if(m[1]){
      // 週は月曜はじまり。「来週水曜」＝次の週の水曜
      var monday=addDays(-((dow+6)%7));
      var weeks={"今週":0,"来週":1,"再来週":2}[m[1]];
      r.date=new Date(monday.getFullYear(),monday.getMonth(),monday.getDate()+weeks*7+(wd+6)%7);
    } else {
      r.date=addDays((wd-dow+7)%7); // 曜日だけなら今日を含めて次に来るその曜日
    }
  });

  // 時刻
  take(/正午/, function(){ r.time="12:00"; })
  || take(/(午前|午後)?\s*(\d{1,2})\s*:\s*(\d{2})/, function(m){ return setTime(m[1],+m[2],+m[3]); })
  || take(/(午前|午後)?\s*(\d{1,2})時(?:(半)|(\d{1,2})分)?/, function(m){ return setTime(m[1],+m[2],m[3]?30:(m[4]?+m[4]:0)); });
  function setTime(ampm,hh,mm){
    if(ampm==="午後"&&hh<12) hh+=12;
    if(ampm==="午前"&&hh===12) hh=0;
    if(hh===24&&mm===0){ hh=23; mm=59; }
    if(hh>23||mm>59) return false;
    r.time=pad(hh)+":"+pad(mm);
  }

  // 残りをタイトルにする。前後の助詞や区切りは落とす
  var title=t.replace(/\s+/g," ").trim()
    .replace(/^(までに|まで|から|に|の|は|で|、|,)+\s*/,"").replace(/\s*(までに|まで|に|の|、|,)+$/,"").trim();
  r.title=title;
  // タイトルがテンプレート名と一致すれば、そのテンプレートを使う
  r.tpl=db.templates.filter(function(x){ return x.name===title; })[0]||null;

  // 時刻だけなら、まだ来ていなければ今日・過ぎていれば明日とみなす
  if(r.time && !r.date){
    var p=r.time.split(":"), cand=new Date(today.getFullYear(),today.getMonth(),today.getDate(),+p[0],+p[1]);
    r.date=(cand>now)?today:addDays(1);
  }
  if(r.time) r.allDay=false;
  // 日付だけで時刻が無ければ終日の締切として扱う（テンプレートを使う場合はテンプレートの設定を優先）
  else if(r.date && !r.tpl) r.allDay=true;
  return r;
}
function describeQuick(r){
  var parts=[];
  if(r.date) parts.push("<b>"+escHtml(fmtDue(r.date,true))+(r.time?" "+escHtml(r.time):(r.allDay?" 終日":""))+"</b>");
  else if(r.time) parts.push("<b>"+escHtml(r.time)+"</b>");
  if(r.rep!=="none") parts.push({weekly:"毎週",biweekly:"隔週",monthly:"毎月",yearly:"毎年"}[r.rep]);
  if(r.cat) parts.push(catIcon(r.cat)+"#"+escHtml(r.cat));
  if(r.tpl) parts.push("テンプレート「"+escHtml(r.tpl.name)+"」");
  parts.push(r.title?"「"+escHtml(r.title)+"」":'<span class="c-amber">タイトル未入力</span>');
  if(!r.date) parts.push('<span class="c-ink3">日付は読み取れませんでした（今日で開きます）</span>');
  return "→ "+parts.join("　");
}
function quickBar(){
  var wrap=h('<div><div class="quick"><input type="text" id="quickIn" enterkeyhint="go" autocomplete="off" list="quickTpl" '+
    'placeholder="例：明日 17時 レポート提出"><button>登録へ</button></div>'+
    '<div class="quick-prev" id="quickPrev"></div><datalist id="quickTpl"></datalist></div>');
  var input=wrap.querySelector("input"), prev=wrap.querySelector("#quickPrev"), dl=wrap.querySelector("datalist");
  db.templates.forEach(function(t){ var o=document.createElement("option"); o.value=t.name; dl.appendChild(o); });
  input.value=quickText;
  function update(){
    quickText=input.value;
    if(!quickText.trim()){
      prev.innerHTML='<a href="#" class="c-ink3">'+(quickHelpOpen?"書き方を閉じる":"書き方の例")+'</a>';
      prev.querySelector("a").onclick=function(e){ e.preventDefault(); quickHelpOpen=!quickHelpOpen; render(); };
      return;
    }
    prev.innerHTML=describeQuick(parseQuick(quickText));
  }
  input.oninput=update;
  function go(){ if(!input.value.trim()){ input.focus(); return; } openQuickDialog(parseQuick(input.value)); }
  // 日本語変換を確定する Enter は除く（Safari は isComposing が false で keyCode 229 のまま届くことがある）
  input.onkeydown=function(e){ if(e.key==="Enter" && !e.isComposing && e.keyCode!==229){ e.preventDefault(); go(); } };
  wrap.querySelector("button").onclick=go;
  update();
  if(quickHelpOpen && !quickText.trim()){
    wrap.appendChild(h('<div class="quick-help">'+
      '日付：<code>今日</code> <code>明日</code> <code>明後日</code> <code>3日後</code> <code>金曜</code> <code>来週水曜</code> <code>10/15</code> <code>10月15日</code> <code>2027/1/5</code><br>'+
      '時刻：<code>17時</code> <code>17時半</code> <code>17:30</code> <code>午後5時</code> <code>正午</code>（時刻が無ければ終日）<br>'+
      'その他：<code>毎週</code> <code>隔週</code> <code>毎月</code> <code>毎年</code> <code>終日</code> <code>#カテゴリ名</code>、テンプレート名だけを打つとテンプレートを使います<br>'+
      '例：<code>毎週水曜 17:00 バイト #バイト</code>　<code>10/20 レポート提出</code></div>'));
  }
  return wrap;
}
function openQuickDialog(r){
  openDialog(null);
  fromQuick=true;
  if(r.tpl) applyTemplate(r.tpl.id);
  else if(r.title) document.getElementById("fTitle").value=r.title;
  if(r.date){
    document.getElementById("fDate").value=toLocalISO(r.date);
    document.getElementById("fStart").value=toLocalISO(r.date);
  }
  if(r.time) document.getElementById("fTime").value=r.time;
  if(r.time || r.allDay || !r.tpl) document.getElementById("fAllDay").checked=r.allDay;
  if(r.rep!=="none") document.getElementById("fRep").value=r.rep;
  if(r.cat){ document.getElementById("fCat").value=r.cat; refreshDlgColor(); }
  syncDialogRows();
  if(!document.getElementById("fTitle").value) document.getElementById("fTitle").focus();
}

/* 一覧の最上段の「今日の一手」の欄（手帳の「本日の要件」欄）。罫線3行。
   印の付いた締切（締切の早い順）と、今日済んだ一手（打ち消し線と「済」）を入れる。
   今日も明日も印が無いときは、見出しと案内の1行に縮める */
function picksSection(){
  var tk=toLocalISO(new Date());
  var list=picksFor(db.items, tk), done=pickDoneList(), tm=picksFor(db.items, tomorrowKey()).length;
  var n=list.length+done.length;
  var slim=!n && !tm;
  var first=list[0];
  var el=h('<div class="pk-wrap"><h2 class="group-label pk-title-row"><span class="star pk-star" aria-hidden="true"></span>今日の一手<small class="num pk-n">'+n+'/'+PICK_MAX+'</small>'+(slim?'<small class="pk-hint pk-hint-inline">カードの「…」から選ぶ</small>':'')+'</h2></div>');
  if(slim) return el;
  var sec=h('<section class="picks'+(first?" has-rec paper-tape":"")+'" aria-label="今日の一手"></section>');
  el.appendChild(sec);
  if(first){
    // 主役：先頭の一手を大きく出す（おすすめ・締切・残り日数・チェックの中身・完了の大きいボタン）
    var late=parseItemDate(first)<new Date(), r=remainText(first);
    var cat=first.cat||"その他";
    var rec=h('<div class="rec"><div class="rec-label">おすすめ<span class="rec-why num">'+escHtml(fmtDue(parseItemDate(first), first.allDay))+' 締切</span></div>'+
      '<div class="rec-main"><div class="rec-body"><h3 class="rec-title"><button type="button" class="rec-go">'+escHtml(first.title)+'</button></h3>'+
      '<div class="meta rec-meta"><span class="cat">'+catIcon(cat)+escHtml(cat)+'</span>'+(first.place?'<span class="cat place">📍'+escHtml(first.place)+'</span>':'')+'</div></div>'+
      '<div class="rec-left'+(late?" late":"")+'"><small>'+(late?"超過":"締切まで")+'</small><span class="num">'+escHtml(r.n)+'<span class="unit">'+escHtml(r.u)+'</span></span></div></div></div>');
    var cp=checklistProgress(first.memo);
    if(cp){
      var rows=parseChecklist(first.memo).filter(function(x){ return x.check; });
      rec.appendChild(h('<div class="rec-check">チェックリスト <span class="num">'+cp.done+'<span class="unit">／'+cp.total+'</span></span>'+
        '<ul>'+rows.slice(0,CHECK_SHOW).map(function(x){ return '<li'+(x.checked?' class="done"':'')+'><span class="box" aria-hidden="true"></span>'+escHtml(x.text)+'</li>'; }).join('')+'</ul></div>'));
    }
    rec.appendChild(h('<button type="button" class="rec-do" data-sfx="own">完了にする</button>'));
    var sub=h('<div class="rec-sub"><button type="button" class="rec-text"'+(techoStyle()?' data-sfx="own"':'')+'>明日の一手にする</button><button type="button" class="rec-text">一手から外す</button></div>');
    rec.appendChild(sub);
    rec.querySelector(".rec-go").onclick=function(){ goToCard(first.id); };
    rec.querySelector(".rec-do").onclick=function(){ complete(first, null); };
    var subs=sub.querySelectorAll("button");
    subs[0].onclick=function(){ setPick(first.id, tomorrowKey()); };
    subs[1].onclick=function(){ clearPick(first.id); };
    sec.appendChild(rec);
  }
  // 2件目以降（押せない行の並び）
  var ol=h('<ol class="pk-list"></ol>');
  list.slice(first?1:0).forEach(function(i){
    var li=h('<li class="pk-row"><button type="button" class="pk-go"><span class="pk-mark" aria-hidden="true">◎</span>'+
      '<span class="pk-title">'+escHtml(i.title)+'</span><span class="pk-when num">'+escHtml(fmtDue(parseItemDate(i), i.allDay))+'</span></button></li>');
    li.querySelector("button").onclick=function(){ goToCard(i.id); };
    ol.appendChild(li);
  });
  done.forEach(function(x){
    ol.appendChild(h('<li class="pk-row done"><span class="pk-mark" aria-hidden="true">◎</span><span class="pk-title">'+escHtml(x.t)+'</span>'+
      '<span class="pk-when num">'+escHtml(x.w)+'</span><span class="pk-stamp" aria-label="済">済</span></li>'));
  });
  for(var k=n;k<PICK_MAX;k++){
    ol.appendChild(h('<li class="pk-row blank">'+(k===0?'<span class="pk-hint">カードの「…」から一手を選ぶ</span>':'')+'</li>'));
  }
  sec.appendChild(ol);
  if(tm) sec.appendChild(h('<p class="pk-tm">明日：'+tm+'件</p>'));
  return el;
}
/* 一覧の中のそのカードまでスクロールして、一瞬強調する。絞り込みで隠れていれば絞り込みを外す */
function goToCard(id){
  function find(){ return document.querySelector('.card[data-id="'+(window.CSS&&CSS.escape?CSS.escape(id):id)+'"]'); }
  var card=find();
  // 隠している理由（絞り込み・検索・AI）を外してから描き直す。定期予定の非表示は、対象が定期予定のときだけ戻す（それ以外の予定への移動で定期表示を恒久的にオンにしないため）
  if(!card){
    var target=db.items.filter(function(x){ return x.id===id; })[0];
    filter="ALL"; searchKw=""; store.set("ui-ai-filter","all");
    if(target && isRepeating(target)) store.set("list-show-routine","1");
    render(); card=find();
  }
  if(!card) return;
  try{ card.scrollIntoView({block:"center", behavior:motionOn()?"smooth":"auto"}); }catch(e){}
  if(motionOn()){ card.classList.add("fresh"); setTimeout(function(){ card.classList.remove("fresh"); }, 2200); }
}

/* 一覧の最上部に出す「今日のサマリー」。開いた瞬間に今日やることだけが分かるようにする。
   折りたたみ状態は端末ごとに覚える（同期はしない） */
function todayItems(){
  var now=new Date(), today=startOfDay(now), end=new Date(today.getFullYear(),today.getMonth(),today.getDate(),23,59,59);
  var key=toLocalISO(now);
  var act=activeItems();
  var due=act.filter(function(i){ return !isRepeating(i) && toLocalISO(parseItemDate(i))===key; });
  var routines=[];
  act.filter(isRepeating).forEach(function(i){ routines=routines.concat(expandOccurrences(i, today, end)); });
  var starts=act.filter(function(i){ return i.start && !isRepeating(i) && toLocalISO(new Date(i.start))===key && toLocalISO(parseItemDate(i))!==key; });
  // 滞留は超過タブと同じ数え方（完了し忘れた定期予定も含む）
  var stale=act.filter(function(i){ return isStale(i); });
  var over=overdueItems(act, now);
  return {due:due.sort(sortByDue), routines:routines.sort(sortByDue), starts:starts.sort(sortByDue), stale:stale, over:over};
}
function todaySummary(){
  var t=todayItems();
  var open=store.get("ui-summary-open")==="1";
  var total=t.due.length+t.routines.length+t.starts.length;
  var el=h('<section class="sum" aria-label="今日のサマリー"><div class="sum-row"><b class="sum-title">今日</b><div class="sum-cells"></div>'+
    '<button type="button" class="sum-toggle" aria-expanded="'+open+'">'+(open?"▴ 閉じる":"▾ 予定")+'</button></div></section>');
  var cells=el.querySelector(".sum-cells");
  function cell(n,label,title,cls,fn){
    var c=h('<button type="button" class="sum-cell '+(n&&cls?cls:"")+'" title="'+title+'"><small>'+label+'</small><span class="num" data-to="'+n+'">'+n+'</span></button>');
    c.onclick=fn; cells.appendChild(c);
  }
  function go(v){ return function(){ view=v; window.scrollTo(0,0); render(); }; }
  cell(t.due.length,"締切","今日が締切","today",go("week"));
  cell(t.routines.length,"定期","今日の定期予定（定期予定の一覧へ）","rt",go("rep"));
  cell(t.starts.length,"開始","今日から開始","",go("week"));
  cell(t.over.length,"超過","期限を過ぎた予定（超過の一覧へ）","hot",go("over"));
  el.querySelector(".sum-toggle").onclick=function(){ store.set("ui-summary-open", open?"0":"1"); render(); };
  if(!open) return el;
  var ul=h('<ul class="sum-list"></ul>');
  var lines=t.due.concat(t.routines,t.starts).slice(0,5);
  lines.forEach(function(i){
    var d=parseItemDate(i);
    var when=t.starts.indexOf(i)>=0?"開始":(i.allDay?"終日":fmtTime(d));
    ul.appendChild(h('<li>'+(isRepeating(i)?'<i class="rt-mark" aria-hidden="true">↻</i><span class="visually-hidden">定期 </span>':"・")+'<span class="num">'+escHtml(when)+'</span>　'+escHtml(i.title)+'</li>'));
  });
  if(!lines.length) ul.appendChild(h('<li class="c-ink3">今日の予定はありません</li>'));
  var more=total-lines.length;
  if(more>0) ul.appendChild(h('<li class="c-ink3">ほか '+more+'件</li>'));
  el.appendChild(ul);
  return el;
}

/* 一覧のグループを1つに決める（期限切れ・今日・明日・今週・これから）。残り日数は期間つきなら開始日で数える。
   開始日が過ぎて締切が先の期間は、残りの表示で「進行中」と出すので「今日」に入れる（どのグループにも入らないことがないように） */
function listGroupOf(it,now){
  if(parseItemDate(it)<now) return "over";
  var n=daysBetween(now,refDate(it));
  if(n<=0) return "today";
  if(n===1) return "tomorrow";
  if(n<=7) return "week";
  return "later";
}

function renderListBody(){
  var body=document.getElementById("listBody");
  if(!body) return;
  body.innerHTML="";
  // 定期予定は次の回だけを並べる（この端末だけの設定で隠せる。切り替えは絞り込みの列の「↻ 定期」）
  // 絞り込みの条件は listConds にまとめ、一覧と「ほかN件」の案内で同じものを使う
  var conds=listConds({showRoutine:store.get("list-show-routine")!=="0", filter:filter, kw:searchKw, ai:aiFilter()});
  var now=new Date();
  var list=activeItems().filter(function(i){ return conds.every(function(c){ return !c.on||c.pass(i); }); }).sort(sortByDue);
  var notes=hiddenNotes(activeItems(), conds, now);
  if(!list.length){
    body.appendChild(h(emptyListHtml(searchKw, activeItems().length>0, notes.length>0)));
    appendHiddenNotes(body, notes, now);
    return;
  }
  // グループ分けもカードの残り日数と同じ基準（期間つきは開始日）で判定する。3つ目は「終わりがない」かどうか（これからだけ）
  var groups=[
    ["期限切れ", function(i){ return listGroupOf(i,now)==="over"; }, false],
    ["今日", function(i){ return listGroupOf(i,now)==="today"; }, false],
    ["明日", function(i){ return listGroupOf(i,now)==="tomorrow"; }, false],
    ["今週（7日以内）", function(i){ return listGroupOf(i,now)==="week"; }, false],
    ["これから", function(i){ return listGroupOf(i,now)==="later"; }, true]
  ];
  var used={};
  groups.forEach(function(g){
    var arr=list.filter(function(i){ return !used[i.id]&&g[1](i); });
    arr.forEach(function(i){ used[i.id]=1; });
    if(!arr.length) return;
    // 見出しの日付は、期限切れは締切（グループの判定と同じ）、今日は今日より前を今日に丸める（開始日が過ぎた期間は今日だけを出す）、ほかは残り日数の基準日
    var title=groupTitle(g[0], arr, g[2], g[0]==="期限切れ"?parseItemDate:g[0]==="今日"?function(i){ var d=refDate(i), t=startOfDay(now); return d<t?t:d; }:refDate);
    // 期限切れの中では、長く放置されているものを先頭に出す
    if(g[0]==="期限切れ"){
      arr.sort(function(a,b){ return overdueDays(b)-overdueDays(a); });
      var stale=arr.filter(isStale).length;
      var lbl=h('<div class="group-label is-late">'+escHtml(title)+(stale?'（うち '+stale+'件が7日以上）':'')+'<button type="button" class="group-link">超過の一覧 ›</button></div>');
      lbl.querySelector("button").onclick=function(){ view="over"; window.scrollTo(0,0); render(); };
      body.appendChild(lbl);
    } else {
      body.appendChild(h('<div class="group-label">'+escHtml(title)+'</div>'));
    }
    var previousDate="";
    arr.forEach(function(i){
      var day=toLocalISO(parseItemDate(i));
      body.appendChild(cardOf(i,{sameDate:day===previousDate}));
      previousDate=day;
    });
  });
  appendHiddenNotes(body, notes, now);
  var all=h('<div class="list-foot"><button class="act primary">表示中の予定をまとめてカレンダーへ書き出す</button><button type="button" class="act">定期予定の一覧 ›</button></div>');
  all.children[0].onclick=function(){ downloadIcsPreferWorker(list,"deadlines"); };
  all.children[1].onclick=function(){ view="rep"; window.scrollTo(0,0); render(); };
  body.appendChild(all);
}

/* 隠している理由の案内（ほかN件）を一覧の末尾に出す。「表示する」で、その理由を外す */
function appendHiddenNotes(body,notes,now){
  // 「表示する」は3種類あるので、ボタンの読み上げ名で何を出すかを区別する
  var showLabel={routine:"定期予定を表示する", cat:"すべてのカテゴリを表示する", search:"検索を解除して表示する", ai:"AIの絞り込みを解除して表示する"};
  notes.forEach(function(n){
    var el=h('<div class="hidden-note"><span>'+escHtml(hiddenNoteText(n,now))+'</span><button type="button" class="group-link" aria-label="'+showLabel[n.key]+'">表示する</button></div>');
    el.querySelector("button").onclick=function(){
      if(n.key==="routine") store.set("list-show-routine","1");
      else if(n.key==="cat") filter="ALL";
      else if(n.key==="ai") store.set("ui-ai-filter","all");
      else searchKw="";
      render();
    };
    body.appendChild(el);
  });
}

/* 期限を過ぎたものだけを集める。経過が長いものほど上に出す */
/* タブの無い画面（超過・定期予定）の見出し。一覧へ戻るボタンを付ける */
function subHead(title){
  var el=h('<div class="sub-head"><button type="button" class="nav back">‹ 一覧</button><h2>'+escHtml(title)+'</h2></div>');
  el.querySelector("button").onclick=function(){ view="list"; window.scrollTo(0,0); render(); };
  return el;
}
function renderOverdue(){
  var ai=aiFilter();
  main.appendChild(subHead("超過"));
  main.appendChild(filterRow());
  // 完了にし忘れた定期予定の回もここに出す（完了にすると次回へ進む）
  var list=activeItems()
    .filter(function(i){ return (filter==="ALL"||i.cat===filter)&&(ai==="all"||(ai==="only"?isAiAdded(i):!isAiAdded(i)))&&parseItemDate(i)<new Date(); })
    .sort(function(a,b){ return overdueDays(b)-overdueDays(a); });

  if(!list.length){
    main.appendChild(h('<div class="empty mt-18"><b>超過しているものはありません</b>すべて期限内です。</div>'));
    return;
  }
  var stale=list.filter(isStale).length;
  main.appendChild(h('<div class="notice mt-14">'+
    '合計 '+list.length+'件が締切を過ぎています'+(stale?'（うち '+stale+'件は7日以上）':'')+'。'+
    '対応済みのものは完了か削除にしておくと、毎朝の連絡が見やすくなります。</div>'));

  var groups=[
    ["7日以上 放置", function(i){ return overdueDays(i)>=7; }],
    ["3〜6日 経過",  function(i){ var n=overdueDays(i); return n>=3&&n<7; }],
    ["2日以内",      function(i){ return overdueDays(i)<3; }]
  ];
  var used={};
  groups.forEach(function(g){
    var arr=list.filter(function(i){ return !used[i.id]&&g[1](i); });
    arr.forEach(function(i){ used[i.id]=1; });
    if(!arr.length) return;
    main.appendChild(h('<div class="group-label">'+g[0]+'（'+arr.length+'件）</div>'));
    arr.forEach(function(i){ main.appendChild(cardOf(i)); });
  });

  // まとめて片付けるための導線
  var bulk=h('<div class="mt-20"><button class="act danger act-lg">7日以上のものをまとめて完了にする</button></div>');
  bulk.querySelector("button").onclick=function(){
    var target=list.filter(isStale);
    if(!target.length){ toast("7日以上のものはありません"); return; }
    if(!confirm(target.length+"件をまとめて完了にします。よろしいですか？")) return;
    // 定期予定は done にすると次回以降も消えるため、通常の完了処理(次回へ進める)を通す
    target.forEach(function(i){ applyCompletion(i, "bulk"); });
    save(); render(); toast(target.length+"件を完了にしました");
    scheduleAutoSync();
  };
  main.appendChild(bulk);
}

