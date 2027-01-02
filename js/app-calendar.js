// 締切トラッカーの画面（app.js から分けたもの）：今週・日表示・定期予定・完了・カレンダー。即時関数で包まず、名前は全ファイルで共有する。
// 読み込み順は scripts/build.mjs の APP_SCRIPTS（index.html と同じ）。ファイルの先頭で実行する文は、読み込み順で前のファイルの名前しか使えない。
"use strict";

/* 今週ビューの表示切替（一覧＝従来の7日縦リスト＋長押しドラッグ／時間軸＝週の時間軸グリッド）。既定は一覧 */
var weekGridOffset=0;
function weekMode(){ return store.get("week-mode")==="grid"?"grid":"list"; }
function isNarrowWeek(){
  try{ return !!(window.matchMedia && window.matchMedia("(max-width:720px)").matches); }catch(e){ return false; }
}
/* 1日分の時間帯予定を重なりクラスタごとに列割り当てする（今週時間軸・日表示で共有） */
function layoutDayEvents(timed){
  var evs=timed.map(function(i){
    var r=timeRangeOf(i);
    var visEnd=new Date(Math.max(r.end.getTime(), r.start.getTime()+20*60000));
    return {it:i, s:r.start, e:r.end, ve:visEnd};
  }).sort(function(a,b){ return a.s-b.s || b.ve-a.ve; });
  var cluster=[], clusterEnd=null;
  function flush(){
    var cols=[];
    cluster.forEach(function(ev){
      var c=0; while(cols[c] && cols[c]>ev.s) c++;
      cols[c]=ev.ve; ev.col=c;
    });
    cluster.forEach(function(ev){ ev.ncol=cols.length; });
    cluster=[]; clusterEnd=null;
  }
  evs.forEach(function(ev){
    if(clusterEnd && ev.s>=clusterEnd) flush();
    cluster.push(ev);
    clusterEnd=(!clusterEnd||ev.ve>clusterEnd)?ev.ve:clusterEnd;
  });
  flush();
  return evs;
}
try{
  if(window.matchMedia){
    window.matchMedia("(max-width:720px)").addEventListener("change", function(){
      if(view==="week" && weekMode()==="grid") render();
    });
  }
}catch(e){}

/* 今日から7日分を表示する。一覧（縦リスト）と時間軸（週グリッド）を切り替えられる */
function renderWeek(){
  var ai=aiFilter();
  var mode=weekMode();
  document.body.classList.toggle("week-is-grid", mode==="grid");
  main.appendChild(filterRow());
  var today=startOfDay(new Date());
  var last=new Date(today.getFullYear(),today.getMonth(),today.getDate()+6,23,59,59);

  // 繰り返しは表示範囲ぶんだけ展開する（開始が今週内で締切が翌週にまたがる期間つき予定も includeSpan で拾う）
  var items=[];
  db.items.filter(function(i){ return (filter==="ALL"||i.cat===filter)&&(ai==="all"||(ai==="only"?isAiAdded(i):!isAiAdded(i)))&&!i.done; })
    .forEach(function(i){ items=items.concat(expandOccurrences(i, today, last, true)); });

  var days=[], total=0;
  for(var k=0;k<7;k++){
    var d=new Date(today.getFullYear(),today.getMonth(),today.getDate()+k);
    var key=toLocalISO(d);
    // その日が締切の予定と、期間の途中にある予定を集める
    var hit=items.filter(function(i){
      var dueKey=toLocalISO(parseItemDate(i));
      if(dueKey===key) return true;
      if(!i.start) return false;
      return key>=toLocalISO(new Date(i.start)) && key<dueKey;
    }).sort(sortByDue);
    total+=hit.length;
    days.push({k:k, d:d, key:key, hit:hit, hol:holidayName(key)});
  }

  // 一覧／時間軸の切替バー（ボタンに aria-pressed を使う）
  var narrow=isNarrowWeek();
  var bar=h('<div class="wk-bar"><div class="wk-seg" role="group" aria-label="今週の表示切替">'+
    '<button type="button" class="chip wk-mode-btn" data-mode="list" aria-pressed="'+(mode==="list"?"true":"false")+'">一覧</button>'+
    '<button type="button" class="chip wk-mode-btn" data-mode="grid" aria-pressed="'+(mode==="grid"?"true":"false")+'">時間軸</button>'+
    '</div></div>');
  bar.querySelectorAll(".wk-mode-btn").forEach(function(btn){
    btn.onclick=function(){
      var next=btn.getAttribute("data-mode");
      if(next===mode) return;
      store.set("week-mode", next);
      render();
      var el=main.querySelector('.wk-mode-btn[data-mode="'+next+'"]');
      if(el) el.focus({preventScroll:true});
    };
  });
  if(mode==="grid" && narrow){
    weekGridOffset=Math.max(0, Math.min(4, weekGridOffset));
    var s0=days[weekGridOffset].d, s1=days[weekGridOffset+2].d;
    var nav=h('<div class="wk-slice"><button type="button" class="nav wk-prev" aria-label="前の日へ"'+(weekGridOffset<=0?' disabled':'')+'>‹</button>'+
      '<span class="wk-range num">'+(s0.getMonth()+1)+'/'+s0.getDate()+'〜'+(s1.getMonth()+1)+'/'+s1.getDate()+'</span>'+
      '<button type="button" class="nav wk-next" aria-label="次の日へ"'+(weekGridOffset>=4?' disabled':'')+'>›</button></div>');
    nav.querySelector(".wk-prev").onclick=function(){
      if(weekGridOffset>0){
        weekGridOffset--; render();
        var el=main.querySelector(weekGridOffset>0?".wk-prev":".wk-next");
        if(el) el.focus({preventScroll:true});
      }
    };
    nav.querySelector(".wk-next").onclick=function(){
      if(weekGridOffset<4){
        weekGridOffset++; render();
        var el=main.querySelector(weekGridOffset<4?".wk-next":".wk-prev");
        if(el) el.focus({preventScroll:true});
      }
    };
    bar.appendChild(nav);
  }
  main.appendChild(bar);

  if(mode==="grid"){
    renderWeekGrid(days, total, narrow);
    return;
  }

  var wrap=h('<div class="week"></div>');
  days.forEach(function(day){
    var k=day.k, d=day.d, key=day.key, hit=day.hit, hol=day.hol;
    var dowCls=(d.getDay()===0||hol?" sun":d.getDay()===6?" sat":"");
    var label=(k===0?"今日":k===1?"明日":"");
    // 予定のない日は細い行に詰める（予定のある日を一画面に収めやすくする）
    // 見出しは「日付／曜日／今日・明日」の3つの欄に分け（styles.css の .wday-head）、どの行も同じ位置から始める。
    // 予定のない日の祝日名は、見出しの欄を増やさないよう「予定なし」の側に出す
    var row=h('<div class="wday'+(k===0?" is-today":"")+(hit.length?"":" wday-empty")+'" data-key="'+key+'">'+
      '<button type="button" class="wday-head tap'+dowCls+'" title="この日を時間軸で見る"><span class="num wcol-date">'+(d.getMonth()+1)+'/'+d.getDate()+'</span>'+
      '<span class="wcol-dow"><span class="wdow">（'+DOW[d.getDay()]+'）</span><span class="wgo">›</span></span>'+
      '<span class="wcol-tag">'+(label?'<span class="wtag">'+label+'</span>':'')+'</span>'+
      (hol&&hit.length?'<span class="wdow w-full">'+escHtml(hol)+'</span>':'')+'</button>'+
      '<div class="wday-body"></div></div>');
    row.querySelector(".wday-head").onclick=(function(key){ return function(){ openDayView(key); }; })(key);
    var body=row.querySelector(".wday-body");
    if(!hit.length){
      body.appendChild(h('<div class="wnone">予定なし'+(hol?'<span class="wnone-hol">'+escHtml(hol)+'</span>':'')+'</div>'));
    } else {
      hit.forEach(function(i){
        var isDue=(toLocalISO(parseItemDate(i))===key);
        var mark=isRepeating(i)?'<i class="rt-mark" aria-hidden="true">↻</i><span class="visually-hidden">定期</span>':(isDue?"・":"↳");
        var when=i.allDay?"終日":isTimeBlock(i)?fmtTime(new Date(i.start))+"〜"+fmtTime(parseItemDate(i)):(isDue?fmtTime(parseItemDate(i)):"期間中");
        // 繰り返しの回は表示用の複製なので、data-id を付けず、つかんで動かせないようにする（移すのは元の予定だけ）
        var item=h('<div class="witem'+(isRepeating(i)?" routine":"")+'"'+(isRepeating(i)?"":' data-id="'+escHtml(i.id)+'"')+'>'+
          '<span class="wmark">'+mark+'</span>'+
          swatch(itemColor(i))+catIcon(i.cat)+'<span class="wtitle">'+escHtml(i.title)+'</span>'+
          (i.place?'<span class="wplace" title="場所">📍'+escHtml(i.place)+'</span>':"")+
          '<span class="wcat">'+escHtml(i.cat||"")+'</span>'+
          '<span class="wtime num">'+escHtml(when)+'</span></div>');
        item.onclick=(function(key){ return function(){ view="cal"; selDay=key; calRef=new Date(key+"T00:00:00"); render(); }; })(key);
        pressable(item);
        body.appendChild(item);
      });
    }
    wrap.appendChild(row);
  });
  wireWeekDrag(wrap);
  main.appendChild(wrap);
  if(!total) main.appendChild(h('<div class="empty mt-14">この7日間に予定はありません。</div>'));
  main.appendChild(h('<p class="note mt-10">日付をタップすると、その日を時間軸で表示します。</p>'));
}

