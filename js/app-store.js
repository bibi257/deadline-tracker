// 締切トラッカーの画面（app.js から分けたもの）：保存領域・秘密の保存・db・保存と取り込みの検査。即時関数で包まず、名前は全ファイルで共有する。
// 読み込み順は scripts/build.mjs の APP_SCRIPTS（index.html と同じ）。ファイルの先頭で実行する文は、読み込み順で前のファイルの名前しか使えない。
"use strict";


/* 画面に依存しない計算は app-calc.js（index.html で先に読む）。今までどおりの名前で受け取る */
var TRASH_MAX=DTCalc.TRASH_MAX, pad=DTCalc.pad, toLocalISO=DTCalc.toLocalISO, startOfDay=DTCalc.startOfDay, daysBetween=DTCalc.daysBetween, parseItemDate=DTCalc.parseItemDate, refDate=DTCalc.refDate, isRepeating=DTCalc.isRepeating, anchorDayOf=DTCalc.anchorDayOf, nextOccurrence=DTCalc.nextOccurrence, prevOccurrence=DTCalc.prevOccurrence, advanceRepeating=DTCalc.advanceRepeating, expandOccurrences=DTCalc.expandOccurrences, shiftToDay=DTCalc.shiftToDay, shiftDateKey=DTCalc.shiftDateKey, monthEndRule=DTCalc.monthEndRule, toHalfWidth=DTCalc.toHalfWidth, isTimeBlock=DTCalc.isTimeBlock, buildDueStart=DTCalc.buildDueStart, dropStartAfterDue=DTCalc.dropStartAfterDue, wcNewDueOf=DTCalc.wcNewDueOf, linkParts=DTCalc.linkParts, memoLinks=DTCalc.memoLinks, stripAutoMarks=DTCalc.stripAutoMarks,
    WC=DTWebClass,
    ICON_PX=DTCalc.ICON_PX, isIconData=DTCalc.isIconData, cleanCatIcons=DTCalc.cleanCatIcons, iconCropRect=DTCalc.iconCropRect, encodeIcon=DTCalc.encodeIcon,
    dcCleanDropped=DTCalc.dcCleanDropped, dcDropAdd=DTCalc.dcDropAdd, dcDropUndo=DTCalc.dcDropUndo,
    TT=DTTimetable;

/* ========== 保存領域（localStorage が使えない環境ではメモリに退避） ========== */
var KEY="deadline-tracker-v1";
var mem={}, hasLS=false;
try{ localStorage.setItem("__t","1"); localStorage.removeItem("__t"); hasLS=true; }catch(e){ hasLS=false; }
var store={
  get:function(k){ return hasLS?localStorage.getItem(k):(k in mem?mem[k]:null); },
  set:function(k,v){ if(hasLS){try{localStorage.setItem(k,v);}catch(e){toast("保存できませんでした（空き容量を確認してください）");}} else {mem[k]=v;} }
};

/* ========== 秘密の保存（Cloudflare のアクセスキー） ==========
   localStorage に平文では置かない。この端末のブラウザに「取り出せない鍵」（WebCrypto・extractable:false）を作って
   IndexedDB に置き、AES-GCM で暗号化した文字列（enc1:...）だけを localStorage に保存する。
   守れるもの：localStorage の中身だけが漏れた場合（端末のバックアップ・画面の写り込み・保存領域の抜き出しなど）。
   守れないもの：このページで動くスクリプト自体が乗っ取られた場合（鍵を使って復号できてしまう。そちらはCSPで防ぐ）。
   暗号化できない環境（IndexedDB/WebCrypto が使えない）では、平文で残さず「保存しない」ことにする。 */
