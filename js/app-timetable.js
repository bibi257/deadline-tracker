// 締切トラッカーの画面：時間割（曜日×時限の表・授業の登録・授業から課題の締切の登録・時間割の設定）。即時関数で包まず、名前は全ファイルで共有する。
// 計算（形の整え・次の授業の日時など）は timetable-calc.js（DTTimetable、app-store.js で TT として受け取る）。
// 授業は db.timetable.classes、締切との結びつきは締切の classId。授業を消したら、つないだ締切の classId も外す。
// 読み込み順は scripts/build.mjs の APP_SCRIPTS（index.html と同じ）。ファイルの先頭で実行する文は、読み込み順で前のファイルの名前しか使えない。
"use strict";

var ttDlg=document.getElementById("ttDlg"), ttForm=document.getElementById("ttForm");
ttDlg.className="tt-dlg paper paper-tape"; // 用紙の飾りは上のテープだけ（パンチ穴・ストライプ・丸シールは登録画面だけ）
var ttSave=null; // 開いているシートの「保存」の処理（Enter で送信されたときにも呼ぶ）。保存の無いシートでは null
ttDlg.addEventListener("close",function(){
  ttSave=null;
  setTimeout(runDeferredRefresh,0); // 開いている間に保留した、保存先の取り込みを行う（登録画面と同じ）
});
ttForm.addEventListener("submit",function(e){
  e.preventDefault(); // method="dialog" の既定（そのまま閉じる）にしない。Enter で入力が捨てられないように
  if(ttSave) ttSave();
});

/* ========== 授業の色・つながり ========== */
/* 授業の色。選んでいなければ、題名から決まる色（カテゴリの自動の色と同じ並び） */
function classColorRaw(cls){ return normHex(cls.color) || CAT_PALETTE[AUTO_SEQ[TT.colorIndex(cls.title, AUTO_SEQ.length)]]; }
function classColor(cls){ return displayColor(classColorRaw(cls)); }
/* 締切がつながっている授業（無い・消えた授業なら null） */
function itemClass(it){ var f=it && typeof it.classId==="string" ? TT.classAnyTerm(db.timetable, it.classId) : null; return f?f.cls:null; }
/* 授業の、まだ終えていない締切（近い順） */
function classOpenItems(cls){ return db.items.filter(function(i){ return !i.done && i.classId===cls.id; }).sort(sortByDue); }
/* カードの属性の行に出す、授業の名前の印 */
function classTagHtml(it){
  var c=itemClass(it);
  return c?'<span class="cat cls" title="時間割の授業"><span aria-hidden="true">📖</span>'+escHtml(c.title)+'</span>':"";
}

/* 登録画面の「授業（時間割）」の選択肢を作る。授業が1つも無ければ欄ごと隠す */
function fillClassSelect(cur){
  var sel=document.getElementById("fClass"), row=document.getElementById("classRow");
  sel.innerHTML="";
  var none=document.createElement("option"); none.value=""; none.textContent="（つながない）"; sel.appendChild(none);
  ttSortedClasses().forEach(function(c){
    var o=document.createElement("option"); o.value=c.id; o.textContent=c.title+"（"+TT.slotsLabel(c)+"）"; sel.appendChild(o);
  });
  // ほかの学期の授業につないである締切は、その授業を選択肢に1つ足してから選ぶ（足さないと、編集して保存したときにつながりが外れる）
  var other=cur && !TT.classById(db.timetable, cur) ? TT.classAnyTerm(db.timetable, cur) : null;
  if(other){
    var oo=document.createElement("option"); oo.value=cur; oo.textContent=other.cls.title+"（"+other.term.name+"）"; sel.appendChild(oo);
  }
  sel.value=(cur && (other || TT.classById(db.timetable, cur)))?cur:"";
  row.hidden=!db.timetable.classes.length && !other;
}
/* 登録画面で選んでいる授業の id（消えた授業なら ""） */
function selectedClassId(){
  var v=document.getElementById("fClass").value;
  return v && TT.classAnyTerm(db.timetable, v) ? v : "";
}
/* 曜日・時限の早い順（最初のコマで比べる） */
function ttSortedClasses(){
  var first=function(c){ return c.slots.reduce(function(m,s){ return Math.min(m, s.d*100+s.p); }, 1e9); };
  return db.timetable.classes.slice().sort(function(a,b){ return first(a)-first(b); });
}