/* 今週の時間軸グリッド（PC 7日／スマホ 3日スライダー＋上部固定の終日・期間帯） */
function renderWeekGrid(days, total, narrow){
  var vis=narrow?days.slice(weekGridOffset, weekGridOffset+3):days;
  var todayKey=toLocalISO(new Date());
  var colsCls=narrow?" is-3day":"";
  var shell=h('<div class="wgrid-shell"></div>');
  var scroll=h('<div class="wgrid-scroll"></div>');
  var head=h('<div class="wgrid-head'+colsCls+'"></div>');
  var dayRow=h('<div class="wgrid-row'+colsCls+'"><div class="wgrid-corner" aria-hidden="true">時間</div></div>');
  var alldayRow=h('<div class="wgrid-row wgrid-allday-row'+colsCls+'"><div class="wgrid-corner">終日</div></div>');
  var anyBand=false, earliestHour=null, hasTodayVis=false;
  var colMeta=[];

  vis.forEach(function(day){
    var timed=[], bands=[];
    day.hit.forEach(function(i){ (timeRangeOf(i)?timed:bands).push(i); });
    if(bands.length) anyBand=true;
    var isToday=(day.key===todayKey);
    if(isToday) hasTodayVis=true;
    var btn=h('<button type="button" class="wgrid-day-btn'+(isToday?" is-today":"")+'" title="この日を時間軸で見る">'+
      '<span class="wgrid-dow">'+DOW[day.d.getDay()]+(day.k===0?" · 今日":day.k===1?" · 明日":"")+'</span>'+
      '<span class="wgrid-date num">'+(day.d.getMonth()+1)+'/'+day.d.getDate()+'</span></button>');
    btn.onclick=(function(key){ return function(){ openDayView(key); }; })(day.key);
    dayRow.appendChild(btn);

    var bcell=h('<div class="wgrid-allday-cell"></div>');
    bands.forEach(function(i){
      var b=h('<button type="button" class="dv-band wgrid-band'+(isRepeating(i)?" routine":"")+'">'+
        (isRepeating(i)?'<i class="rt-mark" aria-hidden="true">↻</i><span class="visually-hidden">定期 </span>':"")+
        escHtml(i.title)+'</button>');
      b.onclick=(function(it){ return function(){ openFromDayView(it); }; })(i);
      bcell.appendChild(b);
    });
    alldayRow.appendChild(bcell);

    var evs=layoutDayEvents(timed);
    if(evs.length){
      var h0=evs[0].s.getHours();
      if(earliestHour===null || h0<earliestHour) earliestHour=h0;
    }
    colMeta.push({day:day, evs:evs, isToday:isToday});
  });

  head.appendChild(dayRow);
  if(anyBand) head.appendChild(alldayRow);
  scroll.appendChild(head);

  var hh=48;
  var body=h('<div class="wgrid-body'+colsCls+'"></div>');
  var hours=h('<div class="wgrid-hours" aria-hidden="true"></div>');
  for(var hr=0;hr<24;hr++){
    hours.appendChild(h('<div class="wgrid-hour" data-st="top:calc('+hr+' * var(--hh))">'+pad(hr)+':00</div>'));
  }
  body.appendChild(hours);

  var byCat=calColorMode()==="cat";
  colMeta.forEach(function(cm){
    var col=h('<div class="wgrid-col'+(cm.isToday?" is-today":"")+'" data-key="'+cm.day.key+'"></div>');
    cm.evs.forEach(function(ev){
      var top=(ev.s.getHours()*60+ev.s.getMinutes())/60*hh;
      var mins=Math.max(24,(ev.e-ev.s)/60000);
      var i=ev.it, cls=isRepeating(i)?"routine":statusOf(i), state=statusOf(i), stamp=STATE_STAMP[state];
      var when=(i.start?fmtTime(ev.s)+"–":"")+fmtTime(ev.e)+(i.start?"":" 締切");
      var el=h('<button type="button" class="dv-ev wgrid-ev '+cls+(byCat?" bycat":"")+'" aria-label="'+escHtml((cm.day.d.getMonth()+1)+'/'+cm.day.d.getDate()+' '+(stamp?stamp[1]:"締切")+'：'+i.title+'、'+when)+'" data-st="top:'+top+'px;height:'+(mins/60*hh-2)+'px;'+(byCat?'--cc:'+itemColor(i)+';':'')+
        'left:calc('+(ev.col*100/ev.ncol)+'% + 2px);width:calc('+(100/ev.ncol)+'% - 4px)">'+
        '<b>'+(isRepeating(i)?'<i class="rt-mark" aria-hidden="true">↻</i><span class="visually-hidden">定期 </span>':"")+escHtml(i.title)+'</b>'+
        '<span class="num">'+escHtml(when)+'</span></button>');
      el.onclick=(function(it){ return function(){ openFromDayView(it); }; })(i);
      col.appendChild(el);
    });
    if(cm.isToday){
      var n=new Date();
      col.appendChild(h('<div class="dv-now" data-st="top:'+((n.getHours()*60+n.getMinutes())/60*hh)+'px"></div>'));
    }
    body.appendChild(col);
  });

  scroll.appendChild(body);
  shell.appendChild(scroll);
  main.appendChild(shell);
  if(!total) main.appendChild(h('<div class="empty mt-14">この7日間に予定はありません。</div>'));
  main.appendChild(h('<p class="note mt-10">日付をタップすると1日の詳細へ、予定をタップすると編集を開きます。</p>'));
  var firstH=hasTodayVis?Math.max(0,new Date().getHours()-1):(earliestHour!==null?Math.max(0,earliestHour-1):7);
  setTimeout(function(){ scroll.scrollTop=firstH*hh; },0);
}

