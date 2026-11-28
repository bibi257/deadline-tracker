// 締切トラッカーの画面（app.js から分けたもの）：登録・編集のダイアログ。即時関数で包まず、名前は全ファイルで共有する。
// 読み込み順は scripts/build.mjs の APP_SCRIPTS（index.html と同じ）。ファイルの先頭で実行する文は、読み込み順で前のファイルの名前しか使えない。
"use strict";

/* ========== 登録・編集 ========== */
var dlg=document.getElementById("dlg"), dlgForm=document.getElementById("dlgForm");
dlg.addEventListener("close",function(){
  // キャンセル等で閉じた場合、隔離修復中の状態が残っているとバグの元になるためリセットする
  // (保存成功時は既にnullにしている。ここで消えるのは「修復せず閉じた」場合のみ)
  fixingQuarantineId=null;
  fromQuick=false;
  setTimeout(runDeferredRefresh,0); // 開いている間に保留した、保存先の取り込みを行う
});
function openDialog(item){
  editingId=item?item.id:null;
  // AI が足した未確認の項目は、どこから開いても確認として開く（カードの「確認する」・日表示など。保存すると未確認の印を消す）
  confirmingAi=!!(item && item.unverified);
  editingSeq=item?(item.seq||0):0; // 開いた時点の版。保存の前に、他の端末や自動処理で変わっていないか確かめる
  document.getElementById("dlgTitle").textContent=confirmingAi?"AIの追加を確認":(item?"予定を編集":"予定を登録");
  // 新しく登録するときの保存は、専用の音（登録）が鳴るので共通の音を重ねない。編集の保存には専用の音が無いので、共通の音のまま
  var dlgSave=dlgForm.querySelector('button[value="save"]');
  if(item) dlgSave.removeAttribute("data-sfx"); else dlgSave.setAttribute("data-sfx","own");
  dlgSave.textContent=confirmingAi?"確認して保存":"保存する";
  var catSel=document.getElementById("fCat");
  catSel.innerHTML="";
  db.categories.forEach(function(c){ var o=document.createElement("option"); o.value=c; o.textContent=c; catSel.appendChild(o); });

  // テンプレート欄は新規登録のときだけ出す（編集中に入れ替わると混乱するため）
  var tplRow=document.getElementById("tplRow"), tplSel=document.getElementById("fTpl");
  if(!item && db.templates.length){
    tplRow.hidden=false;
    tplSel.innerHTML="";
    var none=document.createElement("option"); none.value=""; none.textContent="（使わない）"; tplSel.appendChild(none);
    db.templates.forEach(function(t){
      var o=document.createElement("option"); o.value=t.id; o.textContent=t.name; tplSel.appendChild(o);
    });
    tplSel.value="";
    tplSel.onchange=function(){ applyTemplate(tplSel.value); };
  } else {
    tplRow.hidden=true;
  }
  if(item){
    var d=parseItemDate(item);
    document.getElementById("fTitle").value=item.title;
    document.getElementById("fDate").value=toLocalISO(d);
    document.getElementById("fTime").value=pad(d.getHours())+":"+pad(d.getMinutes());
    catSel.value=item.cat||db.categories[0];
    document.getElementById("fRep").value=item.rep||"none";
    setRepCountValue(item.repCount==null?15:item.repCount);
    document.getElementById("fMemo").value=item.memo||"";
    document.getElementById("fPlace").value=item.place||"";
    document.getElementById("fAllDay").checked=!!item.allDay;
    document.getElementById("fAutoComplete").checked=!!item.autoComplete;
    document.getElementById("fCalShow").checked=!item.calHide;
    // 同じ日の開始〜締切（時間帯）は、「時刻」を開始・「終了」を締切として出す。数日にまたがる期間は従来どおり「期間」で出す
    var tb=isTimeBlock(item);
    var hasStart=!!item.start && !tb;
    document.getElementById("fSpan").checked=hasStart;
    document.getElementById("fEndTime").value=tb?pad(d.getHours())+":"+pad(d.getMinutes()):"";
    if(tb){
      var ts=new Date(item.start);
      document.getElementById("fTime").value=pad(ts.getHours())+":"+pad(ts.getMinutes());
    }
    if(hasStart){
      var s=new Date(item.start);
      document.getElementById("fStart").value=toLocalISO(s);
      document.getElementById("fStartTime").value=pad(s.getHours())+":"+pad(s.getMinutes());
    }
  } else {
    dlgForm.reset();
    endAutoDone=false;
    var base=selDay?new Date(selDay+"T00:00:00"):new Date();
    document.getElementById("fDate").value=toLocalISO(base);
    document.getElementById("fTime").value="09:00";
    document.getElementById("fStart").value=toLocalISO(base);
    document.getElementById("fStartTime").value="09:00";
    setRepCountValue(15);
    catSel.value=(filter!=="ALL"&&db.categories.indexOf(filter)>=0)?filter:db.categories[0];
  }
  // 色：既定はカテゴリの色。この締切だけ別の色にもできる
  dlgColor=item?(normHex(item.color)||null):null;
  var host=document.getElementById("fColorHost"); host.innerHTML="";
  var cp=colorPicker({value:dlgColor, autoColor:function(){ return catColorRaw(catSel.value); }, autoText:"カテゴリの色", autoLabel:"カテゴリの色に戻す",
    onChange:function(v){ dlgColor=v; }});
  host.appendChild(cp);
  dlgColorPicker=cp;
  catSel.onchange=function(){ cp.refresh(); };
  document.getElementById("dlgMore").open=false; // 前回の開閉を引き継がない。設定済みのものがあれば、下の syncDialogRows が開く
  syncDialogRows();
  dlg.showModal();
}
var dlgColor=null, dlgColorPicker=null;
/* テンプレート・自然文入力・修復などでカテゴリ欄を書き換えたあと、色の表示を合わせる */
function refreshDlgColor(v){
  if(v!==undefined){ dlgColor=normHex(v)||null; if(dlgColorPicker) dlgColorPicker.setValue(dlgColor); }
  else if(dlgColorPicker) dlgColorPicker.refresh();
}