/* ========== 時間割の画面 ========== */
function renderTimetable(){
  var tt=db.timetable, now=new Date(), today=TT.dayIndex(now), nowHM=pad(now.getHours())+":"+pad(now.getMinutes());
  var head=h('<div class="tt-head"><div class="tt-head-l"><h2 class="tt-title">時間割</h2>'+
    '<button type="button" class="tt-term-btn" aria-label="学期：'+escHtml(TT.termName(tt))+'（切り替え・追加）"><span class="tt-term-cur">'+escHtml(TT.termName(tt))+'</span><span class="msel-caret" aria-hidden="true"></span></button></div>'+
    '<button type="button" class="btn tt-set-btn">時間割の設定</button></div>');
  head.querySelector(".tt-set-btn").onclick=openTimetableSettings;
  head.querySelector(".tt-term-btn").onclick=openTermSheet;
  main.appendChild(head);

  var grid=h('<div class="tt-grid" role="group" aria-label="時間割" data-st="--tt-days:'+tt.days+'"></div>');
  var hr=h('<div class="tt-row"><div class="tt-corner" aria-hidden="true"></div></div>');
  for(var d=0; d<tt.days; d++){
    hr.appendChild(h('<div class="tt-dow'+(d===today?" is-today":"")+(d===5?" sat":"")+'">'+TT.DAY_NAMES[d]+
      (d===today?'<span class="tt-today">今日</span>':'')+'</div>'));
  }
  grid.appendChild(hr);
  tt.periods.forEach(function(per, p){
    var row=h('<div class="tt-row"><div class="tt-per"><b class="num">'+(p+1)+'</b><span class="num">'+per.s+'</span><span class="num">'+per.e+'</span></div></div>');
    for(var d=0; d<tt.days; d++) row.appendChild(ttCell(d, p, d===today && per.s<=nowHM && nowHM<per.e, now));
    grid.appendChild(row);
  });
  main.appendChild(grid);

  // 設定で減らした曜日・時限にあるコマ（消さずに残している）
  var hidden=tt.classes.filter(function(c){ return c.slots.some(function(s){ return s.d>=tt.days || s.p>=tt.periods.length; }); });
  if(hidden.length) main.appendChild(h('<p class="note mt-10">表に出していない曜日・時限にコマがある授業が '+hidden.length+' 件あります（時間割の設定で曜日や時限を増やすと出ます）。</p>'));

  // 授業につながっている締切（近い順）。時間割から登録した課題を、ここでまとめて見られる
  var items=db.items.filter(function(i){ return !i.done && itemClass(i); }).sort(sortByDue);
  if(!tt.classes.length){
    main.appendChild(h('<div class="empty mt-14">空いているコマを押すと、授業を登録できます。</div>'));
    return;
  }
  main.appendChild(h('<h2 class="tt-sub">授業の課題<span class="num tt-sub-n">'+items.length+'件</span></h2>'));
  if(!items.length){
    main.appendChild(h('<div class="empty">授業を押すと、その授業の課題の締切を登録できます。</div>'));
    return;
  }
  var list=h('<div class="tt-list"></div>');
  items.forEach(function(i){ list.appendChild(cardOf(i)); });
  main.appendChild(list);
}
/* 表の1マス。授業があれば付箋、無ければ「＋」（押すと授業の登録） */
function ttCell(d, p, isNow, now){
  var cls=TT.classAt(db.timetable, d, p), where=TT.DAY_NAMES[d]+"曜"+(p+1)+"限";
  if(!cls){
    var e=h('<button type="button" class="tt-cell tt-empty'+(isNow?" is-now":"")+'" aria-label="'+where+'に授業を登録"><span aria-hidden="true">＋</span></button>');
    e.onclick=function(){ openClassForm(null, {d:d, p:p}); };
    return e;
  }
  var open=classOpenItems(cls), near=open[0];
  var dueTag="";
  if(near){
    var over=parseItemDate(near)<now, r=remainText(near);
    dueTag='<span class="tt-due'+(over?" over":"")+'"><i aria-hidden="true">'+(over?"!":"✎")+'</i><span class="num">'+escHtml(over?"超過":r.n+r.u)+'</span>'+
      (open.length>1?'<span class="num">他'+(open.length-1)+'</span>':'')+'</span>';
  }
  var label=where+" "+cls.title+(cls.room?"（"+cls.room+"）":"")+(open.length?"、課題 "+open.length+"件":"");
  var b=h('<button type="button" class="tt-cell tt-class'+(isNow?" is-now":"")+'" aria-label="'+escHtml(label)+'">'+
    '<span class="tt-name">'+escHtml(cls.title)+'</span>'+
    (cls.room?'<span class="tt-room">'+escHtml(cls.room)+'</span>':'')+dueTag+'</button>');
  b.style.setProperty("--card-col", classColor(cls));
  b.onclick=function(){ openClassDetail(cls.id); };
  return b;
}

