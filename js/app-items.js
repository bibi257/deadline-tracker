// 締切トラッカーの画面（app.js から分けたもの）：テンプレート・削除とゴミ箱・完了と演出の入口・回の取りやめ。即時関数で包まず、名前は全ファイルで共有する。
// 読み込み順は scripts/build.mjs の APP_SCRIPTS（index.html と同じ）。ファイルの先頭で実行する文は、読み込み順で前のファイルの名前しか使えない。
"use strict";

/* テンプレートの内容をフォームに反映する。
   日付は毎回違うため入れない（意図しない日付のまま保存されるのを防ぐ） */
function applyTemplate(id){
  if(!id) return;
  var t=db.templates.filter(function(x){ return x.id===id; })[0];
  if(!t) return;
  document.getElementById("fTitle").value=t.title||"";
  document.getElementById("fMemo").value=t.memo||"";
  document.getElementById("fPlace").value=t.place||"";
  document.getElementById("fCat").value=(db.categories.indexOf(t.cat)>=0)?t.cat:db.categories[0];
  refreshDlgColor(t.color||null);
  document.getElementById("fRep").value=t.rep||"none";
  setRepCountValue(t.repCount==null?15:t.repCount);
  document.getElementById("fAllDay").checked=!!t.allDay;
  document.getElementById("fAutoComplete").checked=!!t.autoComplete;
  document.getElementById("fCalShow").checked=!t.calHide;
  // 時刻の無いテンプレートは 9:00 にする。ただし授業につないでいるときは、入っている時刻（次の授業の開始など）を残す
  if(t.timeOfDay || !document.getElementById("fClass").value) document.getElementById("fTime").value=t.timeOfDay||"09:00";
  document.getElementById("fEndTime").value=t.endTimeOfDay||""; // 時間帯のテンプレートだけ終了時刻が入る
  document.getElementById("fSpan").checked=false;
  syncDialogRows();
  // 日付はテンプレートに含めない。ただし、カレンダーから開いたなど
  // すでに日付が入っている場合はその選択を尊重する
  var dateEl=document.getElementById("fDate");
  if(dateEl.value){
    toast("「"+t.name+"」を読み込みました");
  } else {
    var dateButton=document.querySelector('#fDate-mdate');
    if(dateButton) dateButton.focus();
    toast("「"+t.name+"」を読み込みました。日付を入力してください");
  }
}

/* いまある締切をテンプレートとして保存する */
function saveAsTemplate(it){
  var name=prompt("テンプレート名を入力してください", it.title);
  if(name===null) return;
  name=name.trim();
  if(!name){ toast("名前が空です"); return; }
  var d=parseItemDate(it);
  // 時間帯の予定は、時刻欄が開始・終了欄が締切（openDialog と同じ）。テンプレートもそれに合わせて2つ持つ
  var tb=isTimeBlock(it);
  var startT=tb?new Date(it.start):d;
  var tpl={
    id:"t"+Date.now().toString(36)+Math.random().toString(36).slice(2,6),
    name:name, title:it.title, cat:it.cat, memo:it.memo||"",
    place:it.place||"",
    allDay:!!it.allDay, rep:it.rep||"none", repCount:it.repCount||0,
    autoComplete:!!it.autoComplete, calHide:!!it.calHide, color:normHex(it.color)||undefined,
    timeOfDay:it.allDay?"09:00":(pad(startT.getHours())+":"+pad(startT.getMinutes()))
  };
  if(tb) tpl.endTimeOfDay=pad(d.getHours())+":"+pad(d.getMinutes()); // 時間帯のときだけ入れる
  db.templates.push(tpl);
  commitChange();
  toast("テンプレート「"+name+"」を保存しました");
}

/* 削除は完全に消さずゴミ箱へ移す。トーストの「元に戻す」は直前の1件だけの最速手段、
   ゴミ箱は30日以内ならいつでも設定タブから戻せる */
var lastDeleted=null;
/* 削除を元に戻したときに、削除の記録（dcDropped）も削除の前に戻す。rec は、ゴミ箱の項目に残した {added, evicted}。
   1つのメッセージから複数の締切ができるので、同じ元メッセージの別の項目がまだゴミ箱にあれば、記録は残し、
   「戻すときに取り消す役目」をその項目へ引き継ぐ（どの順番で戻しても、最後の1件を戻したときに削除の前の記録へ戻る）。
   引き継ぎ先がすでに役目を持っていれば（同期などで途中に記録が消え、2回とも足した場合）、捨てた記録は両方を持たせる。
   渡した項目自身は、ゴミ箱から外したあとでも前でも数えない（id で除く） */
