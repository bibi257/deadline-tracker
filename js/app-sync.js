// 締切トラッカーの画面（app.js から分けたもの）：自動同期・Cloudflare の通信・同期と読み込み・上書きの確認。即時関数で包まず、名前は全ファイルで共有する。
// 読み込み順は scripts/build.mjs の APP_SCRIPTS（index.html と同じ）。ファイルの先頭で実行する文は、読み込み順で前のファイルの名前しか使えない。
"use strict";

/* 締切を登録・編集したとき、設定が揃っていれば自動で同期する。
   同期先やトークンが未設定なら何もしない（初回利用者の邪魔をしない）。
   opts.keepalive=true を渡すと、ページ離脱時の送信が中断されにくいよう fetch に keepalive を付ける */
function autoSyncIfConfigured(opts){
  clearTimeout(_autoSyncTimer); _autoSyncTimer=null;
  if(!db.settings.autoSync) return Promise.resolve();
  var keepalive=!!(opts===true || (opts && opts.keepalive));
  return getStoredSyncConfig().then(function(cfg){
    if(!cfg) return;
    if(keepalive) cfg.keepalive=true;
    return runAutoSync(cfg);
  }).catch(function(){}); // 自動処理なので、失敗は runAutoSync の中で扱う
}

/* 自動同期・世代管理の状態変数：
   - _autoSyncTimer: 連続編集を3秒まとめるタイマー
   - _autoSyncInFlight: 送信中の Promise（重複送信と送信中の storage 反映を抑止する）
   - _autoSyncQueuedCfg / _autoSyncQueuedPromise: 送信中に重なった後続呼び出しを1本にまとめ、全呼び出し元が再送完了まで待つための共有 Promise
   - _autoSyncBlockedShown: 409 停止の案内トーストを1回に抑える印
   - _syncGen: 同期・読み込み・復元で版が確定するたびに加算する世代番号（autoPullWith が遅れた古い GET 応答を捨てる判定に使う） */
var _autoSyncTimer=null, _autoSyncInFlight=null, _autoSyncQueuedCfg=null, _autoSyncQueuedPromise=null, _autoSyncBlockedShown=false;
var _syncGen=0;

function finishAutoSyncSuccess(pushedAt, mark){
  markSynced("自動同期");
  markPulled(); // 送った内容＝この端末の最新状態としてよい
  cfSaveKnownUpdatedAt(pushedAt); // 保存先ともこの時点で一致した
  markClean(mark);
  if(typeof writeDb==="function") writeDb();
  _autoSyncBlockedShown=false;
  _autoSyncFailShown=""; _lastAutoSyncError=null;
}

function runAutoSync(cfg){
  if(cfAutoBlocked(cfg)) return Promise.resolve();
  // すでに自動同期の送信中なら重ねて送らない（同じ If-Match で自分どうし 409 になるのを防ぐ）。
  // 複数回重なっても共有の待機 Promise を返し、前の送信が終わったあとに最新の内容で1回だけ送り直す
  if(_autoSyncInFlight){
    _autoSyncQueuedCfg=cfg;
    if(!_autoSyncQueuedPromise){
      _autoSyncQueuedPromise=_autoSyncInFlight.then(function(){
        _autoSyncQueuedPromise=null;
        if(!_autoSyncQueuedCfg) return;
        var nextCfg=_autoSyncQueuedCfg; _autoSyncQueuedCfg=null;
        return runAutoSync(nextCfg);
      });
    }
    return _autoSyncQueuedPromise;
  }
  var pushedAt=db.updatedAt; // 送信中に別の編集が入っても、送った時点の値を記録するため捕捉しておく
  var mark=_editSeq;         // 送る内容を作った時点の、人の編集の回数
  var payload=syncPayload();
  var keepalive=!!cfg.keepalive; // 409 リカバリの再送時にも引き継ぐため退避する
  var sentBaseRev=(cfg.ifMatch!==undefined && cfg.ifMatch!==null) ? String(cfg.ifMatch) : (cfKnownRev()||"0");
  var hadPending=cfPendingList().length>0; // 今回の送信より前に、このタブの応答未確認の送信が残っているか
  // 手元の rev を If-Match に付けて直接送る（衝突は Worker が 409 で断る）。先に全データを読み直さない
  var sync=cfPut(cfg,payload)
    .then(function(res){
      if(res && res.status===409 && hadPending){
        // 直前に応答を失った自分の送信が届いていただけであれば、版を合わせて続行する（#249）
        return cfFetchState(cfg).then(function(r){
          if(r && r.sha && isOwnPendingPush(r, sentBaseRev)){
            var rec=cfCommitPendingRecovery(r.sha, r.updatedAt, r.fp, mark);
            if(rec.alreadySynced) return null;
            cfg.ifMatch=r.sha;
            cfg.keepalive=keepalive;
            return cfPut(cfg,payload);
          }
          // 別端末の更新と確定したので、この baseRev に紐づく古い未確認印は消して以後の不要な GET を防ぐ
          cfDropPendingByBaseRev(sentBaseRev);
          return res;
        }, function(){ return res; });
      }
      return res;
    })
    .then(function(res){
      if(res && res.status===409){
        // 新しい版で自動的に送り直すと、他の端末の更新を消してしまう。止めて知らせる
        _autoSyncQueuedCfg=null;
        if(!_autoSyncBlockedShown){
          _autoSyncBlockedShown=true;
          toast("Cloudflareに他の端末の更新があるため、自動同期を止めました。設定（右上のメニュー（☰））で読み込むか同期するかを選んでください");
        }
        return null;
      }
      return res;
    })
    .then(function(res){
      if(res && (res.status===401 || res.status===429)) cfNoteAuthFailure({status:res.status});
      if(res && res.ok){
        finishAutoSyncSuccess(pushedAt, mark);
        toast("Cloudflareに自動同期しました");
      } else if(res && res.status!==409 && res.status!==401 && res.status!==429){
        return noteAutoSyncFailure(res); // 400・413・5xx など。黙って止まらず、理由を知らせる
      }
    })
    .catch(function(e){ cfNoteAuthFailure(e); /* 自動処理なので、ほかの失敗は通知しない */ });
  var done=sync.then(function(){
    if(_autoSyncInFlight===done) _autoSyncInFlight=null;
    if(typeof _deferStorageReload!=="undefined" && _deferStorageReload && typeof runDeferredRefresh==="function") runDeferredRefresh();
  },function(){
    if(_autoSyncInFlight===done) _autoSyncInFlight=null;
    if(typeof _deferStorageReload!=="undefined" && _deferStorageReload && typeof runDeferredRefresh==="function") runDeferredRefresh();
  });
  _autoSyncInFlight=done;
  return done;
}
/* 自動同期が 400・413・5xx などで断られたとき、Worker が返す理由を1回だけトーストで出し、設定の同期の節にも残す。
   同じ理由の失敗が続く間は、トーストを繰り返さない（成功したら記録を消す） */
