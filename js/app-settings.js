// 締切トラッカーの画面（app.js から分けたもの）：設定画面・版の表示・世代バックアップ・通知の記録・購読用 URL。即時関数で包まず、名前は全ファイルで共有する。
// 読み込み順は scripts/build.mjs の APP_SCRIPTS（index.html と同じ）。ファイルの先頭で実行する文は、読み込み順で前のファイルの名前しか使えない。
"use strict";

/* サーバー上のindex.htmlを取り直し、ビルドスタンプを比較して表示する */
/* 画面に出す版：「2026-10-31 08:00 v3.1」。日時は build-stamp の先頭、v の後ろは app-version。
   build-stamp の中のハッシュ（[d21065ddfb]）は、最新版かの比較と、ビルドの特定にだけ使い、表には出さない（マウスを載せたときの title に出す） */
function versionInfo(stamp, version){
  var m=/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2})(?:\s+\[([0-9a-f]+)\])?/.exec(stamp||"");
  if(!m) return {label:stamp||"不明", build:""};
  return {label:m[1]+(version?" v"+version:""), build:m[2]||""};
}
function versionBadge(info){ return '<b'+(info.build?' title="ビルド '+escHtml(info.build)+'"':'')+'>'+escHtml(info.label)+'</b>'; }
function metaContent(html, name){
  var m=new RegExp('<meta name="'+name+'" content="([^"]*)">').exec(html);
  return m?m[1]:"";
}
function checkVersionDisplay(section, myStamp){
  var el=section.querySelector("#verCheck");
  if(location.protocol==="file:"){ el.textContent="ローカルファイルのため確認できません。"; return; }
  fetch(location.pathname+"?_="+Date.now(),{cache:"no-store"})
    .then(function(res){ return res.ok?res.text():null; })
    .then(function(html){
      if(!html){ el.textContent="サーバーへ接続できませんでした。"; return; }
      var serverStamp=metaContent(html,"build-stamp")||"不明";
      if(serverStamp===myStamp){
        el.innerHTML='<span class="c-blue">✓ 最新版を表示しています</span>';
      } else {
        el.innerHTML='サーバー上の版：'+versionBadge(versionInfo(serverStamp, metaContent(html,"app-version")))+'<br>'+
          '<span class="c-red">画面が古い可能性があります。強制リロード（Ctrl/⌘+Shift+R）するか、'+
          'URLの末尾に <code>?v=2</code> のように付けて開き直してください。</span>';
      }
    })
    .catch(function(){ el.textContent="確認に失敗しました。"; });
}

/* 設定の「バックアップと復元」に入れる、Cloudflare の世代バックアップの一覧と復元。
   一覧はボタンを押したときだけ読む（設定を開くたびには読まない） */
function snapshotSection(){
  var sS=h('<div class="snap-sec"><h4>世代バックアップ（Cloudflare）</h4>'+
    '<p class="note-m mb-10">上書きの前の内容を世代バックアップに残し、「この時点に戻す」で戻せます。</p>'+
    '<div class="row"></div><p class="snap-status"></p><div class="cat-list snap-list"></div></div>');
  var status=sS.querySelector(".snap-status"), list=sS.querySelector(".snap-list");
  var bLoad=h('<button class="btn">世代バックアップの一覧を読み込む</button>');
  bLoad.onclick=function(){
    status.textContent="読み込んでいます…"; list.textContent="";
    actionCfConfig().then(function(cfg){
      if(!cfg){ status.textContent="下の「端末間の同期」でアクセスキーを入れてから押してください（「この端末にアクセスキーを保存」にすると、入れ直さずに使えます）。"; return; }
      return cfFetchSnapshots(cfg).then(function(snaps){
        status.textContent=snaps.length ? snaps.length+"件（新しい順）" : "世代バックアップはまだありません。";
        snaps.forEach(function(sn){ list.appendChild(snapshotRow(sn,cfg,status)); });
      });
    }).catch(function(e){ status.textContent="読み込めませんでした："+(e.message||"通信に失敗しました"); });
  };
  sS.querySelector(".row").appendChild(bLoad);
  return sS;
}
/* 一覧の1行。「中身を見る」で件数と先頭の数件を出し、「この時点に戻す」で復元する */
function snapshotRow(sn,cfg,status){
  var when=fmtSnapAt(sn.at);
  var wrap=h('<div></div>');
  var row=h('<div class="cat-row"><span class="cat-name"></span><div class="cat-btns"></div></div>');
  var name=row.querySelector(".cat-name");
  name.textContent=when;
  var meta=h('<span class="note"></span>');
  meta.textContent="版 "+sn.rev+"・"+Math.max(1,Math.round(sn.size/1024))+" KB";
  name.append(document.createElement("br"),meta);
  var detail=h('<div class="snap-detail"></div>');
  detail.hidden=true;
  var bView=h('<button class="act" title="中身を見る">中身</button>');
  bView.onclick=function(){
    detail.hidden=false; detail.textContent="読み込んでいます…";
    cfReadSnapshot(cfg,sn.id).then(function(j){
      var items=j.data.items, titles=items.slice(0,5).map(function(i){ return i && typeof i.title==="string" ? i.title : "（題名なし）"; });
      detail.textContent="予定 "+items.length+"件"+(titles.length?"：":"")+titles.join("、")+(items.length>5?" ほか":"");
      var bBack=h('<button class="act danger act-block">この時点に戻す</button>');
      bBack.onclick=function(){
        var unsynced=hasUnsyncedChanges();
        if(!confirm("Cloudflareのデータを、"+when+"（版 "+sn.rev+"・"+items.length+"件）の内容に戻します。\n\n"+
          "今のCloudflareの内容は、先に世代バックアップへ残します。この世代バックアップも消えません。"+
          (unsynced ? "\n\nこの端末には、まだ同期していない変更があります。戻すと、その変更は失われます。" : "")+"\n\nよろしいですか？")) return;
        status.textContent="戻しています…";
        cfRestoreSnapshot(cfg,j.data).then(function(r){
          status.textContent=when+" の内容に戻しました（"+r.n+"件）。"+(r.quarantined ? r.quarantined+"件は形式が不正のため隔離しました。" : "");
          toast(when+" の内容に戻しました");
          render();
        }).catch(function(e){ status.textContent="戻せませんでした："+(e.message||"通信に失敗しました")+"（この端末のデータは変えていません）"; });
      };
      detail.appendChild(bBack);
    }).catch(function(e){ detail.textContent="中身を読み込めませんでした："+(e.message||"通信に失敗しました"); });
  };
  row.querySelector(".cat-btns").appendChild(bView);
  wrap.append(row,detail);
  return wrap;
}