/* 繰り返し回数の選択肢に値を入れる。完了で残り回数が減ると選択肢に無い数(14回など)になり、
   そのまま保存すると回数が壊れる(NaN)ため、無い数は「残りN回」として一時的に選択肢へ足す */
function setRepCountValue(n){
  var sel=document.getElementById("fRepCount");
  Array.prototype.slice.call(sel.querySelectorAll("option[data-extra]")).forEach(function(o){ o.remove(); });
  var v=String(n);
  if(!sel.querySelector('option[value="'+v+'"]')){
    var o=document.createElement("option");
    o.value=v; o.textContent="残り"+v+"回"; o.setAttribute("data-extra","1");
    sel.insertBefore(o, sel.firstChild);
  }
  sel.value=v;
}

/* 「詳しい設定」の中に、既定から変えてあるものがあるか（期間・自動完了・この締切だけの色・帯を隠す） */
function dlgMoreActive(){
  return document.getElementById("fSpan").checked || document.getElementById("fAutoComplete").checked || !!dlgColor ||
    (document.getElementById("fRep").value!=="none" && !document.getElementById("fCalShow").checked);
}

/* チェックや選択に応じて、関係のある入力欄だけを出す */
function syncDialogRows(){
  // 「詳しい設定」は閉じておく。ただし、設定済みのものが中にあるときは開いて、見えないまま効いていることがないようにする
  if(dlgMoreActive()) document.getElementById("dlgMore").open=true;
  var span=document.getElementById("fSpan").checked;
  document.getElementById("startRow").hidden=!span;
  // 終了（任意）は、終日・期間つきのときは出さない。日付の欄は期間でなければ「日付」、終了が入っているときは時刻の欄を「開始」と呼ぶ（同じ日の開始〜終了）
  var allDay=document.getElementById("fAllDay").checked;
  var endOn=!allDay && !span;
  document.querySelector(".endTimeCell").style.display=endOn?"":"none";
  var endVal=endOn && document.getElementById("fEndTime").value;
  document.getElementById("dueLabel").textContent=span?"終了日":"日付";
  document.getElementById("timeLabel").textContent=endVal?"開始":"時刻";
  // 注記は締切になる時刻を指す。終了が入っているときは、締切は終了の時刻
  document.getElementById("dueNote").textContent=endVal?"締切のある予定は、終了の時刻が締切になります":"締切のある予定は、この日時が締切になります";
  var rep=document.getElementById("fRep").value;
  document.getElementById("repCountRow").hidden=(rep==="none");
  document.getElementById("calShowRow").hidden=(rep==="none");
  // 終日のときは時刻欄を隠す
  var dueCell=document.querySelector(".dueTimeCell"), startCell=document.querySelector(".startTimeCell");
  dueCell.style.display=allDay?"none":"";
  startCell.style.display=allDay?"none":"";
  document.getElementById("fTime").required=!allDay;

  // 締切日が土日祝なら知らせる（登録は妨げない）
  var note=document.getElementById("dayOffNote");
  var dv=document.getElementById("fDate").value;
  note.hidden=true;
  if(dv){
    var dd=new Date(dv+"T00:00:00");
    var hol=holidayName(dv);
    if(hol){ note.textContent="⚠️ この日は祝日です（"+hol+"）"; note.hidden=false; }
    else if(dd.getDay()===0){ note.textContent="⚠️ この日は日曜です"; note.hidden=false; }
    else if(dd.getDay()===6){ note.textContent="⚠️ この日は土曜です"; note.hidden=false; }
  }
  updateOverlapNote();
}