var _autoSyncFailShown="", _lastAutoSyncError=null;
/* Worker が保存を断った理由の末尾の「（id の先頭20字）」から項目を探し、題名を添える（id だけでは、どの予定を直せばよいか分からないため） */
function withItemTitle(reason){
  var m=/（([^（）]+)）$/.exec(reason), hit=m && db.items.filter(function(it){ return it && typeof it.id==="string" && it.id.slice(0,20)===m[1]; })[0];
  return hit && hit.title ? reason+"「"+hit.title+"」" : reason;
}
function noteAutoSyncFailure(res){
  return res.json().catch(function(){ return {}; }).then(function(j){
    var raw=String((j&&(j.error||j.message))||("HTTP "+res.status)).slice(0,500);
    var titled=withItemTitle(raw);
    var reason=raw.slice(0,150)+titled.slice(raw.length);
    _lastAutoSyncError={reason:reason, at:Date.now()};
    if(_autoSyncFailShown!==reason){
      _autoSyncFailShown=reason;
      toast("自動同期に失敗しました："+reason+"。設定（右上のメニュー（☰））の同期から送り直せます");
    }
  });
}
/* 完了・削除などの操作は続けて行うことが多いので、少し待ってからまとめて1回だけ自動同期する。
   画面を閉じる(アプリを切り替える)ときは待たずにすぐ送る（opts.keepalive=true で離脱時も届きやすくする） */
function scheduleAutoSync(){
  if(!db.settings.autoSync) return;
  clearTimeout(_autoSyncTimer);
  _autoSyncTimer=setTimeout(autoSyncIfConfigured, 3000);
}
function flushAutoSync(opts){ if(_autoSyncTimer) return autoSyncIfConfigured(opts); return Promise.resolve(); }

/* 保存先へ送る内容。設定(テーマ等)とこの端末専用の隔離データは含めない */
function syncPayload(){
  return {items:db.items, templates:db.templates, trash:db.trash, categories:db.categories, catReminders:db.catReminders, catColors:db.catColors, catIcons:db.catIcons, wcExcluded:db.wcExcluded, dcDropped:db.dcDropped, wcConfig:db.wcConfig, timetable:db.timetable,
          completions:db.completions, expCarry:db.expCarry||0, updatedAt:db.updatedAt};
}

/* Cloudflare 上に、この端末が前回の同期・読み込み以降に知らない更新があるか */
function remoteHasUnknownChanges(r){
  if(!r.sha) return false;              // まだデータが無い
  return cfKnownRev()!==r.sha;          // 版（rev）で比べる。一度も読み込み・同期していない端末は、既存の内容を知らない
}

/* 期限切れからの経過日数。滞留（長く放置されている状態）の判定に使う */
function overdueDays(it){
  var due=parseItemDate(it);
  if(due>=new Date()) return -1;
  return daysBetween(due, new Date());
}
function isStale(it){ return overdueDays(it)>=7; }

/* 最後に同期・読み込みした時刻を記録する（設定タブに表示して、
   同期し忘れに気づけるようにするため） */
function markSynced(kind){
  store.set("gh-last-sync", JSON.stringify({at:new Date().toISOString(), kind:kind}));
  var warn=document.querySelector(".sync-warn"); if(warn) warn.remove(); // 設定画面の「未入力」「停止中」の案内は、同期できたら消す
  flashSynced();
}
/* 同期が終わったことを、ヘッダーに一瞬だけ「✓ 同期済み」と出して知らせる */
function flashSynced(){
  var bar=document.getElementById("lvlBar"); if(!bar) return;
  var old=document.querySelector(".sync-flash"); if(old) old.remove();
  var f=h('<span class="sync-flash" role="status">✓ 同期済み</span>');
  bar.appendChild(f);
  setTimeout(function(){ f.classList.add("out"); setTimeout(function(){ f.remove(); }, 400); }, 1600);
}
/* この端末が Cloudflare 上のデータを最後に取得した時刻。
   「同期する」の前にこれが古いままだと、古い内容で上書きしてしまう危険がある */
function markPulled(){
  store.set("gh-last-pulled", new Date().toISOString());
}
function hoursSincePulled(){
  var raw=store.get("gh-last-pulled");
  if(!raw) return null; // 一度も取得していない（まだ判断材料がない）
  return (Date.now()-new Date(raw).getTime())/3600000;
}
/* 「3時間前」のような相対表記にする。数字より状態が伝わりやすい */
function lastSyncText(){
  var raw=store.get("gh-last-sync");
  if(!raw) return null;
  try{
    var d=JSON.parse(raw);
    var t=new Date(d.at);
    var min=Math.floor((Date.now()-t)/60000);
    var rel;
    if(min<1) rel="たった今";
    else if(min<60) rel=min+"分前";
    else if(min<24*60) rel=Math.floor(min/60)+"時間前";
    else rel=Math.floor(min/1440)+"日前";
    return {
      text:t.getFullYear()+"/"+(t.getMonth()+1)+"/"+t.getDate()+" "+pad(t.getHours())+":"+pad(t.getMinutes()),
      rel:rel, kind:d.kind||"同期", stale:(min>=24*60)
    };
  }catch(e){ return null; }
}

/* ========== 保存先の判定（Cloudflare の Worker） ==========
   このアプリが Worker から配信されているとき（同じ場所に /api/health がある）は、締切データを Worker に保存する。
   ほかの場所（ファイルを直接開いたときなど）では、同期はできず、端末の中のデータだけで使う。
   判定は起動時に1回。通信できなかったときは、前回の判定を使う（オフラインでも保存先が変わらないように） */
var CF=store.get("sync-backend")==="cf" ? true : null, _cfProbe=null, _cfKeyHinted=false;
function cfDetect(){
  if(_cfProbe) return _cfProbe;
  if(location.protocol==="file:"){ CF=false; return (_cfProbe=Promise.resolve(false)); }
  _cfProbe=fetch(location.origin+"/api/health",{cache:"no-store"})
    .then(function(res){
      if(res.status===404) return null;
      if(!res.ok) throw new Error("HTTP "+res.status); // 5xx・429・408 等は一時的な失敗。決めつけず .catch で再確認できるようにする（#250）
      return res.json();
    })
    .then(function(j){
      CF=!!(j&&j.ok===true);
      store.set("sync-backend", CF?"cf":"");
      if(CF && !_cfKeyHinted){
        _cfKeyHinted=true;
        secretGet("cf-key").then(function(k){ if(!k){ toast("一覧の上の案内から、アクセスキーを入れてください"); softRender(); } });
      }
      return CF;
    })
    .catch(function(){ _cfProbe=null; return CF===true; }); // 通信できない・一時エラーのときは決めつけず、前回の判定のまま
  return _cfProbe;
}
/* 保存先の名前（画面の文言用） */
function RN(){ return "Cloudflare"; }

function cfConfigFor(key){
  return {kind:"cf", api:location.origin+"/api/data", headers:{"Authorization":"Bearer "+key}};
}
function getStoredCfConfig(){
  return secretGet("cf-key").then(function(key){ return key ? cfConfigFor(key) : null; });
}
/* Worker の /api/data を読む。{rev, data}。データがまだ無ければ rev 0・data null */
function cfFetchData(cfg){
  return fetch(cfg.api+"?_="+Date.now(),{headers:cfg.headers, cache:"no-store"})
    .then(function(res){
      if(!res.ok) return res.json().catch(function(){ return {}; }).then(function(e){
        var err=new Error(e.error||e.message||("HTTP "+res.status));
        err.status=res.status; // 401・429 を自動処理が見分けるため
        throw err;
      });
      return res.json();
    });
}
/* 認証の失敗(401)を受けたら、ページを開き直すか、設定でアクセスキーを入れ直すまで、自動の通信をしない。
   古いキーの端末が自動通信で失敗を重ねると、同じ回線の正しい端末まで Worker に止められる(10分に10回)ため。
   429(すでに止められている)のときは、理由を一度だけ知らせる */
