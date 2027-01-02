// 締切トラッカーの画面（app.js から分けたもの）：リンクからの操作・オフライン対応・更新の自動反映・起動（最後に読む）。即時関数で包まず、名前は全ファイルで共有する。
// 読み込み順は scripts/build.mjs の APP_SCRIPTS（index.html と同じ）。ファイルの先頭で実行する文は、読み込み順で前のファイルの名前しか使えない。
"use strict";

/* ========== リンクから直接.icsを書き出す ==========
   例: .../?export=all で開くと、未完了全件の.icsのダウンロードが始まる。
   Discordの添付を直接開くとiOSでは「照会カレンダー」になってしまうため、
   ファイルとして保存させる導線を用意する */
function handleExportParam(){
  var q=new URLSearchParams(location.search);
  var mode=q.get("export");
  if(!mode) return;
  setTimeout(function(){
    var list;
    if(mode==="rep") list=activeItems().filter(isRepeating).sort(sortByDue);
    else if(mode==="once") list=activeItems().filter(function(i){ return !isRepeating(i); }).sort(sortByDue);
    else list=activeItems().sort(sortByDue);
    if(!list.length){ toast("書き出す予定がありません"); return; }
    downloadIcsPreferWorker(list, "deadlines");
    var guide=h('<div class="sec bd-blue">'+
      '<h3>カレンダーへの入れ方</h3>'+
      '<p>1. 保存された <b>deadlines.ics</b> を開く（Safariの右上のダウンロードマーク、または「ファイル」アプリの中）<br>'+
      '2. 「カレンダーに追加」を選ぶ<br>'+
      '3. 同じ予定は上書きされるので、何度取り込んでも重複しません</p></div>');
    main.insertBefore(guide, main.firstChild);
    window.scrollTo(0,0);
  }, 600);
  // 履歴からパラメータを消し、再読み込みで二重に書き出さないようにする
  if(history.replaceState) history.replaceState(null,"",location.pathname);
}

/* ========== リンクから直接完了にする ==========
   例: .../?done=<締切のID> で開くと、その締切の完了確認を出す。
   Discordの通知にある「✅完了」リンクの行き先。確認なしでは完了にしない。
   他の端末で更新されていないか確かめるため、Cloudflareの自動取り込み(pullDone)が終わるのを
   最大4秒待ってから探す（待っても終わらなければ、この端末の内容で探す） */
function handleDoneParam(pullDone){
  var q=new URLSearchParams(location.search);
  var id=q.get("done");
  if(!id) return;
  // 履歴からパラメータを消し、再読み込みで二重に完了にしないようにする
  if(history.replaceState) history.replaceState(null,"",location.pathname);
  if(id.length>80) return; // IDはもっと短い。異常な値は無視する
  var waited=Promise.race([
    Promise.resolve(pullDone).catch(function(){}),
    new Promise(function(res){ setTimeout(res, 4000); })
  ]);
  waited.then(function(){
    var it=db.items.filter(function(i){ return i.id===id; })[0];
    if(!it){ toast("その予定が見つかりません。完了済みか、まだこの端末に同期されていない可能性があります"); return; }
    if(it.done){ toast("「"+it.title+"」はすでに完了しています"); return; }
    view="list"; render(); window.scrollTo(0,0);
    // 画面を描き終えてから確認を出す（confirm中に画面が空にならないように）
    setTimeout(function(){
      var rep=isRepeating(it);
      var msg="「"+it.title+"」を完了にしますか？\n締切："+fmtDue(parseItemDate(it), it.allDay)+
              (rep?"\n（繰り返しの今回の分を完了にして、次回へ進みます）":"");
      if(confirm(msg)) complete(it, null);
    }, 150);
  });
}

/* ホーム画面ショートカットからの起動(?action=add / ?action=week)を処理する */
function handleActionParam(){
  var q=new URLSearchParams(location.search);
  var action=q.get("action");
  if(!action) return;
  if(action==="week"){
    view="week"; render();
  } else if(action==="add"){
    setTimeout(function(){ openDialog(null); }, 300);
  }
  if(history.replaceState) history.replaceState(null,"",location.pathname);
}