/* 設定画面の組み立て：グループの見出しと、先頭の目次（押すとそのグループへ移る）を置く。
   id や href を使わず、要素の位置から直接スクロールする（main の描き直しで id がずれないように） */
var SETTINGS_GROUPS=[["sync","同期とアクセスキー"],["notify","通知"],["cat","カテゴリとテンプレート"],["display","表示"],["data","データ"],["about","このアプリについて"]];
function settingsAssemble(groups){
  var toc=h('<nav class="set-toc" aria-label="設定の目次"></nav>');
  var heads={};
  SETTINGS_GROUPS.forEach(function(p){
    if(!groups[p[0]].length) return;
    var b=h('<button type="button">'+escHtml(p[1])+'</button>');
    b.onclick=function(){ // 上に固定されている見出し（header）の分だけ手前で止める
      var top=heads[p[0]].getBoundingClientRect().top+window.pageYOffset-document.querySelector("header").offsetHeight-8;
      window.scrollTo({top:Math.max(0,top), behavior:window.matchMedia("(prefers-reduced-motion: reduce)").matches?"auto":"smooth"});
    };
    toc.appendChild(b);
  });
  main.appendChild(toc);
  SETTINGS_GROUPS.forEach(function(p){
    if(!groups[p[0]].length) return;
    var hd=h('<h2 class="set-group">'+escHtml(p[1])+'</h2>');
    heads[p[0]]=hd;
    main.appendChild(hd);
    groups[p[0]].forEach(function(el){ main.appendChild(el); });
  });
}
/* ---- 購読用 URL（Cloudflare）。押したときだけ Worker から取り、画面に出したままにしない ---- */
var FEED_URL_SHOW_MS=60000;
function copyText(text){
  if(navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
  return new Promise(function(resolve,reject){ // 古い端末向け：見えない入力欄に入れて選択し、コピーする
    var ta=document.createElement("textarea");
    ta.value=text; ta.setAttribute("readonly",""); ta.className="offscreen";
    document.body.appendChild(ta); ta.select();
    var ok=false; try{ ok=document.execCommand("copy"); }catch(e){}
    ta.remove(); ok?resolve():reject(new Error("copy"));
  });
}
/* 定時の通知（Discord・メール）が届いたか。押したときだけ Worker の記録（notify_log）を読む */
var NOTIFY_ROWS=[["morning","朝の締切一覧"],["evening","夜の再通知"],["weekly","週次レビュー"],["mail-morning","朝のメール"],["mail-evening","夜のメール"]];
function fmtNotifyAt(sec){
  var d=new Date(sec*1000);
  return (d.getMonth()+1)+"/"+d.getDate()+" "+d.getHours()+":"+pad(d.getMinutes());
}
function notifyLogSection(){
  var el=h('<div class="sec"><h3>定時の通知が届いたか</h3>'+
    '<p>朝・夜の通知を最後に送れた日時を確かめます。</p>'+
    '<div class="row"></div><div class="notify-log" role="status"></div></div>');
  var out=el.querySelector(".notify-log");
  el.querySelector(".row").appendChild(cfCheckButton("前回届いた日時を確かめる", "/notify-log", out, function(j){
    var fails=(j && Array.isArray(j.failures)) ? j.failures : [];
    var label={}; NOTIFY_ROWS.forEach(function(r){ label[r[0]]=r[1]; });
    var rows=NOTIFY_ROWS.map(function(r){
      var at=j && j.last ? j.last[r[0]] : null;
      return {text:r[1]+"："+(at ? fmtNotifyAt(at) : "記録なし")};
    });
    var missed=fails.map(function(x){ var p=String(x.day).split("-"); return Number(p[1])+"/"+Number(p[2])+" "+(label[x.kind]||x.kind); });
    rows.push(missed.length
      ? {cls:"notify-fail", text:"届いていない通知（直近7日）："+missed.join("、")}
      : {cls:"note", text:"直近7日で、届かなかった通知はありません。"});
    return rows;
  }));
  el.appendChild(h('<p class="mt-8">サーバーのエラーは、エラー用の Discord に届きます（登録している場合）。</p>'));
  var row=h('<div class="row"></div>'), testOut=h('<div class="notify-log" role="status"></div>');
  row.appendChild(cfCheckButton("エラー通知を試す", "/error-test", testOut, function(){
    return [{text:"エラー用の Discord に、試しの1通を送りました。"}];
  }, "POST"));
  el.append(row,testOut);
  return el;
}
/* 押したときだけ Worker の記録（path。/api の後ろ）を読み、結果を out に出すボタン。lines は、読んだ JSON から [{text, cls（あれば）}] を作る関数。method は、省くと GET */
function cfCheckButton(label, path, out, lines, method){
  var b=h('<button type="button" class="btn">'+escHtml(label)+'</button>');
  b.onclick=function(){
    out.textContent="確認しています…";
    getStoredCfConfig().then(function(cfg){
      if(!cfg){ out.textContent="先に「同期とアクセスキー」でアクセスキーを入れてください。"; return; }
      return cfGetJson(cfg, cfg.api.replace(/\/data$/,path), method).then(function(j){
        out.textContent="";
        lines(j).forEach(function(l){
          var div=document.createElement("div");
          if(l.cls) div.className=l.cls;
          div.textContent=l.text;
          out.appendChild(div);
        });
      });
    }).catch(function(err){
      out.textContent=(err && err.status===401) ? "アクセスキーが違います。" : "確かめられませんでした："+((err && err.message)||"");
    });
  };
  return b;
}
function feedUrlSection(){
  var el=h('<div class="sec"><h3>カレンダーで購読する</h3>'+
    '<p>購読用 URL を iPhone の照会カレンダーに入れると、予定が自動で並びます（メモは含みません）。</p>'+
    '<p class="note">この URL を知っている人は予定を見られます。共有しないでください。</p>'+
    '<div class="row"></div><div class="feed-box" hidden><input type="text" readonly aria-label="購読用 URL"><div class="row"></div></div>'+
    '<p class="mt-8" role="status"></p></div>');
  var msg=el.querySelector("p[role=status]"), box=el.querySelector(".feed-box"), input=box.querySelector("input"), timer=null;
  function hide(){ clearTimeout(timer); input.value=""; box.hidden=true; }
  var bShow=h('<button class="btn">購読用 URL を表示</button>');
  var bCopy=h('<button class="btn fill">コピー</button>'), bHide=h('<button class="btn">隠す</button>');
  box.querySelector(".row").append(bCopy,bHide);
  bHide.onclick=function(){ hide(); msg.textContent=""; };
  bCopy.onclick=function(){
    copyText(input.value).then(function(){ msg.textContent="コピーしました。"; }, function(){ input.select(); msg.textContent="コピーできませんでした。選択したので、手でコピーしてください。"; });
  };
  bShow.onclick=function(){
    msg.textContent="確認しています…";
    getStoredCfConfig().then(function(cfg){
      if(!cfg){ msg.textContent="先に「同期とアクセスキー」でアクセスキーを入れてください。"; return; }
      return cfGetJson(cfg, cfg.api.replace(/\/data$/,"/feed-url")).then(function(j){
        if(!j || !j.ok){ msg.textContent="購読用のトークン（FEED_TOKEN）が Cloudflare に登録されていません。"; return; }
        input.value=j.url; box.hidden=false; msg.textContent="";
        clearTimeout(timer); timer=setTimeout(function(){ hide(); msg.textContent="安全のため、購読用 URL を隠しました。"; }, FEED_URL_SHOW_MS);
      });
    }).catch(function(err){
      msg.textContent=(err && err.status===401) ? "アクセスキーが違います。" : "取得できませんでした："+((err && err.message)||"");
    });
  };
  el.querySelector(".row").appendChild(bShow);
  return el;
}

/* ---- よく使うもの：設定画面の先頭の欄。押すと入力なしで実行が始まる（同期・読み込み・Discord へ送る・メールを送る・WebClass の CSV） ----
   結果の文言は _quickMsg に覚えておく（同期・読み込みは終わりに render() で画面を作り直すため、要素に書いたままだと消える） */
var _quickMsg="", _quickBusy=false;
var quickSink={ set textContent(v){ _quickMsg=v; var el=document.getElementById("quickStatus"); if(el) el.textContent=v; } };
/* 欄の状態を決める（画面に依らない純粋な関数）。cf は CF（true・null・false）、hasKey はアクセスキーを保存しているか、authStopped は _cfAuthStopped。
   show：同期の3つを出すか、cloud：同期の3つを押せるか、keyBtn：「入れる」（キーの欄へ移る）を出すか、line：状態の行の文言（空なら最終同期を出す） */
function quickState(cf, hasKey, authStopped){
  if(cf===false) return {show:false, cloud:false, keyBtn:false, line:"同期は Worker の URL で開いたときだけ使えます。"};
  if(cf===null) return {show:true, cloud:false, keyBtn:false, line:"保存先を確認しています…"};
  if(authStopped) return {show:true, cloud:false, keyBtn:true, line:"停止中：アクセスキーが違うため、同期を止めています。正しいキーを入れ直してください。"};
  if(!hasKey) return {show:true, cloud:true, keyBtn:true, line:"アクセスキーが未設定です。"};
  return {show:true, cloud:true, keyBtn:false, line:""};
}
/* キーの入力欄（端末間の同期の節）まで移る。設定の画面は描画済みで、節はすべて開いているので、スクロールだけ行う */
function openSyncKeyEntry(){
  var box=document.getElementById("syncKey"); if(box) box.scrollIntoView({block:"center"});
}
/* 押したときの共通の動き：実行中は欄のボタンを押せなくし、終わったら欄を描き直して、押せる状態に戻す */
function quickRun(job){
  if(_quickBusy) return;
  _quickBusy=true;
  document.querySelectorAll("#quickPanel .btn").forEach(function(b){ b.disabled=true; });
  var done=function(){ _quickBusy=false; if(view==="set") render(); else _quickMsg=""; /* 実行中に設定を離れていたら、結果は残さない（次に開いたとき古い結果を出さない） */ };
  Promise.resolve().then(job).then(done, function(e){ quickSink.textContent="処理できませんでした："+((e&&e.message)||""); done(); });
}
function quickSync(){
  quickRun(function(){
    return actionCfConfig().then(function(cfg){
      if(!cfg){ quickSink.textContent="アクセスキーが未設定です。「入れる」で入力してから、もう一度押してください。"; return; }
      return proceedSync(cfg, quickSink);
    });
  });
}
function quickPull(){
  quickRun(function(){
    return actionCfConfig().then(function(cfg){
      if(!cfg){ quickSink.textContent="アクセスキーが未設定です。「入れる」で入力してから、もう一度押してください。"; return; }
      return proceedPull(cfg, quickSink);
    });
  });
}
function quickDiscord(){
  quickRun(function(){
    return actionCfConfig().then(function(cfg){
      if(!cfg){ quickSink.textContent="アクセスキーが未設定です。「入れる」で入力してから、もう一度押してください。"; return; }
      return sendDigest(cfg, quickSink);
    });
  });
}
function quickMail(){
  quickRun(function(){
    return actionCfConfig().then(function(cfg){
      if(!cfg){ quickSink.textContent="アクセスキーが未設定です。「入れる」で入力してから、もう一度押してください。"; return; }
      return sendMail(cfg, quickSink);
    });
  });
}
function quickActionsPanel(){
  var st=quickState(CF, !!store.get("cf-key"), _cfAuthStopped);
  var el=h('<section class="quick-panel" id="quickPanel" aria-label="よく使うもの"><h2 class="set-group">よく使うもの</h2>'+
    '<div class="quick-grid"></div><p class="quick-line"></p><p id="quickStatus" class="quick-msg" role="status"></p></section>');
  var grid=el.querySelector(".quick-grid");
  function add(label, fill, disabled, fn){
    var b=h('<button class="btn'+(fill?' fill':'')+'">'+escHtml(label)+'</button>');
    b.disabled=!!disabled || _quickBusy;
    b.onclick=fn;
    grid.appendChild(b);
  }
  if(st.show){
    add("Cloudflareに同期", false, !st.cloud, quickSync);
    add("Cloudflareから読み込む", false, !st.cloud, quickPull);
    add("Discordへ送る", false, !st.cloud, quickDiscord);
    add("メールを送る", false, !st.cloud, quickMail);
  }
  add("WebClass の CSV を取り込む", false, false, function(){ pickWebclassCsv(); }); // 取り込みは保存先に関係なく、この端末の中で完結する
  // 状態の行：止まっている理由 → 直前の自動同期の失敗 → 最終同期 の順に1行で出す
  var line=el.querySelector(".quick-line"), ls=lastSyncText(), text, red=false;
  if(st.line) text=st.line;
  else if(_lastAutoSyncError){ text="最後の自動同期は失敗しました："+_lastAutoSyncError.reason; red=true; }
  else if(ls){ text="最終"+ls.kind+"："+ls.rel+"（"+ls.text+"）"; red=ls.stale; if(ls.stale) text+="　しばらく同期されていません。"; }
  else text="まだ一度も同期していません。";
  line.textContent=text;
  if(red) line.classList.add("c-red");
  if(st.keyBtn){ var kb=h('<button class="act">入れる</button>'); kb.onclick=openSyncKeyEntry; line.appendChild(kb); }
  el.querySelector("#quickStatus").textContent=_quickMsg;
  return el;
}

/* 端末のタイムゾーンが日本時間（UTC+9 / getTimezoneOffset()===-540）以外なら、
   通知・集計が日本時間基準であることの案内文を返す。JST のときは ""（#265） */
function nonJstNoticeText(offsetMin){
  var m=typeof offsetMin==="number" ? offsetMin : new Date().getTimezoneOffset();
  if(m===-540) return "";
  var sign=m<=0?"+":"-";
  var abs=Math.abs(m), hh=Math.floor(abs/60), mm=abs%60;
  var utc="UTC"+sign+String(hh).padStart(2,"0")+":"+String(mm).padStart(2,"0");
  return "この端末のタイムゾーンは "+utc+" です。通知・集計は日本時間（UTC+09:00）基準のため、日付が1日ずれることがあります。";
}

function renderSettings(){
  // 保存先の判定（欄の状態に使う）。終わったら描き直す。欄より前に呼ぶ
  if(CF===null) cfDetect().then(function(){ if(CF!==null && view==="set") render(); });
  // よく使うもの：目次とグループより前（画面のいちばん上）に置く
  main.appendChild(quickActionsPanel());
  var tzNote=nonJstNoticeText();
  if(tzNote) main.appendChild(h('<div class="sec tz-notice" role="status"><p class="note m0">'+escHtml(tzNote)+'</p></div>'));
  // 節は、よく使う・困ったときに見る順のグループに並べる（作る順番は変えず、置き先だけを決める）
  var groups={sync:[],notify:[],cat:[],display:[],data:[],about:[]};
  function put(g,el){ groups[g].push(el); }
  // このアプリが最新版かどうかを確認できるセクション
  var myStamp=(document.querySelector('meta[name="build-stamp"]')||{}).content||"不明";
  var s0=h('<div class="sec"><h3>バージョン</h3>'+
    '<p>この画面が読み込んでいる版：'+versionBadge(versionInfo(myStamp, (document.querySelector('meta[name="app-version"]')||{}).content))+'</p>'+
    '<p class="note">今日の一手：直近14日のうち '+pickDaysIn(pickDays(), toLocalISO(new Date()), 14)+'日で使用（この端末だけの数）</p>'+
    '<p id="verCheck" class="c-ink3">サーバー上の版を確認しています…</p>'+
    '<div class="row"></div></div>');
  var bCheck=h('<button class="btn">今すぐ確認する</button>');
  bCheck.onclick=function(){ checkVersionDisplay(s0, myStamp); };
  s0.querySelector(".row").appendChild(bCheck);
  put("about",s0);
  checkVersionDisplay(s0, myStamp);

  // 当日リマインド時刻
  var s1=h('<div class="sec"><h3 id="setDayHourLabel">当日リマインドの時刻</h3><p>締切当日の通知を鳴らす時刻です（.ics に入ります）。</p></div>');
  var sel=h('<select class="w-max160"></select>');
  for(var hh=5;hh<=22;hh++){ var o=document.createElement("option"); o.value=hh; o.textContent=hh+":00"; if(hh===db.settings.dayHour) o.selected=true; sel.appendChild(o); }
  sel.onchange=function(){ db.settings.dayHour=parseInt(sel.value,10); saveRaw(); toast("当日リマインドを "+sel.value+":00 にしました"); }; // 設定は同期対象外なのでupdatedAtは進めない
  s1.appendChild(sel); enhanceSelect(sel,{labelledby:"setDayHourLabel"}); put("notify",s1);

  // テンプレート
  var sT=h('<div class="sec"><h3>テンプレート</h3>'+
    '<p>カードの『雛形に保存』で作り、登録画面で選びます。</p>'+
    '<div class="cat-list"></div></div>');
  var tplList=sT.querySelector(".cat-list");
  if(!db.templates.length){
    tplList.appendChild(h('<p class="note-m m0">まだありません。</p>'));
  } else {
    db.templates.forEach(function(t){
      var row=h('<div class="cat-row"><span class="cat-name">'+escHtml(t.name)+
        '<br><span class="note">'+escHtml(t.title)+'　'+catIcon(t.cat)+escHtml(t.cat||"")+
        '　'+(t.allDay?"終日":escHtml(t.timeOfDay||"09:00"))+'</span></span>'+
        '<div class="cat-btns"></div></div>');
      var del=h('<button class="act" title="削除">×</button>');
      del.onclick=function(){
        if(!confirm("テンプレート「"+t.name+"」を削除します。よろしいですか？")) return;
        db.templates=db.templates.filter(function(x){ return x.id!==t.id; });
        commitChange(); toast("削除しました");
      };
      row.querySelector(".cat-btns").appendChild(del);
      tplList.appendChild(row);
    });
  }
  put("cat",sT);

  // ゴミ箱
  var trashSorted=db.trash.slice().sort(function(a,b){ return new Date(b.deletedAt)-new Date(a.deletedAt); });
  var sTr=h('<div class="sec"><h3>ゴミ箱</h3>'+
    '<p>削除した予定は30日間ここに残ります（最大60件）。</p>'+
    '<div class="cat-list"></div></div>');
  var trList=sTr.querySelector(".cat-list");
  if(!trashSorted.length){
    trList.appendChild(h('<p class="note-m m0">ゴミ箱は空です。</p>'));
  } else {
    trashSorted.forEach(function(t){
      var d=new Date(t.deletedAt);
      var when=(d.getMonth()+1)+"/"+d.getDate()+" "+pad(d.getHours())+":"+pad(d.getMinutes())+" に削除";
      var row=h('<div class="cat-row"><span class="cat-name">'+escHtml(t.item.title)+
        '<br><span class="note">'+escHtml(when)+'</span></span>'+
        '<div class="cat-btns"></div></div>');
      var back=h('<button class="act" title="元に戻す">戻す</button>');
      if(techoStyle()) back.setAttribute("data-sfx","own"); // 手帳風は専用の音（かさっ）。共通の音を重ねない
      back.onclick=function(){ restoreFromTrash(t.trashId); };
      var del=h('<button class="act" title="完全に削除">×</button>');
      del.onclick=function(){
        if(!confirm("「"+t.item.title+"」を完全に削除します。元に戻せません。よろしいですか？")) return;
        purgeTrashItem(t.trashId);
      };
      row.querySelector(".cat-btns").append(back,del);
      trList.appendChild(row);
    });
    var emptyBtn=h('<button class="act danger mt-4">ゴミ箱を空にする</button>');
    emptyBtn.onclick=purgeAllTrash;
    sTr.appendChild(emptyBtn);
  }
  put("data",sTr);

  // 隔離（読み込み時に形式が不正で除外された項目）
  if(db.quarantine.length){
    var sQ=h('<div class="sec"><h3 class="c-red">隔離された項目（'+db.quarantine.length+'件）</h3>'+
      '<p>読み込んだ内容のうち、壊れていて取り込めなかったものです。『修復』で直せます。</p>'+
      '<div class="cat-list"></div></div>');
    var qList=sQ.querySelector(".cat-list");
    db.quarantine.forEach(function(q){
      var rawTitle=(q.raw&&typeof q.raw.title==="string")?q.raw.title:"(タイトル不明)";
      var row=h('<div class="cat-row"><span class="cat-name">'+escHtml(rawTitle)+
        '<br><span class="note c-red">'+escHtml(q.reason)+'</span></span>'+
        '<div class="cat-btns"></div></div>');
      var fix=h('<button class="act" title="修復して一覧に戻す">修復</button>');
      fix.onclick=function(){ openQuarantineFixDialog(q.qid); };
      var del=h('<button class="act" title="完全に削除">×</button>');
      del.onclick=function(){
        if(!confirm("この隔離項目を完全に削除します。よろしいですか？")) return;
        purgeQuarantineItem(q.qid);
      };
      row.querySelector(".cat-btns").append(fix,del);
      qList.appendChild(row);
    });
    put("data",sQ);
  }

  // カテゴリ
  var s2=h('<div class="sec"><h3>カテゴリ</h3><p>並び順・色・アイコン・通知の日数を決めます。</p><div class="cat-list"></div></div>');
  var line=s2.querySelector(".cat-list");
  db.categories.forEach(function(c,idx){
    var row=h('<div class="cat-row cat-row-wrap"><span class="cat-name">'+escHtml(c)+'</span><div class="cat-btns"></div>'+
      '<div class="rem-row"><span>通知（何日前）</span></div></div>');
    var cur=remindersFor(c);
    REMINDER_CHOICES.forEach(function(n){
      var on=cur.indexOf(n)>=0;
      var b=h('<button class="chip">'+(n===0?"当日":n===1?"前日":n+"日")+'</button>');
      b.setAttribute("aria-label", n===0?"当日":n===1?"前日":n+"日前");
      b.setAttribute("aria-pressed", on?"true":"false");
      b.onclick=function(){
        var arr=remindersFor(c).slice();
        if(on) arr=arr.filter(function(x){ return x!==n; }); else arr.push(n);
        db.catReminders[c]=cleanCatReminders({v:arr}).v;
        save(); render(); scheduleAutoSync();
        toast("「"+c+"」の通知を変更しました。反映するには.icsを書き出し直してください");
      };
      row.querySelector(".rem-row").appendChild(b);
    });
    // 色：自動か、36色・カラーコードから選ぶ
    var cp=colorPicker({value:db.catColors[c]||null, autoColor:function(){ return autoColorMap()[c]||catColorRaw(c); }, autoText:"自動",
      onChange:function(v){
        if(v) db.catColors[c]=v; else delete db.catColors[c];
        save(); scheduleAutoSync(); render();
        toast(v?"「"+c+"」の色を "+v+" にしました":"「"+c+"」の色を自動に戻しました");
      }});
    cp.classList.add("cat-color");
    row.querySelector(".cat-name").before(cp);
    row.querySelector(".rem-row").before(catIconRow(c));
    var btns=row.querySelector(".cat-btns");
    function mkBtn(label,title,disabled,fn){
      var b=h('<button class="act" title="'+title+'"'+(disabled?' disabled':'')+'>'+label+'</button>');
      if(!disabled) b.onclick=fn;
      btns.appendChild(b);
    }
    mkBtn("↑","上へ移動",idx===0,function(){ moveCategory(idx,-1); });
    mkBtn("↓","下へ移動",idx===db.categories.length-1,function(){ moveCategory(idx,1); });
    mkBtn("×","削除",false,function(){
      if(db.categories.length<=1){ toast("カテゴリは1つ以上必要です"); return; }
      var used=db.items.filter(function(i){ return i.cat===c; }).length;
      var usedTpl=db.templates.filter(function(t){ return t.cat===c; }).length;
      var total=used+usedTpl;
      if(total && !confirm("「"+c+"」を使っている予定・テンプレートが"+total+"件あります。削除すると表示は残りますが、選択肢からは消えます。よろしいですか？")) return;
      db.categories=db.categories.filter(function(x){return x!==c;});
      delete db.catReminders[c];
      delete db.catColors[c];
      delete db.catIcons[c];
      if(filter===c) filter="ALL";
      save(); render(); scheduleAutoSync();
    });
    line.appendChild(row);
  });
  var addRow=h('<div class="row"><input type="text" id="newCat" maxlength="20" placeholder="新しいカテゴリ名" class="grow-140"><button class="btn">追加する</button></div>');
  addRow.querySelector("button").onclick=function(){
    var v=addRow.querySelector("input").value.trim();
    if(!v) return;
    if(db.categories.indexOf(v)>=0){ toast("同じ名前があります"); return; }
    db.categories.push(v); save(); render(); scheduleAutoSync();
  };
  s2.appendChild(addRow); put("cat",s2);

  // 表示
  var s3=h('<div class="sec"><h3>表示テーマ</h3><p>見出しの ◐ でも切り替えられます。この端末だけの設定です。</p><div class="row"></div></div>');
  THEMES.forEach(function(name){
    var b=h('<button class="chip">'+THEME_NAMES[name]+'</button>');
    b.setAttribute("aria-pressed", currentTheme()===name?"true":"false");
    b.onclick=function(){ setTheme(name); render(); };
    s3.querySelector(".row").appendChild(b);
  });
  put("display",s3);

  // 広い画面の並び
  var s3w=h('<div class="sec"><h3>広い画面の並び</h3><p>幅960px以上の画面で、カードを何列に並べるか選びます。</p><div class="row"></div></div>');
  [["2","2列"],["1","1列"]].forEach(function(p){
    var b=h('<button class="chip">'+p[1]+'</button>');
    b.setAttribute("aria-pressed", (db.settings.cols==="1"?"1":"2")===p[0]?"true":"false");
    b.onclick=function(){ db.settings.cols=p[0]; saveRaw(); render(); }; // 設定は同期対象外なのでupdatedAtは進めない
    s3w.querySelector(".row").appendChild(b);
  });
  put("display",s3w);

  // 完了の演出
  var s3b=h('<div class="sec"><h3>演出</h3><p>「ゲーム風」は帯、「手帳風」は『済』の印を出します。「なし」にすると動きを止めます。<br>いまの記録：Lv.'+levelOf(totalExp())+'（累計 '+totalExp()+' EXP・完了 '+db.completions.length+'件の記録）。</p><div class="row"></div></div>');
  [["on","ゲーム風"],["techo","手帳風"],["off","なし"]].forEach(function(p){
    var b=h('<button class="chip">'+p[1]+'</button>');
    b.setAttribute("aria-pressed", (db.settings.motion||"on")===p[0]?"true":"false");
    b.onclick=function(){ db.settings.motion=p[0]; saveRaw(); render(); }; // 設定は同期対象外なのでupdatedAtは進めない
    s3b.querySelector(".row").appendChild(b);
  });
  s3b.appendChild(achievementBadges());
  put("display",s3b);

  // 効果音
  var s3c=h('<div class="sec"><h3>効果音</h3><p>操作に短い音を付けます。この端末だけの設定です。</p><div class="row"></div></div>');
  [["on","あり"],["off","なし"]].forEach(function(p){
    var b=h('<button class="chip" data-sfx="own">'+p[1]+'</button>');
    b.setAttribute("aria-pressed", (soundOn()?"on":"off")===p[0]?"true":"false");
    b.onclick=function(){
      db.settings.sound=p[0]; saveRaw(); render(); // 設定は同期対象外なのでupdatedAtは進めない
      if(p[0]==="on"){ unlockAudio(); playSfx(techoStyle()?"seal":"done", {always:true}); } // 押した操作の中で鳴らして、音が出ることを確かめられるようにする（手帳風なら手帳風の完了の音）
    };
    s3c.querySelector(".row").appendChild(b);
  });
  put("display",s3c);

  // バックアップ
  var s4=h('<div class="sec"><h3>バックアップと復元</h3><p>この端末のデータを JSON で書き出し・読み込みします。</p><div class="row"></div></div>');
  var bOut=h('<button class="btn">JSONで書き出す</button>');
  bOut.onclick=function(){
    var blob=new Blob([JSON.stringify(db,null,2)],{type:"application/json"});
    var url=URL.createObjectURL(blob), a=document.createElement("a");
    a.href=url; a.download="deadline-backup-"+toLocalISO(new Date())+".json";
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(function(){URL.revokeObjectURL(url);},1500);
    toast("バックアップを書き出しました");
  };
  var bIn=h('<button class="btn">JSONを読み込む</button>');
  var file=h('<input type="file" accept="application/json,.json" hidden>');
  bIn.onclick=function(){ file.click(); };
  file.onchange=function(){
    var f=file.files[0]; if(!f) return;
    var fr=new FileReader();
    fr.onload=function(){
      try{
        var d=JSON.parse(fr.result);
        if(!d||!Array.isArray(d.items)) throw 0;
        var willSync=Object.assign({},db.settings,d.settings).autoSync; // ファイルの設定も取り込むので、読み込んだあとの設定で知らせる
        if(!confirm("読み込むと現在のデータは置き換わります。"+(willSync?"自動同期がオンなので、他の端末にも反映されます（保存先の今の内容は、世代バックアップに残します）。":"")+"続けますか？")) return;
        // 手で編集したファイルなどで壊れた項目があっても、全体を読み込めるよう検証する
        var check=adoptIncoming(d,{settings:true});
        delete db.settings.theme; // テーマは端末ごとの設定で、データには入れない
        store.set("backup-next-sync",Date.now()+"-"+Math.random().toString(36).slice(2,8)); // 全データが入れ替わるので、保存先の今の内容を必ず世代バックアップに残してから送る（cfPut）。同一ミリ秒の連続読み込みでも衝突しないよう乱数を添える
        commitChange();
        toast("読み込みました"+(check.quarantined.length?"（"+check.quarantined.length+"件は形式が不正のため隔離）":"")+(check.startDropped.length?"。"+startDropNote(check.startDropped):""));
      }catch(e){ toast("このファイルは読み込めません。書き出したJSONを選んでください"); }
      file.value="";
    };
    fr.readAsText(f);
  };
  var bIcs=h('<button class="btn">全件を.icsで書き出す</button>');
  bIcs.onclick=function(){ downloadIcsPreferWorker(activeItems().sort(sortByDue),"deadlines-all"); };
  s4.querySelector(".row").append(bOut,bIn,bIcs,file);
  if(CF===true) s4.appendChild(snapshotSection());
  put("data",s4);
  put("data",webclassSyncSettingsSection());
  var wcEx=webclassSection(); // 除外リストが1件以上あるときだけ（取り込みの操作は「よく使うもの」の欄）
  if(wcEx) put("data",wcEx);

  // 端末間の同期（Cloudflare の Worker）。Worker から配信されているアプリでだけ使える
  if(CF!==true){
    put("sync",h('<div class="sec"><h3>端末間の同期</h3>'+(CF===null
      ? '<p class="c-ink3">保存先を確認しています…</p>'
      : '<p>この画面では同期できません。Cloudflare から配信されているアプリ（Worker の URL）を開いてください。</p>')+'</div>'));
  } else {
  var s5=h('<div class="sec"><h3>端末間の同期</h3>'+
    '<p>予定を Cloudflare に保存して、端末どうしで受け渡します。キーを保存した端末は、未同期の変更が無いとき、他の端末の更新を自動で取り込みます。</p>'+
    '<label class="field"><span>アクセスキー</span><input type="password" id="syncKey" placeholder="Cloudflare に登録したアクセスキー（APP_KEY）" autocomplete="off"></label>'+
    '<label class="chk-set">'+
    '<input type="checkbox" id="syncRemember" class="cb">この端末にアクセスキーを保存して次回から入力を省く</label>'+
    '<p class="note note-tight">保存すると、アクセスキーは暗号化してこのブラウザの中に残ります。共用の端末では保存しないでください。</p>'+
    '<p id="syncSecretNote" class="note-m c-red secret-note"></p>'+
    '<div class="row"></div><p id="syncStatus" class="mt-8"></p></div>');
  var g=function(id){ return s5.querySelector("#"+id); };
  // 同期が働いていない理由を、節の先頭に出す
  var why=!store.get("cf-key") ? ["未入力","アクセスキーがまだ入っていません。下の欄に入れると、保存してある予定を読み込めます。"]
    : _cfAuthStopped ? ["停止中","アクセスキーが違うため、自動の読み込み・同期を止めています。正しいキーを入れ直してください。"] : null;
  if(why) s5.querySelector("h3").after(h('<p class="sync-warn"><span class="badge"><i>●</i> '+why[0]+'</span>'+why[1]+'</p>'));
  g("syncRemember").checked=!!store.get("cf-key");
  secretGet("cf-key").then(function(t){ // 暗号化して保存してあるので、復号できてから入れる（入力し始めていたら上書きしない）
    if(t && !g("syncKey").value) g("syncKey").value=t;
    if(!t && !store.get("cf-key")) g("syncRemember").checked=false;
  });
  // 最後に同期した時刻。間が空いていると赤字にして気づけるようにする
  var ls=lastSyncText();
  var lsEl=h('<p class="sync-last'+(ls&&ls.stale?' c-red':'')+'">'+
    (ls?('最終'+escHtml(ls.kind)+'：<b>'+escHtml(ls.rel)+'</b>　<span class="c-ink3">'+escHtml(ls.text)+'</span>'
         +(ls.stale?'<br>しばらく同期されていません。登録した内容が毎朝の連絡に反映されていない可能性があります。':''))
        :'まだ一度も同期していません。')+'</p>');
  s5.insertBefore(lsEl, s5.querySelector(".field"));
  var cs=conflictStats();
  if(cs.total) lsEl.after(h('<p class="note">他の端末の更新とぶつかった回数：'+cs.total+'回（うち上書き '+cs.overwrote+'回、失われた可能性のある予定 '+cs.lost+'件）</p>'));
  if(_lastAutoSyncError) lsEl.after(h('<p class="c-red">最後の自動同期は失敗しました：'+escHtml(_lastAutoSyncError.reason)+'</p>'));
  var bSync=h('<button class="btn">Cloudflareに同期する</button>');
  bSync.onclick=function(){ syncToCloud(g,s5); };
  var bPull=h('<button class="btn">Cloudflareから読み込む</button>');
  bPull.onclick=function(){ pullFromCloud(g,s5); };
  s5.querySelector(".row").append(bSync,bPull);
  put("sync",s5);
  // まだ何も無い端末なら、アクセスキーを入れた時点で自動で読み込む（ボタンを押さなくてよい）。
  // 締切がある端末や、同期したことがある端末では、取り違えを防ぐため自動では読み込まない（ボタンで確認つきで読み込む）
  var _keyPulled="";
  var autoPullOnKey=function(){
    var k=g("syncKey").value.trim();
    if(k.length<24 || k===_keyPulled) return; // 入力の途中や、同じキーでの重複は何もしない
    if(db.items.length || store.get("gh-known-updatedAt")) return;
    _keyPulled=k;
    pullFromCloud(g,s5);
  };
  g("syncKey").addEventListener("change",autoPullOnKey);
  g("syncKey").addEventListener("paste",function(){ setTimeout(autoPullOnKey,0); });

  // 登録時の自動処理（チェック1つ。説明は補足の1行だけ）
  var s7=h('<div class="sec"><h3>登録したときの自動処理</h3></div>');
  var wrap=h('<label class="chk-auto">'+
    '<input type="checkbox" class="cb cb-top">'+
    '<span>Cloudflareへ自動で同期する<br><span class="note">同期ボタンを押し忘れても、翌朝のDiscord通知に反映されます</span></span></label>');
  var cb=wrap.querySelector("input");
  cb.checked=!!db.settings.autoSync;
  cb.onchange=function(){
    db.settings.autoSync=cb.checked; saveRaw(); // 設定は同期対象外なのでupdatedAtは進めない
    toast(cb.checked?"有効にしました":"無効にしました");
  };
  s7.appendChild(wrap);
  put("notify",s7);
  }

  put("notify",h('<div class="sec"><h3>通知のしくみ</h3><p>.ics を iPhone で開くと、標準カレンダーが通知します。日時を変えたら書き出し直してください。</p>'+
    '<p><b>iPhoneで取り込むときの注意：</b>Discord などの添付を直接タップすると「照会カレンダー」になり、更新が反映されません。長押しして「ファイルに保存」してから開いてください。</p></div>'));
  if(CF===true) put("notify", feedUrlSection());
  if(CF===true) put("notify", notifyLogSection());
  settingsAssemble(groups);

}

/* カテゴリの並び順を1つ入れ替える */
function moveCategory(idx, dir){
  var to=idx+dir;
  if(to<0||to>=db.categories.length) return;
  var arr=db.categories;
  var tmp=arr[idx]; arr[idx]=arr[to]; arr[to]=tmp;
  save(); render(); scheduleAutoSync(); // 並び順で自動の色が決まるので、他の端末にも送る
}