function undoDcDropWithTrash(it, rec){
  if(!rec || !rec.added || !it || !it.dmid) return;
  var other=db.trash.filter(function(t){ return t.item && t.item.id!==it.id && t.item.dmid===it.dmid; })[0];
  if(other){
    var kept=other.dcDropAdded && Array.isArray(other.dcDropEvicted) ? other.dcDropEvicted : [];
    var moved=kept.concat(Array.isArray(rec.evicted)?rec.evicted:[]);
    other.dcDropAdded=true;
    other.dcDropEvicted=moved.length?moved:undefined;
    return;
  }
  db.dcDropped=dcDropUndo(db.dcDropped,it,rec);
}
/* db.items の idx 番目をゴミ箱へ移す（保存と描き直しは呼んだ側が行う）。元に戻すための情報 {item, index, restoredOcc, …} を返す */
function moveToTrash(idx){
  var del={item:db.items[idx], index:idx};
  db.items.splice(idx,1);
  // 「この回だけ別の日へ」で移した予定なら、元の繰り返しの回の休みを戻す（取り消しで、また休みにする）
  del.restoredOcc=unskipMovedFrom(del.item);
  var trashId="tr"+Date.now().toString(36)+Math.random().toString(36).slice(2,6);
  var wcDelete=WC.wcExcludeForDelete(db.wcExcluded,del.item,toLocalISO(new Date()));
  db.wcExcluded=wcDelete.excluded;
  del.wcExclusionAddedDue=wcDelete.addedDue;
  del.wcExclusionPrev=wcDelete.prev;
  // Discord から AI が足した項目は、元メッセージID（dmid）を記録し、次の取り込みで同じ締切を足さないようにする（ゴミ箱から消えたあとも効く）
  var dcDrop=dcDropAdd(db.dcDropped,del.item);
  db.dcDropped=dcDrop.list;
  // 取り消すための情報（足したか・捨てた記録）は、ゴミ箱の項目だけに持たせる（別の項目から引き継ぐときも、そこを書き換える）
  // 「この回だけ別の日へ」で戻した元の回（restoredOcc）も残す。復元のときは、実際に戻したものだけをまた休みにする
  db.trash.push({trashId:trashId, item:del.item, deletedAt:new Date().toISOString(), wcExclusionAddedDue:wcDelete.addedDue, wcExclusionPrev:wcDelete.prev, dcDropAdded:dcDrop.added||undefined, dcDropEvicted:dcDrop.evicted.length?dcDrop.evicted:undefined, restoredOcc:del.restoredOcc||undefined});
  if(db.trash.length>TRASH_MAX) db.trash.shift(); // 上限を超えたら最も古いものから消える
  return del;
}
function deleteItem(it){
  var idx=db.items.findIndex(function(x){ return x.id===it.id; });
  if(idx<0) return;
  lastDeleted=moveToTrash(idx);
  save(); render();
  playSfx(techoStyle()?"crumple":"remove"); // 手帳風：紙を丸める「くしゃっ」
  // 回を戻せても、巻き戻しきれず画面に出ない回（途中の回が完了で進んでいた等）なら、「回を戻しました」とは言わない
  var shown=lastDeleted.restoredOcc && occurrenceShownAgain(lastDeleted.restoredOcc);
  toast("「"+it.title+"」を削除しました"+(shown?"（"+keyMD(lastDeleted.restoredOcc.key)+" の回を戻しました）":""), "元に戻す", undoDelete);
  scheduleAutoSync();
}
function undoDelete(){
  if(!lastDeleted) return;
  var pos=Math.min(lastDeleted.index, db.items.length);
  db.items.splice(pos,0,lastDeleted.item);
  db.wcExcluded=WC.wcRestoreAfterDelete(db.wcExcluded,lastDeleted.item,lastDeleted.wcExclusionAddedDue,lastDeleted.wcExclusionPrev);
  // ゴミ箱に入れた直後の同一項目も取り除く(id一致・末尾付近を優先して探す)。削除の記録は、その項目に残した情報で戻す
  var dcRec=null;
  for(var i=db.trash.length-1;i>=0;i--){
    if(db.trash[i].item.id===lastDeleted.item.id){ dcRec={added:db.trash[i].dcDropAdded, evicted:db.trash[i].dcDropEvicted}; db.trash.splice(i,1); break; }
  }
  undoDcDropWithTrash(lastDeleted.item,dcRec);
  var restored=lastDeleted.item.title, occ=lastDeleted.restoredOcc;
  if(occ) skipOccurrenceQuiet(occ.id, occ.key); // 削除で戻した回の休みを、また付ける
  lastDeleted=null;
  save(); render();
  toast("「"+restored+"」を元に戻しました"+(occ?"（"+keyMD(occ.key)+" の回は休みに戻しました）":""));
  scheduleAutoSync();
}
/* 期限を過ぎた締切を「明日の同じ時刻」へ延ばす。期間つきは開始日も同じだけずらす */
function postpone(it){
  // 同期で一覧が差し替わっていると、渡された項目は古いことがある。いまの項目で延期する
  it=db.items.find(function(x){ return x.id===it.id; });
  if(!it){ render(); return; }
  var due=parseItemDate(it), t=new Date();
  var nd=new Date(t.getFullYear(),t.getMonth(),t.getDate()+1,due.getHours(),due.getMinutes());
  var before={due:it.due, start:it.start, pick:it.pick};
  var shift=nd-due;
  delete it.pick; // 今日の一手の印は、延期したら外す
  it.due=nd.toISOString();
  if(it.start) it.start=new Date(new Date(it.start).getTime()+shift).toISOString();
  it.seq=(it.seq||0)+1;
  save(); render();
  if(techoStyle()) playSfx("pita"); // 手帳風：付箋を貼り直す控えめな「ぴたっ」
  var pid=it.id;
  toast("締切を "+fmtDue(nd,it.allDay)+" に延期しました", "元に戻す", function(){
    // 同期で一覧の項目が差し替わっていることがあるので、ID で探し直してから戻す（moveToDay と同じ）
    var cur=db.items.find(function(x){ return x.id===pid; });
    if(!cur){ toast("元に戻せませんでした（項目が見つかりませんでした）"); return; }
    cur.due=before.due;
    if(before.start) cur.start=before.start; else delete cur.start;
    if(before.pick) cur.pick=before.pick;
    cur.seq=(cur.seq||0)+1;
    save(); render(); scheduleAutoSync();
  });
  scheduleAutoSync();
}
/* 予定を別の日へ移す（カードの「別の日へ」・今週ビューのドラッグ・広い画面の月表示のドラッグ・Alt+↑↓から呼ぶ）。
   時刻と、開始〜締切の間隔は保つ（shiftToDay）。繰り返しの予定とその回は移さない。完了済みも移さない */