var _secretCache={};   // 復号済みの値（このページを開いている間だけ。画面を閉じる直前の自動同期が間に合うように）
function _b64(buf){ var a=new Uint8Array(buf), s=""; for(var i=0;i<a.length;i++) s+=String.fromCharCode(a[i]); return btoa(s); }
function _unb64(str){ var s=atob(str), a=new Uint8Array(s.length); for(var i=0;i<s.length;i++) a[i]=s.charCodeAt(i); return a; }
function _secretKey(){
  if(!(window.crypto&&crypto.subtle&&window.indexedDB)) return Promise.resolve(null);
  return new Promise(function(resolve){
    var req;
    try{ req=indexedDB.open("deadline-secret",1); }catch(e){ resolve(null); return; }
    req.onupgradeneeded=function(){ req.result.createObjectStore("keys"); };
    req.onerror=function(){ resolve(null); };
    req.onsuccess=function(){
      var idb=req.result;
      var done=function(k){ idb.close(); resolve(k||null); };
      try{
        var got=idb.transaction("keys").objectStore("keys").get("k");
        got.onerror=function(){ done(null); };
        got.onsuccess=function(){
          if(got.result) return done(got.result);
          crypto.subtle.generateKey({name:"AES-GCM",length:256}, false, ["encrypt","decrypt"]).then(function(key){
            // 別のタブが先に作っていたらそちらを使う（二重に作ると、先に暗号化した値が読めなくなるため）
            var tx=idb.transaction("keys","readwrite"), os=tx.objectStore("keys"), again=os.get("k"), use=key;
            again.onsuccess=function(){ if(again.result) use=again.result; else os.put(key,"k"); };
            tx.oncomplete=function(){ done(use); };
            tx.onerror=tx.onabort=function(){ done(null); };
          }).catch(function(){ done(null); });
        };
      }catch(e){ done(null); }
    };
  });
}
/* name の値を暗号化して保存する。保存できたら true、できなければ false（平文では残さない） */
function secretSet(name, value){
  if(!value){ secretDel(name); return Promise.resolve(true); }
  _secretCache[name]=value;
  if(!hasLS){ store.set(name, value); return Promise.resolve(true); } // 保存領域が無い環境では、もともとメモリにしか残らない
  return _secretKey().then(function(key){
    if(!key) throw 0;
    var iv=crypto.getRandomValues(new Uint8Array(12));
    return crypto.subtle.encrypt({name:"AES-GCM",iv:iv}, key, new TextEncoder().encode(value)).then(function(ct){
      store.set(name, "enc1:"+_b64(iv)+":"+_b64(ct));
      return true;
    });
  }).catch(function(){
    // 鍵を取れなかっただけで、すでに暗号化して保存してある値まで消さない（平文で残っている値だけを消す）
    try{ var old=localStorage.getItem(name); if(old&&old.indexOf("enc1:")!==0) localStorage.removeItem(name); }catch(e){}
    return false;
  });
}
function secretDel(name){
  delete _secretCache[name];
  if(hasLS){ try{ localStorage.removeItem(name); }catch(e){} } else { delete mem[name]; }
}
/* 旧環境（GitHub 同期・Discord の直接送信）で、この端末に保存した設定を消す。
   トークンや Webhook URL を端末に残さないため。起動のたびに呼んでよい（無ければ何もしない） */
function forgetLegacySettings(){
  ["gh-token","dc-hook","gh-sync","gh-public-acked"].forEach(function(k){ secretDel(k); });
  if(db.settings && db.settings.autoNotify!==undefined){ delete db.settings.autoNotify; saveRaw(); }
}
/* 保存してある値を返す（無ければ ""）。以前の版が平文で保存した値はそのまま使い、暗号化し直す */
function secretGet(name){
  if(_secretCache[name]) return Promise.resolve(_secretCache[name]);
  var raw=store.get(name);
  if(!raw) return Promise.resolve("");
  if(raw.indexOf("enc1:")!==0){
    _secretCache[name]=raw;
    if(hasLS) secretSet(name, raw).then(function(ok){ // 暗号化できればその場で置き換える。できなければ平文は残さず消す（今回の起動中は使える）
      if(!ok) toast("この端末では暗号化して保存できないため、保存してあったアクセスキーを消しました。次回は入力し直してください");
    });
    return Promise.resolve(raw);
  }
  var parts=raw.split(":");
  return _secretKey().then(function(key){
    if(!key) return ""; // 鍵を取れなかった（一時的なエラーかもしれない）。保存してある値は消さずに、今回だけ空として扱う
    if(parts.length!==3) throw 0;
    return crypto.subtle.decrypt({name:"AES-GCM",iv:_unb64(parts[1])}, key, _unb64(parts[2])).then(function(buf){
      var v=new TextDecoder().decode(buf);
      _secretCache[name]=v;
      return v;
    });
  }).catch(function(){
    // 鍵が消えている（サイトデータの削除など）と復号できない。読めない値は残さず、入力し直してもらう
    secretDel(name);
    return "";
  });
}