/* 入力中の日時と同じ時間帯に他の予定があれば知らせる（登録は妨げない）。
   判定は時刻のある予定どうしだけ。終日・数日にまたがる期間は対象外 */
function updateOverlapNote(){
  var note=document.getElementById("overlapNote");
  note.hidden=true;
  var dv=document.getElementById("fDate").value;
  if(!dv || document.getElementById("fAllDay").checked) return;
  var span=document.getElementById("fSpan").checked, sd=document.getElementById("fStart").value;
  if(span && sd && sd!==dv) return; // 日をまたぐ期間は対象外
  var bd=buildDueStart({date:dv, time:document.getElementById("fTime").value||"09:00",
    endTime:span?"":document.getElementById("fEndTime").value,
    spanStart:(span && sd)?{date:sd, time:document.getElementById("fStartTime").value||"09:00"}:null});
  var end=bd.due;
  var start=bd.start||new Date(end.getTime()-EVENT_MINUTES*60000); // 開始がなければ「締切の30分前〜締切」
  if(isNaN(end.getTime()) || isNaN(start.getTime()) || start>=end) return;
  var hits=findOverlaps({start:start,end:end}, dv, editingId);
  if(!hits.length) return;
  var names=hits.slice(0,3).map(function(i){
    var r=timeRangeOf(i);
    return "「"+i.title+"」"+(i.start?fmtTime(r.start)+"–":"")+fmtTime(r.end);
  }).join("、");
  note.textContent="⚠️ この時間帯には他の予定があります："+names+(hits.length>3?" ほか"+(hits.length-3)+"件":"");
  note.hidden=false;
}
document.getElementById("fDate").addEventListener("change",syncDialogRows);
["fTime","fEndTime","fStart","fStartTime"].forEach(function(id){ document.getElementById(id).addEventListener("change",updateOverlapNote); });
/* 終了時刻を入れたら、新規登録の自動完了を既定でオンにする。入れたのが一度だけ（外したあとは、そのまま）。編集では変えない */
var endAutoDone=false;
document.getElementById("fEndTime").addEventListener("change",function(){
  if(this.value && !editingId && !endAutoDone){
    endAutoDone=true;
    document.getElementById("fAutoComplete").checked=true;
  }
  syncDialogRows();
});
document.getElementById("fSpan").addEventListener("change",syncDialogRows);
document.getElementById("fAllDay").addEventListener("change",syncDialogRows);
document.getElementById("fRep").addEventListener("change",syncDialogRows);

/* 入力欄で Enter を押したら保存する。何もしないとフォームの既定の送信ボタン（先頭の「やめる」）が使われ、
   入力が捨てられてしまう。メモは Enter で改行し、Ctrl+Enter（Mac は ⌘+Enter）で保存する。
   選択欄・日本語変換の確定中の Enter と、色のカラーコード欄（独自に処理）はそのまま */
dlgForm.addEventListener("keydown",function(e){
  if(e.key!=="Enter" || e.isComposing || e.keyCode===229 || e.defaultPrevented) return;
  var memoSave=e.target.tagName==="TEXTAREA" && (e.ctrlKey || e.metaKey);
  if(!memoSave && (e.target.tagName!=="INPUT" || e.target.type==="color")) return;
  e.preventDefault();
  var saveBtn=dlgForm.querySelector('button[value="save"]');
  if(dlgForm.requestSubmit) dlgForm.requestSubmit(saveBtn); else saveBtn.click();
});