function moveToDay(id, dateKey){
  var it=db.items.find(function(x){ return x.id===id; });
  if(!it){ render(); return; }
  if(!/^\d{4}-\d{2}-\d{2}$/.test(dateKey||"")) return;
  var yr=+dateKey.slice(0,4); if(yr<2000 || yr>2100) return; // 日付の欄を打っている途中の値（年の打ちかけ）で、遠い過去・未来へ飛ばさない
  if(isRepeating(it) || it.isExpanded){ toast("定期予定の回は「この回だけ別の日へ」から移せます"); return; }
  if(it.done){ toast("完了した予定は移せません"); return; }
  if(toLocalISO(parseItemDate(it))===dateKey) return; // 同じ日へ落としたときは何もしない
  var before={due:it.due, start:it.start, pick:it.pick};
  var r=shiftToDay(it, dateKey);
  delete it.pick; // 今日の一手の印は、日を移したら外す（延期と同じ）
  it.due=r.due;
  if(r.start) it.start=r.start; else delete it.start;
  it.seq=(it.seq||0)+1;
  save(); render();
  if(techoStyle()) playSfx("pita"); // 手帳風：付箋を貼り直す「ぴたっ」（延期と同じ）
  toast(fmtDay(parseItemDate(it))+"へ移しました", "元に戻す", function(){
    var cur=db.items.find(function(x){ return x.id===id; });
    if(!cur) return; // 元に戻す前に削除・同期で消えていたら、何もしない
    cur.due=before.due;
    if(before.start) cur.start=before.start; else delete cur.start;
    if(before.pick) cur.pick=before.pick;
    cur.seq=(cur.seq||0)+1;
    save(); render(); scheduleAutoSync();
  });
  scheduleAutoSync();
}
/* WebClass の締切が変わったお知らせ（カードの wcDueHtml）への返事。apply が true なら新しい締切にする。false なら、いまの締切のままお知らせだけ消す。
   同じ締切をまた知らせることはない（Worker は、WebClass の締切が前回から変わったときだけ wcNewDue を付ける） */
