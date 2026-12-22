// 締切トラッカーの画面（app.js から分けたもの）：WebClass の成績表 CSV の取り込みの画面。即時関数で包まず、名前は全ファイルで共有する。
// 読み込み順は scripts/build.mjs の APP_SCRIPTS（index.html と同じ）。ファイルの先頭で実行する文は、読み込み順で前のファイルの名前しか使えない。
"use strict";

/* ========== WebClass の成績表 CSV の取り込み ==========
   読み取りと対応づけは webclass-import.js（DTWebClass）。CSV の中身は端末の中だけで処理し、サーバーには送らない */
/* CSV を選んで、読み取り → 締切の候補のプレビューまで。よく使うものの欄のボタンから呼ぶ。
   input は1つだけ作って body に置く（節の描き直しで要素が消えても、ファイル選択を開けるように） */
var _wcFileInput=null;
function pickWebclassCsv(){
  if(!_wcFileInput){
    _wcFileInput=h('<input type="file" accept=".csv,text/csv" hidden>');
    _wcFileInput.onchange=function(){
      var input=_wcFileInput, f=input.files && input.files[0]; input.value="";
      if(!f) return;
      if(f.size>WC.WC_MAX_BYTES){ toast("ファイルが大きすぎます（2MB まで）"); return; }
      f.arrayBuffer().then(function(buf){
        var r=WC.wcParse(WC.wcDecode(new Uint8Array(buf)));
        if(!r.entries.length){ toast("取り込める行がありませんでした"); return; }
        openWebclassPreview(r);
      }).catch(function(e){ toast(e && e.message ? e.message : "この CSV は読み込めませんでした"); });
    };
    document.body.appendChild(_wcFileInput);
  }
  _wcFileInput.click();
}
/* 設定の節は、除外リストが1件以上あるときだけ出す（0件なら節ごと出さない）。取り込みの操作は「よく使うもの」の欄にある */
function webclassSection(){
  var n=db.wcExcluded.length;
  if(!n) return null;
  var el=h('<div class="sec"><h3>WebClass の除外リスト</h3><p class="note wc-ex-note">次回から出さない項目：'+n+'件 </p></div>');
  var clr=h('<button class="act">除外リストを空にする</button>');
  clr.onclick=function(){
    if(!confirm("除外リスト（"+n+"件）を空にします。次に CSV を読むと、選ばなかった項目もまた出ます。よろしいですか？")) return;
    db.wcExcluded=[]; save(); scheduleAutoSync(); render(); toast("除外リストを空にしました");
  };
  el.querySelector(".wc-ex-note").appendChild(clr);
  return el;
}
/* 取り込みの状況（Worker の /api/webclass/summary）を、設定に出す行 [{text, cls}] にする（app-settings.js の cfCheckButton に渡す） */
function wcSummaryLines(j){
  if(!j || !j.state || j.state==="none") return [{text:"まだ取り込んでいません。"}];
  var last=j.lastTryAt ? fmtNotifyAt(j.lastTryAt) : "記録なし", lastFull=j.lastOkAt ? fmtNotifyAt(j.lastOkAt) : "まだありません";
  var out=[];
  if(j.state==="failed") out.push({cls:"notify-fail", text:"取り込めていません（最後に試した日時："+last+"）"});
  else out.push({text:"最後の取り込み："+last+(j.state==="partial" ? "（一部だけ。残りは次の回に読み取ります）" : "（すべて読み取れました）")});
  if(j.state!=="ok") out.push({text:"最後にすべて読み取れた日時："+lastFull});
  out.push({text:"今学期の取り込み済み："+(j.items||0)+"件"});
  (Array.isArray(j.failures) ? j.failures : []).forEach(function(f){
    out.push({cls:"notify-fail", text:f.text+"（"+fmtNotifyAt(f.since)+" から "+f.count+"回）"});
  });
  return out;
}
/* WebClass 自動取り込み（拡張機能 → Worker API）で取り込む種類・ジャンル・条件をページ側で調整する */
function webclassSyncSettingsSection(){
  var cfg=cleanWcConfig(db.wcConfig);
  db.wcConfig=cfg;
  var el=h('<div class="sec"><h3>WebClass 自動取り込みの設定</h3>'+
    '<p class="note-m mb-10">ブラウザ拡張から同期するときに取り込む種類・ジャンル（カテゴリ）・条件を調整できます（変更後に同期すると、次回の取り込みから反映されます）。</p>'+
    (CF===true?'<div class="wc-cfg-sub">取り込みの状況</div><div class="row wc-sum-row"></div><div class="notify-log mb-10" role="status"></div>':'')+
    '<div class="wc-cfg-sub">取り込む種類と割り当てジャンル</div>'+
    '<div class="wc-cfg-kinds"></div>'+
    '<div class="wc-cfg-sub">取り込む条件</div>'+
    '<div class="wc-cfg-opts"></div>'+
    '<div class="row mt-10 wc-cfg-reset"></div></div>');
  if(CF===true) el.querySelector(".wc-sum-row").appendChild(cfCheckButton("取り込みの状況を確かめる", "/webclass/summary", el.querySelector(".notify-log"), wcSummaryLines));

  var catChoices=db.categories.slice();
  ["課題","提出物","資料"].forEach(function(c){ if(catChoices.indexOf(c)<0) catChoices.push(c); });
  WC_SYNC_KINDS.forEach(function(k){
    var curCat=cfg.cats[k];
    if(curCat && catChoices.indexOf(curCat)<0) catChoices.push(curCat);
  });

  var kindsBox=el.querySelector(".wc-cfg-kinds");
  WC_SYNC_KINDS.forEach(function(k, idx){
    var labelId="wcCfgKind-"+idx;
    var row=h('<div class="cat-row"><label class="wc-cfg-kind"><input type="checkbox" class="cb"><span id="'+labelId+'">'+escHtml(k)+'</span></label></div>');
    var cb=row.querySelector("input");
    cb.checked=cfg.kinds[k]!==false;
    cb.onchange=function(){
      db.wcConfig.kinds[k]=cb.checked;
      save(); scheduleAutoSync(); toast("WebClass 取り込み設定を更新しました");
    };
    var sel=h('<select class="w-max160"></select>');
    if(k==="その他"){
      var autoOpt=document.createElement("option");
      autoOpt.value=""; autoOpt.textContent="自動（締切あり:課題／なし:資料）";
      sel.appendChild(autoOpt);
    }
    catChoices.forEach(function(c){
      var opt=document.createElement("option");
      opt.value=c; opt.textContent=c;
      sel.appendChild(opt);
    });
    sel.value=cfg.cats[k]||"";
    sel.onchange=function(){
      db.wcConfig.cats[k]=sel.value;
      save(); scheduleAutoSync(); toast("WebClass 取り込み設定を更新しました");
    };
    row.appendChild(sel);
    enhanceSelect(sel,{labelledby:labelId});
    kindsBox.appendChild(row);
  });

  var optsBox=el.querySelector(".wc-cfg-opts");
  var addOpt=function(label, sub, checked, onChange){
    var row=h('<label class="chk-auto"><input type="checkbox" class="cb cb-top"><span>'+escHtml(label)+
      (sub?'<br><span class="note">'+escHtml(sub)+'</span>':'')+'</span></label>');
    var cb=row.querySelector("input");
    cb.checked=!!checked;
    cb.onchange=function(){
      onChange(cb.checked);
      save(); scheduleAutoSync(); toast("WebClass 取り込み設定を更新しました");
    };
    optsBox.appendChild(row);
  };
  addOpt("締切がない項目（教材資料など）も取り込む","オフにすると締切なしの項目は登録しません（オン時は仮日付＋完了として登録）", cfg.noDue!=="skip", function(v){ db.wcConfig.noDue=v?"done":"skip"; });
  addOpt("初回から提出済みの項目も取り込む","オンのときは提出済みの課題も完了として登録します", cfg.importSubmitted!==false, function(v){ db.wcConfig.importSubmitted=v; });
  addOpt("WebClass で提出済みになったら自動で完了にする","", cfg.autoComplete!==false, function(v){ db.wcConfig.autoComplete=v; });
  addOpt("タイトルに「自習用」を含む項目を取り込まない","", cfg.skipSelfStudy===true, function(v){ db.wcConfig.skipSelfStudy=v; });
  addOpt("タイトル・科目名に「任意」を含む項目を取り込まない","", cfg.skipOptional===true, function(v){ db.wcConfig.skipOptional=v; });

  var resetBtn=h('<button type="button" class="act">初期設定に戻す</button>');
  resetBtn.onclick=function(){
    if(!confirm("WebClass 自動取り込みの設定を初期値に戻します。よろしいですか？")) return;
    db.wcConfig=defaultWcConfig();
    save(); scheduleAutoSync(); render(); toast("初期設定に戻しました");
  };
  el.querySelector(".wc-cfg-reset").appendChild(resetBtn);
  return el;
}
var WC_FILTERS=[["all","すべて"],["open","期限内"],["over","期限切れ"],["done","提出済み"],["self","自習用"],["nodue","締切なし"]];
function wcMatch(row,f,now){
  var e=row.e;
  if(f==="open") return !e.noDue && e.due>=now;
  if(f==="over") return !e.noDue && e.due<now && !e.submitted;
  if(f==="done") return e.submitted;
  if(f==="self") return e.selfStudy;
  if(f==="nodue") return e.noDue;
  return true;
}
/* プレビュー。読んだ候補をカードで並べ、選んだものだけを「取り込む」で登録する */
function openWebclassPreview(parsed){
  var now=new Date();
  var rows=WC.wcPlan(parsed.entries, db.items, db.wcExcluded, now).filter(function(r){ return r.state!=="registered"; });
  var sel=rows.map(function(r){ return r.selected; });
  var state={filter:"all", q:"", showEx:false, sort:"csv"};
  var dlg=h('<dialog class="wc-dlg paper"><div class="dlg-in">'+
    '<h2>WebClass の CSV から取り込む</h2>'+
    '<p class="wc-sum note"></p>'+
    '<div class="wc-tools"><div class="row wc-filters"></div><div class="wc-sort-row"><span class="wc-sort-l" id="wcSortLabel">並び順</span><select class="wc-sort">'+
    '<option value="csv">CSVの順（既定）</option><option value="dueAsc">締切が近い順</option><option value="dueDesc">締切が遠い順</option><option value="title">教材名順</option><option value="course">コース名順</option></select></div>'+
    '<input type="search" class="wc-q" placeholder="教材名・コース名で絞り込む" aria-label="教材名・コース名で絞り込む">'+
    '<div class="row wc-bulk"><button type="button" class="act" data-bulk="1">表示中を全部選ぶ</button><button type="button" class="act" data-bulk="0">表示中を全部外す</button>'+
    '<label class="wc-ex"><input type="checkbox"> 除外した項目も表示</label></div></div>'+
    '<div class="wc-list" role="list"></div>'+
    '<div class="dlg-acts"><button type="button" class="btn" data-act="cancel">やめる</button><button type="button" class="btn fill" data-act="go">取り込む</button></div>'+
    '</div></dialog>');
  enhanceSelect(dlg.querySelector(".wc-sort"),{labelledby:"wcSortLabel"});
  var list=dlg.querySelector(".wc-list"), sum=dlg.querySelector(".wc-sum"), goBtn=dlg.querySelector('[data-act="go"]');
  WC_FILTERS.forEach(function(f){
    var c=h('<button type="button" class="chip">'+f[1]+'</button>');
    c.setAttribute("aria-pressed", f[0]===state.filter?"true":"false");
    c.onclick=function(){ state.filter=f[0]; dlg.querySelectorAll(".wc-filters .chip").forEach(function(x){ x.setAttribute("aria-pressed","false"); }); c.setAttribute("aria-pressed","true"); draw(); };
    dlg.querySelector(".wc-filters").appendChild(c);
  });
  dlg.querySelector(".wc-q").oninput=function(){ state.q=WC.wcNorm(this.value).toLowerCase(); draw(); };
  dlg.querySelector(".wc-sort").onchange=function(){ state.sort=this.value; draw(); };
  dlg.querySelector(".wc-ex input").onchange=function(){ state.showEx=this.checked; draw(); };
  function visible(){
    var out=[];
    rows.forEach(function(r,i){
      if(r.state==="excluded" && !state.showEx) return;
      if(!wcMatch(r,state.filter,now)) return;
      if(state.q && WC.wcNorm(r.e.course+" "+r.e.title).toLowerCase().indexOf(state.q)<0) return;
      out.push(i);
    });
    return out;
  }
  dlg.querySelectorAll("[data-bulk]").forEach(function(b){
    b.onclick=function(){ var on=b.getAttribute("data-bulk")==="1"; visible().forEach(function(i){ if(!rows[i].e.noDue) sel[i]=on; }); draw(); };
  });
  function counts(){
    var picked=0, rest=0;
    rows.forEach(function(r,i){ if(sel[i]) picked++; else if(r.state!=="excluded") rest++; });
    return {picked:picked, rest:rest};
  }
  function draw(){
    var idx=visible(), c=counts(), groups=[], byCourse={};
    sum.textContent="候補 "+rows.filter(function(r){ return r.state!=="excluded"; }).length+"件（表示中 "+idx.length+"件）・選んだもの "+c.picked+"件";
    goBtn.textContent=c.picked?("取り込む（"+c.picked+"件）"):"取り込む";
    if(state.sort!=="csv"){
      var sorted=WC.wcSortRows(idx.map(function(i){ return {e:rows[i].e, index:i}; }),state.sort);
      idx=sorted.map(function(r){ return r.index; });
    }
    idx.forEach(function(i){ var k=rows[i].e.course; if(!byCourse[k]){ byCourse[k]=[]; groups.push(k); } byCourse[k].push(i); });
    list.textContent="";
    if(!idx.length){ list.appendChild(h('<p class="note">表示する項目はありません。</p>')); return; }
    if(state.sort!=="csv" && state.sort!=="course"){
      idx.forEach(function(i){ list.appendChild(wcCard(rows[i],i)); });
      return;
    }
    groups.forEach(function(course){
      var g=h('<section class="wc-group"><div class="wc-ghead"><h3></h3><button type="button" class="act">全部選ぶ</button><button type="button" class="act">全部外す</button></div></section>');
      g.querySelector("h3").textContent=rows[byCourse[course][0]].e.courseName;
      var gb=g.querySelectorAll(".wc-ghead .act");
      gb[0].onclick=function(){ byCourse[course].forEach(function(i){ if(!rows[i].e.noDue) sel[i]=true; }); draw(); };
      gb[1].onclick=function(){ byCourse[course].forEach(function(i){ sel[i]=false; }); draw(); };
      byCourse[course].forEach(function(i){ g.appendChild(wcCard(rows[i], i)); });
      list.appendChild(g);
    });
  }
  function wcCard(r,i){
    var e=r.e, flags=WC.wcFlags(e,now);
    if(r.state==="changed") flags.unshift("締切が変更");
    if(r.state==="excluded") flags.unshift("除外済み");
    var when=e.noDue?"":(fmtDue(e.due,false)+"・"+wcRemain(e.due,now)); // 締切なしは目印だけで示す
    var card=h('<label class="wc-card" role="listitem"><input type="checkbox"><span class="wc-body"><span class="wc-title"></span>'+
      '<span class="wc-meta"><span class="wc-course"></span><span class="wc-when"></span><span class="wc-flags"></span></span></span></label>');
    var cb=card.querySelector("input");
    cb.checked=!!sel[i]; cb.disabled=e.noDue;
    if(e.noDue) card.classList.add("off");
    cb.onchange=function(){ sel[i]=cb.checked; var c=counts(); goBtn.textContent=c.picked?("取り込む（"+c.picked+"件）"):"取り込む";
      sum.textContent=sum.textContent.replace(/選んだもの \d+件/,"選んだもの "+c.picked+"件"); };
    card.querySelector(".wc-title").textContent=e.title;
    card.querySelector(".wc-course").textContent=state.sort!=="csv" && state.sort!=="course"?e.courseName:"";
    card.querySelector(".wc-when").textContent=when+(r.state==="changed"?"（今の締切："+fmtDue(new Date(r.item.due),false)+"）":"");
    var fl=card.querySelector(".wc-flags");
    flags.forEach(function(f){ var b=document.createElement("span"); b.className="wc-flag"+(f==="期限切れ"||f==="締切が変更"?" warn":""); b.textContent=f; fl.appendChild(b); });
    return card;
  }
  dlg.querySelector('[data-act="cancel"]').onclick=function(){ dlg.close(); };
  goBtn.onclick=function(){
    var c=counts();
    if(!c.picked && !c.rest){ dlg.close(); return; }
    var newCount=0, updateCount=0;
    rows.forEach(function(r,i){ if(sel[i]&&!r.e.noDue){ if(r.item) updateCount++; else newCount++; } });
    var confirmParts=[]; if(newCount) confirmParts.push("新しく登録 "+newCount+"件"); if(updateCount) confirmParts.push("締切を更新 "+updateCount+"件");
    if(!confirm((confirmParts.length?confirmParts.join("・")+"します。":"登録・更新する項目はありません。")+(c.rest?"\n選ばなかった "+c.rest+"件は、次回から出しません。":"")+"\nよろしいですか？")) return;
    var out=webclassApply(rows, sel, now);
    dlg.close();
    toast("WebClass から "+out.added+"件を登録"+(out.updated?"・"+out.updated+"件の締切を更新":"")+"しました"+(out.skipped?"。"+out.skipped+"件は他の端末ですでに登録・削除済みのため飛ばしました":"")+
      (out.startDropped.length?"。"+startDropNote(out.startDropped):""));
  };
  dlg.addEventListener("close",function(){ dlg.remove(); runDeferredRefresh(); });
  document.body.appendChild(dlg);
  draw();
  dlg.showModal();
}
function wcRemain(due,now){
  if(due<now){ var od=daysBetween(due,now); return od?od+"日超過":"期限切れ"; }
  var n=daysBetween(now,due);
  return n===0?"今日":n===1?"明日":"あと"+n+"日";
}
/* 選んだものを登録（締切が変わったものは既存の締切の日時を更新）し、選ばなかったものを除外リストに入れる */
function webclassApply(rows, sel, now){
  var added=0, updated=0, startDropped=[], plan=WC.wcApplyPlan(rows,sel,db.items,db.wcExcluded,toLocalISO(now));
  plan.update.forEach(function(u){var it=db.items.find(function(x){return x.id===u.id;}); if(it){
    if(dropStartAfterDue(it, u.due)) startDropped.push(it.title);
    it.due=u.due;it.wcDue=u.wcDue;it.seq=(it.seq||0)+1;updated++;
  }else plan.skipped++;});
  plan.add.forEach(function(e){var id="d"+Date.now().toString(36)+Math.random().toString(36).slice(2,6)+added.toString(36);db.items.push(WC.wcToItem(e,id,now));added++;});
  if(added && db.categories.indexOf(WC.WC_CAT)<0) db.categories.push(WC.WC_CAT); // 取り込むカテゴリーが無ければ足す
  db.wcExcluded=plan.excluded;
  save(); scheduleAutoSync(); render();
  return {added:added, updated:updated, skipped:plan.skipped, startDropped:startDropped};
}
