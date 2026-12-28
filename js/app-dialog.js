// 締切トラッカーの画面（app.js から分けたもの）：登録・編集のダイアログ。即時関数で包まず、名前は全ファイルで共有する。
// 読み込み順は scripts/build.mjs の APP_SCRIPTS（index.html と同じ）。ファイルの先頭で実行する文は、読み込み順で前のファイルの名前しか使えない。
"use strict";

/* ========== 登録・編集 ========== */
var dlg=document.getElementById("dlg"), dlgForm=document.getElementById("dlgForm");
// 登録画面の5つのプルダウンを、自作のもの（選ぶだけのコンボボックス）に置き換える。値は元の select にあるので、下の処理は今までどおり
[["fTpl","fTplLabel"],["fCat","fCatLabel"],["fRep","fRepLabel"],["fRepCount","fRepCountLabel"],["fClass","fClassLabel"]].forEach(function(p){
  enhanceSelect(document.getElementById(p[0]),{labelledby:p[1]});
});
// 時刻の3つの欄も、自作の時刻の選択（「09:00」のボタン）に置き換える。値は元の input にあるので、下の処理は今までどおり
[["fStartTime","startTimeLabel"],["fTime","timeLabel"],["fEndTime","endTimeLabel"]].forEach(function(p){
  enhanceTime(document.getElementById(p[0]),{labelledby:p[1]});
});
[["fStart","startDateLabel"],["fDate","dueLabel"]].forEach(function(p){ enhanceDate(document.getElementById(p[0]),{labelledby:p[1]}); });
dlg.addEventListener("close",function(){
  // キャンセル等で閉じた場合、隔離修復中の状態が残っているとバグの元になるためリセットする
  // (保存成功時は既にnullにしている。ここで消えるのは「修復せず閉じた」場合のみ)
  fixingQuarantineId=null;
  occMove=null;
  setTimeout(runDeferredRefresh,0); // 開いている間に保留した、保存先の取り込みを行う
});
/* 「この回だけ別の日へ」で開いている登録が、どの回から移すものか（{id, key}）。無いときは null */
var occMove=null;
function openDialog(item){
  occMove=null;
  document.getElementById("moveOccNote").hidden=true;
  document.getElementById("fRep").disabled=false; // 「この回だけ別の日へ」で固定した繰り返しの欄を、ふつうに戻す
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
  fillClassSelect(item?item.classId:"");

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
    // 削除済みのカテゴリの予定を編集するとき、そのカテゴリを選択肢に1つ足す（設定の「削除しても表示は残る」に合わせる）。
    // 足さないと catSel.value が "" になり、保存で cat が空になってしまう
    if(item.cat && db.categories.indexOf(item.cat)<0){
      var oldOpt=document.createElement("option"); oldOpt.value=item.cat; oldOpt.textContent=item.cat; catSel.appendChild(oldOpt);
    }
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
/* 繰り返しの1回だけ別の日へ（v5.3）：その回の内容（題名・カテゴリ・メモ・場所・色・時刻・終了）を写した「新しい予定」を、登録画面で開く。
   日付はその回の日付（変えてよい）、繰り返しは「なし」。保存したとき、その回を休みにする（submit の処理）。
   src は本体でも表示用の複製でもよい（どちらも、id と締切がその回を指す） */
function openOccurrenceMove(src){
  var key=toLocalISO(parseItemDate(src)), d0=parseItemDate(src), s0=src.start?new Date(src.start):null;
  var tb=isTimeBlock(src), span=!!s0 && !tb; // 同じ日の時間帯（開始〜終了）と、日をまたぐ期間（開始の日〜締切の日）
  function hm(d){ return pad(d.getHours())+":"+pad(d.getMinutes()); }
  openDialog(null);
  occMove={id:src.id, key:key};
  document.getElementById("fTitle").value=src.title;
  document.getElementById("fPlace").value=src.place||"";
  document.getElementById("fMemo").value=src.memo||"";
  fillClassSelect(src.classId); // 授業とのつながりも写す
  // 編集のときと同じく、削除済みのカテゴリは選択肢に1つ足してから入れる（足さないと "" になり、保存で cat が空になる）
  if(src.cat && db.categories.indexOf(src.cat)<0){
    var mvSel=document.getElementById("fCat"), mvOpt=document.createElement("option");
    mvOpt.value=src.cat; mvOpt.textContent=src.cat; mvSel.appendChild(mvOpt);
  }
  document.getElementById("fCat").value=src.cat||db.categories[0];
  document.getElementById("fDate").value=key;
  document.getElementById("fAllDay").checked=!!src.allDay;
  document.getElementById("fTime").value=hm(tb?s0:d0);
  document.getElementById("fEndTime").value=tb?hm(d0):"";
  document.getElementById("fSpan").checked=span;
  if(span){
    document.getElementById("fStart").value=shiftDateKey(key, -daysBetween(s0, d0));
    document.getElementById("fStartTime").value=hm(s0);
  }
  document.getElementById("fAutoComplete").checked=!!src.autoComplete; // 自動完了は、移した先でも同じに（終わった時刻のあとに超過にしない）
  document.getElementById("fRep").value="none"; // 新しい予定は繰り返さない（元の繰り返しの回だけを休みにする）
  document.getElementById("fRep").disabled=true; // 繰り返しを選ぶと、元の回の休みと食い違うので選べなくする
  refreshDlgColor(normHex(src.color)||null);
  document.getElementById("tplRow").hidden=true; // テンプレートで上書きすると、その回の内容が消えるので出さない
  var note=document.getElementById("moveOccNote");
  note.textContent=keyMD(key)+" の回を休みにして、この予定を作ります";
  note.hidden=false;
  syncDialogRows();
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

/* メモの欄の下に、メモに書かれたリンクを並べる（入力欄の中の URL は押せないため） */
function syncMemoLinks(){
  var box=document.getElementById("fMemoLinks"), links=memoLinks(document.getElementById("fMemo").value);
  box.hidden=!links.length;
  box.innerHTML=links.map(function(l){ return linkHtml(l.url, l.label); }).join("");
}
document.getElementById("fMemo").addEventListener("input", syncMemoLinks);
/* チェックや選択に応じて、関係のある入力欄だけを出す */
function syncDialogRows(){
  syncMemoLinks();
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
  note.classList.add("warning-mark");
  var dv=document.getElementById("fDate").value;
  note.hidden=true;
  if(dv){
    var dd=new Date(dv+"T00:00:00");
    var hol=holidayName(dv);
    if(hol){ note.textContent="⚠︎ この日は祝日です（"+hol+"）"; note.hidden=false; }
    else if(dd.getDay()===0){ note.textContent="⚠︎ この日は日曜です"; note.hidden=false; }
    else if(dd.getDay()===6){ note.textContent="⚠︎ この日は土曜です"; note.hidden=false; }
  }
  updateOverlapNote();
}

/* 入力中の日時と同じ時間帯に他の予定があれば知らせる（登録は妨げない）。
   判定は時刻のある予定どうしだけ。終日・数日にまたがる期間は対象外 */
function updateOverlapNote(){
  var note=document.getElementById("overlapNote");
  note.classList.add("warning-mark");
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
  // 「この回だけ別の日へ」で移す前の元の回は、移したあと休みになるので重なりの相手にしない
  var hits=findOverlaps({start:start,end:end}, dv, editingId || (occMove && occMove.id));
  if(!hits.length) return;
  var names=hits.slice(0,3).map(function(i){
    var r=timeRangeOf(i);
    return "「"+i.title+"」"+(i.start?fmtTime(r.start)+"–":"")+fmtTime(r.end);
  }).join("、");
  note.textContent="⚠︎ この時間帯には他の予定があります："+names+(hits.length>3?" ほか"+(hits.length-3)+"件":"");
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
  var classId=selectedClassId(); // 時間割の授業（任意）。選んでいなければ項目から外す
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
  if(span && !sd){
    e.preventDefault();
    toast("開始日を入力してください");
    return;
  }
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
    var found=false, movedDup=false;
    var newDateKey=toLocalISO(due);
    db.items.forEach(function(i){
      if(i.id!==editingId) return;
      found=true;
      var oldDateKey=toLocalISO(parseItemDate(i));
      var oldRep=i.rep||"none";
      var dateChanged=(newDateKey!==oldDateKey);
      i.title=title; i.due=due.toISOString(); i.cat=document.getElementById("fCat").value;
      i.rep=rep; i.repCount=repCount; i.memo=document.getElementById("fMemo").value.trim();
      if(place) i.place=place; else delete i.place;
      if(classId) i.classId=classId; else delete i.classId;
      if(allDay) i.allDay=true; else delete i.allDay;
      if(autoComplete) i.autoComplete=true; else delete i.autoComplete;
      if(calHide) i.calHide=true; else delete i.calHide;
      if(dlgColor) i.color=dlgColor; else delete i.color;
      if(start) i.start=start.toISOString(); else delete i.start;
      // 締切の日付か繰り返しの種類が変わったときだけ、月末丸めの基準日を取り直す（メモや時刻の変更では残す。#246）
      if(dateChanged || rep!==oldRep) delete i.repDay;
      // 休みにした日へ日付を戻したときは skip から外し、残り回数のある予定は戻した1回分を増やす（#258）
      if(dateChanged && rep!=="none" && Array.isArray(i.skip) && i.skip.indexOf(newDateKey)>=0){
        i.skip=i.skip.filter(function(x){ return x!==newDateKey; });
        if(!i.skip.length) delete i.skip;
        if(i.repCount>0) i.repCount+=1;
        if(db.items.some(function(x){ return x.fromRep===i.id && x.fromRepKey===newDateKey; })) movedDup=true;
      }
      if(confirmingAi) delete i.unverified; // 未確認の項目は確認として開く（openDialog）ので、保存したら未確認の印を消す
      i.seq=(i.seq||0)+1;
    });
    if(found){
      toast(confirmingAi?"確認しました":"更新しました。通知を変えるには.icsを取り込み直してください"+(movedDup?"（別の日に移した予定も残っています）":""));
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
    if(classId) it.classId=classId;
    if(start) it.start=start.toISOString();
    if(allDay) it.allDay=true;
    if(autoComplete) it.autoComplete=true;
    if(calHide) it.calHide=true;
    if(dlgColor) it.color=dlgColor;
    // 「この回だけ別の日へ」なら、元の回を休みにして、移した先の予定に元の id と回の日付を残す（元の繰り返しが無ければ何もしない）
    var mv=moveOccurrenceInto(it, occMove); occMove=null;
    db.items.push(it);
    justAddedId=it.id;
    playSfx(techoStyle()?"pencil":"add"); // 手帳風：鉛筆で書く「カリカリ」
    // 回を休みにしたときは、クエストの帯では伝わらないので、トーストで知らせる（帯は出さない）
    var msg=rep==="none"?"登録しました":"登録しました。繰り返しの回もカレンダーに出ます";
    if(mv) msg="登録しました（"+keyMD(mv.key)+" の回は休みにしました"+(mv.ended?"。これが最終回だったので、元の繰り返しは完了になりました":"")+"）";
    if(motionOn() && !techoStyle() && !mv) playQuestAccept(it);
    else toast(msg);
    // 隔離項目の修復中だった場合は、保存できたので隔離から取り除く
    if(fixingQuarantineId!==null){
      var fq=fixingQuarantineId;
      db.quarantine=db.quarantine.filter(function(q){ return q.qid!==fq; });
      fixingQuarantineId=null;
      toast("修復して一覧に戻しました");
    }
  }
  save(); render();
  highlightJustAdded();
  autoSyncIfConfigured();
});