/* ボタンにできない要素（つかんで動かす予定など）を、キーボードと読み上げでも押せるようにする。Enter と Space は、押したのと同じ */
function pressable(el){
  el.setAttribute("role","button");
  el.setAttribute("tabindex","0");
  el.addEventListener("keydown", function(e){
    if(e.target!==el || e.altKey || e.ctrlKey || e.metaKey || (e.key!=="Enter" && e.key!==" ")) return;
    e.preventDefault(); // Space で画面が動かないように
    if(!e.repeat) el.click();
  });
}

/* 今週ビューの長押しドラッグ：予定を 400ms 押さえると「つかんだ」状態になり、別の日の行へ離すと、その日へ移す（moveToDay）。
   押したままでも 8px より動けば取り消す（ふつうのスクロール）。短いタップは今までどおり（カレンダーの日へ移る）。素の Pointer Events。
   キーボードは、予定にフォーカスして Alt+↑／Alt+↓ で前日・翌日へ移す */
var WEEK_HOLD_MS=400, WEEK_SLOP=8;
var weekDrag=null; // いまの押し（つかむ前も含む）。同時に1つだけ
function wireWeekDrag(wrap){
  // スクロールを止める受け手は最初から付けておく（iOS Safari は、指が触れた時点で止められる受け手があるかを決めるため、つかんだ後に足しても効かない）。
  // weekTouch は、つかんでいる間だけ止めるので、ふつうのスクロールは妨げない。
  // Tab で止まる設定と Enter・Space は、予定を描くとき（pressable）に付けてある。ここでは Alt+↑↓ だけを受ける
  wrap.addEventListener("touchmove", weekTouch, {passive:false});
  Array.prototype.forEach.call(wrap.querySelectorAll(".witem[data-id]"), function(el){
    el.addEventListener("pointerdown", function(e){ weekPress(e, el); });
    el.addEventListener("keydown", function(e){ weekKey(e, el); });
    // 長押しで出る右クリックのメニューと文字選択は、つかむ操作と取り合うので出さない
    el.addEventListener("contextmenu", function(e){ e.preventDefault(); });
  });
}
function weekPress(e, el){
  if(weekDrag || (e.button!==undefined && e.button!==0)) return;
  var from=el.closest(".wday"); // つかんだ行。同じ行へ離したときは動かさない（期間の途中の行から離しても、締切が変わらないように）
  var st={id:el.getAttribute("data-id"), el:el, from:from?from.getAttribute("data-key"):null, x:e.clientX, y:e.clientY, active:false, over:null, timer:0};
  st.timer=setTimeout(function(){ weekGrab(st); }, WEEK_HOLD_MS);
  weekDrag=st;
  document.addEventListener("pointermove", weekMove);
  document.addEventListener("pointerup", weekUp);
  document.addEventListener("pointercancel", weekEnd);
  document.addEventListener("keydown", weekEsc);
}
function weekGrab(st){
  if(weekDrag!==st) return;
  st.active=true;
  st.el.classList.add("dragging");
  document.body.classList.add("is-dragging");
}
function weekTouch(e){ if(weekDrag && weekDrag.active) e.preventDefault(); }
function weekMove(e){
  var st=weekDrag;
  if(!st) return;
  if(!st.active){
    if(Math.abs(e.clientX-st.x)>WEEK_SLOP || Math.abs(e.clientY-st.y)>WEEK_SLOP) weekEnd(); // 動かしすぎたら、ふつうのスクロール・タップとして扱う
    return;
  }
  var t=document.elementFromPoint(e.clientX, e.clientY);
  var day=(t&&t.closest)?t.closest(".wday[data-key]"):null;
  if(st.over!==day){
    if(st.over) st.over.classList.remove("drop-target");
    if(day) day.classList.add("drop-target");
    st.over=day;
  }
}
function weekUp(){
  var st=weekDrag;
  if(!st) return;
  if(!st.active){ weekEnd(); return; }
  var dateKey=st.over?st.over.getAttribute("data-key"):null;
  var id=st.id;
  weekEnd();
  eatNextClick(); // つかんだ直後の click（カレンダーの日へ移る動き）は、1回だけ止める
  if(dateKey && dateKey!==st.from) moveToDay(id, dateKey);
}
function weekEnd(){
  var st=weekDrag;
  if(!st) return;
  weekDrag=null;
  clearTimeout(st.timer);
  st.el.classList.remove("dragging");
  document.body.classList.remove("is-dragging");
  Array.prototype.forEach.call(document.querySelectorAll(".wday.drop-target"), function(x){ x.classList.remove("drop-target"); });
  document.removeEventListener("pointermove", weekMove);
  document.removeEventListener("pointerup", weekUp);
  document.removeEventListener("pointercancel", weekEnd);
  document.removeEventListener("keydown", weekEsc);
}
function weekEsc(e){ if(e.key==="Escape") weekEnd(); }
function eatNextClick(){
  var eat=function(e){ e.stopPropagation(); e.preventDefault(); };
  document.addEventListener("click", eat, true);
  setTimeout(function(){ document.removeEventListener("click", eat, true); }, 300); // 続く click が来ないときも、次の操作の邪魔をしない
}
function weekKey(e, el){
  if(!e.altKey || (e.key!=="ArrowUp" && e.key!=="ArrowDown")) return;
  var it=db.items.find(function(x){ return x.id===el.getAttribute("data-id"); });
  if(!it) return;
  e.preventDefault();
  // 基準は締切の日（期間の途中の行から押しても、締切の前日・翌日へ移る）
  moveToDay(it.id, shiftDateKey(toLocalISO(parseItemDate(it)), (e.key==="ArrowUp")?-1:1));
}