function settleWcDue(id, apply){
  var it=db.items.find(function(x){ return x.id===id; }), nd=wcNewDueOf(it);
  if(!nd){ render(); return; }
  var before={due:it.due, start:it.start, allDay:it.allDay, wcNewDue:it.wcNewDue}, dropped=false;
  delete it.wcNewDue;
  if(apply){
    it.due=nd.toISOString();
    delete it.allDay; // WebClass の締切には時刻がある
    dropped=dropStartAfterDue(it, it.due);
  }
  it.seq=(it.seq||0)+1;
  commitChange();
  toast(apply ? "締切を "+fmtDue(nd,false)+" に変えました"+(dropped?"。開始が締切より後だったため、開始を外しました":"") : "いまの締切のままにしました", "元に戻す", function(){
    var cur=db.items.find(function(x){ return x.id===id; });
    if(!cur){ toast("元に戻せませんでした（項目が見つかりませんでした）"); return; }
    ["due","start","allDay","wcNewDue"].forEach(function(k){ if(before[k]===undefined) delete cur[k]; else cur[k]=before[k]; });
    cur.seq=(cur.seq||0)+1;
    commitChange();
  });
}
/* ゴミ箱から個別に復元する。同じidが既に一覧にある場合(自動pull等で復活済み)は
   上書きせず、その旨を知らせるだけにする */
function restoreFromTrash(trashId){
  if(!trashId) return; // id の無い項目をまとめて触らないよう、何もしない
  var idx=db.trash.findIndex(function(t){ return t.trashId===trashId; });
  if(idx<0) return;
  var entry=db.trash[idx];
  if(db.items.some(function(x){ return x.id===entry.item.id; })){
    db.wcExcluded=WC.wcRestoreAfterDelete(db.wcExcluded,entry.item,entry.wcExclusionAddedDue,entry.wcExclusionPrev);
    db.trash.splice(idx,1);
    undoDcDropWithTrash(entry.item,{added:entry.dcDropAdded, evicted:entry.dcDropEvicted});
    toast("同じ予定が既に一覧にあるため、復元しませんでした");
    commitChange(); // ゴミ箱と除外リストは変わっている
    return;
  }
  db.items.push(entry.item);
  // 削除のときに元の回の休みを戻していたら（restoredOcc）、その回をまた休みにする
  var occ=entry.restoredOcc;
  if(occ) skipOccurrenceQuiet(occ.id, occ.key);
  db.wcExcluded=WC.wcRestoreAfterDelete(db.wcExcluded,entry.item,entry.wcExclusionAddedDue,entry.wcExclusionPrev);
  db.trash.splice(idx,1);
  undoDcDropWithTrash(entry.item,{added:entry.dcDropAdded, evicted:entry.dcDropEvicted});
  save(); render();
  if(techoStyle()) playSfx("unfold"); // 手帳風：紙を広げる「かさっ」
  toast("「"+entry.item.title+"」を元に戻しました"+(occ?"（"+keyMD(occ.key)+" の回は休みに戻しました）":""));
  scheduleAutoSync();
}
function purgeTrashItem(trashId){
  if(!trashId) return; // id の無い項目をまとめて消さないよう、何もしない
  db.trash=db.trash.filter(function(t){ return t.trashId!==trashId; });
  commitChange();
}
/* 隔離した項目を、登録ダイアログを使って修復する。
   壊れたidをそのまま使うと既存の編集ロジックと整合しないため、
   「新規登録」として開き、保存できたら隔離から取り除く方式にする */