var WC_SYNC_KINDS=["課題","小テスト","アンケート","教材資料","その他"];
var WC_SYNC_DEFAULT_CATS={"課題":"課題","小テスト":"課題","アンケート":"提出物","教材資料":"資料","その他":""};
function defaultWcConfig(){
  var kinds={}, cats={};
  WC_SYNC_KINDS.forEach(function(k){ kinds[k]=true; cats[k]=WC_SYNC_DEFAULT_CATS[k]; });
  return {kinds:kinds, cats:cats, noDue:"done", importSubmitted:true, autoComplete:true, skipSelfStudy:false, skipOptional:false};
}
function cleanWcConfig(raw){
  var base=defaultWcConfig();
  if(!raw || typeof raw!=="object" || Array.isArray(raw)) return base;
  if(raw.kinds && typeof raw.kinds==="object"){
    WC_SYNC_KINDS.forEach(function(k){ if(typeof raw.kinds[k]==="boolean") base.kinds[k]=raw.kinds[k]; });
  }
  if(raw.cats && typeof raw.cats==="object"){
    WC_SYNC_KINDS.forEach(function(k){
      if(typeof raw.cats[k]==="string"){
        var v=raw.cats[k].replace(/[\u0000-\u001f\u007f]/g,"").trim().slice(0,20);
        base.cats[k]=v;
      }
    });
  }
  if(raw.noDue==="skip" || raw.noDue==="done") base.noDue=raw.noDue;
  if(typeof raw.importSubmitted==="boolean") base.importSubmitted=raw.importSubmitted;
  if(typeof raw.autoComplete==="boolean") base.autoComplete=raw.autoComplete;
  if(typeof raw.skipSelfStudy==="boolean") base.skipSelfStudy=raw.skipSelfStudy;
  if(typeof raw.skipOptional==="boolean") base.skipOptional=raw.skipOptional;
  return base;
}

var db={items:[],templates:[],trash:[],quarantine:[],completions:[],expCarry:0,categories:["仕事","提出物","課題","支払い","プライベート","その他"],catReminders:{},catColors:Object.create(null),catIcons:Object.create(null),wcExcluded:[],dcDropped:[],wcConfig:defaultWcConfig(),timetable:DTTimetable.empty(),settings:{dayHour:9},updatedAt:null};
/* このタブのメモリ上にある db の元になった保存先の版・前回一致時刻・未送信の印・応答待ち送信の履歴。
   localStorage の別キーを全タブで共有すると、古いタブが別タブの版で上書きしたり、別タブの応答待ち送信を誤認したりするため、
   タブごとのメモリと KEY のデータ本体に一緒に保持する（load() 前・関数単体テストでは undefined） */
var _dbRev=undefined, _dbKnownAt=undefined, _dbDirty=undefined, _dbPending=undefined;
/* 読めなかった保存データの元の文字列。次に保存して上書きされる前に退避する（writeDb を参照） */
var _unreadableRaw=null;
/* 端末の保存領域から db と同期メタデータを読む。
   引数なし＝起動時の読み込み（型補正があれば書き戻し、読めないデータは退避して通知）。
   rawOverride 指定あり＝他タブの storage イベントからの再読み込み（配列の空化を反映し、書き戻し・退避はせず、進行中の送信から守るため _editSeq を進める） */