function fmtTime(d){ return pad(d.getHours())+":"+pad(d.getMinutes()); }

/* 予定が占める時間帯（日表示と重複警告で共有する）：
   同じ日の開始があれば開始〜締切（開始＝締切の古い予定も含む。isTimeBlock の「開始が締切より前」とは条件を分ける）、
   開始なしは「締切の30分前〜締切」（ただし 0:00〜0:29 締切は前日に飛び出さないよう当日 0:00 に丸める。.ics 書き出しはこの丸めを行わない）。
   終日と、日をまたぐ期間つき予定は時間帯を持たないものとして null を返す */
var EVENT_MINUTES=30;
function timeRangeOf(it){
  if(it.allDay) return null;
  var end=parseItemDate(it);
  if(it.start){ var st=new Date(it.start); if(toLocalISO(st)!==toLocalISO(end)) return null; return {start:st, end:end}; }
  var s=new Date(end.getTime()-EVENT_MINUTES*60000);
  // 0:00〜0:29 締切は30分前が前日（23:30〜23:59）になり日表示の末尾へ飛び出すため、当日 0:00 に丸める
  if(toLocalISO(s)!==toLocalISO(end)) s=startOfDay(end);
  return {start:s, end:end};
}
/* 2つの時間帯が重なるか。0:00 締切や開始＝締切のような幅0分の点も対称に扱う */
function rangesOverlap(a,b){
  var aZero=a.start.getTime()===a.end.getTime(), bZero=b.start.getTime()===b.end.getTime();
  if(aZero && bZero) return a.start.getTime()===b.start.getTime();
  if(aZero) return b.start<=a.start && a.start<b.end;
  if(bZero) return a.start<=b.start && b.start<a.end;
  return a.start<b.end && b.start<a.end;
}

/* 月カレンダーの複数日帯を日付ごとに割り当てる。表示用の装飾データだけを返す。 */
function calendarSpanLayout(items, keys, enabled){
  var cells=Object.create(null);
  keys.forEach(function(key){ cells[key]={segments:[], overflow:0}; });
  if(!enabled) return cells;
  var spans=items.filter(function(i){ return !i.done && !i.calHide && i.start && toLocalISO(new Date(i.start))<toLocalISO(parseItemDate(i)); })
    .map(function(i, index){ return {it:i, start:toLocalISO(new Date(i.start)), end:toLocalISO(parseItemDate(i)), index:index, lane:-1}; })
    .sort(function(a,b){ return a.start.localeCompare(b.start)||a.end.localeCompare(b.end); });
  // 段は週ごとに割り当て直す。週内は同じ予定の段を保ち、週をまたぐと空きを再利用する。
  var weekLanes=Object.create(null);
  keys.forEach(function(key){
    var week=Math.floor(keys.indexOf(key)/7);
    if(!weekLanes[week]){
      var weekStart=keys[week*7], weekEnd=keys[Math.min(week*7+6,keys.length-1)], laneEnd=[null,null,null];
      weekLanes[week]=Object.create(null);
      spans.filter(function(s){ return s.start<=weekEnd && s.end>=weekStart; })
        .sort(function(a,b){ return b.end.localeCompare(a.end)||a.start.localeCompare(b.start); }).forEach(function(s){
        for(var lane=0;lane<3;lane++) if(!laneEnd[lane]||laneEnd[lane]<s.start){ weekLanes[week][s.index]=lane; laneEnd[lane]=s.end; break; }
      });
    }
    var active=spans.filter(function(s){ return s.start<=key && key<=s.end; });
    var used=[false,false,false], lanes=weekLanes[week];
    active.forEach(function(s){ var lane=lanes[s.index]; if(lane!==undefined) used[lane]=true; });
    active.forEach(function(s){
      var lane=lanes[s.index];
      // 週の競合で割り当てられなかった予定も、実際に空きがある日は表示する。
      if(lane===undefined){ for(var free=0;free<3;free++) if(!used[free]){ lane=free; used[free]=true; break; } }
      if(lane===undefined){ cells[key].overflow++; return; }
      var pos=s.start===key?"start":s.end===key?"end":"middle";
      cells[key].segments.push({item:s.it, pos:pos, lane:lane});
    });
  });
  return cells;
}