var _cfAuthStopped=false, _cfLimitShown=false;
function cfAutoBlocked(cfg){ return cfg.kind==="cf" && _cfAuthStopped; }
function cfNoteAuthFailure(err){
  var st=err && err.status;
  if(st===401){
    if(_cfAuthStopped) return;
    _cfAuthStopped=true;
    toast("アクセスキーが違うため、自動の読み込み・同期を止めました。設定（右上のメニュー（☰））で入れ直してください");
  } else if(st===429 && !_cfLimitShown){
    _cfLimitShown=true;
    toast("認証の失敗が続いたため、しばらく使えません。10分ほど待ってください");
  }
}
/* 初めての端末（アクセスキー未入力）か、キーが違うと分かった端末では、一覧の先頭に案内のカードを出す。
   設定画面へ移らずに、その場でキーを入れて読み込めるようにする */
var _cfKeyOk=false; // このページを開いてから、キーで読み込めたか（暗号化して保存できない端末でも、カードを消すため）
function needsKeyCard(cf, hasKey, authStopped, keyOk){
  return cf===true && !keyOk && (!hasKey || authStopped);
}
function keyCard(){
  var wrong=_cfAuthStopped && !!store.get("cf-key");
  var el=h('<div class="keycard" role="group" aria-labelledby="keycardTitle">'+
    '<div class="keycard-head"><span class="badge"><i>◇</i> '+(wrong?"キー違い":"未同期")+'</span>'+
    '<b id="keycardTitle">'+(wrong?"アクセスキーが違うようです":"この端末はまだ同期していません")+'</b></div>'+
    '<p>'+(wrong?"保存してあるアクセスキーでは読み込めませんでした。正しいキーを入れ直してください。":"アクセスキーを入れると、保存してある予定を読み込みます。")+'</p>'+
    '<div class="keycard-row quick"><input type="password" id="keycardIn" autocomplete="off" placeholder="アクセスキー（APP_KEY）" aria-label="アクセスキー">'+
    '<button type="button">読み込む</button></div>'+
    '<p class="keycard-msg" id="keycardMsg" role="status"></p></div>');
  var input=el.querySelector("input"), btn=el.querySelector("button"), msg=el.querySelector("#keycardMsg");
  function go(){
    var key=input.value.trim();
    if(!key){ msg.textContent="アクセスキーを入力してください。"; return; }
    btn.disabled=true; msg.textContent="確認しています…";
    var cfg=cfConfigFor(key);
    cfFetchData(cfg).then(function(){
      // キーが合うと分かってから保存する（間違ったキーを残して、自動の通信を失敗させないため）
      _cfAuthStopped=false; _cfLimitShown=false; _cfKeyOk=true;
      return secretSet("cf-key", key).then(function(){ return proceedPull(cfg,msg); }).then(function(){ btn.disabled=false; });
    }).catch(function(err){
      var st=err&&err.status;
      msg.textContent=st===401 ? "アクセスキーが違います。" : st===429 ? "認証の失敗が続いたため、しばらく使えません。10分ほど待ってください。" : "読み込めませんでした："+(err&&err.message||"");
      btn.disabled=false;
    });
  }
  btn.onclick=go;
  input.onkeydown=function(e){ if(e.key==="Enter"){ e.preventDefault(); go(); } };
  return el;
}
/* 最後に確認した保存先の版（rev）と一致時刻。
   「他の端末の更新があるか」は端末の時計ではなく Worker が数える rev で判断する。
   タブごとのメモリ（_dbRev / _dbKnownAt）を更新し、KEY 本体への一括永続化は呼び出し側の末尾の writeDb() / saveRaw() で1回だけ行う。
   旧キー（cf-known-rev / gh-known-updatedAt）は既存テスト・旧版端末との移行互換のために併記する */
var CF_REV_KEY="cf-known-rev";
function cfKnownRev(){
  if(typeof _dbRev!=="undefined") return _dbRev;
  var v=store.get(CF_REV_KEY); return v ? String(v) : null;
}
function cfSaveRev(rev){
  if(typeof rev==="number" && rev>=0){
    var s=String(rev);
    _dbRev=s;
    store.set(CF_REV_KEY, s);
  }
}
function cfKnownUpdatedAt(){
  if(typeof _dbKnownAt!=="undefined") return _dbKnownAt;
  return store.get("gh-known-updatedAt");
}
function cfSaveKnownUpdatedAt(at){
  _dbKnownAt=at||null;
  if(at) store.set("gh-known-updatedAt", at);
}
/* 送信内容の短い指紋（fp）。同じミリ秒の時刻に別端末が送った別内容と取り違えないため、updatedAt と items の要旨から作る */
function cfPayloadHash(d){
  if(!d || typeof d!=="object") return "";
  var s=String(d.updatedAt||"")+"|"+(Array.isArray(d.items)?d.items.map(function(i){
    return i ? [i.id||"", i.title||"", i.due||"", i.done?1:0, i.seq||0].join("\x1f") : "";
  }).join("\x1e"):"");
  var h=2166136261;
  for(var i=0;i<s.length;i++){ h^=s.charCodeAt(i); h=Math.imul(h,16777619); }
  return (h>>>0).toString(16);
}
/* 応答未確認の送信履歴（#249）。タブごとの _dbPending に最大5件持ち、KEY 内の _localPending としてデータ本体と一緒に保存する。
   全タブ共有の別キーに置かないことで、別タブの応答待ち送信を古い db のタブが誤認して上書きする事故を防ぐ */
function cfPendingList(){
  return (typeof _dbPending!=="undefined" && Array.isArray(_dbPending)) ? _dbPending : [];
}
function cfAddPendingPush(updatedAt, baseRev, fp){
  if(!updatedAt) return;
  var list=cfPendingList().filter(function(p){ return p.updatedAt!==updatedAt; });
  list.push({updatedAt:updatedAt, baseRev:String(baseRev||"0"), fp:fp||""});
  _dbPending=list.slice(-5);
  if(typeof writeDb==="function") writeDb(); // 送信直後にタブを閉じてもデータと組で残す
}
function cfDropPendingPush(updatedAt){
  if(!updatedAt || !cfPendingList().length) return;
  _dbPending=cfPendingList().filter(function(p){ return p.updatedAt!==updatedAt; });
}
function cfDropPendingByBaseRev(baseRev){
  var b=String(baseRev||"0");
  var list=cfPendingList();
  var next=list.filter(function(p){ return String(p.baseRev||"0")!==b; });
  if(next.length!==list.length){
    _dbPending=next;
    if(typeof writeDb==="function") writeDb();
  }
}
function cfClearAllPending(){
  if(typeof _dbPending!=="undefined") _dbPending=[];
}
/* remote（cfFetchState の戻り値 {updatedAt, fp}、または cfFetchData の data 本体 {updatedAt, items}）が、
   このタブの応答未確認の送信（baseRev が一致し、updatedAt と指紋 fp の両方が一致）かを判定する */
