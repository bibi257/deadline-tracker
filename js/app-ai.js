// 締切トラッカーの画面：AI が足した未確認の予定を、写真・メッセージごとにまとめて確認する（docs/PHOTO-IMPORT.md）。即時関数で包まず、名前は全ファイルで共有する。
// 読み込み順は scripts/build.mjs の APP_SCRIPTS（index.html と同じ）。ファイルの先頭で実行する文は、読み込み順で前のファイルの名前しか使えない。
"use strict";

/* 未確認の予定を、元のメッセージ（dmid）ごとに分ける。1件だけのものは、カードの「確認する」で足りるので入れない。
   1つの写真から作った予定は同じ dmid を持つ。どの組も、日付の早い順 */
function aiGroups(items){
  var by=Object.create(null), out=[];
  items.forEach(function(it){
    if(!it.unverified || it.done || typeof it.dmid!=="string") return;
    if(!by[it.dmid]){ by[it.dmid]=[]; out.push(by[it.dmid]); }
    by[it.dmid].push(it);
  });
  out=out.filter(function(g){ return g.length>1; });
  out.forEach(function(g){ g.sort(sortByDue); });
  return out;
}
/* 予定の日時：「1/4（月） 21:00 〜 1/5（火） 1:00」。同じ日の時間帯は日付を1つにする */
function aiWhen(it){
  var d=parseItemDate(it);
  if(isTimeBlock(it)) return fmtDay(d)+" "+fmtTime(new Date(it.start))+"〜"+fmtTime(d);
  return (it.start?fmtDue(new Date(it.start),it.allDay)+" 〜 ":"")+fmtDue(d,it.allDay);
}
/* 一覧の上に出すお知らせ。組ごとに1行。無ければ null */
function aiGroupNotice(){
  var groups=aiGroups(db.items);
  if(!groups.length) return null;
  var el=h('<section class="ai-groups" aria-label="AIが追加した未確認の予定"></section>');
  groups.forEach(function(g){
    var row=h('<div class="ai-group"><span></span><button type="button" class="btn">まとめて確認</button></div>');
    row.querySelector("span").textContent="「"+g[0].title+"」など"+g.length+"件が未確認です"; // 題名は、いちばん早い予定のもの
    var btn=row.querySelector("button");
    btn.setAttribute("aria-label","まとめて確認: 「"+g[0].title+"」など"+g.length+"件");
    btn.onclick=function(){ openAiGroup(g[0].dmid); };
    el.appendChild(row);
  });
  return el;
}
/* 1組の確認の画面。チェックを外したものは削除（ゴミ箱へ）、残りは確認済みにする */
function openAiGroup(dmid){
  var group=aiGroups(db.items).filter(function(g){ return g[0].dmid===dmid; })[0];
  if(!group) return;
  var seqs=group.map(function(it){ return it.seq||0; }), boxes=[];
  var dlg=h('<dialog class="wc-dlg paper" aria-labelledby="aiGroupTitle"><div class="dlg-in">'+
    '<h2 id="aiGroupTitle">AIの追加をまとめて確認</h2>'+
    '<p class="note">チェックを付けたものを確定し、外したものを削除します。元の写真やメッセージと見比べて、違うものは「直す」で開いてください。</p>'+
    '<div class="wc-list" role="list"></div>'+
    '<div class="dlg-acts"><button type="button" class="btn" data-act="cancel">やめる</button><button type="button" class="btn fill" data-act="go"></button></div>'+
    '</div></dialog>');
  var go=dlg.querySelector('[data-act="go"]');
  function split(){ return {keep:group.filter(function(it,i){ return boxes[i].checked; }), drop:group.filter(function(it,i){ return !boxes[i].checked; })}; }
  function label(){ var s=split(); go.textContent=(s.keep.length?s.keep.length+"件を確定":"")+(s.keep.length&&s.drop.length?"・":"")+(s.drop.length?s.drop.length+"件を削除":""); }
  /* 開いたときから変わったか：消えた・内容が変わった（seq）・ほかで確認済みや完了になった（#269） */
  function changed(it,i){
    var cur=db.items.find(function(x){ return x.id===it.id; });
    return !cur || (cur.seq||0)!==seqs[i] || !cur.unverified || !!cur.done;
  }
  group.forEach(function(it){
    var row=h('<div class="ai-gitem" role="listitem"><label><input type="checkbox" checked><span class="wc-body"><b class="ai-gwhen num"></b><span class="wc-title"></span><span class="note ai-gev"></span></span></label><button type="button" class="act">直す</button></div>');
    row.querySelector(".ai-gwhen").textContent=aiWhen(it);
    row.querySelector(".wc-title").textContent=it.title;
    // 確度が高くないものと補足は、見落とさないように根拠と並べて出す
    row.querySelector(".ai-gev").textContent=[it.conf==="high"?"":"確度 "+(CONF_LABEL[it.conf]||"不明"), it.ev?"根拠："+it.ev:"", it.aiNote||""].filter(Boolean).join("・");
    var box=row.querySelector("input"), fix=row.querySelector("button");
    boxes.push(box);
    box.onchange=label;
    fix.setAttribute("aria-label","直す: "+aiWhen(it)+" "+it.title);
    fix.onclick=function(){
      dlg.close();
      openDialog(it, { onClose: function(){ openAiGroup(dmid); } });
    };
    dlg.querySelector(".wc-list").appendChild(row);
  });
  label();
  dlg.querySelector('[data-act="cancel"]').onclick=function(){ dlg.close(); };
  go.onclick=function(){
    var s=split();
    // 開いている間に、同期や別の画面で変わっていたら、見た内容と違うものを確定しない
    if(group.some(changed)){
      dlg.close(); render(); toast("予定が変わっていたため、確定しませんでした。もう一度確かめてください"); return;
    }
    var pushed=Math.min(db.trash.length, Math.max(0, db.trash.length+s.drop.length-TRASH_MAX));
    if(s.drop.length && !confirm("チェックを外した "+s.drop.length+"件を削除します。"+(pushed?"\nゴミ箱がいっぱいなので、古い "+pushed+"件は完全に消えます。":"")+"\nよろしいですか？")) return;
    settleAiGroup(s.keep, s.drop);
    dlg.close();
    toast((s.keep.length?s.keep.length+"件を確定しました":"")+(s.keep.length&&s.drop.length?"。":"")+(s.drop.length?s.drop.length+"件を削除しました（ゴミ箱から戻せます）":""));
  };
  dlg.addEventListener("close",function(){ dlg.remove(); setTimeout(runDeferredRefresh,0); });
  document.body.appendChild(dlg);
  dlg.showModal();
}
function settleAiGroup(keep, drop){
  keep.forEach(function(k){
    var it=db.items.find(function(x){ return x.id===k.id; });
    if(!it) return;
    delete it.unverified;
    // 版を進める：開いたままの編集の画面が、古い内容で上書きしないようにする（editConflict）
    it.seq=(it.seq||0)+1;
  });
  drop.forEach(function(d){
    var idx=db.items.findIndex(function(x){ return x.id===d.id; });
    if(idx>=0) moveToTrash(idx);
  });
  commitChange();
}