/* 指定日の予定（繰り返しはその日の回だけ展開する）。完了済みは除く */
function itemsOnDay(key, opt){
  opt=opt||{};
  var d0=new Date(key+"T00:00:00"), d1=new Date(key+"T23:59:59");
  var out=[];
  db.items.forEach(function(i){
    if(i.done || (opt.excludeId && i.id===opt.excludeId)) return;
    if(opt.cat && opt.cat!=="ALL" && i.cat!==opt.cat) return;
    if(opt.ai==="only"&&!isAiAdded(i) || opt.ai==="hide"&&isAiAdded(i)) return;
    // 期間つきは開始日から締切日までどこかにかかっていれば拾う（includeSpan で期間の長さぶん終了側を広げる）
    expandOccurrences(i, d0, d1, true).forEach(function(c){
      var dueKey=toLocalISO(parseItemDate(c));
      if(dueKey===key || (c.start && key>=toLocalISO(new Date(c.start)) && key<dueKey)) out.push(c);
    });
  });
  return out;
}

/* 登録・編集中の予定と時間帯が重なる、同じ日の予定を探す（案B） */
function findOverlaps(range, key, excludeId){
  return itemsOnDay(key,{excludeId:excludeId}).filter(function(i){
    var r=timeRangeOf(i);
    return r && rangesOverlap(range, r);
  }).sort(sortByDue);
}

/* 日表示（タイムライン）。今週タブの日付やカレンダーの選択日から開く（案A） */
var dayKey=null;
function openDayView(key){ dayKey=key; view="day"; window.scrollTo(0,0); render(); }
function renderDay(){
  var key=dayKey||toLocalISO(new Date());
  var d=new Date(key+"T00:00:00");
  var hol=holidayName(key);
  var head=h('<div class="dv-head"><h2><span class="num">'+(d.getMonth()+1)+'/'+d.getDate()+'</span>（'+DOW[d.getDay()]+'）'+
    (hol?' <span class="note c-red">'+escHtml(hol)+'</span>':'')+'</h2><div class="row"></div></div>');
  function shift(n){ var x=new Date(d.getFullYear(),d.getMonth(),d.getDate()+n); openDayView(toLocalISO(x)); }
  var prev=h('<button class="nav" title="前の日" aria-label="前の日">‹</button>'), next=h('<button class="nav" title="次の日" aria-label="次の日">›</button>');
  var back=h('<button class="nav nav-wide">今週へ</button>');
  prev.onclick=function(){ shift(-1); }; next.onclick=function(){ shift(1); };
  back.onclick=function(){ view="week"; render(); };
  head.querySelector(".row").append(prev,back,next);
  main.appendChild(filterRow());
  main.appendChild(head);

  var all=itemsOnDay(key,{cat:filter,ai:aiFilter()});
  var timed=[], bands=[];
  all.forEach(function(i){ (timeRangeOf(i)?timed:bands).push(i); });

  // 時間軸に乗らないもの（終日・数日にまたがる期間）は上部に帯で出す
  if(bands.length){
    var box=h('<div class="dv-allday"></div>');
    bands.sort(sortByDue).forEach(function(i){
      var due=parseItemDate(i), isDue=toLocalISO(due)===key;
      var note=i.start&&!isDue?("〜"+fmtDue(due,i.allDay)):(i.allDay?"終日":"");
      if(i.place) note=(note?note+" ":"")+"📍"+i.place;
      var b=h('<button type="button" class="dv-band'+(isRepeating(i)?" routine":"")+'">'+(isRepeating(i)?'<i class="rt-mark" aria-hidden="true">↻</i><span class="visually-hidden">定期 </span>':"")+escHtml(i.title)+'<small>'+escHtml(note)+'</small></button>');
      b.onclick=function(){ openFromDayView(i); };
      box.appendChild(b);
    });
    main.appendChild(box);
  }

  var scroll=h('<div class="dv-scroll"></div>'), grid=h('<div class="dv-grid"></div>');
  for(var hr=0;hr<24;hr++) grid.appendChild(h('<div class="dv-hour" data-st="top:calc('+hr+' * var(--hh))">'+hr+':00</div>'));

  // 重なる予定は横に並べる。重なりの塊ごとに列を割り当てる（0:00 締切などの幅0分も描画の最小20分ぶんの重なりとして並べる）
  var evs=layoutDayEvents(timed);
  var hh=44;
  evs.forEach(function(ev){
    var top=(ev.s.getHours()*60+ev.s.getMinutes())/60*hh;
    var mins=Math.max(20,(ev.e-ev.s)/60000);
    var i=ev.it, cls=isRepeating(i)?"routine":statusOf(i), state=statusOf(i), stamp=STATE_STAMP[state];
    var byCat=calColorMode()==="cat";
    var when=(i.start?fmtTime(ev.s)+"–":"")+fmtTime(ev.e)+(i.start?"":" 締切")+(i.place?" 📍"+i.place:"");
    var el=h('<button type="button" class="dv-ev '+cls+(byCat?" bycat":"")+'" aria-label="'+escHtml((stamp?stamp[1]:"締切")+'：'+i.title+'、'+when)+'" data-st="top:'+top+'px;height:'+(mins/60*hh-2)+'px;'+(byCat?'--cc:'+itemColor(i)+';':'')+
      'left:calc('+(ev.col*100/ev.ncol)+'% + 2px);width:calc('+(100/ev.ncol)+'% - 4px)">'+
      '<b><i aria-hidden="true">'+(!isRepeating(i)&&stamp?stamp[0]:"")+'</i> '+(isRepeating(i)?'<i class="rt-mark" aria-hidden="true">↻</i><span class="visually-hidden">定期 </span>':"")+escHtml(i.title)+'</b><span class="num">'+
      escHtml(when)+'</span></button>');
    el.onclick=function(){ openFromDayView(i); };
    grid.appendChild(el);
  });
  var isToday=(key===toLocalISO(new Date()));
  if(isToday){
    var n=new Date();
    grid.appendChild(h('<div class="dv-now" data-st="top:'+((n.getHours()*60+n.getMinutes())/60*hh)+'px"></div>'));
  }
  scroll.appendChild(grid);
  main.appendChild(scroll);
  if(!all.length) main.appendChild(h('<div class="empty mt-12">この日の予定はありません。</div>'));
  // 今日なら今の時刻の少し前、それ以外は最初の予定か8時あたりから見せる
  var firstH=isToday?Math.max(0,new Date().getHours()-1):(evs.length?Math.max(0,evs[0].s.getHours()-1):8);
  setTimeout(function(){ scroll.scrollTop=firstH*hh; },0);
}
/* 日表示から予定を開く。繰り返しの回は表示用の複製なので、定期予定タブへ移る */
function openFromDayView(i){
  if(isRepeating(i)){ view="rep"; window.scrollTo(0,0); render(); toast("定期予定はこの一覧から編集・完了できます"); return; }
  var orig=db.items.filter(function(x){ return x.id===i.id; })[0];
  if(orig) openDialog(orig);
}