function isOwnPendingPush(remote, baseRev){
  if(!remote || typeof remote!=="object" || !remote.updatedAt) return false;
  var list=cfPendingList();
  if(!list.length) return false;
  var b=String(baseRev||"0");
  var rfp=remote.fp || cfPayloadHash(remote);
  return list.some(function(p){
    return p.updatedAt===remote.updatedAt && String(p.baseRev||"0")===b && (!p.fp || p.fp===rfp);
  });
}
/* 応答を失った自分の送信がサーバーに届いていたことを確定する共通処理（runAutoSync / autoPullWith / doSync から呼ぶ）。
   現在の db の内容までサーバーと一致していれば同期済み（alreadySynced:true）とし、追加編集があれば未送信のまま版だけ進める */
function cfCommitPendingRecovery(remoteRev, remoteAt, remoteFp, mark){
  cfClearAllPending();
  cfSaveKnownUpdatedAt(remoteAt);
  cfSaveRev(Number(remoteRev));
  _syncGen=(typeof _syncGen==="number"?_syncGen:0)+1;
  _autoSyncBlockedShown=false;
  _autoSyncFailShown=""; _lastAutoSyncError=null;
  var sameContent=(db.updatedAt===remoteAt && (!remoteFp || cfPayloadHash(db)===remoteFp));
  if(sameContent){
    markSynced("自動同期");
    markPulled();
    markClean(mark);
  }
  if(typeof writeDb==="function") writeDb();
  return {alreadySynced:sameContent};
}
/* 保存先の版（sha の代わりに rev）と更新時刻。まだ無ければ sha:null。
   指紋 fp は応答未確認の送信があるときだけ計算する（通常時の全件走査を避ける） */
function cfFetchState(cfg){
  return cfFetchData(cfg).then(function(j){
    var d=j.data;
    return {cf:true, sha:j.rev>0?String(j.rev):null, updatedAt:(d&&d.updatedAt)||null, fp:(d&&cfPendingList().length)?cfPayloadHash(d):"", itemCount:(d&&Array.isArray(d.items))?d.items.length:0};
  });
}
/* 保存する。If-Match には、最後に確認した版（cfKnownRev）を付け、違っていれば 409（自動では再送しない）。
   承知の上で上書きするときだけ、cfg.ifMatch に確認した版を入れる。上書き前の内容を必ず残したいときは cfg.backup=true（?backup=1）。
   成功したら、応答の rev を「最後に確認した版」としてメモリに保存する（KEY への永続化は呼び出し側が末尾で1回行う）。
   JSON の読み込みのあと（印 backup-next-sync）は、自動・手動のどちらの送信でも、上書き前の内容を必ず残す。
   送る前にページを閉じても忘れないよう、印は端末に保存し、送れたときだけ消す。
   印は読み込みごとに違う値なので、送っている間に別の読み込みがあれば（値が変わっていれば）、消さずに次の回へ残す */
function cfPut(cfg,payload){
  var importMark=store.get("backup-next-sync")||"0";
  var q=(cfg.backup || importMark!=="0")?"?backup=1":"";
  var ifMatch=(cfg.ifMatch!==undefined && cfg.ifMatch!==null) ? String(cfg.ifMatch) : (cfKnownRev()||"0");
  var useKeepalive=!!cfg.keepalive;
  cfg.backup=false; cfg.ifMatch=null; cfg.keepalive=false;
  var bodyText=JSON.stringify(payload);
  var pushedAt=payload && typeof payload.updatedAt==="string" ? payload.updatedAt : "";
  if(pushedAt) cfAddPendingPush(pushedAt, ifMatch, cfPayloadHash(payload));
  var opts={method:"PUT",
    headers:Object.assign({"Content-Type":"application/json","If-Match":ifMatch},cfg.headers),
    body:bodyText};
  // ページを閉じるときの送信だけ、64KB 制限に収まる大きさなら keepalive を付けて届きやすくする
  if(useKeepalive && bodyText.length*3<=60000) opts.keepalive=true;
  return fetch(cfg.api+q, opts)
    .then(function(res){
      if(!res.ok){
        // 4xx はサーバー側で拒否済み（未反映が確実）なので今回分だけ印を外す。5xx はサーバー側で反映済みの可能性があるため残す
        if(pushedAt && res.status>=400 && res.status<500) cfDropPendingPush(pushedAt);
        return res;
      }
      cfClearAllPending();
      if(importMark!=="0" && store.get("backup-next-sync")===importMark) store.set("backup-next-sync","0");
      _syncGen=(typeof _syncGen==="number"?_syncGen:0)+1;
      return res.clone().json().then(function(j){ cfSaveRev(j&&j.rev); return res; }, function(){ return res; });
    });
}
/* ---- 世代バックアップ（Cloudflare）。設定の「バックアップと復元」から、一覧・中身の確認・復元をする ---- */
function cfSnapUrl(cfg,id){ return cfg.api.replace(/\/data$/,"/snapshots")+(id===undefined?"":"/"+encodeURIComponent(id)); }
function cfGetJson(cfg,url){
  return fetch(url,{headers:cfg.headers, cache:"no-store"}).then(function(res){
    if(!res.ok) return res.json().catch(function(){ return {}; }).then(function(e){
      var err=new Error(e.error||e.message||("HTTP "+res.status));
      err.status=res.status;
      throw err;
    });
    return res.json();
  });
}
/* 一覧。[{id, at(保存した時刻。epoch秒), rev, size(バイト)}]を新しい順に */
function cfFetchSnapshots(cfg){
  return cfGetJson(cfg,cfSnapUrl(cfg)).then(function(j){ return Array.isArray(j.snapshots) ? j.snapshots : []; });
}
/* 1件の中身。{id, at, rev, data} */
function cfReadSnapshot(cfg,id){
  return cfGetJson(cfg,cfSnapUrl(cfg,id)).then(function(j){
    if(!j || !j.data || !Array.isArray(j.data.items)) throw new Error("この世代バックアップの形式が読み取れません");
    return j;
  });
}
/* 保存した時刻（epoch秒）を、日本時間の「2026/10/29 22:24」に */
function fmtSnapAt(sec){
  var d=new Date(sec*1000+9*3600*1000), p2=function(n){ return ("0"+n).slice(-2); };
  return d.getUTCFullYear()+"/"+(d.getUTCMonth()+1)+"/"+d.getUTCDate()+" "+p2(d.getUTCHours())+":"+p2(d.getUTCMinutes());
}
/* 世代バックアップの内容(snap=cfReadSnapshotのdata)に戻す。
   先に Cloudflare の今の内容を世代バックアップに残してから(?backup=1)置き換え、成功したらこの端末のデータも置き換える。
   失敗したら例外にして、この端末のデータは変えない。使った世代バックアップは消えない */