function load(rawOverride){
  var fromOtherTab=(rawOverride!==undefined);
  var raw=fromOtherTab ? rawOverride : store.get(KEY);
  if(!raw){
    _dbRev=null; _dbKnownAt=null; _dbDirty=false; _dbPending=[];
    return;
  }
  var parsedOk=false, typeFixed=false;
  try{
    var d=JSON.parse(raw);
    if(!d || typeof d!=="object" || Array.isArray(d)) throw new Error("invalid");
    parsedOk=true;
    // ここ(自分自身のlocalStorage)は検証しない。既存の表示が急に消えて驚かせないため。
    // 壊れたデータの検証は、外部由来のCloudflareからの取り込み口(proceedPull / autoPullWith)で行う
    if(Array.isArray(d.items)){
      // 型だけは、保存（Worker）の検査に通る形にそろえる（項目は消さない・隔離しない）。変えたときだけ保存し直す（updatedAt は変えない）
      var startDropped=[];
      db.items=d.items.map(function(it){
        if(!it || typeof it!=="object" || Array.isArray(it)) return it;
        var meta={}, f=normalizeItemTypes(it, meta);
        if(!fromOtherTab && !typeFixed && JSON.stringify(f)!==JSON.stringify(it)) typeFixed=true;
        if(meta.startDropped) startDropped.push(it.title);
        return f;
      });
      if(startDropped.length) toast(startDropNote(startDropped)); // 入れてあった値が消えるので、黙って直さない
    } else if(fromOtherTab){ db.items=[]; }
    // templates は後から追加した項目。古いデータには無いので空配列で補う
    if(Array.isArray(d.templates)) db.templates=d.templates; else if(fromOtherTab) db.templates=[];
    // trash も同様に後から追加した項目
    if(Array.isArray(d.trash)) db.trash=d.trash; else if(fromOtherTab) db.trash=[];
    if(Array.isArray(d.quarantine)) db.quarantine=d.quarantine; else if(fromOtherTab) db.quarantine=[];
    if(Array.isArray(d.categories)&&d.categories.length) db.categories=d.categories;
    db.catReminders=cleanCatReminders(d.catReminders);
    db.catColors=cleanCatColors(d.catColors);
    db.catIcons=cleanCatIcons(d.catIcons);
    db.wcExcluded=WC.wcCleanExcluded(d.wcExcluded);
    db.dcDropped=dcCleanDropped(d.dcDropped);
    if(d.wcConfig) db.wcConfig=cleanWcConfig(d.wcConfig);
    db.timetable=TT.clean(d.timetable);
    if(d.settings) db.settings=Object.assign(db.settings,d.settings);
    if(d.updatedAt) db.updatedAt=d.updatedAt; else if(fromOtherTab) db.updatedAt=null;
    adoptCompletions(d);
    // 版・前回一致時刻・未送信の印・応答待ち送信は、データ本体と一緒に保存された値を優先する（古い端末のデータだけは旧キーから引き継ぐ）
    _dbRev=Object.prototype.hasOwnProperty.call(d,"_localRev")
      ? (d._localRev ? String(d._localRev) : null)
      : (store.get("cf-known-rev") || null);
    _dbKnownAt=Object.prototype.hasOwnProperty.call(d,"_localKnownAt")
      ? (d._localKnownAt || null)
      : (store.get("gh-known-updatedAt") || null);
    if(Object.prototype.hasOwnProperty.call(d,"_localDirty")){
      _dbDirty=!!d._localDirty;
    } else {
      var sd=store.get("sync-dirty");
      _dbDirty=(sd===null) ? !!(db.updatedAt && _dbKnownAt!==db.updatedAt) : (sd==="1");
    }
    _dbPending=Array.isArray(d._localPending)
      ? d._localPending.filter(function(p){ return p && typeof p.updatedAt==="string" && p.updatedAt; }).slice(-5)
      : [];
    if(fromOtherTab && typeof _editSeq==="number") _editSeq++; // 他タブの変更を取り込んだら進め、進行中の古い送信の markClean で消されないようにする
  }catch(e){
    if(fromOtherTab) return;
    // 読めなかった元のデータは、次に保存して上書きされる前に退避する（writeDb を参照）。
    // データが読めなかったのに古い版（cf-known-rev）だけを引き継ぐと、空の内容でサーバーを上書きしうるため null にする
    _unreadableRaw=raw;
    _dbRev=null; _dbKnownAt=null; _dbDirty=false; _dbPending=[];
    toast("保存されていたデータを読めませんでした。次に保存するとき、元のデータを別の場所に残します");
  }
  // 以前この端末だけに持っていた経験値(settings.exp)は、同期される記録へ移す
  if(db.settings.exp){ db.expCarry=(db.expCarry||0)+db.settings.exp; delete db.settings.exp; }
  // ゴミ箱は、壊れた項目を除いて trashId を補い（古い形式との互換）、30日を過ぎたものと上限(60件)を超えた古いものを整理する
  db.trash=tidyTrash(db.trash);
  if(typeFixed && !fromOtherTab) writeDb(); // 型を直した項目があれば、保存し直す（updatedAt は変えない）
  // 「人の未送信の変更」の印が無い端末（この版より前）は、前回同期した時刻との比較で初期値を決める
  if(parsedOk && !fromOtherTab && store.get("sync-dirty")===null){
    store.set("sync-dirty", _dbDirty ? "1" : "0");
  }
}
/* 他タブの保存（storage イベント等）をこのタブの db へ反映する入口 */
function reloadFromStorage(raw){ if(raw) load(raw); }
/* 通常の保存（人の操作）。呼ぶたびに「この端末で今変更した」時刻を刻み、「人の未送信の変更あり」の印を立てる */
var _editSeq=0; // 人の保存の回数（送信中に新しい編集が入ったかを見分ける）
function save(){ db.updatedAt=new Date().toISOString(); _editSeq++; _dbDirty=true; store.set("sync-dirty","1"); writeDb(); }
/* 人の操作で変えた内容を保存し、画面を描き直して、自動同期を予約する。同期する内容を変えた操作は、これを通す（予約し忘れると、しばらく他の端末に届かない） */
function commitChange(){ save(); render(); scheduleAutoSync(); }
/* 機械の処理（期限切れの自動完了）の保存。同じデータ・同じ時刻からは、どの端末でも同じ結果になるので、
   「人の未送信の変更」の印は立てない（立てると、他の端末の更新の自動取り込みが止まる）。updatedAt は進める */