function renderRepeat(){
  var ai=aiFilter();
  main.appendChild(subHead("定期予定"));
  main.appendChild(filterRow());
  var list=activeItems().filter(function(i){ return (filter==="ALL"||i.cat===filter)&&(ai==="all"||(ai==="only"?isAiAdded(i):!isAiAdded(i)))&&isRepeating(i); }).sort(sortByDue);
  if(!list.length){
    main.appendChild(h('<div class="empty mt-18"><b>定期予定はありません</b>予定を登録するとき「繰り返し」を選ぶと、ここにまとまります。</div>'));
    return;
  }
  var labels={weekly:"毎週",biweekly:"隔週",monthly:"毎月",yearly:"毎年"};
  ["weekly","biweekly","monthly","yearly"].forEach(function(rep){
    var arr=list.filter(function(i){ return i.rep===rep; });
    if(!arr.length) return;
    main.appendChild(h('<div class="group-label">'+labels[rep]+'</div>'));
    arr.forEach(function(i){
      var card=cardOf(i);
      // 取りやめた回があれば一覧を出し、戻せるようにする（2列のときも離れないよう、カードと一緒に包む）
      if(!(i.skip&&i.skip.length)){ main.appendChild(card); return; }
      var pair=h('<div class="card-pair"></div>');
      pair.appendChild(card);
      main.appendChild(pair);
      var box=h('<div class="skipbox">'+
        '<div class="note note-label">取りやめた回</div>'+
        '<div class="row"></div></div>');
      i.skip.slice().sort().forEach(function(k){
        var b=h('<button class="act">'+escHtml(k)+' を戻す</button>');
        b.onclick=(function(id,key){ return function(){ unskipOccurrence(id,key); }; })(i.id,k);
        box.querySelector(".row").appendChild(b);
      });
      pair.appendChild(box);
    });
  });
  var all=h('<div class="mt-20"><button class="act primary act-lg">定期予定をまとめてカレンダーへ書き出す</button></div>');
  all.querySelector("button").onclick=function(){ downloadICS(list,"routines"); };
  main.appendChild(all);
}

/* 完了の画面。検索とカテゴリの絞り込みは、一覧と同じもの（検索語・選んだカテゴリも共通）を使う。
   件数が増えても開くのが遅くならないよう、DONE_STEP 件ずつ出す。
   doneShown はいま出している件数で、1分ごとの描き直しでは保ち、検索語かカテゴリ（doneCond）が変わったら最初の件数に戻す */
var DONE_STEP=50, doneShown=DONE_STEP, doneCond="";
function renderDone(){
  main.appendChild(achievementGrid());
  main.appendChild(h('<div class="group-label">完了した予定</div>'));
  if(!db.items.some(function(i){ return i.done; })){ main.appendChild(h('<div class="empty"><b>まだありません</b>完了にした予定がここに残ります。</div>')); return; }
  main.appendChild(filterRow(function(tools){ tools.appendChild(searchChip()); }));
  if(searchOpen||searchKw.trim()) main.appendChild(searchBar(renderDoneBody));
  main.appendChild(h('<div id="doneBody"></div>'));
  renderDoneBody();
}
function renderDoneBody(){
  var body=document.getElementById("doneBody");
  if(!body) return;
  body.innerHTML="";
  var all=db.items.filter(function(i){ return i.done; });
  var list=all.filter(function(i){ return (filter==="ALL"||i.cat===filter) && matchesKw(i,searchKw); }).sort(sortByDue).reverse();
  var cond=filter+"\n"+searchKw.trim();
  if(cond!==doneCond){ doneCond=cond; doneShown=DONE_STEP; }
  if(!list.length){ body.appendChild(h('<div class="empty"><b>見つかりません</b>検索の言葉か、カテゴリの絞り込みを変えてください。</div>')); return; }
  if(list.length<all.length) body.appendChild(h('<p class="note" role="status">完了した '+all.length+'件のうち、'+list.length+'件が当てはまります。</p>'));
  function append(from){
    list.slice(from, doneShown).forEach(function(i){ body.appendChild(cardOf(i)); });
    if(list.length<=doneShown) return;
    var more=h('<div class="mt-20"><button type="button" class="act act-lg">もっと見る（残り '+(list.length-doneShown)+'件）</button></div>');
    more.querySelector("button").onclick=function(){
      var next=doneShown;
      doneShown+=DONE_STEP;
      more.remove();
      append(next);
      body.querySelectorAll(".done-summary")[next].focus(); // 消えたボタンの代わりに、足した最初の1件へ
    };
    body.appendChild(more);
  }
  append(0);
}

/* 週の負荷の閾値。週次レビューの負荷予報（worker/src/review.js の LOAD_WARN / CAT_WARN）と同じ値にそろえる。変えるときは両方を直す */
var LOAD_WARN=6, CAT_WARN=3;
/* 負荷の集計：日ごとの「締切」の一覧。完了済みと、自動完了の予定（締切を過ぎると自動で完了になる予定）は数えない */
function buildLoadByDay(items){
  var loadByDay={};
  items.forEach(function(i){
    if(i.done || i.autoComplete) return;
    var dk=toLocalISO(new Date(i.due));
    (loadByDay[dk]=loadByDay[dk]||[]).push(i);
  });
  return loadByDay;
}
/* カレンダー右端の「週」の列：その週の未完了の件数。多い週は ⚠︎ を付け、内訳を title に出す */
function weekCell(n, cats){
  var names=Object.keys(cats).sort(function(a,b){ return cats[b]-cats[a]; });
  var warn=n>=LOAD_WARN || names.some(function(c){ return cats[c]>=CAT_WARN; });
  var detail=names.map(function(c){ return c+" "+cats[c]+(cats[c]>=CAT_WARN?" ⚠︎":""); }).join("・");
  var label=n?"この週の締切 "+n+"件"+(warn?"（多め）":"")+(detail?"："+detail:""):"この週の締切はありません";
  return h('<div class="wk'+(warn?" warn":"")+'" title="'+escHtml(label)+'" aria-label="'+escHtml(label)+'">'+
    (n?(warn?'<i aria-hidden="true">⚠︎</i>':'')+'<span class="num">'+n+'</span>':'')+'</div>');
}