function cfRestoreSnapshot(cfg,snap){
  var check=sanitizeIncomingItems(snap.items);
  var payload=Object.assign({}, snap, {items:check.kept, updatedAt:new Date().toISOString()});
  return cfFetchData(cfg).then(function(cur){
    cfg.ifMatch=String(cur.rev); // 今の版を確かめたうえで置き換える（同時に他の端末が更新していたら 409）
    cfg.backup=true;             // 今の内容を、間隔に関わらず必ず世代バックアップに残す
    return cfPut(cfg,payload);
  }).then(function(res){
    if(res.ok) return res;
    return res.json().catch(function(){ return {}; }).then(function(e){
      var err=new Error(res.status===409 ? "ほかの端末が同時に更新しました。もう一度試してください" : (e.error||e.message||("HTTP "+res.status)));
      err.status=res.status;
      throw err;
    });
  }).then(function(){
    check=adoptIncoming(payload,{check:check});
    db.updatedAt=payload.updatedAt;
    cfSaveKnownUpdatedAt(db.updatedAt); // 保存先もこの時刻の内容と一致した（版は cfPut がメモリに保存した）
    markClean();
    saveRaw(); // 復元後の db・新 rev・knownAt・dirty:false をここで1回だけまとめて KEY に書く
    markSynced("復元");
    markPulled();
    return {n:check.kept.length, quarantined:check.quarantined.length};
  });
}
/* 上書きすると失われる内容。保存先にあって、この端末に無い（＝消える）もの、両方にあるが保存先のほうが新しい（＝この端末の内容で置き換わる）もの。
   新しさは各締切の seq（編集のたびに増える）で見る。端末の時計は使わない */
function overwriteLosses(localItems, remoteItems){
  var local={}, gone=[], older=[];
  (Array.isArray(localItems)?localItems:[]).forEach(function(it){ if(it && it.id!==undefined) local[it.id]=it; });
  (Array.isArray(remoteItems)?remoteItems:[]).forEach(function(r){
    if(!r || r.id===undefined) return;
    var l=local[r.id], t=String(r.title||"（題名なし）");
    if(!l) gone.push(t);
    else if((r.seq||0)>(l.seq||0)) older.push(t);
  });
  return {gone:gone, older:older};
}
/* 上書きの記録。回数と選んだ道を端末の中にだけ残す（「どれくらい競合するか」を、あとで設定画面から見られるように） */
var CONFLICT_KEY="conflict-log";
function conflictLog(){
  try{ var a=JSON.parse(store.get(CONFLICT_KEY)||"[]"); return Array.isArray(a)?a:[]; }catch(e){ return []; }
}
function noteConflict(choice, losses){
  var a=conflictLog();
  a.push({at:new Date().toISOString(), choice:choice, gone:losses?losses.gone.length:0, older:losses?losses.older.length:0});
  store.set(CONFLICT_KEY, JSON.stringify(a.slice(-50)));
}
function conflictStats(){
  var a=conflictLog();
  return {total:a.length, overwrote:a.filter(function(x){ return x.choice==="overwrite"; }).length, lost:a.reduce(function(n,x){ return n+(x.choice==="overwrite"?(x.gone||0)+(x.older||0):0); },0)};
}
/* 失われる内容を見せて選ばせる画面。true=この端末の内容で上書き、false=保存先の内容を読み込む。
   外側（背景の押下・Esc）で閉じたときは false（上書きしない側）にする */
function askOverwriteDialog(losses){
  return new Promise(function(resolve){
    var list=function(title, arr){
      if(!arr.length) return "";
      return '<p class="ov-h">'+title+'（'+arr.length+'件）</p><ul class="ov-list">'+
        arr.slice(0,5).map(function(t){ return '<li>'+escHtml(t)+'</li>'; }).join("")+
        (arr.length>5?'<li class="ov-more">ほか '+(arr.length-5)+'件</li>':"")+'</ul>';
    };
    var body=losses ? (list("上書きすると消える予定",losses.gone)+list("上書きすると、この端末の内容に置き換わる予定",losses.older)) : "";
    if(losses && !losses.gone.length && !losses.older.length) body='<p class="ov-h">失われる予定は見つかりませんでした（並びや設定の違いのみ）。</p>';
    if(!losses) body='<p class="ov-h">失われる内容を調べられませんでした。</p>';
    var el=h('<dialog class="ov-dlg paper"><form method="dialog" class="dlg-in">'+
      '<h2><span class="star paper-deco" aria-hidden="true"></span>他の端末の更新があります</h2>'+
      '<p>保存先に、この端末がまだ読み込んでいない新しい内容があります。上書きする前の内容は、世代バックアップに保存します。</p>'+
      body+
      '<div class="dlg-acts"><button class="btn" value="overwrite" type="submit">この端末の内容で上書きする</button>'+
      '<button class="btn fill" value="pull" type="submit" autofocus>保存先の内容を読み込む（おすすめ）</button></div>'+
      '</form></dialog>');
    el.addEventListener("close",function(){ var ok=el.returnValue==="overwrite"; el.remove(); runDeferredRefresh(); resolve(ok); });
    document.body.appendChild(el);
    el.showModal();
  });
}
/* Cloudflare に、この端末がまだ読み込んでいない更新があるとき、失われる内容を見せて選ばせる。
   true=バックアップ付きで上書き、false=上書きせず読み込みの手順へ */
function cfAskOverwrite(cfg){
  return cfFetchData(cfg).then(function(j){
    return overwriteLosses(db.items, j&&j.data&&j.data.items);
  }, function(){ return null; }).then(function(losses){
    return askOverwriteDialog(losses).then(function(ok){
      noteConflict(ok?"overwrite":"pull", losses);
      return ok;
    });
  });
}

/* 設定画面を開いていなくても使える、保存済みの同期設定（アクセスキー）の読み取り。
   アクセスキーを保存していない端末では、自動の取り込み・同期は動かない（安全側） */
function getStoredSyncConfig(){
  return cfDetect().then(function(cf){ return cf ? getStoredCfConfig() : null; });
}

/* この端末のデータが「前回Cloudflareと一致していた状態から何も変わっていない」ときだけ、
   Cloudflare上の新しい内容を自動で取り込む。
   ローカルにまだ送っていない変更がある場合は、データを失わないよう自動では上書きしない */