var fixingQuarantineId=null;
function openQuarantineFixDialog(qid){
  var q=db.quarantine.filter(function(x){ return x.qid===qid; })[0];
  if(!q) return;
  var raw=(q.raw && typeof q.raw==="object")?q.raw:{};
  var dRaw=new Date(raw.due), dueOk=(typeof raw.due==="string" && !isNaN(dRaw.getTime()));
  var d=dueOk?dRaw:new Date();
  var sRaw=new Date(raw.start), startOk=(typeof raw.start==="string" && !isNaN(sRaw.getTime()) && (!dueOk || sRaw<=d));
  var cat=(typeof raw.cat==="string"&&db.categories.indexOf(raw.cat)>=0)?raw.cat:db.categories[0];
  var rep=(typeof raw.rep==="string"&&["weekly","biweekly","monthly","yearly"].indexOf(raw.rep)>=0)?raw.rep:"none";
  var allDay=raw.allDay===true;
  var tb=startOk && !allDay && toLocalISO(sRaw)===toLocalISO(d) && sRaw<d;
  var hasSpan=startOk && !tb;
  openDialog(null); // 新規登録として開く
  fixingQuarantineId=qid; // openDialogの後に設定する（開く処理でリセットされないように）
  document.getElementById("fTitle").value=(typeof raw.title==="string")?raw.title:"";
  document.getElementById("fMemo").value=(typeof raw.memo==="string")?raw.memo:"";
  document.getElementById("fPlace").value=(typeof raw.place==="string")?raw.place.slice(0,100):"";
  document.getElementById("fCat").value=cat;
  if(typeof raw.classId==="string") fillClassSelect(raw.classId);
  document.getElementById("fDate").value=toLocalISO(d);
  document.getElementById("fAllDay").checked=allDay;
  document.getElementById("fAutoComplete").checked=raw.autoComplete===true;
  document.getElementById("fRep").value=rep;
  if(typeof raw.repCount==="number" && isFinite(raw.repCount) && raw.repCount>=0) setRepCountValue(Math.floor(raw.repCount));
  document.getElementById("fCalShow").checked=!raw.calHide;
  if(dueOk){
    document.getElementById("fTime").value=pad((tb?sRaw:d).getHours())+":"+pad((tb?sRaw:d).getMinutes());
    document.getElementById("fEndTime").value=tb?(pad(d.getHours())+":"+pad(d.getMinutes())):"";
  }
  document.getElementById("fSpan").checked=hasSpan;
  if(hasSpan){
    document.getElementById("fStart").value=toLocalISO(sRaw);
    document.getElementById("fStartTime").value=pad(sRaw.getHours())+":"+pad(sRaw.getMinutes());
  }
  if(typeof raw.color==="string"){
    dlgColor=normHex(raw.color)||null;
    if(dlgColorPicker && dlgColorPicker.set) dlgColorPicker.set(dlgColor);
  }
  refreshDlgColor();
  syncDialogRows();
  toast("内容を修正してから保存してください");
}

function purgeAllTrash(){
  if(!db.trash.length){ toast("ゴミ箱は空です"); return; }
  if(!confirm("ゴミ箱の"+db.trash.length+"件をすべて完全に削除します。元に戻せません。よろしいですか？")) return;
  db.trash=[];
  commitChange();
  toast("ゴミ箱を空にしました");
}

function purgeQuarantineItem(qid){
  db.quarantine=db.quarantine.filter(function(q){ return q.qid!==qid; });
  saveRaw(); render(); // 隔離はこの端末だけに置き、送らない（syncPayload）ので、「未送信の変更」にしない
}


function applyCompletion(it, source){
  if(source!=="auto") notePickDone(it); // 済んだ一手を、その日の欄に残すために覚える
  var log=logCompletion(it, source||"manual");
  var r=applyCompletionCore(it);
  r.log=log;
  if(!r.repeating || r.final) it.doneLog=log.id; // 「戻す」で記録も取り消せるよう、対応を残す
  return r;
}
/* 完了を記録する。EXPは期限より前に終えるほど多い。自動完了は記録だけでEXPは付けない */
function logCompletion(it, source){
  var now=new Date(), due=parseItemDate(it), hours=(due-now)/3600000, kind, exp;
  if(source==="auto"){ kind="auto"; exp=0; }
  else if(hours<0){ kind="late"; exp=5; }
  else if(hours<24){ kind="ontime"; exp=10; }
  else { kind="early"; exp=10+Math.min(40, 5*Math.floor(hours/24)); }
  // 自動完了の記録の id は、締切の id と、その回の締切日時で決まる値にする（2台で同じ締切を自動完了しても、記録が重複しないように）
  var cid=source==="auto" ? "auto:"+it.id+":"+due.toISOString() : "c"+now.getTime().toString(36)+Math.random().toString(36).slice(2,6);
  var c={id:cid, itemId:it.id, title:it.title,
         cat:it.cat||"その他", due:due.toISOString(), doneAt:now.toISOString(), lead:Math.round(hours*10)/10,
         kind:kind, exp:exp, src:source};
  if(isRepeating(it)) c.rep=true;
  db.completions.push(c);
  trimCompletions();
  return c;
}
function applyCompletionCore(it){
  delete it.pick; // 今日の一手の印は、完了（繰り返しなら次の回へ進む）で外す
  it.done=true; it.doneAt=new Date().toISOString();
  it.seq=(it.seq||0)+1; // 編集中の別の操作（開いたままの編集ダイアログ）と区別できるよう、版を進める
  if(it.rep&&it.rep!=="none"){
    // 繰り返しはカレンダー側で先の回まで展開しているため、ここでは複製しない。
    // 「この回だけ完了」にすると次回以降が消えるので、締切日を次回へ進める。
    // 自動完了のものは、しばらく開いていなかった場合に備えて「今より先の回」まで一度に進める
    // （1回ずつだと、1分ごとの確認のたびに進んで自動同期・通知が何度も走るため）
    var now=new Date();
    var ok=advanceRepeating(it);
    while(ok && it.autoComplete && parseItemDate(it)<now) ok=advanceRepeating(it);
    if(ok){
      it.done=false; delete it.doneAt;
      return {repeating:true, next:parseItemDate(it)};
    }
    return {repeating:true, final:true};
  }
  return {repeating:false};
}