function saveAuto(){ db.updatedAt=new Date().toISOString(); writeDb(); }
/* 人の操作による、まだ送っていない変更があるか。印が無い（この版より前の）端末は、前回同期した時刻との比較で決める */
function hasUnsyncedChanges(){
  // 単体テスト（loadAppFunctions）で load() なしに呼ばれる場合のみ旧キーへフォールバックする
  if(typeof _dbDirty!=="undefined") return _dbDirty;
  var d=store.get("sync-dirty");
  if(d===null) return !!(db.updatedAt && store.get("gh-known-updatedAt")!==db.updatedAt);
  return d==="1";
}
/* 送信（PUT）か取り込みが成功したときに、印を消す。mark は送る内容を作った時点の _editSeq。
   送信中に新しい人の編集が入っていたら（_editSeq が進んでいたら）消さない。KEY への永続化は呼び出し側が最後に1回 writeDb() で行う */
function markClean(mark){
  if(mark===undefined || mark===_editSeq){
    if(typeof _dbDirty!=="undefined") _dbDirty=false;
    store.set("sync-dirty","0"); // 既存テスト・旧版互換のため併記
  }
}
/* 保存データと同期メタデータ（版・前回一致時刻・未送信の印・応答待ち送信）を1回で KEY に書く。
   読めなかった元のデータがあれば、上書きする前に別のキーへ退避する */
function writeDb(){
  if(typeof _unreadableRaw!=="undefined" && _unreadableRaw!==null){
    // 前に退避したものが残っていれば上書きしない（2回目以降は別のキーに残す）
    var bk=KEY+"-unreadable";
    if(store.get(bk)!==null) bk=KEY+"-unreadable-"+Date.now();
    try{ store.set(bk, _unreadableRaw); }catch(e){}
    _unreadableRaw=null;
  }
  var packed=Object.assign({}, db);
  if(typeof _dbRev!=="undefined") packed._localRev=_dbRev;
  if(typeof _dbKnownAt!=="undefined") packed._localKnownAt=_dbKnownAt;
  if(typeof _dbDirty!=="undefined") packed._localDirty=_dbDirty;
  if(typeof _dbPending!=="undefined" && Array.isArray(_dbPending) && _dbPending.length) packed._localPending=_dbPending;
  store.set(KEY,JSON.stringify(packed));
}
/* ゴミ箱の項目を整える。元に戻せない（item が無い）項目は除き、trashId が無い古い形式には振る。
   tidyTrash から使う（読み込み・取り込みの両方） */