var _staleNoticeShown=false;
function autoPullIfStale(){
  // 同期の設定自体が無ければ何もしない
  // 結果: true=保存先を読めた、false=読めなかった（圏外など）、undefined=同期の設定が無い
  return getStoredSyncConfig().then(function(cfg){ return cfg ? autoPullWith(cfg) : undefined; }).catch(function(){ return false; });
}
function autoPullWith(cfg){
  if(cfAutoBlocked(cfg)) return Promise.resolve();
  if(_autoSyncInFlight) return _autoSyncInFlight.then(function(){ return autoPullWith(cfg); });
  // ネットワーク不調などは静かに諦める（自動処理のため）。認証の失敗だけは cfNoteAuthFailure が一度だけ知らせる
  var cfRev=null; // Cloudflare から読んだ版
  var read=false; // 保存先を読めたか（読めなかったときは、画面に「前回の内容」と出す）
  var startRev=cfKnownRev();
  var startEditSeq=(typeof _editSeq==="number")?_editSeq:0;
  var startSyncGen=(typeof _syncGen==="number")?_syncGen:0;
  return cfFetchData(cfg).then(function(j){ cfRev=j.rev; read=true; return j.data; }).catch(function(e){ cfNoteAuthFailure(e); return null; })
    .then(function(d){
      // 読み込みを始めたあとに送信・同期・編集が起きたら、この応答は古い時点のものなので捨てる（#251）
      if(_autoSyncInFlight) return;
      if(((typeof _editSeq==="number")?_editSeq:0)!==startEditSeq) return;
      if(((typeof _syncGen==="number")?_syncGen:0)!==startSyncGen) return;
      if(cfKnownRev()!==startRev) return;

      // 比較に必要な情報（件数・時刻）が無いデータは判断できないので何もしない
      if(!d || !Array.isArray(d.items) || !d.updatedAt) return;

      var known=cfKnownUpdatedAt(); // 前回、保存先と一致していた時点の時刻
      var localAt=db.updatedAt;
      if(!known || !localAt) return; // 一度も同期していない端末は対象外（必ず手動の一回目を経由させる）

      var knownRev=cfKnownRev();                // 版（rev）で比べる（他の端末の時計に左右されない）
      if(!knownRev) return;                     // 版を一度も確認していない端末は、必ず手動の読み込み・同期を経由させる
      var remoteChanged=(String(cfRev)!==knownRev); // 前回同期時点から保存先が変わったか
      var localChanged=hasUnsyncedChanges();    // この端末に、人の操作による未送信の変更があるか（機械の自動完了は数えない）
      if(!remoteChanged) return;                // 保存先に新しい内容が無ければ何もしない

      // 送信直後にアプリを閉じて応答を失った自分の更新がサーバーに届いていた場合（#249）
      if(isOwnPendingPush(d, knownRev)){
        var rec=cfCommitPendingRecovery(cfRev, d.updatedAt, cfPayloadHash(d));
        if(rec.alreadySynced || hasUnsyncedChanges()) return;
      } else {
        cfDropPendingByBaseRev(knownRev); // 別端末の更新と確定したので古い未確認印を消す
      }

      if(!localChanged){
        // ローカルは前回同期時点のまま変更されていない → 安全に取り込める
        var check=adoptIncoming(d);
        db.updatedAt=d.updatedAt;
        cfClearAllPending();
        cfSaveKnownUpdatedAt(d.updatedAt);
        markClean();
        _syncGen=(typeof _syncGen==="number"?_syncGen:0)+1;
        cfSaveRev(cfRev);
        saveRaw(); softRender();
        markPulled();
        markSynced("自動反映");
        toast("他の端末で更新された内容を自動で反映しました"+(check.quarantined.length?"（"+check.quarantined.length+"件は隔離）":""));
        if(autoCompleteOverdueItems()>0) softRender(); // 取り込んだ内容に、期限切れの自動完了をもう一度かける（どの端末でも同じ結果になる）
      } else if(!_staleNoticeShown){
        // 双方が前回同期後に変更されている（競合）→ 自動上書きはしない。一度だけ知らせる
        _staleNoticeShown=true;
        toast("Cloudflareに新しい内容がありますが、この端末の未同期の変更を守るため自動反映していません");
      }
    })
    .catch(function(){})
    .then(function(){ return read; });
}

/* Cloudflare 向けの設定（アクセスキーだけ）。画面から読み取り、保存する指定ならこの端末に暗号化して残す */
function cfConfigFromUI(g,statusEl){
  var key=g("syncKey").value.trim();
  if(!key){ statusEl.textContent="アクセスキーを入力してください。"; return null; }
  _cfAuthStopped=false; _cfLimitShown=false; // キーを入れ直したので、自動の通信を再開する
  if(g("syncRemember").checked){
    secretSet("cf-key", key).then(function(ok){
      g("syncSecretNote").textContent=ok?"":"この端末では暗号化して保存できないため、アクセスキーは保存しませんでした（今回の操作だけに使います）。";
    });
  } else { secretDel("cf-key"); g("syncSecretNote").textContent=""; }
  return cfConfigFor(key);
}

/* よく使うもの（画面の先頭の欄）から使うアクセスキーの読み取り。入力欄に値があればそれを、無ければこの端末に保存したキーを使う。
   キーの保存・削除・_cfAuthStopped の解除はしない（それは cfConfigFromUI の役目）。キーが無ければ null */
function actionCfConfig(){
  var box=document.getElementById("syncKey"), key=box && box.value.trim();
  return key ? Promise.resolve(cfConfigFor(key)) : getStoredCfConfig();
}

/* エラー内容から、次にどうすればよいかを添える */
function syncHint(m){
  if(/アクセスキー/.test(m)) return "設定のアクセスキーが正しいか確認してください。";
  if(/しばらく使えません/.test(m)) return "10分ほど待ってから、もう一度お試しください。";
  if(/他の端末の更新があります/.test(m)) return "「読み込む」で他の端末の内容を取り込んでから、同期してください。";
  if(/Gmail の設定が未設定/.test(m)) return "Cloudflare のシークレットに GOOGLE_CLIENT_ID・GOOGLE_CLIENT_SECRET・GOOGLE_REFRESH_TOKEN・MAIL_TO が登録されているか、先に『Cloudflareに同期』でデータを保存したかを確認してください。";
  return "";
}

/* Worker から、Worker に登録した Webhook へ今の締切一覧を送る（毎朝の通知と同じ文面）。結果は statusEl に書く。Promise を返す */
function sendDigest(cfg,statusEl){
  statusEl.textContent="Cloudflareから送信しています…";
  return fetch(location.origin+"/api/digest",{method:"POST", headers:cfg.headers})
    .then(function(res){
      return res.json().catch(function(){ return {}; }).then(function(j){
        if(res.ok && j.ok){ statusEl.textContent="送信しました（"+j.sent+"通）。"; toast("Discordへ送信しました"); return; }
        var m=j.error||("HTTP "+res.status), hint=syncHint(m);
        statusEl.textContent="送信に失敗しました："+m+(hint?"　→ "+hint:"");
      });
    })
    .catch(function(){ statusEl.textContent="送信に失敗しました。通信状況を確認してください。"; });
}

/* Worker から、締切のメール（定時の予定メールと同じ文面）を今すぐ自分宛てに送る（target=auto：15時以降は翌日分、それ以外は当日分）。結果は statusEl に書く。Promise を返す */
function sendMail(cfg,statusEl){
  statusEl.textContent="Cloudflareから送信しています…";
  return fetch(location.origin+"/api/mail?target=auto",{method:"POST", headers:cfg.headers})
    .then(function(res){
      return res.json().catch(function(){ return {}; }).then(function(j){
        if(res.ok && j.ok){ statusEl.textContent="送信しました（件名："+j.subject+"）。"; toast("メールを送信しました"); return; }
        var m=j.error||("HTTP "+res.status), hint=syncHint(m);
        statusEl.textContent="送信に失敗しました："+m+(hint?"　→ "+hint:"");
      });
    })
    .catch(function(){ statusEl.textContent="送信に失敗しました。通信状況を確認してください。"; });
}

/* Cloudflare のデータを読み込んで、この端末のデータを置き換える */
function pullFromCloud(g,s5){
  var statusEl=s5.querySelector("#syncStatus");
  var cfg=cfConfigFromUI(g,statusEl);
  if(!cfg) return;
  proceedPull(cfg,statusEl);
}