/* 繰り返しの締切を1回分進める。取りやめた回(skip)は飛ばし、回数指定があれば残り回数も減らす。
   もう次の回が無い（最終回だった）ときは何も変えずに false を返す */
/* 毎月・毎年で基準日が29〜31日のとき、無い月は月末に丸める（アプリの nextOccurrence と同じ）ための RRULE の追加分。
   素の FREQ=MONTHLY は31日が無い月を飛ばすので、「基準日」と「月末」の早い方（BYSETPOS=1）を指定する。
   DTSTART は時刻つきなら UTC、終日なら日付で書くため、締切日との日数差 diff を引いて合わせる（build_ics.py と同じ計算） */

/* 次に来る回の締切。完了にし忘れて締切が過ぎている定期予定でも「今より先の回」を返す（表示用・元データは変えない）。
   回数指定を使い切っていれば null */
function upcomingDue(it){
  var c=Object.assign({},it), now=new Date(), guard=0;
  while(parseItemDate(c)<now && guard++<3000){ if(!advanceRepeating(c)) return null; }
  return parseItemDate(c);
}

function complete(it, cardEl){
  // 同期で一覧が差し替わっていると、渡された項目は古いことがある。いまの項目で完了させる
  it=db.items.find(function(x){ return x.id===it.id; });
  if(!it){ render(); return; }
  var before=totalExp();
  var wasToday=toLocalISO(parseItemDate(it))===toLocalISO(new Date());
  var r=applyCompletion(it, "manual");
  var bonus=wasToday?grantAllClearBonus():null; // 今日の締切を全部片付けたらボーナス
  var reward=rewardOf(r.log, before);
  if(bonus){ reward=rewardOf({exp:r.log.exp+bonus.exp, kind:r.log.kind}, before); reward.allClear=bonus.exp; }
  var sub;
  if(r.repeating) sub=r.final?"繰り返しの最終回をクリア":"次回は "+fmtDue(r.next,it.allDay);
  // データは先に保存する（演出中に閉じても完了は残る）。描き直しだけ演出のあとに回す
  save();
  scheduleAutoSync();
  var techo=techoStyle();
  // 手帳風でカードがあるときは、印が紙に着く時刻に合わせて鳴らす（動きがあるとき 0.04 秒、動きがないとき 0 秒）
  // 手帳風は「ぺたっ」（全部片付けた日は、あとで鳴らす皆済の音だけにして、同じ操作で2つ鳴らさない）。ゲーム風は今の「done」
  var nToday=bumpManualCount(); // 今日、自分で完了にした回数（この端末だけ・同期しない）
  if(!techo) playSfx("done");
  else if(!(reward.allClear && cardEl)) techoCompleteSfx(nToday, (cardEl && motionOn())?.04:0); // 皆済の印が出るとき（カードがあるとき）だけ、皆済の音に任せる
  var msg=techo
    ? (sub?"済。"+sub:"済の印を押しました")+"（+"+reward.gain+" EXP"+(reward.allClear?"・今日の締切は皆済":"")+(reward.levelUp?"・Lv."+reward.level+" に上がりました":"")+"）"
    : (sub?"完了。"+sub:"完了にしました")+"（EXP +"+reward.gain+(reward.allClear?"・本日のクエスト全クリア":"")+(reward.levelUp?"・Lv."+reward.level+" に上がりました":"")+"）";
  if(cardEl && techo){
    // 手帳風：帯は出さず、カードに「済」の印を押してから畳む。全部片付いた日は畳んだあとに「皆済」の印。
    // 動きを減らす設定のときも印は出す（動きなしで 0.4 秒見せてから、畳まずに一覧を描き直す）。消音中・電車の中でも手応えが画面に残る
    var after=function(){ render(); toast(msg); if(reward.allClear) playKaisai(reward.allClear, nToday); };
    stampCard(cardEl);
    if(motionOn()){
      foldCard(cardEl, after);
    } else {
      cardEl.querySelectorAll("button").forEach(function(b){ b.disabled=true; }); // 印を見せている間の二重操作を防ぐ
      setTimeout(after, 400);
    }
  } else if(cardEl && motionOn()){
    // 今日の全クリアは、達成の帯が閉じたあと（自動でもタップでも）続けて出す
    playQuestClear(it.title, reward, sub, reward.allClear?function(){ playAllClear(reward.allClear); }:null);
    foldCard(cardEl, render);
  } else {
    toast(msg);
    render();
  }
}