function normalizeTrash(list){
  if(!Array.isArray(list)) return [];
  return list.filter(function(t){ return t && typeof t==="object" && t.item && typeof t.item==="object"; })
    .map(function(t){
      if(!t.trashId) t.trashId="tr"+Date.now().toString(36)+Math.random().toString(36).slice(2,6);
      return t;
    });
}
/* ゴミ箱を整える。normalizeTrash のあと、30日を過ぎたものを除き、上限(60件)を超えた古いものを捨てる。
   起動時の読み込み（load）と、取り込み（adoptIncoming）の両方で使う */
function tidyTrash(list){
  var cutoff=Date.now()-30*86400000;
  var t=normalizeTrash(list).filter(function(x){ return new Date(x.deletedAt).getTime()>=cutoff; });
  if(t.length>TRASH_MAX) t=t.slice(t.length-TRASH_MAX);
  return t;
}
/* Cloudflareから受け取った内容をそのまま保存するとき用。
   updatedAtは呼び出し側でリモートの値に合わせてから使うため、ここでは上書きしない */
function saveRaw(){ writeDb(); }

/* 完了の記録（いつ・締切の何時間前に終えたか・獲得EXP）。data.json に入れて端末間で同期し、
   週次レビューでまとめる。古い記録は上限を超えたら捨て、そのEXPだけ expCarry に繰り越す */
var COMPLETION_LIMIT=500;
function cleanCompletions(arr){
  var seen={};
  return (Array.isArray(arr)?arr:[]).filter(function(c){
    if(!c || typeof c.id!=="string" || isNaN(new Date(c.doneAt).getTime())) return false;
    if(seen[c.id]) return false; // 同じ id の記録は1件だけ残す（先に出たものを残す）
    seen[c.id]=1; return true;
  }).map(function(c){ var x=Object.assign({},c); x.exp=Math.max(0,Number(x.exp)||0); return x; });
}
function adoptCompletions(d){
  if(Array.isArray(d.completions)) db.completions=cleanCompletions(d.completions);
  if(typeof d.expCarry==="number" && d.expCarry>=0) db.expCarry=d.expCarry;
}
/* 外部から受け取ったデータを、存在する入れ物だけ現在の db に反映する */
function adoptIncoming(d,opts){
  opts=opts||{};
  var check=opts.check||sanitizeIncomingItems(Array.isArray(d.items)?d.items:[]);
  if(Array.isArray(d.items)) db.items=check.kept;
  if(check.quarantined.length){
    // 「idが重複している」は、同じ id の隔離が既にあれば足さない（同じデータを取り込み直すたびに隔離が重なって増えないように）。他の理由は従来どおり足す
    var dupIds=Object.create(null);
    db.quarantine.forEach(function(q){ if(q&&q.reason==="idが重複している"&&q.raw&&typeof q.raw.id==="string") dupIds[q.raw.id]=true; });
    db.quarantine=db.quarantine.concat(check.quarantined.filter(function(q){
      if(q.reason!=="idが重複している") return true;
      if(dupIds[q.raw.id]) return false; // 既にある分と、同じ取り込みの中で先に足した分は重ねない
      dupIds[q.raw.id]=true; return true;
    }));
  }
  var meta=sanitizeIncomingMeta(d);
  if(meta.templates) db.templates=meta.templates;
  if(Array.isArray(d.trash)) db.trash=tidyTrash(d.trash); // 起動時の load と同じ整理（30日・60件）をかける
  if(meta.categories) db.categories=meta.categories;
  if(d.catReminders) db.catReminders=cleanCatReminders(d.catReminders);
  if(d.catColors) db.catColors=cleanCatColors(d.catColors);
  if(d.catIcons) db.catIcons=cleanCatIcons(d.catIcons);
  if(d.wcExcluded) db.wcExcluded=WC.wcCleanExcluded(d.wcExcluded);
  if(d.dcDropped) db.dcDropped=dcCleanDropped(d.dcDropped);
  if(d.wcConfig) db.wcConfig=cleanWcConfig(d.wcConfig);
  if(d.timetable) db.timetable=TT.clean(d.timetable);
  adoptCompletions(d);
  if(opts.settings && d.settings) db.settings=Object.assign(db.settings,d.settings);
  return check;
}
function trimCompletions(){
  while(db.completions.length>COMPLETION_LIMIT){
    var c=db.completions.shift();
    db.expCarry=(db.expCarry||0)+(c.exp||0);
  }
}
function totalExp(){
  return (db.expCarry||0)+db.completions.reduce(function(a,c){ return a+(c.exp||0); },0);
}