/* 保存先のデータ本文（JSONの文字列）を読む。まだ無ければ理由つきのエラー */
function getRemoteText(cfg){
  return cfFetchData(cfg).then(function(j){
    cfg.rev=j.rev; // 読んだ版。読み込みに成功したら「最後に確認した版」として保存する
    if(!j.data) throw new Error("Cloudflare にデータがまだありません。先に移行（取り込み）を済ませるか、別の端末で「同期する」を実行してください。");
    return JSON.stringify(j.data);
  });
}

function proceedPull(cfg,statusEl){
  statusEl.textContent="読み込んでいます…";
  return getRemoteText(cfg)
    .then(function(text){
      var d=JSON.parse(text);
      if(!d||!Array.isArray(d.items)) throw new Error("データの形式が読み取れません。");
      var check=sanitizeIncomingItems(d.items);
      var n=check.kept.length;
      if(db.items.length && !confirm("この端末の予定"+db.items.length+"件を、"+RN()+"上の"+n+"件で置き換えます。よろしいですか？")){
        statusEl.textContent="読み込みを中止しました。";
        return;
      }
      check=adoptIncoming(d,{check:check});
      // 取り込んだ内容の時刻をそのまま引き継ぐ（今の時刻で上書きすると比較の基準が壊れるため）
      db.updatedAt=d.updatedAt||new Date().toISOString();
      cfClearAllPending();
      cfSaveKnownUpdatedAt(db.updatedAt); // 保存先もこの時刻の内容と一致した
      markClean();
      _syncGen=(typeof _syncGen==="number"?_syncGen:0)+1;
      cfSaveRev(cfg.rev);
      saveRaw(); render();
      markSynced("読み込み");
      markPulled();
      _autoSyncFailShown=""; _lastAutoSyncError=null; _autoSyncBlockedShown=false; _staleNoticeShown=false; // 読み込めたので、自動同期の失敗の表示は消す
      statusEl.textContent="読み込みました（"+n+"件）。"+(check.quarantined.length?(" "+check.quarantined.length+"件は形式が不正のため隔離しました（設定で確認できます）。"):"");
      toast(RN()+"から"+n+"件を読み込みました"+(check.quarantined.length?"（"+check.quarantined.length+"件は隔離）":""));
    })
    .catch(function(err){
      var m=err.message||"";
      var hint=syncHint(m);
      statusEl.textContent="読み込みに失敗しました："+m+(hint?"　→ "+hint:"");
    });
}

function syncToCloud(g,s5){
  var statusEl=s5.querySelector("#syncStatus");
  var cfg=cfConfigFromUI(g,statusEl);
  if(!cfg) return;
  proceedSync(cfg,statusEl);
}

/* 処理が終わったら解決する Promise を返す（よく使うものの欄で、実行中はボタンを押せなくするため） */
function proceedSync(cfg,statusEl){
  // この端末の締切が0件（別の端末で初めて設定した直後など）のまま送ると、Cloudflare 上のデータが空で上書きされてしまう。
  // 保存先に中身があるときは、送らずに読み込む。無いとき（初回）は従来どおり送る
  if(db.items.length) return proceedSyncChecked(cfg,statusEl);
  statusEl.textContent="Cloudflare上の内容を確認しています…";
  return cfFetchState(cfg).then(function(r){
    if(r.itemCount>0){
      toast("この端末の予定は0件のため、上書きせずCloudflareから読み込みます");
      return proceedPull(cfg,statusEl);
    }
    return proceedSyncChecked(cfg,statusEl);
  }, function(){ return proceedSyncChecked(cfg,statusEl); }); // 確認できなくても、この先の同期処理が同じ通信で失敗を知らせる
}
function proceedSyncChecked(cfg,statusEl){
  // この端末がCloudflare上のデータを24時間以上取得していない場合、
  // 他の端末で更新された内容を上書きしてしまう恐れがあるので確認を挟む
  var hours=hoursSincePulled();
  if(hours!==null && hours>=24){
    var days=Math.floor(hours/24);
    var ok=confirm(
      "この端末が最後にCloudflareの内容を取得してから "+days+"日以上 経っています。\n\n"+
      "他の端末で登録・更新した内容があると、今の同期でそれが上書きされて消える可能性があります。\n\n"+
      "続ける前に、今Cloudflare上にある内容を世代バックアップに残します。よろしいですか？"
    );
    if(!ok){ statusEl.textContent="同期を中止しました。心配な場合は先に「Cloudflareから読み込む」をお試しください。"; return; }
    statusEl.textContent="安全のため、現在の内容をバックアップしています…";
    return backupRemoteBeforeOverwrite(cfg).then(function(){ return doSync(cfg,statusEl,true); });
  }
  return doSync(cfg,statusEl,false);
}

/* 上書きされてしまう前に、今の内容を世代バックアップに残すよう印を付ける */
function backupRemoteBeforeOverwrite(cfg){
  // Cloudflare は、保存するたびに上書き前の内容を世代バックアップに残す（次の保存で必ず残すよう印を付ける）
  cfg.backup=true;
  return Promise.resolve();
}

function doSync(cfg,statusEl,backedUp){
  statusEl.textContent="同期しています…";
  // 一度も保存していない端末はupdatedAtが無いので、送る直前に確定させる
  if(!db.updatedAt) db.updatedAt=new Date().toISOString();
  var pushedAt=db.updatedAt; // 送信中の編集に影響されないよう、送った時点の値を捕捉
  var mark=_editSeq;
  var payload=syncPayload(); // 自動同期と同じ内容を送る
  // 送る内容を作った時点の版。確認と送信の間に自動の取り込みで版が進んでも、この版で送る（新しい版を古い内容で上書きしない）
  var baseRev=cfKnownRev();

  function put(){
    if(cfg.ifMatch===undefined||cfg.ifMatch===null) cfg.ifMatch=baseRev||"0"; // 上書きを承知したときは、確認した版（cfg.ifMatch）を優先する
    return cfPut(cfg,payload);
  }

  // Cloudflare 上に、この端末が取り込んでいない他の端末の更新がある場合は、上書き前に確認する
  // （24時間以内に取得していても、その後に別の端末が同期していれば消えてしまうため）
  return cfFetchState(cfg)
    .then(function(r){
      if(remoteHasUnknownChanges(r)){
        if(isOwnPendingPush(r, baseRev)){
          // 直前に応答を失った自分の送信が届いていただけであれば、確認なしで版を合わせる（#249）
          var rec=cfCommitPendingRecovery(r.sha, r.updatedAt, r.fp, mark);
          baseRev=r.sha;
          if(rec.alreadySynced) throw new Error("__sync_already_done__"); // 内容も同じなら不要な再 PUT を省く
          return;
        }
        cfDropPendingByBaseRev(baseRev);
      }
      if(backedUp || !remoteHasUnknownChanges(r)) return;
      return cfAskOverwrite(cfg).then(function(ok){
        if(!ok) throw new Error("__sync_to_pull__"); // 上書きしない → 読み込みの手順へ
        cfg.backup=true; cfg.ifMatch=r.sha; // 承知の上で上書きする。対象は、いま確認した版
      });
    })
    .then(put)
    .then(function(res){
      if(res.status===409){
        // 新しい版で自動的に送り直さない（他の端末の更新を消してしまうため）。利用者に選ばせる
        return cfFetchState(cfg).then(function(r){
          return cfAskOverwrite(cfg).then(function(ok){
            if(!ok) throw new Error("__sync_to_pull__");
            cfg.backup=true; cfg.ifMatch=r.sha||"0";
            return put();
          });
        });
      }
      return res;
    })
    .then(function(res){
      if(!res.ok){
        // JSON でない応答（HTML のエラーページなど）や null でも、HTTP の状態だけを伝える
        return res.json().catch(function(){ return {}; }).then(function(e){
          throw new Error(withItemTitle(String((e&&(e.message||e.error))||("HTTP "+res.status))));
        });
      }
      markSynced("同期");
      markPulled(); // 自分が今アップロードした内容＝この端末の最新状態、として扱う
      _autoSyncFailShown=""; _lastAutoSyncError=null; _autoSyncBlockedShown=false; _staleNoticeShown=false; // 手動の同期が通ったので、自動同期の失敗の表示は消す
      cfSaveKnownUpdatedAt(pushedAt); // 保存先もこの時刻の内容と一致した
      markClean(mark);
      if(typeof writeDb==="function") writeDb();
      statusEl.textContent="同期しました。次の朝のダイジェストから反映されます。";
      toast("Cloudflareに同期しました");
    })
    .catch(function(err){
      var m=err.message||"";
      if(m==="__sync_already_done__"){
        statusEl.textContent="同期しました。次の朝のダイジェストから反映されます。";
        toast("Cloudflareに同期しました");
        return;
      }
      if(m==="__sync_to_pull__"){ statusEl.textContent="上書きせず、読み込みに進みます。"; return proceedPull(cfg,statusEl); }
      var hint=syncHint(m);
      statusEl.textContent="同期に失敗しました："+m+(hint?"　→ "+hint:"");
    });
}