/* 広い画面の月表示のドラッグ（HTML5 のドラッグ）：右の選んだ日の予定（未完了・単発）を、左の月の日のマスへ落とすと、その日へ移す */
var MOVE_MIME="application/x-dt-item";
function wireCalDrag(card, it){
  card.setAttribute("draggable","true");
  card.addEventListener("dragstart", function(e){
    e.dataTransfer.effectAllowed="move";
    e.dataTransfer.setData(MOVE_MIME, it.id);
  });
}
function hasItemDrag(e){
  var t=e.dataTransfer&&e.dataTransfer.types;
  return !!t && Array.prototype.indexOf.call(t, MOVE_MIME)>=0;
}
function wireCalDay(day, key){
  day.setAttribute("data-key", key);
  day.addEventListener("dragover", function(e){
    if(!hasItemDrag(e)) return;
    e.preventDefault(); // 落としてよい場所にする
    e.dataTransfer.dropEffect="move";
    day.classList.add("drop-target");
  });
  day.addEventListener("dragleave", function(){ day.classList.remove("drop-target"); });
  day.addEventListener("drop", function(e){
    day.classList.remove("drop-target");
    var id=e.dataTransfer.getData(MOVE_MIME);
    if(!id) return;
    e.preventDefault();
    moveToDay(id, key);
  });
}