/* ========== オフライン対応 ==========
   一度開いておけば、電波が悪い場所でもアプリの画面自体は開けるようにする。
   データはlocalStorageにあるので、この登録自体は失敗しても致命的ではない */
if("serviceWorker" in navigator && location.protocol!=="file:"){
  window.addEventListener("load", function(){
    navigator.serviceWorker.register("./service-worker.js").catch(function(){});
  });
}

/* ========== 更新の自動反映 ==========
   ホーム画面のアプリは古い画面を長く保持することがあるため、
   起動時と復帰時にサーバー側の更新を確認し、変わっていれば読み直す */
var APP_BUILD=null, _reloadPending=false;
function checkForUpdate(){
  if(location.protocol==="file:") return;
  // 見るのは index.html だけ（10分ごとと、アプリに戻るたびに読むので、通信量を小さくする）。配信する index.html の build-stamp には、
  // スクリプトとスタイルの内容のハッシュが入っている（対象は scripts/build.mjs の STAMP_SOURCES）ので、どれかが変われば気づける。
  // ルートのファイルをそのまま開いているとき（手元での確認など）は、build-stamp が dev のままなので気づけない
  fetch(location.pathname+"?_="+Date.now(),{cache:"no-store"}).then(function(res){ return res.ok?res.text():null; })
    .then(function(html){
      if(!html) return;
      var m=html.match(/<meta name="build-stamp" content="([^"]*)">/);
      var build=(m?m[1]:"")+"/"+html.length; // 長さは、build-stamp が無いページが返ったときのため
      if(APP_BUILD===null){ APP_BUILD=build; return; }
      if(build!==APP_BUILD){
        APP_BUILD=build;
        if(editingBusy()){
          if(!_reloadPending){ _reloadPending=true; toast("新しい版があります。入力が終わったら読み直します"); }
        } else {
          toast("新しい版が見つかりました。読み直します…");
          setTimeout(function(){
            if(editingBusy()){
              if(!_reloadPending){ _reloadPending=true; toast("新しい版があります。入力が終わったら読み直します"); }
              return;
            }
            location.reload();
          },1200);
        }
      }
    })
    .catch(function(){});
}
document.addEventListener("visibilitychange",function(){
  runDeferredRefresh();
  if(document.hidden){ flushAutoSync(true); return; } // 閉じる前に、待っている自動同期を送る
  checkForUpdate();
  if(Date.now()-_lastRefreshAt>=30000) refreshThenAutoComplete(true); // 前回の確認から30秒以上たっていれば、読み終えるまで待たせる
});
/* ほかのタブがデータを保存したとき、このタブ自身に未送信の変更が無ければ読み直して画面をそろえる（#244） */
var _deferStorageReload=false;
window.addEventListener("storage",function(e){
  if(!e || e.key!==KEY || !e.newValue) return;
  if(_tabEdited) return;
  if(editingBusy()){ _deferStorageReload=true; return; }
  load(e.newValue);
  softRender();
});

/* 定期的な再描画。入力欄を操作中や設定タブを開いているときは、
   打ちかけの内容(検索語・トークンなど)が消えないよう描画を見送る */
/* 入力中は描き直さない（打ちかけの文字が消えるため）。入力欄から離れたときに、止めていた描き直しを行う */
var renderAfterInput=false;
function softRender(){
  var a=document.activeElement;
  if(view==="set") return;
  // プルダウン・日付・時刻の選択を開いている間と、「別の日へ」の欄を使っている間も、入力中と同じに扱う
  var picking=main.querySelector('.msel-btn[aria-expanded="true"],.mdate-btn[aria-expanded="true"]');
  if(picking || (a && main.contains(a) && (/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) || a.closest(".move-row")))){ renderAfterInput=true; return; }
  renderAfterInput=false;
  var restore=rememberUi();
  render();
  restore();
}
var CARD_TOGGLES=".more-btn,.done-summary,.memo-more"; // カードの中の、開け閉めするボタン（「…」・完了した券・チェックの続き）
var FOCUSABLE="button,a[href],input,select,textarea,[tabindex]";
/* 描き直しの前に、カードで開いているものとフォーカスの場所を覚え、描き直したあとに戻す関数を返す。
   「…」は開いたままにできるので、入力中のように描き直しを止めると、残り時間がいつまでも古いままになる */