/* ========== シート（授業の登録・授業の表示・時間割の設定） ========== */
function ttOpenSheet(title, body, acts, onSave){
  ttForm.innerHTML="";
  ttForm.appendChild(h('<div class="dlg-head"><h2>'+escHtml(title)+'</h2></div>'));
  ttForm.appendChild(body);
  var row=h('<div class="dlg-acts"></div>');
  acts.forEach(function(a){
    // 保存のボタンは送信のボタンにする（Enter でも保存できるように。押すと ttForm の submit から ttSave を呼ぶ）
    var isSave=onSave && a.fn===onSave;
    var b=h('<button type="'+(isSave?"submit":"button")+'" class="btn'+(a.cls?" "+a.cls:"")+'">'+escHtml(a.label)+'</button>');
    if(!isSave) b.onclick=a.fn;
    row.appendChild(b);
  });
  ttForm.appendChild(row);
  ttSave=onSave||null;
  if(!ttDlg.open) ttDlg.showModal();
}
function ttClose(){ ttSave=null; if(ttDlg.open) ttDlg.close(); }

/* 授業の登録・編集。cls が null なら新しく登録（slot は押したコマ）。
   同じ名前の授業がすでにあれば、新しく作らず、その授業にコマを足す（月2と木2の英語を1つの授業として扱う） */