/* 開始を外した項目（題名の配列）を知らせる文 */
function startDropNote(titles){
  var name=(typeof titles[0]==="string" && titles[0].trim())?titles[0]:"（無題）";
  return "「"+name+"」"+(titles.length>1?"など"+titles.length+"件":"")+"は、開始が締切より後だったため開始を外しました";
}
/* 項目1件の型を、保存（Worker）の検査に通る形にそろえた新しいオブジェクトを返す。隔離はしない（id・title は見ない。due は開始との前後だけを見て、値は変えない）。
   取り込み（sanitizeIncomingItems）と、起動時の端末内データ（load）の両方で使う。端末内に古い型の項目が残っていると、
   Worker が全体の保存を 400 で断り、自動同期が止まるため。meta を渡すと、開始が締切より後で外したときに meta.startDropped=true を立てる */
function normalizeItemTypes(it, meta){
  var fixed=Object.assign({}, it);
  // 文字列でなければならない欄（Worker の ITEM_STRING_KEYS とそろえる。文字列でないと全体の保存が 400 で止まるため）
  ["memo","place","fromRep","fromRepKey","classId","wc","wcDue","wcKey","src","dmid","ev","sender","srv","conf","aiNote","addedAt"].forEach(function(k){
    if(fixed[k]!==undefined && fixed[k]!==null && typeof fixed[k]!=="string") delete fixed[k];
  });
  if(fixed.cat!==undefined && typeof fixed.cat!=="string") fixed.cat="その他";
  if(typeof fixed.place==="string" && fixed.place.length>100) fixed.place=fixed.place.slice(0,100); // 登録の画面の上限（100字）に切り詰める。Worker の検査（itemrules.js）と同じ上限
  if(fixed.wcNewDue!==undefined && (typeof fixed.wcNewDue!=="string" || isNaN(new Date(fixed.wcNewDue)))) delete fixed.wcNewDue; // WebClass で変わった締切（日時の文字列だけ。文字列でないと、Worker が保存を断る）
  // 開始日時（start）も型と日付の妥当性をここで整える（falsy な ""・0・false や load() 時の不正値も残さない）
  if(fixed.start!==undefined && fixed.start!==null){
    if(typeof fixed.start!=="string" || !fixed.start.trim() || isNaN(new Date(fixed.start).getTime())) delete fixed.start;
  }
  if(fixed.rep!==undefined && fixed.rep!==null && (typeof fixed.rep!=="string" || ["none","weekly","biweekly","monthly","yearly"].indexOf(fixed.rep)<0)) fixed.rep="none";
  if(fixed.skip!==undefined && fixed.skip!==null && !Array.isArray(fixed.skip)) delete fixed.skip;
  // 保存（Worker）の検査と同じ形・範囲にそろえる。1件の不正値が残ると、全体の保存が止まるため
  if(Array.isArray(fixed.skip)) fixed.skip=fixed.skip.filter(function(s){ return typeof s==="string" && /^\d{4}-\d{2}-\d{2}$/.test(s); });
  ["repCount","repDay","seq"].forEach(function(k){ if(fixed[k]!==undefined && fixed[k]!==null && !(typeof fixed[k]==="number" && isFinite(fixed[k]) && Math.floor(fixed[k])===fixed[k])) delete fixed[k]; });
  if(fixed.repCount!==undefined && fixed.repCount!==null && fixed.repCount<0) delete fixed.repCount;
  if(fixed.repDay!==undefined && fixed.repDay!==null && (fixed.repDay<1 || fixed.repDay>31)) delete fixed.repDay;
  if(fixed.seq!==undefined && fixed.seq!==null && fixed.seq<0) delete fixed.seq;
  if(fixed.rep && fixed.rep!=="none" && typeof fixed.repCount!=="number") fixed.repCount=0;
  ["allDay","autoComplete","calHide","unverified"].forEach(function(k){ if(fixed[k]!==undefined && fixed[k]!==null && typeof fixed[k]!=="boolean") delete fixed[k]; });
  if(fixed.pick!==undefined && (typeof fixed.pick!=="string" || !/^\d{4}-\d{2}-\d{2}$/.test(fixed.pick))) delete fixed.pick; // 今日の一手の印は "YYYY-MM-DD" だけ
  if(typeof fixed.due==="string" && dropStartAfterDue(fixed, fixed.due) && meta) meta.startDropped=true;
  if(typeof fixed.done!=="boolean") fixed.done=!!fixed.done;
  return fixed;
}
/* 取り込んだ項目を検証する。取り込み口(load/proceedPull/autoPullWith)でのみ使う。
   必須(id・title・有効なdue)が壊れている項目は隔離し、それ以外の軽微な不正値は
   既定値に補正して使い続けられるようにする */