/* 完了の演出を使うか。設定でオフ、または端末側で「視差効果を減らす」なら使わない */
function motionOn(){
  if(db.settings.motion==="off") return false;
  return !(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
}
/* 演出を「手帳風」にしているか。動きの有無（motionOn）とは別に、言葉と印の見た目を手帳に寄せる */
function techoStyle(){ return db.settings.motion==="techo"; }

/* 手帳風の完了：カードに朱色の「済」の印を押す（畳むまでの間だけ見える） */
function stampCard(card){
  card.appendChild(h('<span class="done-stamp" aria-hidden="true">済</span>'));
}
/* 手帳風の全クリア：画面の中央に「皆済」の丸印を押す。タップでもすぐ閉じる */
function playKaisai(exp, count){
  playSfx("kaisai", {count:count}); // 皆済の印が出るのに合わせて「ぺたぺた…どん」（その日の完了の件数ぶん）
  var old=document.querySelector(".seal-pop"); if(old) old.remove();
  var el=h('<div class="seal-pop" role="status" aria-live="polite">'+
    '<div class="seal" aria-hidden="true"><span>皆済</span></div>'+
    '<p class="seal-cap">今日が締切のものは、すべて済みました<br><b class="num">+'+exp+' EXP</b></p></div>');
  var gone=false;
  function close(){ if(gone) return; gone=true; el.classList.add("out"); setTimeout(function(){ el.remove(); }, 260); }
  el.onclick=close; document.body.appendChild(el); setTimeout(close, 2200);
}

/* 画面の切り替え：中身を右から少しだけ（12px）滑らせながら表示する。
   進む・戻るで向きが変わったり大きく動いたりすると酔いやすいので、向きは常に同じ・距離は小さくする。
   動きは演出「なし」・視差効果を減らす設定で止まる（styles.css の .no-motion） */
function pageTransition(){
  main.classList.remove("page-in");
  // 動かないときはクラスを付けない（animationend が来ず残ると、あとで演出を戻した瞬間に動いてしまう）
  if(motionOn()){
    void main.offsetWidth; // 付け直しても動きが最初から始まるように、一度描画を確定させる
    main.classList.add("page-in");
  }
  playSfx(techoStyle()?"turn":"page");
}
main.addEventListener("animationend", function(e){
  if(e.target===main) main.classList.remove("page-in");
});

/* 繰り返し1回分だけ日付を進める。月・年単位は基準日(anchorDay)を保ち、
   その月に無い日(31日・2/29など)は月末に丸める。
   （setMonthのままだと 1/31 の翌月が 3/3 になってしまうため） */



/* 繰り返しのうち、指定日の回だけを取りやめる（データだけ。音・トーストと保存・描き直しは呼び手が行う）。
   取りやめたのが「次の回」そのものなら、締切を次の回へ進める（進めないと、取りやめたはずの回が一覧で締切として残り、過ぎると超過になるため）。
   最終回だったときは完了にして true を返す */
function skipOccurrenceQuiet(id, dateKey){
  var ended=false;
  db.items.forEach(function(i){
    // 繰り返しでない予定（元の回が「なし」になったあとの復元など）には、回の休みを付けない。次の回を求めても同じ日が返り、休みから抜けられず止まるため
    if(i.id!==id || !isRepeating(i)) return;
    if((i.skip||[]).indexOf(dateKey)<0) i.skip=(i.skip||[]).concat([dateKey]);
    if(toLocalISO(parseItemDate(i))===dateKey){
      delete i.pick;
      if(!advanceRepeating(i)){ i.done=true; i.doneAt=new Date().toISOString(); ended=true; }
    }
    i.seq=(i.seq||0)+1;
  });
  return ended;
}
function skipOccurrence(id, dateKey){
  var ended=skipOccurrenceQuiet(id, dateKey);
  save(); render();
  if(techoStyle()) playSfx("pita");
  toast(ended?dateKey+" の回を取りやめました（これが最終回でした）":dateKey+" の回を取りやめました");
  scheduleAutoSync();
}
/* 取りやめを元に戻す（データだけ。音・トーストと保存・描き直しは呼び手が行う）。
   取りやめた回が「次の回」だったために締切が先へ進んでいたら、その回へ締切を戻す（進んだままだと、戻した回が一覧に出ないため） */
function unskipOccurrenceQuiet(id, dateKey){
  db.items.forEach(function(i){
    if(i.id!==id) return;
    rewindToOccurrence(i, dateKey); // 休みを外す前に呼ぶ（key が休みに入っているかを見るため）
    i.skip=(i.skip||[]).filter(function(x){ return x!==dateKey; });
    i.seq=(i.seq||0)+1;
  });
}
/* 締切を、取りやめた回 key まで戻す（取りやめで進んだ分だけ。戻したら true）。休みに入っていない回（完了などで進んだ）は戻さない。
   戻すのは次の条件をすべて満たすときだけ：key が休みに入っている／未完了／締切が key より後／key が今日以降（古い休みを戻して急に超過にしない）／
   key から締切までの途中の回がすべて休みに入っている（進んだのは休みのせいで、完了のせいではない）。
   repCount を使っていた予定は、戻した回数ぶん残り回数を増やす */
function rewindToOccurrence(i, key){
  if(!isRepeating(i) || i.done) return false;
  if((i.skip||[]).indexOf(key)<0) return false;
  if(key < toLocalISO(new Date())) return false;
  var due=parseItemDate(i);
  if(!(toLocalISO(due)>key)) return false;
  var skip=i.skip, anchor=anchorDayOf(i), d=due, steps=0;
  do{
    d=prevOccurrence(d, i.rep, anchor); steps++;
    var k=toLocalISO(d);
    if(k===key) break;
    if(k<key || skip.indexOf(k)<0 || steps>5000) return false; // 途中に休みでない回がある（完了で進んだ）か、key と噛み合わない（5000 回で打ち切る）
  } while(true);
  var span=i.start?(due-new Date(i.start)):0;
  i.due=d.toISOString();
  if(i.start) i.start=new Date(d.getTime()-span).toISOString();
  if(i.repCount) i.repCount+=steps;
  return true;
}
function unskipOccurrence(id, dateKey){
  unskipOccurrenceQuiet(id, dateKey);
  save(); render();
  toast(dateKey+" の回を戻しました");
  scheduleAutoSync();
}
/* 「この回だけ別の日へ」で新しく作る予定 it に、元の回（mv = {id, key}）を付けて、その回を休みにする。
   元の繰り返しが無い・mv が無いときは何もしない */
function moveOccurrenceInto(it, mv){
  if(!mv || !db.items.some(function(x){ return x.id===mv.id && isRepeating(x); })) return null;
  it.fromRep=mv.id; it.fromRepKey=mv.key;
  return {key:mv.key, ended:skipOccurrenceQuiet(mv.id, mv.key)}; // ended は、元の繰り返しが最終回で完了になったか
}
/* "YYYY-MM-DD" を「M/D」にする（トーストの表示用） */
function keyMD(key){ return (+key.slice(5,7))+"/"+(+key.slice(8,10)); }
/* 「この回だけ別の日へ」で移した予定（fromRep・fromRepKey）の元の回を、まだ取りやめていれば戻す。
   未完了の予定だけ対象（完了した予定を消しても、元の回の休みは戻さない）。
   最終回を移したときは元の予定が完了になっている（締切はその回のまま、skip に key がある）。
   この形のときだけ、key が今日以降なら完了を外して未完了に戻す。
   最終回を手で完了にしたときは doneLog が付く（移した回の休みで完了になったときは付かない）ので、同じ形でも戻さない。
   戻したら {id, key}（取り消し・ゴミ箱からの復元で付け直すため）、戻さなければ null */
function unskipMovedFrom(item){
  if(!item || item.done || !item.fromRep || !item.fromRepKey) return null;
  var orig=db.items.filter(function(x){ return x.id===item.fromRep && isRepeating(x) && (x.skip||[]).indexOf(item.fromRepKey)>=0; })[0];
  if(!orig) return null;
  if(orig.done){
    // 休みで完了になった最終回だけ戻す（doneLog が無い）。手で完了にした回（doneLog あり）や、締切がその回でないもの（完了で進んだ等）は完了のまま
    if(orig.doneLog || toLocalISO(parseItemDate(orig))!==item.fromRepKey || item.fromRepKey<toLocalISO(new Date())) return null;
    orig.done=false;
    delete orig.doneAt;
  }
  unskipOccurrenceQuiet(item.fromRep, item.fromRepKey);
  return {id:item.fromRep, key:item.fromRepKey};
}
/* 移した予定の元の回（occ = {id, key}）が、いま画面に出ている（未完了で、締切がその回）か */
function occurrenceShownAgain(occ){
  var orig=db.items.filter(function(x){ return x.id===occ.id; })[0];
  return !!orig && !orig.done && occ.key>=toLocalISO(parseItemDate(orig));
}