function rememberUi(){
  // 画面のカード。同じ予定のカードが複数出る（定期予定の先の回など）ので、「id#何枚目か」で見分ける
  function cards(){
    var seen=Object.create(null), out=Object.create(null);
    main.querySelectorAll(".card[data-id]").forEach(function(c){
      var id=c.getAttribute("data-id"); seen[id]=(seen[id]||0)+1; out[id+"#"+seen[id]]=c;
    });
    return out;
  }
  function isOpen(b){ return b.hidden || b.getAttribute("aria-expanded")==="true"; } // 「ほか N 件」は、開くとボタンのほうが隠れる
  function nameOf(el){ return el.tagName+" "+(el.getAttribute("aria-label")||el.textContent); }

  var before=cards(), opened=[];
  Object.keys(before).forEach(function(k){
    before[k].querySelectorAll(CARD_TOGGLES).forEach(function(b,i){ if(isOpen(b)) opened.push({card:k, i:i}); });
  });

  // フォーカスは「どのカードの（カードの外なら画面全体の）、何番目の要素か」で覚える。画面に無ければ -1
  var active=document.activeElement;
  var focusCard=Object.keys(before).filter(function(k){ return before[k].contains(active); })[0]||null;
  function focusables(map){ var box=focusCard?map[focusCard]:main; return box?box.querySelectorAll(FOCUSABLE):[]; }
  var focusIndex=Array.prototype.indexOf.call(focusables(before), active), focusName=focusIndex>=0?nameOf(active):"";

  return function(){
    var after=cards();
    opened.forEach(function(o){
      var b=after[o.card] && after[o.card].querySelectorAll(CARD_TOGGLES)[o.i];
      if(b && !isOpen(b)) b.onclick(); // click() だと、押したときの音が毎分鳴る
    });
    var el=focusables(after)[focusIndex];
    if(el && nameOf(el)===focusName) el.focus({preventScroll:true}); // 並びが変わって別のものになっていたら、動かさない
  };
}
main.addEventListener("focusout",function(){
  if(renderAfterInput) setTimeout(softRender,0);
  setTimeout(runDeferredRefresh,0);
});

/* ========== 起動 ========== */
var _tabs=Array.prototype.slice.call(document.querySelectorAll(".tab"));
_tabs.forEach(function(t, idx){
  t.onclick=function(){ view=t.dataset.view; window.scrollTo(0,0); render(); };
  t.addEventListener("keydown", function(e){
    var next=-1;
    if(e.key==="ArrowRight") next=(idx+1)%_tabs.length;
    else if(e.key==="ArrowLeft") next=(idx-1+_tabs.length)%_tabs.length;
    else if(e.key==="Home") next=0;
    else if(e.key==="End") next=_tabs.length-1;
    if(next<0) return;
    e.preventDefault();
    var target=_tabs[next];
    view=target.dataset.view; window.scrollTo(0,0); render();
    target.focus();
  });
});
document.getElementById("gearBtn").onclick=function(){ view=(view==="set")?"list":"set"; window.scrollTo(0,0); render(); };
document.getElementById("themeBtn").onclick=function(){
  var next=THEMES[(THEMES.indexOf(currentTheme())+1)%THEMES.length];
  setTheme(next); render(); toast("テーマ："+THEME_NAMES[next]);
};
document.getElementById("fabAdd").onclick=function(){ openDialog(null); };
load(); migrateLegacyTheme(); applyTheme();
forgetLegacySettings();
render();
handleExportParam();
handleActionParam();
setInterval(function(){ if(!_refreshing && _srvState!=="loading") autoCompleteOverdueItems(); softRender(); }, 60000); // 残り時間の更新とあわせて自動完了も確認（取り込み中は待つ）
checkForUpdate();
var _pullDone=refreshThenAutoComplete(true); // 他の端末の更新の取り込み → 自動完了 の順
handleDoneParam(_pullDone);
setInterval(function(){ checkForUpdate(); runDeferredRefresh(); }, 10*60000); // 10分ごとに更新を確認
setInterval(function(){ refreshThenAutoComplete(); }, 10*60000); // 10分ごとに保存先の新しい内容を確認