function sanitizeIncomingItems(rawItems){
  var kept=[], quarantined=[], startDropped=[]; // startDropped：開始が締切より後だったため、開始を外した項目の題名
  var keptIds=Object.create(null); // 採用した id。同じ id の2件目以降は隔離する（Worker の重複検査で同期が止まるのを防ぐ）
  (rawItems||[]).forEach(function(it){
    if(!it || typeof it!=="object"){ quarantined.push({qid:"q"+Date.now().toString(36)+Math.random().toString(36).slice(2,6), reason:"項目の形式が不正", raw:it}); return; }
    if(typeof it.id!=="string" || !it.id){ quarantined.push({qid:"q"+Date.now().toString(36)+Math.random().toString(36).slice(2,6), reason:"idが無い、または不正", raw:it}); return; }
    if(typeof it.title!=="string" || !it.title.trim()){ quarantined.push({qid:"q"+Date.now().toString(36)+Math.random().toString(36).slice(2,6), reason:"タイトルが無い、または不正", raw:it}); return; }
    var due=new Date(it.due);
    if(typeof it.due!=="string" || isNaN(due.getTime())){ quarantined.push({qid:"q"+Date.now().toString(36)+Math.random().toString(36).slice(2,6), reason:"締切日(due)が不正な日付：「"+it.due+"」", raw:it}); return; }
    if(keptIds[it.id]){ quarantined.push({qid:"q"+Date.now().toString(36)+Math.random().toString(36).slice(2,6), reason:"idが重複している", raw:it}); return; }
    // ここから先は軽微な不正。項目ごと隔離せず、既定値に補正して使う
    var meta={}, fixed=normalizeItemTypes(it, meta);
    if(meta.startDropped) startDropped.push(it.title);
    // Z の無い日時は、この端末では端末の時刻（JST）として読まれる。Worker も同じ時刻に読めるよう、Z の付いた形で残す
    fixed.due=due.toISOString();
    if(fixed.start!==undefined && fixed.start!==null){
      var s=new Date(fixed.start);
      if(typeof fixed.start!=="string" || isNaN(s.getTime())) delete fixed.start; // 開始日が壊れていれば無かったことにする
      else fixed.start=s.toISOString();
    }
    keptIds[it.id]=true;
    kept.push(fixed);
  });
  return {kept:kept, quarantined:quarantined, startDropped:startDropped};
}
/* 取り込んだテンプレート・カテゴリの形を整える。名前が文字列でないものは捨てる
   （項目と同じく、壊れた値で候補や表示を崩さないため）。無ければ null を返す */
function sanitizeIncomingMeta(d){
  var out={templates:null, categories:null};
  if(Array.isArray(d.templates)) out.templates=d.templates.filter(function(t){ return t&&typeof t==="object"&&typeof t.name==="string"&&t.name; });
  if(Array.isArray(d.categories)){
    var cats=d.categories.filter(function(c){ return typeof c==="string"&&c.trim(); });
    if(cats.length) out.categories=cats;
  }
  return out;
}