/* 押されたボタンを覚えておく（submitter に対応しない古いブラウザ用）。分からないときは保存しない */
var lastSubmitBtn=null;
dlgForm.addEventListener("click",function(e){
  var b=e.target.closest?e.target.closest("button"):null;
  lastSubmitBtn=(b&&b.type==="submit"&&b.form===dlgForm)?b:null;
});
/* 編集を始めたときの版（seq）と、いまの版が違うか。違えば、取り込みや自動処理で項目が変わっているので、古い内容で上書きしない */
function editConflict(items, id, seqAtOpen){
  var cur=items.filter(function(i){ return i.id===id; })[0];
  return !!cur && (cur.seq||0)!==(seqAtOpen||0);
}
dlgForm.addEventListener("submit",function(e){
  var btn=e.submitter||lastSubmitBtn; lastSubmitBtn=null;
  if(!btn||btn.value!=="save") return;
  var title=document.getElementById("fTitle").value.trim();
  var place=document.getElementById("fPlace").value.trim(); // 場所は任意。空なら項目から外す（ICS の LOCATION・メール・表示も出さない）
  var date=document.getElementById("fDate").value;
  var allDay=document.getElementById("fAllDay").checked;
  var autoComplete=document.getElementById("fAutoComplete").checked;
  // 終日は内部的に「その日の23:59」を締切として扱い、表示では時刻を出さない
  var time=allDay?"23:59":(document.getElementById("fTime").value||"09:00");
  if(!title||!date){
    e.preventDefault();
    if(!date) toast("日付を入力してください");
    return;
  }
  var span=document.getElementById("fSpan").checked;
  var endT=(!allDay && !span)?document.getElementById("fEndTime").value:""; // 終了（任意）。同じ日の時間帯の締切になる
  var sd=document.getElementById("fStart").value;
  var st=allDay?"00:00":(document.getElementById("fStartTime").value||"09:00");
  var bd=buildDueStart({date:date, time:time, endTime:endT, spanStart:(span && sd)?{date:sd, time:st}:null});
  var due=bd.due, start=bd.start;
  if(start && (endT?start>=due:start>due)){
    e.preventDefault();
    toast(endT?"終了は開始より後の時刻にしてください":"開始が終了より後になっています");
    return;
  }
  var rep=document.getElementById("fRep").value;
  var repCount=(rep==="none")?0:(parseInt(document.getElementById("fRepCount").value,10)||0);
  // カレンダーの帯を出さない設定は、繰り返しの締切にだけ持たせる
  var calHide=(rep!=="none") && !document.getElementById("fCalShow").checked;

  if(editingId){
    if(editConflict(db.items, editingId, editingSeq)){
      e.preventDefault(); // ダイアログは開いたまま（入力内容は残る）。上書きはしない
      toast("この予定は、開いたあとに別の更新で変わりました。いったんやめて開き直し、内容を確かめてから保存してください");
      return;
    }
    var found=false;
    db.items.forEach(function(i){
      if(i.id!==editingId) return;
      found=true;
      i.title=title; i.due=due.toISOString(); i.cat=document.getElementById("fCat").value;
      i.rep=rep; i.repCount=repCount; i.memo=document.getElementById("fMemo").value.trim();
      if(place) i.place=place; else delete i.place;
      if(allDay) i.allDay=true; else delete i.allDay;
      if(autoComplete) i.autoComplete=true; else delete i.autoComplete;
      if(calHide) i.calHide=true; else delete i.calHide;
      if(dlgColor) i.color=dlgColor; else delete i.color;
      if(start) i.start=start.toISOString(); else delete i.start;
      delete i.repDay; // 締切日を選び直したので、月末丸めの基準日も新しい日付から取り直す
      if(confirmingAi) delete i.unverified; // 未確認の項目は確認として開く（openDialog）ので、保存したら未確認の印を消す
      i.seq=(i.seq||0)+1;
    });
    if(found){
      toast(confirmingAi?"確認しました":"更新しました。通知を変えるには.icsを取り込み直してください");
    } else {
      // 自動反映などで、編集中にこの締切が他の端末から削除されていた場合
      toast("この予定は他の端末で削除されていたため、更新できませんでした");
    }
  } else {
    var it={
      id:"d"+Date.now().toString(36)+Math.random().toString(36).slice(2,6),
      title:title, due:due.toISOString(), cat:document.getElementById("fCat").value,
      rep:rep, repCount:repCount, memo:document.getElementById("fMemo").value.trim(),
      done:false, created:new Date().toISOString()
    };
    if(place) it.place=place;
    if(start) it.start=start.toISOString();
    if(allDay) it.allDay=true;
    if(autoComplete) it.autoComplete=true;
    if(calHide) it.calHide=true;
    if(dlgColor) it.color=dlgColor;
    db.items.push(it);
    justAddedId=it.id;
    playSfx(techoStyle()?"pencil":"add"); // 手帳風：鉛筆で書く「カリカリ」
    if(motionOn() && !techoStyle()) playQuestAccept(it);
    else toast(rep==="none"?"登録しました":"登録しました。繰り返しの回もカレンダーに出ます");
    // 隔離項目の修復中だった場合は、保存できたので隔離から取り除く
    if(fixingQuarantineId!==null){
      var fq=fixingQuarantineId;
      db.quarantine=db.quarantine.filter(function(q){ return q.qid!==fq; });
      fixingQuarantineId=null;
      toast("修復して一覧に戻しました");
    }
  }
  if(fromQuick){ quickText=""; fromQuick=false; }
  save(); render();
  highlightJustAdded();
  autoSyncIfConfigured();
});