/* 「期限を過ぎたら自動的に完了にする」を付けた締切を、実際に期限を過ぎたタイミングで
   完了処理する。起動時と定期チェックの両方から呼ぶ */
function autoCompleteOverdueItems(){
  var now=new Date();
  var affected=0;
  var editing=(typeof editingId==="string" && editingId && typeof document!=="undefined" && document && document.querySelector && document.querySelector("#dlg[open]")) ? editingId : null;
  db.items.forEach(function(it){
    if(it.done || !it.autoComplete) return;
    if(editing && it.id===editing) return; // 編集中の項目は自動完了しない（編集中に seq が進んで保存できなくなるのを防ぐ）
    if(parseItemDate(it)>=now) return; // まだ期限内
    applyCompletion(it, "auto");
    affected++;
  });
  if(affected>0){
    saveAuto(); // 機械の処理なので、「人の未送信の変更」の印は立てない
    toast(affected===1?"期限を過ぎた予定を自動で完了にしました":"期限を過ぎた"+affected+"件を自動で完了にしました");
    scheduleAutoSync();
  }
  return affected;
}

/* 保存先の新しい内容の取り込みを先に済ませてから、期限切れの自動完了を行う。
   順序が逆だと、自動完了の保存で「この端末に未同期の変更がある」と判断され、
   他の端末の更新を取り込めず、次の同期も 409 で止まる。
   起動と画面復帰（block=true）では、読み終えるまで「読み込み中」を出して編集させない（古い内容のまま編集して衝突するのを防ぐ）。
   待つのは最大4秒。過ぎたら編集できるようにして「圏外のため前回の内容」と出す（読めたら、その時点で帯を消す） */
var _refreshing=null, _srvState="fresh", _deferRefresh=false, _lastRefreshAt=0;
var SRV_WAIT_MS=4000;
function editingBusy(){
  var a=document.activeElement;
  return !!(document.querySelector("dialog[open]")) || !!(a && main.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) || !!document.querySelector('.msel-btn[aria-expanded="true"]') || !!document.querySelector('.mdate-btn[aria-expanded="true"]');
}
function srvBarText(state){
  if(state==="loading") return "保存先の最新の内容を読み込んでいます…";
  var raw=store.get("gh-last-pulled"), t=raw?new Date(raw):null;
  var when=(t && !isNaN(t.getTime())) ? "（"+(t.getMonth()+1)+"/"+t.getDate()+" "+pad(t.getHours())+":"+pad(t.getMinutes())+" 時点）" : "";
  return "圏外のため、前回の内容"+when+"を表示しています。編集は可能で、つながったときに送ります。";
}
/* 画面の状態: loading=読み込み中（編集不可）、fresh=最新、offline=読めず前回の内容 */
function setSrvState(state){
  _srvState=state;
  var bar=document.getElementById("srvBar"), fab=document.getElementById("fabAdd");
  if(bar){ bar.hidden=(state==="fresh"); bar.textContent=state==="fresh"?"":srvBarText(state); bar.className="srvbar"+(state==="offline"?" srv-off":""); }
  main.inert=(state==="loading"); fab.inert=(state==="loading");
  main.setAttribute("aria-busy", state==="loading"?"true":"false");
}
function refreshThenAutoComplete(block){
  if(_refreshing) return _refreshing;
  if(editingBusy()){ _deferRefresh=true; return Promise.resolve(); } // 登録・編集中や入力中は置き換えない。終わってから行う
  _deferRefresh=false; _lastRefreshAt=Date.now();
  // アクセスキーが無い端末は同期しないので、待たせない
  var wait=block===true && !!store.get("cf-key");
  if(wait) setSrvState("loading");
  var timer;
  var limit=new Promise(function(resolve){ timer=setTimeout(function(){ resolve("timeout"); }, SRV_WAIT_MS); });
  var pull=autoPullIfStale().then(function(ok){
    setSrvState(ok===false ? "offline" : "fresh"); // 遅れて読めたときも、ここで帯を消す
    if(ok===true && hasUnsyncedChanges()) autoSyncIfConfigured(); // 読み終えたら、人の未送信の変更を先に送る（409 なら衝突の流れへ）
    return ok;
  });
  _refreshing=Promise.race([pull, limit]).then(function(r){
    clearTimeout(timer);
    if(r==="timeout") setSrvState("offline"); // 4秒待っても読めない → 編集できるようにして、前回の内容と知らせる（読めたら pull 側で消える）
    _refreshing=null;
    if(autoCompleteOverdueItems()>0) softRender();
  });
  return _refreshing;
}
/* 置き換えを保留していたとき、登録・編集が終わってから行う */
function runDeferredRefresh(){
  if(editingBusy()) return;
  if(_reloadPending){
    _reloadPending=false;
    setTimeout(function(){
      if(editingBusy()){ _reloadPending=true; return; }
      var flushed=_autoSyncTimer ? flushAutoSync() : null;
      var sync=flushed || _autoSyncInFlight;
      var timeout=new Promise(function(resolve){ setTimeout(resolve,3000); });
      Promise.race([Promise.resolve(sync),timeout]).then(function(){
        if(editingBusy()){ _reloadPending=true; return; }
        location.reload();
      });
    },1200);
    return;
  }
  if(typeof _deferStorageReload!=="undefined" && _deferStorageReload && !_autoSyncInFlight){
    _deferStorageReload=false;
    if(typeof reloadFromStorage==="function"){
      var latest=store.get(KEY);
      if(latest){ reloadFromStorage(latest); softRender(); }
    }
  }
  if(_deferRefresh) refreshThenAutoComplete(true);
}