function openClassForm(cls, slot){
  var tt=db.timetable, editing=!!cls, color=editing?(normHex(cls.color)||null):null;
  var where=slot?TT.DAY_NAMES[slot.d]+"曜 "+(slot.p+1)+"限":"";
  var names=tt.classes.filter(function(c){ return !editing || c.id!==cls.id; }).map(function(c){ return '<option value="'+escHtml(c.title)+'"></option>'; }).join("");
  var body=h('<div class="tt-form">'+
    (editing?'':'<p class="note note-tight">'+escHtml(where)+' に授業を登録します'+(tt.classes.length?'。登録済みの授業と同じ名前にすると、その授業にこのコマを足します':'')+'</p>')+
    '<label class="field"><span>授業名</span><input type="text" id="ttTitle" required maxlength="'+TT.TEXT_MAX+'" placeholder="例：線形代数" list="ttNames" autocomplete="off"></label>'+
    '<datalist id="ttNames">'+names+'</datalist>'+
    '<label class="field"><span>教室（任意）</span><input type="text" id="ttRoom" maxlength="'+TT.TEXT_MAX+'" placeholder="例：1号館 301"></label>'+
    '<label class="field"><span>担当教員（任意）</span><input type="text" id="ttTeacher" maxlength="'+TT.TEXT_MAX+'"></label>'+
    (editing?'<fieldset class="tt-slots"><legend>コマ（外すと、そのコマから消えます）</legend>'+
      cls.slots.map(function(s,k){ return '<label class="chk"><input type="checkbox" data-k="'+k+'" checked>'+TT.DAY_NAMES[s.d]+'曜 '+(s.p+1)+'限</label>'; }).join("")+'</fieldset>':'')+
    '<div class="field"><span>色</span><div class="tt-color"></div></div>'+
  '</div>');
  var titleEl=body.querySelector("#ttTitle");
  if(editing){
    titleEl.value=cls.title;
    body.querySelector("#ttRoom").value=cls.room||"";
    body.querySelector("#ttTeacher").value=cls.teacher||"";
  }
  var cp=colorPicker({value:color, autoColor:function(){ return classColorRaw({title:titleEl.value.trim()||"授業"}); }, autoText:"名前から決まる色", autoLabel:"名前から決まる色に戻す",
    onChange:function(v){ color=v; }});
  body.querySelector(".tt-color").appendChild(cp);
  titleEl.addEventListener("input",function(){ cp.refresh(); });

  function submitClass(){
    var title=titleEl.value.trim().slice(0,TT.TEXT_MAX);
    if(!title){ toast("授業名を入力してください"); titleEl.focus(); return; }
    var room=body.querySelector("#ttRoom").value.trim().slice(0,TT.TEXT_MAX), teacher=body.querySelector("#ttTeacher").value.trim().slice(0,TT.TEXT_MAX);
    var same=TT.classByTitle(tt, title, editing?cls.id:null);
    if(editing){
      if(same){ toast("「"+title+"」という授業がすでにあります。別の名前にしてください"); return; }
      var keep=cls.slots.filter(function(s,k){ var c=body.querySelector('input[data-k="'+k+'"]'); return !c || c.checked; });
      if(!keep.length){ toast("コマを1つ以上残してください（授業を消すときは「削除」）"); return; }
      cls.title=title; cls.slots=keep;
      setOpt(cls, "room", room); setOpt(cls, "teacher", teacher); setOpt(cls, "color", color);
      toast("「"+title+"」を更新しました");
    } else if(same){
      same.slots.push({d:slot.d, p:slot.p});
      if(room) same.room=room;
      if(teacher) same.teacher=teacher;
      if(color) same.color=color;
      toast("「"+same.title+"」に "+where+" を足しました");
    } else {
      if(tt.classes.length>=TT.CLASSES_MAX){ toast("授業は "+TT.CLASSES_MAX+" 件までです"); return; }
      var c={id:TT.newId(), title:title, slots:[{d:slot.d, p:slot.p}]};
      setOpt(c, "room", room); setOpt(c, "teacher", teacher); setOpt(c, "color", color);
      tt.classes.push(c);
      toast("「"+title+"」を登録しました");
    }
    db.timetable=TT.clean(tt); // 形をそろえる（保存の検査に通る形）
    ttClose(); ttCommit();
  }
  var acts=[{label:"やめる", fn:ttClose}];
  if(editing) acts.push({label:"削除", cls:"danger", fn:function(){ ttClose(); deleteClass(cls.id); }});
  acts.push({label:"保存する", cls:"fill", fn:submitClass});
  ttOpenSheet(editing?"授業を編集":"授業を登録", body, acts, submitClass);
  setTimeout(function(){ titleEl.focus(); }, 0);
}
function setOpt(obj, k, v){ if(v) obj[k]=v; else delete obj[k]; }
/* 時間割を変えたあとの保存・描画・同期（人の操作として保存する） */
function ttCommit(){ save(); render(); scheduleAutoSync(); }

/* 授業を消す。つないだ締切は残し、つながり（classId）だけを外す */
function deleteClass(id){
  var cls=TT.classById(db.timetable, id); if(!cls) return;
  var n=db.items.filter(function(i){ return i.classId===id; }).length;
  if(!confirm("授業「"+cls.title+"」を時間割から削除します。"+(n?"つないでいる締切 "+n+" 件は残り、授業とのつながりだけ外れます。":"")+"よろしいですか？")) return;
  db.timetable.classes=db.timetable.classes.filter(function(c){ return c.id!==id; });
  db.items.forEach(function(i){ if(i.classId===id){ delete i.classId; i.seq=(i.seq||0)+1; } });
  toast("「"+cls.title+"」を削除しました");
  ttCommit();
}