var calSettingsOpen=false;
function renderCal(){
  var ai=aiFilter();
  main.appendChild(filterRow());
  // 広い画面（960px以上）では、月の表と選んだ日の予定を左右に並べる（styles.css）
  var layout=h('<div class="cal-layout"><div class="cal-main paper"></div><div class="cal-side"></div></div>');
  var cm=layout.querySelector(".cal-main"), side=layout.querySelector(".cal-side");
  main.appendChild(layout);
  var y=calRef.getFullYear(), m=calRef.getMonth();
  var head=h('<div class="cal-head"><h2><span class="cal-y">'+y+'年 </span><span class="num">'+(m+1)+'<span class="unit">月</span></span><span class="star paper-deco" aria-hidden="true"></span></h2><div class="row"></div></div>');
  var prev=h('<button class="nav" title="前の月" aria-label="前の月">‹</button>'), today=h('<button class="nav nav-wide">今月</button>'), next=h('<button class="nav" title="次の月" aria-label="次の月">›</button>');
  prev.onclick=function(){ calRef=new Date(y,m-1,1); selDay=null; render(); };
  next.onclick=function(){ calRef=new Date(y,m+1,1); selDay=null; render(); };
  today.onclick=function(){ calRef=new Date(); selDay=null; render(); };
  head.querySelector(".row").append(prev,today,next);
  cm.appendChild(head);

  var showRoutine=store.get("cal-show-routine")!=="0"; // 定期予定の帯を出すか（この端末だけの表示設定）
  var showSpan=store.get("cal-show-span")!=="0"; // 複数日の帯（この端末だけの表示設定）
  var mode=calColorMode(); // 帯の色分け：カテゴリ / 締切の近さ（この端末だけの表示設定）
  var grid=h('<div class="grid"></div>');
  DOW.forEach(function(d,i){ grid.appendChild(h('<div class="dow'+(i===0?" sun":i===6?" sat":"")+'">'+d+'</div>')); });
  grid.appendChild(h('<div class="dow wk-h" title="その週（日〜土）の未完了の件数">週</div>'));
  var first=new Date(y,m,1), start=new Date(y,m,1-first.getDay());
  var gridEnd=new Date(start.getFullYear(),start.getMonth(),start.getDate()+41,23,59,59);
  // 繰り返しは表示範囲ぶんだけ展開する（月またぎの期間つき繰り返しも含める）
  var items=[];
  db.items.filter(function(i){ return (filter==="ALL"||i.cat===filter)&&(ai==="all"||(ai==="only"?isAiAdded(i):!isAiAdded(i))); })
    .forEach(function(i){ items=items.concat(expandOccurrences(i, start, gridEnd, true)); });
  var todayKey=toLocalISO(new Date());
  var spanKeys=[];
  for(var si=0;si<42;si++) spanKeys.push(toLocalISO(new Date(start.getFullYear(),start.getMonth(),start.getDate()+si)));
  var darkTheme=document.documentElement.getAttribute("data-theme")==="dark";
  var renderSpans=showSpan&&!darkTheme;
  var spanLayout=calendarSpanLayout(items, spanKeys, renderSpans);
  // 広い画面（960px 以上）だけ、右の選んだ日の予定を左の日のマスへドラッグできる（スマホのマスは小さく、点を指でつかめないため）
  var wideCal=!!(window.matchMedia && window.matchMedia("(min-width: 960px)").matches);

  // その日が「締切日」か「期間の途中」かを判定する
  function hitsOn(key){
    return items.filter(function(i){
      var dueKey=toLocalISO(new Date(i.due));
      if(dueKey===key) return true;
      if(!i.start) return false;
      return key>=toLocalISO(new Date(i.start)) && key<dueKey;
    });
  }

  // 負荷：その日が締切の未完了の件数（定期予定の回も含む。自動完了の予定は数えない。帯の表示設定には左右されない）。
  // 週の合計と1カテゴリの件数は、週次レビューの負荷予報（worker/src/review.js の LOAD_WARN / CAT_WARN）と同じ閾値で ⚠︎ を付ける
  var loadByDay=buildLoadByDay(items);
  var wkN=0, wkCats=Object.create(null);

  for(var k=0;k<42;k++){
    var d=new Date(start.getFullYear(),start.getMonth(),start.getDate()+k);
    var key=toLocalISO(d);
    var dayLoad=(loadByDay[key]||[]).length;
    wkN+=dayLoad;
    (loadByDay[key]||[]).forEach(function(i){ var c=i.cat||"その他"; wkCats[c]=(wkCats[c]||0)+1; });
    var hol=holidayName(key);
    var dayTitle=[hol, dayLoad?"締切 "+dayLoad+"件":""].filter(Boolean).join("・");
    var dayLabel=(d.getMonth()+1)+"月"+d.getDate()+"日"+(dayTitle?" "+dayTitle:"");
    var day=h('<button class="day'+(d.getMonth()!==m?" out":"")+(key===todayKey?" is-today":"")+(selDay===key?" sel":"")+(hol?" holiday":"")+
      (dayLoad?" load"+Math.min(dayLoad,3):"")+'" aria-label="'+escHtml(dayLabel)+'" '+
      (dayTitle?'title="'+escHtml(dayTitle)+'"':'')+'><span class="d">'+d.getDate()+'</span>'+
      (dayLoad?'<span class="cnt" aria-hidden="true">'+(dayLoad>=3?"3+":dayLoad)+'</span>':'')+ // スマホ幅では、印が細くても件数が読めるように数字を添える
      (hol?'<span class="holname">'+escHtml(hol)+'</span>':'')+'</button>');
    if(wideCal) wireCalDay(day, key);
    // 帯：定期予定は、全体で隠しているときと、その予定だけ隠す設定のときは出さない
    var hit=hitsOn(key).filter(function(i){ return !isRepeating(i) || (showRoutine && !i.calHide); });
    // 点の入れ物は、点が無い日も作る（マスの高さをそろえるため）
    var dots=h('<span class="dots" aria-hidden="true"></span>');
    day.appendChild(dots);
    if(renderSpans){
    var spanBox=h('<span class="cal-spans" aria-hidden="true"></span>');
    (spanLayout[key].segments||[]).forEach(function(seg){
      var color=mode==="cat"?itemColor(seg.item):"#438f87";
      var style=color?' data-st="--span-color:'+color+'"':'';
      spanBox.appendChild(h('<span class="cal-span lane-'+seg.lane+' '+seg.pos+'"'+style+'></span>'));
    });
    if(spanLayout[key].overflow) spanBox.appendChild(h('<span class="cal-span-more">+'+spanLayout[key].overflow+'</span>'));
    day.appendChild(spanBox);
    }
    hit.slice(0,3).forEach(function(i){
      if(renderSpans&&!isRepeating(i)&&i.start&&toLocalISO(new Date(i.start))<key&&key<toLocalISO(parseItemDate(i))) return;
      var isDue=(toLocalISO(new Date(i.due))===key);
      // 定期予定は緑、それ以外は緊急度の色。期間の途中は薄い帯にする
      var cls=i.done?"done":(isRepeating(i)?"routine":statusOf(i));
      var style=(mode==="cat"&&!i.done)?' data-st="background:'+itemColor(i)+'"':'';
      dots.appendChild(h('<span class="dot '+cls+(isDue?"":" span")+'"'+style+' title="'+escHtml(i.title+"（"+(i.cat||"その他")+"）")+'"></span>'));
    });
    (function(key){ day.onclick=function(){ selDay=(selDay===key?null:key); render(); }; })(key);
    grid.appendChild(day);
    if(k%7===6){ grid.appendChild(weekCell(wkN, wkCats)); wkN=0; wkCats=Object.create(null); }
  }
  cm.appendChild(grid);
  // 表の下：1行の凡例（詳しい説明は「？」で開く）と、表示の切り替え
  var foot=h('<div class="cal-foot"><div class="cal-legend"><span class="lg-sw load1"></span>1件 <span class="lg-sw load2"></span>2件 <span class="lg-sw load3"></span>3件以上 <span class="lg-warn">⚠︎</span>混む週'+
    '<details class="cal-help"><summary aria-label="凡例の説明">？</summary>'+
    '<p>マスの濃さはその日の未完了の締切の数（1・2・3件以上。自動完了の予定は数えません）。右端は週の件数で、'+LOAD_WARN+'件以上か1カテゴリ'+CAT_WARN+'件以上の週に ⚠︎</p></details></div></div>');
  // 定期予定の帯をまとめて出し入れする（この端末だけの表示設定）
  var rtToggle=h('<label class="cal-opt"><input type="checkbox"'+(showRoutine?" checked":"")+'>定期予定の帯を表示</label>');
  rtToggle.querySelector("input").onchange=function(){ store.set("cal-show-routine", this.checked?"1":"0"); render(); };
  var spanToggle=h('<label class="cal-opt"><input type="checkbox"'+(showSpan?" checked":"")+'>複数日の予定の帯を表示</label>');
  spanToggle.querySelector("input").onchange=function(){ store.set("cal-show-span", this.checked?"1":"0"); render(); };
  // 帯の色分け：カテゴリの色 / 締切の近さ（状態）の色（この端末だけの表示設定）
  var modeRow=h('<div class="cal-opt cal-mode">帯の色：</div>');
  [["cat","カテゴリ"],["status","締切の近さ"]].forEach(function(p){
    var b=h('<button type="button" class="chip">'+p[1]+'</button>');
    b.setAttribute("aria-pressed", mode===p[0]?"true":"false");
    b.onclick=function(){ store.set("cal-color-mode", p[0]); render(); };
    modeRow.appendChild(b);
  });

  // 表示設定は折りたたみの中にまとめ、開閉状態を維持する
  var settings=h('<details class="cal-settings"><summary>表示設定 <span class="cal-settings-caret" aria-hidden="true">▾</span></summary><div class="cal-settings-body"></div></details>');
  settings.open=calSettingsOpen;
  settings.ontoggle=function(){ calSettingsOpen=settings.open; };
  var settingsBody=settings.querySelector(".cal-settings-body");
  settingsBody.appendChild(rtToggle); settingsBody.appendChild(spanToggle); settingsBody.appendChild(modeRow);
  foot.appendChild(settings);
  cm.appendChild(foot);

  if(selDay){
    var sel=hitsOn(selDay).sort(sortByDue);
    var dd=new Date(selDay+"T00:00:00");
    var selHead=h('<div class="sel-title sel-title-row dayplan-h">'+(dd.getMonth()+1)+"月"+dd.getDate()+"日（"+DOW[dd.getDay()]+"）の予定"+
      '<button class="act">時間軸で見る</button></div>');
    selHead.querySelector("button").onclick=function(){ openDayView(selDay); };
    side.appendChild(selHead);
    if(!sel.length) side.appendChild(h('<div class="empty">この日の予定はありません。</div>'));
    else sel.forEach(function(i){
      var card=cardOf(i);
      if(wideCal && !i.done && !isRepeating(i)) wireCalDrag(card, i);
      side.appendChild(card);
    });
  } else {
    side.appendChild(h('<div class="sel-title">日付をタップすると、その日の予定が出ます</div>'));
  }
}

