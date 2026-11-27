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
    '<p class="note-m mb-10">保存のたびに、前回から30分以上空いていれば、上書き前の内容を残しています（古いものは自動で間引きます）。「この時点に戻す」と、今のCloudflareの内容も世代バックアップに残してから、その時点の内容で置き換えます。使った世代バックアップは消えません。</p>'+
    '<div class="row"></div><p class="snap-status"></p><div class="cat-list snap-list"></div></div>');
  var status=sS.querySelector(".snap-status"), list=sS.querySelector(".snap-list");
  // 入力欄にアクセスキーがあればそれを、なければこの端末に保存したキーを使う
  var snapCfg=function(){
    var box=document.getElementById("syncKey"), key=box && box.value.trim();
    return key ? Promise.resolve(cfConfigFor(key)) : getStoredCfConfig();
  };
  var bLoad=h('<button class="btn">世代バックアップの一覧を読み込む</button>');
  bLoad.onclick=function(){
    status.textContent="読み込んでいます…"; list.textContent="";
    snapCfg().then(function(cfg){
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
      detail.textContent="締切 "+items.length+"件"+(titles.length?"：":"")+titles.join("、")+(items.length>5?" ほか":"");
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

/* 設定の節は、見出しを押したときだけ開く（プルダウン）。見出しの文字をキーに開閉を覚え、設定を操作して描き直しても閉じ直さない。
   節の中身は動かさず、クラスで出し入れする（節の要素への参照を壊さないため）。同期が働いていない理由（.sync-warn）があるときは、最初から開く */
var _secOpen={};
function settingsAccordion(el){
  var head=el.querySelector(":scope > h3");
  if(!head || !el.classList.contains("sec")) return;
  var key=head.textContent.replace(/（\d+件）/,"").trim();
  var open=!!_secOpen[key] || !!el.querySelector(":scope > .sync-warn");
  el.classList.add("acc"); el.classList.toggle("open", open);
  head.setAttribute("role","button"); head.tabIndex=0; head.setAttribute("aria-expanded", open?"true":"false");
  function toggle(){
    var now=!el.classList.contains("open");
    el.classList.toggle("open", now); head.setAttribute("aria-expanded", now?"true":"false"); _secOpen[key]=now;
  }
  head.onclick=toggle;
  head.onkeydown=function(e){ if(e.key==="Enter" || e.key===" "){ e.preventDefault(); toggle(); } };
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
    groups[p[0]].forEach(function(el){ settingsAccordion(el); main.appendChild(el); });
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
    '<p>朝・夜の Discord の通知とメールを、最後にいつ送れたかを確かめます。届かなかった日は、次に届いた Discord の通知の最後にも1行で出ます。</p>'+
    '<div class="row"></div><div class="notify-log" role="status"></div></div>');
  var out=el.querySelector(".notify-log");
  var b=h('<button class="btn">前回届いた日時を確かめる</button>');
  b.onclick=function(){
    out.textContent="確認しています…";
    getStoredCfConfig().then(function(cfg){
      if(!cfg){ out.textContent="先に「同期とアクセスキー」でアクセスキーを入れてください。"; return; }
      return cfGetJson(cfg, cfg.api.replace(/\/data$/,"/notify-log")).then(function(j){
        out.textContent="";
        NOTIFY_ROWS.forEach(function(r){
          var at=j && j.last ? j.last[r[0]] : null;
          var line=document.createElement("div");
          line.textContent=r[1]+"："+(at ? fmtNotifyAt(at) : "記録なし");
          out.appendChild(line);
        });
        var fails=(j && Array.isArray(j.failures)) ? j.failures : [];
        var label={}; NOTIFY_ROWS.forEach(function(r){ label[r[0]]=r[1]; });
        var f=document.createElement("div");
        f.className=fails.length ? "notify-fail" : "note";
        f.textContent=fails.length
          ? "届いていない通知（直近7日）："+fails.map(function(x){ var p=String(x.day).split("-"); return Number(p[1])+"/"+Number(p[2])+" "+(label[x.kind]||x.kind); }).join("、")
          : "直近7日で、届かなかった通知はありません。";
        out.appendChild(f);
      });
    }).catch(function(err){
      out.textContent=(err && err.status===401) ? "アクセスキーが違います。" : "確かめられませんでした："+((err && err.message)||"");
    });
  };
  el.querySelector(".row").appendChild(b);
  return el;
}
function feedUrlSection(){
  var el=h('<div class="sec"><h3>カレンダーで購読する</h3>'+
    '<p>iPhone の「設定 → カレンダー → アカウント → アカウントを追加 → その他 → 照会カレンダーを追加」に購読用 URL を入れると、締切が標準カレンダーに自動で並びます（メモは含みません。約1時間ごとに更新されます）。</p>'+
    '<p class="note">この URL を知っている人は、締切（メモを除く）を見られます。画面に出したままにせず、共有しないでください。</p>'+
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

function renderSettings(){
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
  var s1=h('<div class="sec"><h3>当日リマインドの時刻</h3><p>カレンダーに書き出すとき、締切当日の通知をこの時刻に入れます。1週間前・前日の通知は締切と同じ時刻に鳴ります。</p></div>');
  var sel=h('<select class="w-max160"></select>');
  for(var hh=5;hh<=22;hh++){ var o=document.createElement("option"); o.value=hh; o.textContent=hh+":00"; if(hh===db.settings.dayHour) o.selected=true; sel.appendChild(o); }
  sel.onchange=function(){ db.settings.dayHour=parseInt(sel.value,10); saveRaw(); toast("当日リマインドを "+sel.value+":00 にしました"); }; // 設定は同期対象外なのでupdatedAtは進めない
  s1.appendChild(sel); put("notify",s1);

  // テンプレート
  var sT=h('<div class="sec"><h3>テンプレート</h3>'+
    '<p>よく登録する締切の雛形です。締切カードの「雛形に保存」から作れます。登録画面で選ぶと内容が入ります（日付は毎回入力してください）。</p>'+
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
        save(); render(); toast("削除しました");
      };
      row.querySelector(".cat-btns").appendChild(del);
      tplList.appendChild(row);
    });
  }
  put("cat",sT);

  // ゴミ箱
  var trashSorted=db.trash.slice().sort(function(a,b){ return new Date(b.deletedAt)-new Date(a.deletedAt); });
  var sTr=h('<div class="sec"><h3>ゴミ箱</h3>'+
    '<p>削除した締切は30日間ここに残ります（最大30件）。一覧の「元に戻す」トーストは5秒で消えますが、こちらはいつでも復元できます。</p>'+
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
      '<p>Cloudflareなどから読み込んだ内容のうち、必須項目（タイトル・締切日など）が壊れていたため取り込めなかったものです。「修復」で内容を直して保存すると一覧に戻ります。放置しても他の機能には影響しません。</p>'+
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
  var s2=h('<div class="sec"><h3>カテゴリ</h3><p>登録画面の選択肢と、フィルタの並び順になります。「アイコン」で画像を選ぶと、カテゴリーの名前の横に小さく出ます（端末の中で 64px に縮小して保存します）。左の色を押すと、36色のテンプレートかカラーコードで色を選べます（指定しなければ自動で割り振ります）。各カテゴリの「通知」で、カレンダー（.ics）の通知を何日前に鳴らすかを選べます（N日前は締切と同じ時刻、当日は「当日リマインドの時刻」）。</p><div class="cat-list"></div></div>');
  var line=s2.querySelector(".cat-list");
  db.categories.forEach(function(c,idx){
    var row=h('<div class="cat-row cat-row-wrap"><span class="cat-name">'+escHtml(c)+'</span><div class="cat-btns"></div>'+
      '<div class="rem-row">通知：</div></div>');
    var cur=remindersFor(c);
    REMINDER_CHOICES.forEach(function(n){
      var on=cur.indexOf(n)>=0;
      var b=h('<button class="chip">'+(n===0?"当日":n===1?"前日":n+"日前")+'</button>');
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
  var s3=h('<div class="sec"><h3>表示テーマ</h3><p>見出しの右上の ◐ でも切り替えられます。まだ選んでいないときは、端末がダークモードなら墨、それ以外は抹茶です。この端末だけの設定です。</p><div class="row"></div></div>');
  THEMES.forEach(function(name){
    var b=h('<button class="chip">'+THEME_NAMES[name]+'</button>');
    b.setAttribute("aria-pressed", currentTheme()===name?"true":"false");
    b.onclick=function(){ setTheme(name); render(); };
    s3.querySelector(".row").appendChild(b);
  });
  put("display",s3);

  // 広い画面の並び
  var s3w=h('<div class="sec"><h3>広い画面の並び</h3><p>PCなど幅の広い画面（960px以上）で、一覧・超過・定期予定・完了のカードを何列に並べるかを選びます。スマホなど狭い画面では、どちらでも1列です。この端末だけの設定です。</p><div class="row"></div></div>');
  [["2","2列"],["1","1列"]].forEach(function(p){
    var b=h('<button class="chip">'+p[1]+'</button>');
    b.setAttribute("aria-pressed", (db.settings.cols==="1"?"1":"2")===p[0]?"true":"false");
    b.onclick=function(){ db.settings.cols=p[0]; saveRaw(); render(); }; // 設定は同期対象外なのでupdatedAtは進めない
    s3w.querySelector(".row").appendChild(b);
  });
  put("display",s3w);

  // 完了の演出
  var s3b=h('<div class="sec"><h3>演出</h3><p>「ゲーム風」は、登録したときに「クエスト受注」、完了にしたときに「ミッション達成」、今日の締切を全部片付けたら「全クリア」（ボーナス +'+ALL_CLEAR_BONUS+' EXP）の帯を出します（タップですぐ閉じます）。「手帳風」は帯を出さず、完了にしたカードに「済」の印を押し、全部片付けた日は「皆済」の印を出します。「なし」にすると、延期・休み・削除のカードの動き、期限切れの点滅、数字の数え上げも止まります。端末で「視差効果を減らす」をオンにしている場合は動きを出しません。<br>いまの記録：Lv.'+levelOf(totalExp())+'（累計 '+totalExp()+' EXP・完了 '+db.completions.length+'件の記録）。記録は同期で端末間に共有され、週次レビューにも載ります。</p><div class="row"></div></div>');
  [["on","ゲーム風"],["techo","手帳風"],["off","なし"]].forEach(function(p){
    var b=h('<button class="chip">'+p[1]+'</button>');
    b.setAttribute("aria-pressed", (db.settings.motion||"on")===p[0]?"true":"false");
    b.onclick=function(){ db.settings.motion=p[0]; saveRaw(); render(); }; // 設定は同期対象外なのでupdatedAtは進めない
    s3b.querySelector(".row").appendChild(b);
  });
  s3b.appendChild(achievementBadges());
  put("display",s3b);

  // 効果音
  var s3c=h('<div class="sec"><h3>効果音</h3><p>締切を登録・完了・削除したときと、画面を切り替えたとき、ボタンを押したときに短い音（ゲームの決定音のような「ぽこっ」）を鳴らします。手帳風の演出を選んでいるときは、ハンコ・朱肉・紙・机の物音（完了は「ぺたっ」、今日の締切を全部片付けた日は「とん、とん…どん」、画面の切り替えは紙をめくる音、ボタンは「こつ」、登録は鉛筆の「カリカリ」、チェックと今日の一手の印は「シュッ」、延期・休みは「ぴたっ」、削除は「くしゃっ」）になります。完了の音は、その日の初回だけです。この端末だけの設定で、初めは「なし」です。端末がマナーモードのときや、ブラウザが音を許可していないときは鳴りません。</p><div class="row"></div></div>');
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
  var s4=h('<div class="sec"><h3>バックアップと復元</h3><p>データは端末ごとに保存されます。PCとiPhoneで同じ内容にしたいときは、書き出したファイルを読み込んでください。</p><div class="row"></div></div>');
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
        if(!confirm("読み込むと現在のデータは置き換わります。続けますか？")) return;
        // 手で編集したファイルなどで壊れた項目があっても、全体を読み込めるよう検証する
        var check=adoptIncoming(d,{settings:true});
        delete db.settings.theme; // テーマは端末ごとの設定で、データには入れない
        save(); render();
        toast("読み込みました"+(check.quarantined.length?"（"+check.quarantined.length+"件は形式が不正のため隔離）":""));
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
  put("data",webclassSection());

  // 端末間の同期（Cloudflare の Worker）。Worker から配信されているアプリでだけ使える
  if(CF===null) cfDetect().then(function(){ if(CF!==null && view==="set") render(); }); // 保存先の判定が終わったら描き直す
  if(CF!==true){
    put("sync",h('<div class="sec"><h3>端末間の同期</h3>'+(CF===null
      ? '<p class="c-ink3">保存先を確認しています…</p>'
      : '<p>この画面では同期できません。Cloudflare から配信されているアプリ（Worker の URL）を開いてください。</p>')+'</div>'));
  } else {
  var s5=h('<div class="sec"><h3>端末間の同期</h3>'+
    '<p>締切データをCloudflareに保存し、端末間で受け渡します。<b>同期する</b>でこの端末の内容を送り、<b>読み込む</b>で他の端末から送られた内容を取り込みます。毎朝のDiscord送信とメールも同じデータを見ています。</p>'+
    '<p class="note">アクセスキーを保存している端末では、この端末に未同期の変更が無いときに限り、Cloudflare上の新しい内容を自動で取り込みます（読み込むボタンを押さなくても、他の端末の更新が反映されます）。アプリを開いたときと画面に戻ったときは、読み終えるまで「読み込み中」を出して編集できなくします（最大4秒。つながらないときは「前回の内容」と表示して、そのまま編集できます）。この端末で先に変更していた場合は、自動では上書きしません。</p>'+
    '<label class="field"><span>アクセスキー</span><input type="password" id="syncKey" placeholder="Cloudflare に登録したアクセスキー（APP_KEY）" autocomplete="off"></label>'+
    '<label class="chk-set">'+
    '<input type="checkbox" id="syncRemember" class="cb">この端末にアクセスキーを保存して次回から入力を省く</label>'+
    '<p class="note note-tight">保存すると、アクセスキーは暗号化してこのブラウザの中に残ります。共用の端末では保存しないでください。</p>'+
    '<p id="syncSecretNote" class="note-m c-red secret-note"></p>'+
    '<div class="row"></div><p id="syncStatus" class="mt-8"></p></div>');
  var g=function(id){ return s5.querySelector("#"+id); };
  // 同期が働いていない理由を、節の先頭に出す
  var why=!store.get("cf-key") ? ["未入力","アクセスキーがまだ入っていません。下の欄に入れると、保存してある締切を読み込めます。"]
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
  if(cs.total) lsEl.after(h('<p class="note">他の端末の更新とぶつかった回数：'+cs.total+'回（うち上書き '+cs.overwrote+'回、失われた可能性のある締切 '+cs.lost+'件）</p>'));
  if(_lastAutoSyncError) lsEl.after(h('<p class="c-red">最後の自動同期は失敗しました：'+escHtml(_lastAutoSyncError.reason)+'</p>'));
  // この端末の締切が0件なら、先にすることは読み込み（別の端末で初めて設定したときの上書き事故を防ぐ）
  var emptyHere=!db.items.length;
  var bSync=h('<button class="btn'+(emptyHere?'':' fill')+'">Cloudflareに同期する</button>');
  bSync.onclick=function(){ syncToCloud(g,s5); };
  var bPull=h('<button class="btn'+(emptyHere?' fill':'')+'">Cloudflareから読み込む</button>');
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

  // Discordへ今すぐ送る
  var s6=h('<div class="sec"><h3>Discordへ今すぐ送る</h3>'+
    '<p>毎朝の連絡を待たずに、今の締切一覧をDiscordへ送ります。通知先は、Cloudflare に登録したWebhookです。</p>'+
    '<div class="row"></div><p id="dcStatus" class="mt-8"></p></div>');
  var bSend=h('<button class="btn fill">今すぐ送信</button>');
  bSend.onclick=function(){ sendToDiscord(s6,s5); };
  s6.querySelector(".row").appendChild(bSend);
  put("notify",s6);

  // 登録時の自動処理
  var s7=h('<div class="sec"><h3>登録したときの自動処理</h3>'+
    '<p>締切を登録・編集したときに、以下を自動で行います。上の設定が済んでいない場合は何も起きません。</p></div>');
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

  put("notify",h('<div class="sec"><h3>通知のしくみ</h3><p>このアプリ自体は通知を出しません。「カレンダーへ」で書き出した .ics を iPhone で開くと、標準カレンダーに予定と通知（1週間前・前日・当日）が登録され、アプリを閉じていても通知が届きます。締切の日時を変更したときは、もう一度書き出して取り込み直してください（同じ予定が上書きされます）。</p>'+
    '<p><b>iPhoneで取り込むときの注意：</b>Discordなどの添付ファイルを直接タップすると「照会カレンダー」として登録され、更新がすぐ反映されません。長押しして「ファイルに保存」してから開き、「カレンダーに追加」を選んでください。このアプリの「カレンダーへ」ボタンから書き出したファイルは、その心配がありません。</p></div>'));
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