/* 授業の表示：コマ・教室・担当と、まだ終えていない課題。ここから課題の締切を登録する */
function openClassDetail(id){
  var cls=TT.classById(db.timetable, id); if(!cls) return;
  var open=classOpenItems(cls), now=new Date();
  var body=h('<div class="tt-detail">'+
    '<p class="tt-meta"><span class="cat">'+swatch(classColor(cls))+escHtml(TT.slotsLabel(cls))+'</span>'+
      (cls.room?'<span class="cat"><i aria-hidden="true">📍</i>'+escHtml(cls.room)+'</span>':'')+
      (cls.teacher?'<span class="cat">'+escHtml(cls.teacher)+'</span>':'')+'</p>'+
    '<h3 class="tt-detail-h">課題<span class="num">'+open.length+'件</span></h3>'+
    '<ul class="tt-items"></ul>'+
  '</div>');
  var ul=body.querySelector(".tt-items");
  if(!open.length) ul.appendChild(h('<li class="tt-none">まだ課題の締切はありません</li>'));
  open.forEach(function(it){
    var d=parseItemDate(it), r=remainText(it), over=d<now;
    var li=h('<li><button type="button" class="tt-item'+(over?" over":"")+'"><span class="tt-item-t">'+escHtml(it.title)+'</span>'+
      '<span class="num tt-item-w">'+escHtml(fmtDue(d, it.allDay))+'</span><span class="num tt-item-r">'+escHtml(over?"超過":r.n+r.u)+'</span></button></li>');
    li.querySelector("button").onclick=function(){ ttClose(); openDialog(it); };
    ul.appendChild(li);
  });
  ttOpenSheet(cls.title, body, [
    {label:"閉じる", fn:ttClose},
    {label:"授業を編集", fn:function(){ openClassForm(cls); }},
    {label:"課題の締切を登録", cls:"fill", fn:function(){ ttClose(); openDialogForClass(cls); }}
  ]);
}

/* 授業から課題の締切を登録する：登録画面を開き、授業をつなぎ、カテゴリを「課題」（あれば）、日時を次の授業の開始にしておく */
function openDialogForClass(cls){
  openDialog(null);
  fillClassSelect(cls.id);
  if(db.categories.indexOf("課題")>=0){ document.getElementById("fCat").value="課題"; refreshDlgColor(); }
  var next=TT.nextClassStart(cls, db.timetable.periods, new Date());
  if(next){
    document.getElementById("fDate").value=toLocalISO(next);
    document.getElementById("fTime").value=pad(next.getHours())+":"+pad(next.getMinutes());
  }
  var note=document.getElementById("moveOccNote");
  note.textContent="「"+cls.title+"」の課題として登録します"+(next?"（締切は次の授業の開始にしてあります）":"");
  note.hidden=false;
  var titleEl=document.getElementById("fTitle");
  titleEl.value=classTitlePrefix(cls); // タイトルは「授業名_」から書き始める
  syncDialogRows();
  setTimeout(function(){ titleEl.focus(); var n=titleEl.value.length; titleEl.setSelectionRange(n, n); }, 0);
}
/* 授業から登録する締切のタイトルの頭（「線形代数_」） */
function classTitlePrefix(cls){ return cls ? cls.title+"_" : ""; }
/* 登録画面で授業を選び直したら、タイトルの頭の「授業名_」も入れ替える。
   タイトルが空なら新しい頭を入れ、別の授業の頭で始まっていればそこだけ替える（自分で書いた残りはそのまま） */
document.getElementById("fClass").addEventListener("change",function(){
  var titleEl=document.getElementById("fTitle"), v=titleEl.value;
  var found=TT.classAnyTerm(db.timetable, this.value), next=classTitlePrefix(found?found.cls:null);
  var old=db.timetable.classes.map(classTitlePrefix).filter(function(p){ return v.indexOf(p)===0; })
    .sort(function(a,b){ return b.length-a.length; })[0];
  if(old!==undefined) titleEl.value=next+v.slice(old.length);
  else if(!v.trim()) titleEl.value=next;
});

/* 時間割の設定：曜日（月〜金／月〜土）と、時限ごとの開始・終了 */
function openTimetableSettings(){
  var tt=db.timetable, periods=tt.periods.map(function(p){ return {s:p.s, e:p.e}; }), days=tt.days;
  var body=h('<div class="tt-form"><fieldset class="tt-days"><legend>曜日</legend>'+
      '<label class="chk"><input type="radio" name="ttDays" value="5">月〜金</label>'+
      '<label class="chk"><input type="radio" name="ttDays" value="6">月〜土</label></fieldset>'+
    '<fieldset class="tt-pers"><legend>時限（開始・終了）</legend><div class="tt-per-rows"></div>'+
      '<div class="tt-per-acts"><button type="button" class="btn tt-add">1コマ足す</button><button type="button" class="btn tt-del">最後のコマを消す</button></div></fieldset>'+
    '<p class="note note-tight">時限を減らしても、そのコマの授業は消えません（表に出なくなるだけです）。</p></div>');
  body.querySelector('input[value="'+days+'"]').checked=true;
  var rows=body.querySelector(".tt-per-rows");
  function readRows(){
    Array.prototype.forEach.call(rows.querySelectorAll(".tt-per-row"), function(r, k){
      periods[k]={s:r.querySelector(".tt-s").value, e:r.querySelector(".tt-e").value};
    });
  }
  function draw(){
    rows.innerHTML="";
    periods.forEach(function(p, k){
      var r=h('<div class="tt-per-row two"><span class="tt-per-n num" id="ttPerN'+k+'">'+(k+1)+'限</span></div>');
      r.appendChild(ttTimeField("開始", "tt-s", p.s, "ttPerS"+k));
      r.appendChild(ttTimeField("終了", "tt-e", p.e, "ttPerE"+k));
      rows.appendChild(r);
      // 自作の時刻の選択は、シート（dialog）の中に置いてから付ける（パネルを上下どちらに開くかを、シートの大きさで決めるため）
      enhanceTime(r.querySelector(".tt-s"), {labelledby:"ttPerN"+k+" ttPerS"+k});
      enhanceTime(r.querySelector(".tt-e"), {labelledby:"ttPerN"+k+" ttPerE"+k});
    });
    body.querySelector(".tt-add").disabled=periods.length>=TT.PERIODS_MAX;
    body.querySelector(".tt-del").disabled=periods.length<=1;
  }
  body.querySelector(".tt-add").onclick=function(){
    readRows();
    periods.push(TT.nextPeriod(periods));
    draw();
  };
  body.querySelector(".tt-del").onclick=function(){ readRows(); periods.pop(); draw(); };
  function submitSettings(){
    readRows();
    for(var k=0;k<periods.length;k++){
      var p=periods[k];
      if(!TT.isTime(p.s) || !TT.isTime(p.e) || p.s>=p.e){ toast((k+1)+"限の時刻を確かめてください（終了は開始より後に）"); return; }
      if(k>0 && p.s<periods[k-1].e){ toast((k+1)+"限の開始を、"+k+"限の終了より後にしてください"); return; }
    }
    tt.days=body.querySelector('input[name="ttDays"]:checked').value==="6"?6:5;
    tt.periods=periods;
    db.timetable=TT.clean(tt);
    ttClose(); toast("時間割の設定を保存しました"); ttCommit();
  }
  ttOpenSheet("時間割の設定", body, [{label:"やめる", fn:ttClose}, {label:"保存する", cls:"fill", fn:submitSettings}], submitSettings);
  draw();
}
/* 時刻の欄：値の置き場は input type="time"。見た目は enhanceTime（js/app-timepick.js）が「09:00」のボタンに置き換える。
   読み上げの名前は「1限 開始 09:00」のように、時限・欄・時刻の順 */
function ttTimeField(label, cls, value, lblId){
  var f=h('<div class="field"><span id="'+lblId+'">'+escHtml(label)+'</span><input type="time" class="'+cls+'" required></div>');
  f.querySelector("input").value=value||"09:00";
  return f;
}

/* ========== 学期（プリセット） ==========
   学期ごとに、曜日・時限・授業をまとめてしまっておき、切り替える（例「2026年 前期」「2026年 後期」）。
   計算は timetable-calc.js（addTerm・switchTerm・removeTerm）。ほかの学期の授業と締切のつながり（classId）は残す */
function openTermSheet(){
  var tt=db.timetable, others=TT.termList(tt).filter(function(t){ return !t.current; });
  var body=h('<div class="tt-form">'+
    '<label class="field"><span>今の学期の名前</span><input type="text" id="ttTermName" maxlength="'+TT.TEXT_MAX+'" placeholder="例：2026年 前期" autocomplete="off"></label>'+
    (others.length?'<fieldset class="tt-terms"><legend>ほかの学期</legend><ul class="tt-term-list"></ul></fieldset>':'')+
    '<fieldset class="tt-term-new"><legend>新しい学期</legend>'+
      '<label class="field"><span>名前</span><input type="text" id="ttNewTerm" maxlength="'+TT.TEXT_MAX+'" placeholder="例：2027年 前期" autocomplete="off"></label>'+
      '<label class="chk"><input type="checkbox" id="ttInherit" checked>今の曜日と時限を引き継ぐ</label>'+
      '<div class="tt-per-acts"><button type="button" class="btn tt-term-add">作って切り替える</button></div></fieldset>'+
    '<p class="note note-tight">切り替えても、ほかの学期の授業と、つないだ締切はそのまま残ります。</p></div>');
  var nameEl=body.querySelector("#ttTermName");
  nameEl.value=tt.name||"";
  /* 今の学期の名前を入れる（切り替え・作るの前にも呼んで、書きかけの名前を捨てない） */
  function applyName(){ var v=nameEl.value.trim().slice(0, TT.TEXT_MAX); if(v) db.timetable.name=v; }
  var ul=body.querySelector(".tt-term-list");
  others.forEach(function(t){
    var li=h('<li class="tt-term-row"><span class="tt-term-n">'+escHtml(t.name)+'</span><span class="num tt-term-c">授業 '+t.count+'件</span>'+
      '<button type="button" class="btn tt-term-go">切り替える</button><button type="button" class="btn tt-term-del" aria-label="「'+escHtml(t.name)+'」を消す">消す</button></li>');
    li.querySelector(".tt-term-go").onclick=function(){
      applyName();
      var next=TT.switchTerm(db.timetable, t.id); if(!next) return;
      db.timetable=next;
      ttClose(); toast("「"+t.name+"」に切り替えました"); ttCommit();
    };
    li.querySelector(".tt-term-del").onclick=function(){ deleteTerm(t.id, t.name); };
    ul.appendChild(li);
  });
  body.querySelector(".tt-term-add").onclick=function(){
    var nm=body.querySelector("#ttNewTerm").value.trim();
    if(!nm){ toast("新しい学期の名前を入れてください"); body.querySelector("#ttNewTerm").focus(); return; }
    applyName();
    var next=TT.addTerm(db.timetable, nm, body.querySelector("#ttInherit").checked);
    if(!next){ toast("学期は "+(TT.TERMS_MAX+1)+" 個までです。使わない学期を消してください"); return; }
    db.timetable=next;
    ttClose(); toast("「"+next.name+"」を作って切り替えました"); ttCommit();
  };
  function submitTerm(){
    var v=nameEl.value.trim();
    if(v) db.timetable.name=v.slice(0, TT.TEXT_MAX); else delete db.timetable.name;
    ttClose(); toast("学期の名前を保存しました"); ttCommit();
  }
  ttOpenSheet("学期", body, [{label:"やめる", fn:ttClose}, {label:"保存する", cls:"fill", fn:submitTerm}], submitTerm);
}
/* しまってある学期を消す。つないだ締切は残し、つながり（classId）だけを外す（授業を消すときと同じ） */
function deleteTerm(id, name){
  var r=TT.removeTerm(db.timetable, id); if(!r) return;
  var gone=Object.create(null); r.classIds.forEach(function(c){ gone[c]=1; });
  var n=db.items.filter(function(i){ return gone[i.classId]; }).length;
  if(!confirm("学期「"+name+"」を、その授業ごと削除します。"+(n?"つないでいる締切 "+n+" 件は残り、授業とのつながりだけ外れます。":"")+"よろしいですか？")) return;
  db.timetable=r.tt;
  db.items.forEach(function(i){ if(gone[i.classId]){ delete i.classId; i.seq=(i.seq||0)+1; } });
  ttClose(); toast("「"+name+"」を削除しました"); ttCommit();
}
