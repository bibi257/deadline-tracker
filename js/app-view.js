// 締切トラッカーの画面（app.js から分けたもの）：状態・今日の一手・チェックリスト・描画・カテゴリの色・カード・テーマとトースト。即時関数で包まず、名前は全ファイルで共有する。
// 読み込み順は scripts/build.mjs の APP_SCRIPTS（index.html と同じ）。ファイルの先頭で実行する文は、読み込み順で前のファイルの名前しか使えない。
"use strict";

/* ========== 状態 ========== */
var view="list", filter="ALL", calRef=new Date(), selDay=null, editingId=null, editingSeq=0, searchKw="";
/* AI が足した未確認の項目を「確認する」から開いたか。保存すると未確認の印（unverified）を消す */
var confirmingAi=false;
var main=document.getElementById("main");

function activeItems(){ return db.items.filter(function(i){ return !i.done; }); }
/* 並び順。期間つきの予定は「開始日」を基準にして、
   カードに出ている残り日数と並びが食い違わないようにする */
function sortByDue(a,b){
  var d=refDate(a)-refDate(b);
  return d!==0?d:(parseItemDate(a)-parseItemDate(b));
}

/* ========== 今日の一手（項目17） ==========
   締切1件に任意の pick（"YYYY-MM-DD"）を持たせ、「この日に手を付ける」印にする。日付が過ぎた印は無視するだけなので、持ち越しの山はできない。
   1日 PICK_MAX 件まで。完了・延期・この回は休み・繰り返しで次の回へ進んだときは印を消す */
var PICK_MAX=3;
function picksFor(items, dateKey){
  return (items||[]).filter(function(i){ return !i.done && i.pick===dateKey; }).sort(function(a,b){ return parseItemDate(a)-parseItemDate(b); });
}
/* もう1件付けられるか。doneN は、その日にすでに済んだ一手の件数（欄の「N/3」に数える分） */
function canPick(items, dateKey, doneN){ return picksFor(items, dateKey).length+(doneN||0)<PICK_MAX; }
/* 印を付けた日付を端末内に残す（項目19。同期しない）。重ねず足し、新しい60日分だけ残す */
function addPickDay(days, dateKey, max){
  var out=(days||[]).filter(function(d){ return typeof d==="string" && d!==dateKey; });
  out.push(dateKey); out.sort();
  return out.slice(-(max||60));
}
/* 今日から数えて直近 n 日（今日を含む）のうち、印を付けた日が何日あるか */
function pickDaysIn(days, todayKey, n){
  var t=new Date(todayKey+"T00:00:00"), seen={}, c=0;
  (days||[]).forEach(function(d){
    if(seen[d]) return; seen[d]=1;
    var diff=Math.round((t-new Date(d+"T00:00:00"))/86400000);
    if(diff>=0 && diff<n) c++;
  });
  return c;
}
function tomorrowKey(){ var n=new Date(); return toLocalISO(new Date(n.getFullYear(),n.getMonth(),n.getDate()+1)); }
function pickDays(){ try{ var a=JSON.parse(store.get("pick-days")||"[]"); return Array.isArray(a)?a:[]; }catch(e){ return []; } }
/* 済んだ一手：その日のうちは欄に残す。完了すると印は消えるので、端末内に覚えておく（同期しない） */
function pickDoneList(){
  try{ var o=JSON.parse(store.get("pick-done")||"null"); if(o && o.d===toLocalISO(new Date()) && Array.isArray(o.a)) return o.a; }catch(e){}
  return [];
}
function notePickDone(it){
  var k=toLocalISO(new Date());
  if(it.pick!==k) return;
  var a=pickDoneList().filter(function(x){ return x.id!==it.id; });
  a.push({id:it.id, t:it.title, w:fmtDue(parseItemDate(it), it.allDay)});
  store.set("pick-done", JSON.stringify({d:k, a:a}));
}
function unnotePickDone(id){
  var a=pickDoneList(); if(!a.length) return;
  store.set("pick-done", JSON.stringify({d:toLocalISO(new Date()), a:a.filter(function(x){ return x.id!==id; })}));
}
function setPick(id, dateKey){
  var it=db.items.find(function(x){ return x.id===id; });
  if(!it || it.done){ render(); return; }
  var tk=toLocalISO(new Date());
  if(it.pick!==dateKey && !canPick(db.items, dateKey, dateKey===tk?pickDoneList().length:0)){ toast("一手は1日"+PICK_MAX+"件までです"); return; }
  it.pick=dateKey;
  store.set("pick-days", JSON.stringify(addPickDay(pickDays(), dateKey, 60)));
  save(); render(); scheduleAutoSync();
  if(techoStyle()) playSfx("tick"); // 手帳風：印を付ける「シュッ」
  toast("「"+it.title+"」を"+(dateKey===tk?"今日":"明日")+"の一手にしました");
}
function clearPick(id){
  var it=db.items.find(function(x){ return x.id===id; });
  if(!it || !it.pick) return;
  delete it.pick; save(); render(); scheduleAutoSync();
}

/* ========== メモ内チェックリスト（項目18） ==========
   メモの「- [ ] 手順」「- [x] 手順」の行を、カードの上でチェックできるようにする。データの形（メモは文字列）は変えない。
   押すとメモの `[ ]` と `[x]` だけを入れ替える（他の行・空白・改行コードは1文字も変えない） */
var CHECK_RE=/^([ \t]*[-*][ \t]\[)( |x|X)(\][ \t]+)(.*?)(\r?)$/;
/* メモを行ごとに分ける。チェックの行は {line, check:true, checked, text}、ふつうの行は {line, check:false, text}。メモが文字列でなければ空 */
function parseChecklist(memo){
  if(typeof memo!=="string" || !memo) return [];
  return memo.split("\n").map(function(raw, line){
    var m=CHECK_RE.exec(raw);
    return m ? {line:line, check:true, checked:m[2]!==" ", text:m[4]} : {line:line, check:false, text:raw.replace(/\r$/,"")};
  });
}
/* line 行目のチェックを入れ替えた新しい文字列。その行がチェックの行でなければメモをそのまま返す */
function toggleChecklist(memo, line){
  if(typeof memo!=="string") return memo;
  var lines=memo.split("\n"), m=lines[line]!==undefined ? CHECK_RE.exec(lines[line]) : null;
  if(!m) return memo;
  lines[line]=m[1]+(m[2]===" "?"x":" ")+m[3]+m[4]+m[5];
  return lines.join("\n");
}
/* 進み具合 {done, total}。チェックの行が無ければ null */
function checklistProgress(memo){
  var rows=parseChecklist(memo).filter(function(r){ return r.check; });
  if(!rows.length) return null;
  return {done:rows.filter(function(r){ return r.checked; }).length, total:rows.length};
}
var CHECK_SHOW=5; // これより多いチェックの行は畳んで「ほか N 件」にする

function h(html){ var t=document.createElement("template"); t.innerHTML=html.trim(); var el=t.content.firstElementChild; applyDyn(el); return el; }
/* 計算で決まる見た目（色・幅・位置）は、style 属性では書かず data-st="プロパティ:値;…" で渡し、要素ができてから CSSOM で付ける。
   CSP で style 属性を許さない（style-src-attr 'none'）ため。固定の見た目は styles.css のクラスに置く */
function applyDyn(root){
  if(!root || !root.querySelectorAll) return root;
  var list=Array.prototype.slice.call(root.querySelectorAll("[data-st]"));
  if(root.hasAttribute("data-st")) list.push(root);
  list.forEach(function(el){
    el.getAttribute("data-st").split(";").forEach(function(d){
      var i=d.indexOf(":"); if(i<0) return;
      el.style.setProperty(d.slice(0,i).trim(), d.slice(i+1).trim());
    });
    el.removeAttribute("data-st");
  });
  return root;
}
function escHtml(s){ return String(s).replace(/[&<>"]/g,function(c){ return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]; }); }

/* メモのリンク1つの HTML。url は linkParts・memoLinks が返す、https だけのもの */
function linkHtml(url, text){
  return '<a class="memo-link" href="'+escHtml(url)+'" target="_blank" rel="noopener noreferrer" title="'+escHtml(url)+'">'+escHtml(text)+'</a>';
}
/* メモの文字を HTML にする。https の URL だけを押せるリンクにし、ほかの文字は必ずエスケープする */
function linkify(text){
  return linkParts(text).map(function(p){
    return typeof p==="string" ? escHtml(p) : linkHtml(p.url, p.text);
  }).join("");
}
/* ヘッダー右上の数字・ラベル・補足。
   「7日以内」は締切のみを数える（定期予定は常時あるため除く）。数えない定期予定は、補足に「＋定期 N」と添えて、
   すぐ下の一覧の「今週」に並ぶカードと食い違って見えないようにする。
   期限切れには、完了にし忘れた定期予定も含める（自動完了のものは期限を過ぎると次回へ進むので入らない） */
function overdueItems(active, now){ return active.filter(function(i){ return parseItemDate(i)<now; }); }
function headerCount(active, now, view){
  var within7=function(i){ return parseItemDate(i)>=now && daysBetween(now,refDate(i))<=7; };
  var over=overdueItems(active, now);
  if(view==="rep") return {num:active.filter(isRepeating).length, label:"定期予定", sub:""};
  if(view==="over") return {num:over.length, label:"超過", sub:""};
  if(over.length) return {num:over.length, label:"期限切れ", sub:""};
  var reps=active.filter(function(i){ return isRepeating(i) && within7(i); }).length;
  return {num:active.filter(function(i){ return !isRepeating(i) && within7(i); }).length, label:"予定 7日以内", sub:reps?"＋定期 "+reps:""};
}

/* ========== 描画 ========== */
var _lastTabView=null, _lastPageView=null;
function render(){
  resetColorCache();
  var now=new Date();
  /* 数字だけを .num で包む（入るのは日付の数字と固定の文字だけ） */
  document.getElementById("todayLabel").innerHTML =
    now.getFullYear()+'年 <span class="num">'+(now.getMonth()+1)+'</span>月<span class="num">'+now.getDate()+"</span>日（"+DOW[now.getDay()]+"）";
  var over=overdueItems(activeItems(), now);
  var hc=headerCount(activeItems(), now, view);
  document.getElementById("cntNum").textContent=hc.num;
  document.getElementById("cntLabel").textContent=hc.label;
  document.getElementById("cntSub").textContent=hc.sub;
  document.querySelector(".count").classList.toggle("is-late", over.length>0 && view!=="rep");
  document.body.setAttribute("data-view", view);
  document.body.setAttribute("data-cols", db.settings.cols==="1"?"1":"2"); // 広い画面のカードの並び（styles.css の 960px 以上で効く）
  renderLevelBar();
  document.documentElement.classList.toggle("no-motion", !motionOn());
  document.documentElement.classList.toggle("techo", techoStyle());
  setTimeout(countUpSummary, 0);

  // 日表示は今週タブ、超過・定期予定は一覧タブの一部として扱う（設定はメニュー（☰）なので、どのタブも選ばない）
  var tabView=(view==="day")?"week":(view==="over"||view==="rep")?"list":view;
  var tabsChanged=(tabView!==_lastTabView);
  var tabs=Array.prototype.slice.call(document.querySelectorAll(".tab"));
  var hasSelectedTab=tabs.some(function(t){ return t.dataset.view===tabView; });
  tabs.forEach(function(t, idx){
    var sel=(t.dataset.view===tabView);
    t.setAttribute("aria-selected", sel?"true":"false");
    t.setAttribute("tabindex", sel || (!hasSelectedTab && idx===0) ? "0" : "-1");
    // 1行で横に流すタブなので、切り替えた時だけ選んだタブが見える位置へ寄せる
    if(sel && tabView!==_lastTabView && t.parentNode.scrollWidth>t.parentNode.clientWidth){
      var bar=t.parentNode, l=t.offsetLeft-bar.offsetLeft, r=l+t.offsetWidth;
      if(l<bar.scrollLeft || r>bar.scrollLeft+bar.clientWidth-24) bar.scrollLeft=Math.max(0,l-bar.clientWidth/2+t.offsetWidth/2);
    }
  });
  if(tabsChanged) _lastTabView=tabView;
  // 期限切れの件数は一覧タブに出し、ほかの画面にいても気づけるようにする
  var overBadge=document.querySelector('.tab[data-view="list"] .tab-badge');
  if(overBadge){
    overBadge.hidden=!over.length;
    overBadge.textContent=over.length||"";
    overBadge.setAttribute("aria-label","期限切れ "+over.length+"件");
  }
  var gear=document.getElementById("gearBtn");
  if(gear) gear.setAttribute("aria-pressed", view==="set"?"true":"false");
  document.getElementById("fabAdd").style.display = (view==="set")?"none":"";

  if(view!=="set") _quickMsg=""; // よく使うものの結果は、設定の画面を離れたら消す（app-settings.js）
  main.innerHTML="";
  if(!hasLS) main.appendChild(h('<div class="notice">この画面ではブラウザの保存領域が使えないため、入力内容は再読み込みで消えます。プライベートブラウズを使っているときは、通常のウィンドウで開いてください。</div>'));
  if(view==="list") renderList();
  else if(view==="week") renderWeek();
  else if(view==="day") renderDay();
  else if(view==="over") renderOverdue();
  else if(view==="rep") renderRepeat();
  else if(view==="cal") renderCal();
  else if(view==="tt") renderTimetable();
  else if(view==="done") renderDone();
  else renderSettings();
  // 画面を切り替えたときだけ演出と音を出す（同じ画面の再描画・同期・起動直後の描画では出さない）
  if(_lastPageView!==null && view!==_lastPageView) pageTransition();
  _lastPageView=view;
}

/* カテゴリの絞り込み。数が多くて画面に収まらないときは横に動かせる（スワイプ・ホイール・ドラッグ・‹ ›）。
   描き直しても前の位置を保ち、選んでいるカテゴリが見える位置に寄せる */
var _filterScrollLeft=0;
var AI_SRCS=["discord-ai"];
function isAiAdded(it){ return !!it && typeof it.src==="string" && AI_SRCS.indexOf(it.src)>=0; }
function aiFilter(){
  var v=store.get("ui-ai-filter");
  if(!db.items.some(isAiAdded)) return "all";
  return v==="only"||v==="hide"?v:"all";
}
function aiFilterChip(){
  var state=aiFilter(), labels={all:"✦ AI",only:"✦ AIのみ",hide:"✦ AIを除く"};
  var next={all:"only",only:"hide",hide:"all"}[state];
  var currentLabel={all:"すべて",only:"AIのみ",hide:"AIを除く"}[state];
  var nextLabel={all:"AIのみ",only:"AIを除く",hide:"すべて"}[state];
  var b=h('<button type="button" class="chip ai-chip" aria-pressed="'+(state!=="all")+'" title="AIが追加した予定の表示：'+currentLabel+'（押すと '+nextLabel+'）" aria-label="AIが追加した予定の表示：'+currentLabel+'（押すと '+nextLabel+'）">'+labels[state]+'</button>');
  b.onclick=function(){ store.set("ui-ai-filter",next); render(); };
  return b;
}
function filterRow(extraTools){
  var row=h('<div class="fbar"></div>');
  row.appendChild(filterBar());
  var tools=h('<div class="ftools"></div>');
  if(extraTools) extraTools(tools);
  else if(db.items.some(isAiAdded)) tools.appendChild(aiFilterChip());
  if(tools.children.length) row.appendChild(tools);
  return row;
}
function aiTagHtml(it){ return isAiAdded(it)?'<span class="badge ai"><i aria-hidden="true">✦</i>AI追加</span>':""; }
function filterBar(){
  var bar=h('<div class="filters"></div>');
  var cats=["ALL"].concat(db.categories);
  cats.forEach(function(c){
    var b=h('<button class="chip">'+(c==="ALL"?"":swatch(catColor(c))+catIcon(c))+escHtml(c==="ALL"?"すべて":c)+'</button>');
    b.setAttribute("aria-pressed", filter===c?"true":"false");
    b.onclick=function(){ filter=c; render(); };
    bar.appendChild(b);
  });
  bar.addEventListener("scroll",function(){ _filterScrollLeft=bar.scrollLeft; },{passive:true});
  var wrap=makeHScroll(bar);
  requestAnimationFrame(function(){
    bar.scrollLeft=_filterScrollLeft;
    var sel=bar.querySelector('[aria-pressed="true"]');
    if(sel){
      var l=sel.offsetLeft-bar.offsetLeft, r=l+sel.offsetWidth;
      if(l<bar.scrollLeft+16) bar.scrollLeft=Math.max(0,l-40);
      else if(r>bar.scrollLeft+bar.clientWidth-16) bar.scrollLeft=r-bar.clientWidth+40;
    }
    wrap.update();
  });
  return wrap;
}

/* 横に並ぶ列（カテゴリ・タブ）を、パソコンでも動かせるようにする。
   ・マウスホイール（縦回し）で横に動く
   ・マウスでつかんで左右にドラッグできる（ドラッグした直後のクリックは押さないことにする）
   ・端に ‹ › ボタンを出す（その向きにまだ続きがあるときだけ） */
/* ドラッグ中の列と、画面幅の変化への対応は1か所でまとめて扱う（列を作り直すたびに増やさない） */
var _hsDrag=null;
window.addEventListener("pointermove", function(e){
  var d=_hsDrag; if(!d) return;
  if(e.buttons===0){ endHsDrag(); return; } // ウィンドウの外でボタンを離した場合

  var dx=e.clientX-d.x;
  if(!d.moved && Math.abs(dx)>5){ d.moved=true; d.wrap.classList.add("dragging"); }
  if(d.moved) d.inner.scrollLeft=d.left-dx;
});
function endHsDrag(){
  var d=_hsDrag; if(!d) return; _hsDrag=null;
  if(d.moved){ d.wrap._justDragged=true; setTimeout(function(){ d.wrap.classList.remove("dragging"); d.wrap._justDragged=false; },0); }
}
window.addEventListener("pointerup", endHsDrag);
window.addEventListener("pointercancel", endHsDrag);
window.addEventListener("blur", endHsDrag);
window.addEventListener("resize", function(){ document.querySelectorAll(".hscroll").forEach(function(w){ if(w.update) w.update(); }); });
function makeHScroll(inner){
  var wrap=document.createElement("div");
  wrap.className="hscroll";
  if(inner.parentNode) inner.parentNode.replaceChild(wrap, inner);
  var prev=h('<button type="button" class="hs-btn hs-prev" aria-label="左へ" tabindex="-1">‹</button>');
  var next=h('<button type="button" class="hs-btn hs-next" aria-label="右へ" tabindex="-1">›</button>');
  wrap.append(prev, inner, next);
  function max(){ return inner.scrollWidth-inner.clientWidth; }
  function update(){
    var m=max();
    wrap.classList.toggle("can-l", m>1 && inner.scrollLeft>2);
    wrap.classList.toggle("can-r", m>1 && inner.scrollLeft<m-2);
  }
  function step(dir){ inner.scrollBy({left:dir*Math.max(120,inner.clientWidth*0.7), behavior:motionOn()?"smooth":"auto"}); }
  prev.onclick=function(){ step(-1); };
  next.onclick=function(){ step(1); };
  inner.addEventListener("scroll", update, {passive:true});
  inner.addEventListener("wheel", function(e){
    if(max()<=1 || Math.abs(e.deltaX)>Math.abs(e.deltaY)) return; // 横スクロールはそのまま任せる
    var before=inner.scrollLeft;
    inner.scrollLeft+=e.deltaY;
    if(inner.scrollLeft!==before) e.preventDefault(); // 端まで来たらページの縦スクロールに戻す
  }, {passive:false});
  inner.addEventListener("pointerdown", function(e){
    if(e.pointerType!=="mouse" || e.button!==0 || max()<=1) return;
    _hsDrag={wrap:wrap, inner:inner, x:e.clientX, left:inner.scrollLeft, moved:false};
  });
  inner.addEventListener("click", function(e){ if(wrap._justDragged){ e.stopPropagation(); e.preventDefault(); wrap._justDragged=false; } }, true);
  wrap.update=update;
  requestAnimationFrame(update);
  return wrap;
}

/* ========== カテゴリの色 ==========
   36色（12色相 × 濃・中・淡）のテンプレート。指定が無いカテゴリには、並び順に「中」の色を
   見分けやすい順番で自動で割り振る（色覚の違いでも隣同士が区別しやすいよう検証済みの順）。
   手動で選んだ色は catColors に保存して同期する。締切ごとに個別の色（it.color）も持てる */
var CAT_PALETTE=["#7E2A31","#7E492A","#7E622A","#7E772A","#5B7E2A","#2A7E3F","#1D8B6F","#1D798B","#2A547E","#2A357E","#492A7E","#7E2A7E","#B2343E","#B26234","#B28834","#B2A734","#7DB234","#34B253","#22C39B","#22A8C3","#3473B2","#3444B2","#6234B2","#B234B2","#CD7A81","#CD987A","#CDB17A","#CDC67A","#AACD7A","#7ACD8F","#6CDABF","#6CC8DA","#7AA3CD","#7A85CD","#987ACD","#CD7ACD"];
var CAT_HUES=["赤","朱","橙","黄土","若草","緑","青緑","水","青","藍","紫","桃"];
var AUTO_ORDER=[6,10,3,8,1,9,5,11,2,7,4];
var AUTO_SEQ=[1,0,2].reduce(function(a,tone){ return a.concat(AUTO_ORDER.map(function(h){ return tone*12+h; })); },[]);
/* 授業の色はD30以前の並びを保つ。カテゴリ用 AUTO_SEQ の変更で授業色まで変わらないよう分ける */
var TT_SEQ=[1,0,2].reduce(function(a,tone){ return a.concat([0,6,10,3,8,1,9,5,11,2,7,4].map(function(h){ return tone*12+h; })); },[]);
function normHex(v){
  v=String(v||"").trim(); if(v.charAt(0)!=="#") v="#"+v;
  if(/^#[0-9a-fA-F]{3}$/.test(v)) v="#"+v.charAt(1)+v.charAt(1)+v.charAt(2)+v.charAt(2)+v.charAt(3)+v.charAt(3);
  return /^#[0-9a-fA-F]{6}$/.test(v)?v.toUpperCase():null;
}
function cleanCatColors(o){
  // 名前が "toString" などでも Object の既定の関数を拾わないよう、プロトタイプの無い入れ物にする
  var out=Object.create(null); if(!o||typeof o!=="object") return out;
  Object.keys(o).forEach(function(k){ var h=normHex(o[k]); if(h) out[k]=h; });
  return out;
}
/* 自動の割り振り。手動で使われている色は飛ばして、カテゴリの並び順に配る */
/* 10: 毎回の色の問い合わせで作り直さないよう、描き直し（render）ごとに1回だけ計算する */
var _autoCache={map:null};
function resetColorCache(){ _autoCache.map=null; }
function autoColorMap(){
  if(_autoCache.map) return _autoCache.map;
  var used=Object.create(null); Object.keys(db.catColors).forEach(function(k){ used[db.catColors[k]]=1; });
  var map=Object.create(null), i=0;
  db.categories.forEach(function(c){
    if(db.catColors[c]) return;
    var guard=0;
    while(used[CAT_PALETTE[AUTO_SEQ[i%AUTO_SEQ.length]]] && guard++<AUTO_SEQ.length) i++;
    map[c]=CAT_PALETTE[AUTO_SEQ[i%AUTO_SEQ.length]]; used[map[c]]=1; i++;
  });
  _autoCache.map=map;
  return map;
}
function catColorRaw(cat){
  cat=cat||"その他";
  return db.catColors[cat] || autoColorMap()[cat] || "#8E8B80"; // 一覧に無いカテゴリは灰
}
function itemColorRaw(it){ return normHex(it.color) || catColorRaw(it.cat); }

/* ダークモードでは、色相は保ったまま暗い背景で読める明るさ・鮮やかさに直して表示する
   （OKLCHで明るさを 0.50〜0.665 に写す。相対的な明暗差は残すので色同士の見分けも保つ） */
function isDarkTheme(){ return document.documentElement.getAttribute("data-theme")==="dark"; }
var _darkCache={};
function displayColor(hex){
  if(!isDarkTheme()) return hex;
  if(_darkCache[hex]) return _darkCache[hex];
  function s2l(c){ return c<=0.04045?c/12.92:Math.pow((c+0.055)/1.055,2.4); }
  function l2s(c){ c=Math.max(0,Math.min(1,c)); return c<=0.0031308?12.92*c:1.055*Math.pow(c,1/2.4)-0.055; }
  function toLab(h){
    var r=s2l(parseInt(h.substr(1,2),16)/255), g=s2l(parseInt(h.substr(3,2),16)/255), b=s2l(parseInt(h.substr(5,2),16)/255);
    var l=Math.cbrt(0.4122214708*r+0.5363325363*g+0.0514459929*b), m=Math.cbrt(0.2119034982*r+0.6806995451*g+0.1073969566*b), q=Math.cbrt(0.0883024619*r+0.2817188376*g+0.6299787005*b);
    return [0.2104542553*l+0.7936177850*m-0.0040720468*q, 1.9779984951*l-2.4285922050*m+0.4505937099*q, 0.0259040371*l+0.7827717662*m-0.8086757660*q];
  }
  function fromLab(L,a,b){
    var l=Math.pow(L+0.3963377774*a+0.2158037573*b,3), m=Math.pow(L-0.1055613458*a-0.0638541728*b,3), q=Math.pow(L-0.0894841775*a-1.2914855480*b,3);
    var rgb=[4.0767416621*l-3.3077115913*m+0.2309699292*q, -1.2684380046*l+2.6097574011*m-0.3413193965*q, -0.0041960863*l-0.7034186147*m+1.7076147010*q];
    return "#"+rgb.map(function(x){ var v=Math.round(l2s(x)*255).toString(16).toUpperCase(); return v.length<2?"0"+v:v; }).join("");
  }
  var lab=toLab(hex), C=Math.hypot(lab[1],lab[2]), H=Math.atan2(lab[2],lab[1]);
  var L=0.5+(Math.min(0.85,Math.max(0.3,lab[0]))-0.3)/0.55*0.165;
  C=Math.max(C,0.11);
  var out=hex;
  for(var k=0;k<20;k++){ // 色域外なら彩度を下げて戻す
    out=fromLab(L,C*Math.cos(H),C*Math.sin(H));
    var back=toLab(out); if(Math.abs(Math.hypot(back[1],back[2])-C)<0.01) break; C*=0.95;
  }
  return (_darkCache[hex]=out);
}
function catColor(cat){ return displayColor(catColorRaw(cat)); }
function itemColor(it){ return displayColor(itemColorRaw(it)); }
/* カテゴリーのアイコン（未設定なら何も出さない）。値は isIconData を通ったものだけなので、属性にそのまま入れてよい */
function catIcon(cat){
  var v=db.catIcons[cat||"その他"];
  return (v && isIconData(v)) ? '<img class="cat-ico" src="'+v+'" alt="" aria-hidden="true">' : '';
}
/* 設定のカテゴリ行に出す、アイコンの欄。未設定なら「画像を選ぶ」、設定済みならサムネイルと「変える」「消す」 */
var ICON_FILE_MAX=10*1024*1024;
var ICON_TYPES=["image/png","image/jpeg","image/webp","image/gif"];
function catIconRow(c){
  var has=!!db.catIcons[c];
  var el=h('<div class="ico-row">アイコン：'+(has?catIcon(c):'')+'<input type="file" accept="'+ICON_TYPES.join(",")+'" hidden></div>');
  var input=el.querySelector("input");
  var pick=h('<button type="button" class="act">'+(has?"変える":"画像を選ぶ")+'</button>');
  pick.setAttribute("aria-label","「"+c+"」のアイコンの"+(has?"画像を変える":"画像を選ぶ"));
  pick.onclick=function(){ input.click(); };
  el.appendChild(pick);
  if(has){
    var del=h('<button type="button" class="act">消す</button>');
    del.setAttribute("aria-label","「"+c+"」のアイコンを消す");
    del.onclick=function(){ delete db.catIcons[c]; save(); scheduleAutoSync(); render(); toast("「"+c+"」のアイコンを消しました"); };
    el.appendChild(del);
  }
  input.onchange=function(){
    var f=input.files && input.files[0]; input.value="";
    if(!f) return;
    makeCatIcon(f).then(function(data){
      db.catIcons[c]=data; save(); scheduleAutoSync(); render();
      toast("「"+c+"」のアイコンを設定しました");
    }, function(e){ toast(e && e.message ? e.message : "この画像は使えませんでした"); });
  };
  return el;
}
/* 選んだ画像を、端末の中で 64×64px に中央で切り抜いて縮小し、data URL にする（描き直すので、写真の位置情報は残らない） */
function makeCatIcon(file){
  if(ICON_TYPES.indexOf(file.type)<0) return Promise.reject(new Error("PNG・JPEG・WebP・GIF の画像を選んでください"));
  if(file.size>ICON_FILE_MAX) return Promise.reject(new Error("画像が大きすぎます（10MB まで）"));
  return new Promise(function(resolve,reject){
    var url=URL.createObjectURL(file), img=new Image();
    img.onload=function(){
      try{
        var r=iconCropRect(img.naturalWidth,img.naturalHeight);
        if(!r.side) throw new Error("この画像は読み取れませんでした");
        var cv=document.createElement("canvas"); cv.width=ICON_PX; cv.height=ICON_PX;
        cv.getContext("2d").drawImage(img,r.sx,r.sy,r.side,r.side,0,0,ICON_PX,ICON_PX);
        var data=encodeIcon(function(type,q){ return cv.toDataURL(type,q); });
        if(!data) throw new Error("この画像は、小さくしても上限（約8KB）に収まりませんでした");
        resolve(data);
      }catch(e){ reject(e); }
      finally{ URL.revokeObjectURL(url); }
    };
    img.onerror=function(){ URL.revokeObjectURL(url); reject(new Error("この画像は読み取れませんでした")); };
    img.src=url;
  });
}
function swatch(color, title){ return '<i class="sw" data-st="background:'+color+'"'+(title?' title="'+escHtml(title)+'"':'')+' aria-hidden="true"></i>'; }

/* 色の選択部品（36色・カラーコード・自動に戻す）。value は保存値（null＝自動） */
function colorPicker(opts){
  var el=h('<div class="cpick"><button type="button" class="cp-cur"></button><div class="cp-panel" hidden>'+
    '<div class="cp-grid"></div>'+
    '<div class="cp-row"><input type="color" class="cp-native" aria-label="色を選ぶ"><input type="text" class="cp-hex" maxlength="7" placeholder="#RRGGBB" aria-label="カラーコード" autocomplete="off" spellcheck="false">'+
    '<button type="button" class="act cp-apply">決定</button><button type="button" class="act cp-auto">'+escHtml(opts.autoLabel||"自動に戻す")+'</button></div></div></div>');
  var cur=el.querySelector(".cp-cur"), panel=el.querySelector(".cp-panel"), grid=el.querySelector(".cp-grid");
  var hexIn=el.querySelector(".cp-hex"), nat=el.querySelector(".cp-native");
  var value=normHex(opts.value);
  function paint(){
    var raw=value||opts.autoColor();
    cur.innerHTML=swatch(displayColor(raw))+'<span>'+(value?"選択色":escHtml(opts.autoText||"自動"))+'</span>'; cur.title=value?value:(opts.autoText||"自動"); applyDyn(cur);
    hexIn.value=value||""; nat.value=(value||raw).toLowerCase();
    grid.querySelectorAll("button").forEach(function(b){ b.setAttribute("aria-pressed", b.getAttribute("data-c")===value?"true":"false"); });
  }
  CAT_PALETTE.forEach(function(c,i){
    var b=h('<button type="button" class="cp-sw" data-c="'+c+'" title="'+CAT_HUES[i%12]+"（"+["濃","中","淡"][Math.floor(i/12)]+"） "+c+'" data-st="background:'+displayColor(c)+'"></button>');
    b.onclick=function(){ set(c); };
    grid.appendChild(b);
  });
  function set(v){ value=v; paint(); opts.onChange(v); }
  cur.onclick=function(){ panel.hidden=!panel.hidden; };
  nat.oninput=function(){ hexIn.value=nat.value.toUpperCase(); };
  nat.onchange=function(){ set(normHex(nat.value)); };
  el.querySelector(".cp-apply").onclick=function(){
    var v=normHex(hexIn.value);
    if(!v){ toast("カラーコードは #RRGGBB の形で入力してください（例：#2A7E69）"); hexIn.focus(); return; }
    set(v);
  };
  // 日本語変換を確定する Enter は除く（Safari は isComposing が false で keyCode 229 のまま届くことがある）
  hexIn.onkeydown=function(e){ if(e.key==="Enter" && !e.isComposing && e.keyCode!==229){ e.preventDefault(); el.querySelector(".cp-apply").click(); } };
  el.querySelector(".cp-auto").onclick=function(){ set(null); };
  el.refresh=paint;
  el.setValue=function(v){ value=normHex(v)||null; paint(); };
  paint();
  return el;
}

/* カードの見た目に使う状態。完了したものは状態色を付けず、
   期間の途中にある予定は「進行中」として締切までの近さで色を決める */
function cardStateOf(it){
  if(it.done) return {cls:"done", badge:["✓","完了","ok"]};
  var now=new Date(), due=parseItemDate(it);
  var ongoing=!!(it.start && new Date(it.start)<=now && due>=now);
  var st;
  if(due<now) st="over";
  else {
    var n=daysBetween(now, due);
    st=n<=0?"today":n<=3?"soon":n<=7?"near":"far";
  }
  // 日数の列の「超過／あと」と同じことを言う判子は付けない。進行中だけ、文字の印で示す
  var badge=ongoing?["→","進行中","ok"]:null;
  return {cls:st, badge:badge};
}
/* カードの下の線（経過メーター）の長さ（0〜100）。
   繰り返さない予定：登録した日から締切まで（登録日が無ければ、締切の14日前に登録したとみなす）。
   繰り返す予定：前の回から次の回まで（毎週なら7日の中での位置）。初回の登録日から測ると、毎回ほぼいっぱいになるため */
function progressOf(it, now){
  if(it.done) return 100;
  var d=parseItemDate(it), from;
  if(isRepeating(it)) from=prevOccurrence(d, it.rep, anchorDayOf(it));
  else from=it.created?new Date(it.created):new Date(d.getTime()-14*86400000);
  var total=Math.max(1, d-from), pass=Math.min(total, Math.max(0, now-from));
  return Math.round(pass/total*100);
}
/* AI が足した未確認の項目の、根拠・確度・補足・送り主（docs/DISCORD-IMPORT.md のフェーズ5） */
var CONF_LABEL={high:"高",medium:"中",low:"低"};
function aiInfoHtml(it){
  function row(k,v){ return (typeof v==="string"&&v.trim())?'<div class="ai-row"><span class="ai-k">'+k+'</span><span class="ai-v">'+escHtml(v)+'</span></div>':''; }
  var conf=Object.prototype.hasOwnProperty.call(CONF_LABEL,it.conf)?CONF_LABEL[it.conf]:"";
  return '<div class="ai-info"><div class="ai-head"><b>読み取りの根拠</b>'+(conf?'<span class="ai-conf '+escHtml(it.conf)+'">確度 '+conf+'</span>':'')+'</div>'+
    row("根拠",it.ev)+row("補足",it.aiNote)+row("送り主",it.sender)+row("サーバー",it.srv)+
    '<p class="ai-hint">内容を確かめて「確認する」を押してください。違っていたら、題名や期日を直してから確認できます</p></div>';
}
/* 自分で編集した予定は、WebClass の締切が変わっても上書きしない。気づけるよう、カードに新しい締切と選択肢を出す（押したあとは settleWcDue） */
function wcDueHtml(it){
  var nd=wcNewDueOf(it);
  if(!nd) return "";
  return '<div class="wc-due"><p>WebClass の締切が'+(nd<new Date(it.due)?"早まりました":"変わりました")+'：<b class="num">'+escHtml(fmtDue(nd,false))+'</b></p>'+
    '<div class="wc-due-acts"><button type="button" class="act primary" data-act="apply">この締切にする</button><button type="button" class="act" data-act="keep">このまま</button></div></div>';
}
/* 「別の日へ」：カードの中に日付の入力を出す（対応する端末では、すぐ日付の選択を開く）。選んだ日へ moveToDay で移す */
function openMoveRow(el, it){
  var acts=el.querySelector(".acts"), row=el.querySelector(".move-row");
  if(!row){
    openMoveRow.seq=(openMoveRow.seq||0)+1;
    var labelId="moveDateLabel-"+openMoveRow.seq;
    row=h('<div class="move-row"><span class="move-date-label" id="'+labelId+'">移す日</span><input type="date" class="move-date"></div>');
    var inp0=row.querySelector("input");
    inp0.value=toLocalISO(parseItemDate(it));
    enhanceDate(inp0,{labelledby:labelId});
    inp0.onchange=function(){ moveToDay(it.id, inp0.value); };
    acts.parentNode.insertBefore(row, acts);
  }
  var inp=row.querySelector("input");
  if(inp.openDatePicker) inp.openDatePicker();
}
function cardOf(it, opts){
  opts=opts||{};
  var cs=cardStateOf(it), st=cs.cls, r=remainText(it), d=parseItemDate(it);
  var pct=progressOf(it, new Date());
  // カレンダー画面の繰り返しは表示用の複製（occurrence>0、または展開由来）で、
  // 完了・編集をここから行うと元の予定がずれるので、その回の取りやめだけに絞る
  var isCopy=!!it.isExpanded;
  // 状態は色だけに頼らず、記号と文字の判子でも示す（色覚の違いや印刷でも区別できるように）
  var badge=cs.badge;
  var numClass=tileNumClass(r);
  // AI が足して、まだ確認していない項目（完了したものは、確認の手段がないので、ふつうの項目と同じに出す）
  var aiPending=!!it.unverified && !it.done;
  var dateLabel=fmtDay(d), statusLabel=it.done?"完了":(st==="over"?"超過":st==="today"?"今日":st==="soon"?"近い":"あと");
  /* 半券（日数の列）は残りだけを出す：「あと N日」「あと N時間」、今日・明日は語（今日 締切）、過ぎたものは「N日 超過」。
     日付は本文の日時と見出しにあるので、ここには書かない（利用者の指定） */
  // 振り分け：超過・語（今日・明日・進行中）はそのまま。999+ は数として「あと」を付ける。1時間未満は「あと 0 時間」を避けて語にする
  var overdue=r.u==="日超過"||r.u==="期限切れ";
  var isWord=typeof r.n==="string"&&r.n!=="999+";
  var disp=overdue||isWord?{pre:"",n:r.n,u:r.u}:
    r.u==="時間後"&&r.n===0?{pre:"",n:"まもなく",u:it.start?"開始":"締切"}:
    {pre:"あと",n:r.n,u:r.u==="時間後"?"時間":r.u==="日後開始"?"日で開始":"日"};
  var dispClass=disp.n===r.n?numClass:tileNumClass({n:disp.n});
  var sameDay=!it.done && !!opts.sameDay;
  var stub=sameDay
    ? '<b class="n word">〃</b><span class="u">同じ日</span>'
    : (disp.pre?'<span class="u stub-pre">'+disp.pre+'</span>':'')+
      '<b class="n num'+(dispClass?" "+dispClass:"")+'">'+escHtml(String(disp.n))+'</b><span class="u">'+escHtml(disp.u)+'</span>';
  var accessible=dateLabel+"、"+statusLabel+"、"+it.title;
  var el=h('<article class="card '+st+(isRepeating(it)&&!it.done?" routine":"")+(isStale(it)&&!it.done?" stale":"")+(sameDay?" same-day":"")+'" data-id="'+escHtml(it.id)+'" aria-label="'+escHtml(accessible)+'">'+
    '<div class="left" aria-hidden="true">'+stub+'</div><div class="perforation" aria-hidden="true"></div>'+
    '<div class="body">'+
      '<h3 class="title">'+(it.done||isCopy?escHtml(it.title):'<button type="button" class="title-open" aria-label="'+escHtml("編集: "+it.title)+'">'+escHtml(it.title)+'</button>')+'</h3>'+
      // 1行目は「いつ」（状態の判子と日時）、2行目は属性。日時がどのカードでも同じ位置に来る
      '<div class="meta meta-when">'+(badge?'<span class="badge '+badge[2]+'"><i aria-hidden="true">'+badge[0]+'</i>'+badge[1]+'</span>':'')+
      (aiPending?'<span class="badge ai-unverified"><i aria-hidden="true">?</i>未確認</span>':'')+
      (!isCopy&&!it.done&&it.pick===toLocalISO(new Date())?'<span class="badge pk"><i aria-hidden="true">◎</i>一手</span>':'')+
      (!isCopy&&!it.done&&it.pick===tomorrowKey()?'<span class="badge pk"><i aria-hidden="true">◎</i>明日の一手</span>':'')+
      '<span class="num">'+
      escHtml(isTimeBlock(it)?(fmtDay(d)+" "+fmtTime(new Date(it.start))+"〜"+fmtTime(d)):it.start?(fmtDue(new Date(it.start),it.allDay)+" 〜 "+fmtDue(d,it.allDay)):fmtDue(d,it.allDay))+'</span></div>'+
      '<div class="meta meta-attr">'+aiTagHtml(it)+(isRepeating(it)&&!it.done?'<span class="badge rt"><i aria-hidden="true">↻</i>定期</span>':'')+
      (it.fromRep?'<span class="cat fromrep"><i aria-hidden="true">↻</i>から移した回</span>':'')+
      '<span class="cat catg">'+swatch(itemColor(it))+catIcon(it.cat)+escHtml(it.cat||"その他")+'</span>'+
      classTagHtml(it)+
      (it.place?'<span class="cat place"><i aria-hidden="true">📍</i>'+escHtml(it.place)+'</span>':"")+
      (it.allDay?'<span class="cat">終日</span>':"")+
      (it.autoComplete?'<span class="cat">自動完了</span>':"")+
      (isRepeating(it)&&it.calHide?'<span class="cat">カレンダー非表示</span>':"")+
      (it.rep&&it.rep!=="none"?'<span class="cat">'+({weekly:"毎週",biweekly:"隔週",monthly:"毎月",yearly:"毎年"}[it.rep])+
        (it.repCount>0?" 残"+it.repCount+"回":"")+'</span>':"")+'</div>'+
      // 未確認のあいだは、メモの代わりに AI の根拠などを出す（取り込みのメモは同じ内容なので、二重に出さない）
      (it.memo&&!aiPending?(checklistProgress(it.memo)?memoChecklistHtml(it.memo,!!it.done||isCopy)+'<div class="chk-prog" aria-label="チェックリスト"></div>':
        it.done?'<div class="memo memo-view"></div>': // 完了したものは編集できないので、読むだけ。中身は、開いたときに入れる
        '<button type="button" class="memo-mark" aria-label="メモあり。編集画面を開く" title="メモあり">▤</button>'):"")+
      (aiPending?aiInfoHtml(it):"")+
      (isCopy?"":wcDueHtml(it))+
      (isStale(it)&&!it.done?'<p class="stale-note"><b>滞留</b> '+overdueDays(it)+'日が過ぎています。まだ必要ですか？完了か削除をおすすめします。</p>':"")+
      '<div class="rail"><i data-st="width:'+pct+'%"></i></div>'+
      '<div class="acts"></div>'+
    '</div></article>');
  wireChecklist(el, it);
  var wcDue=el.querySelector(".wc-due");
  if(wcDue) wcDue.querySelectorAll(".act").forEach(function(b){ b.onclick=function(){ settleWcDue(it.id, b.dataset.act==="apply"); }; });
  var titleOpen=el.querySelector(".title-open");
  if(titleOpen) titleOpen.onclick=function(){ openDialog(it); };
  var memoMark=el.querySelector(".memo-mark");
  if(memoMark) memoMark.onclick=function(){ if(!isCopy) openDialog(it); };
  var acts=el.querySelector(".acts");
  function add(label,cls,fn){ var b=h('<button class="act '+(cls||"")+'">'+label+'</button>'); if(label==="完了にする"||label==="削除"||(techoStyle() && ["今日の一手にする","明日の一手にする","明日に延期","この回は休み","別の日へ"].indexOf(label)>=0)) b.setAttribute("data-sfx","own"); /* 専用の音がある（共通の音は鳴らさない） */ b.onclick=fn; acts.appendChild(b); }
  if(!it.done){
    if(isCopy){
      // 2回目以降の表示専用コピー：この回の取りやめと、.ics書き出しのみ許可
      var key=toLocalISO(parseItemDate(it));
      add("この回は休み","",function(){
        if(confirm(key+" の回だけ取りやめます。よろしいですか？")) animateCardOut(el, "skipping", "休み", function(){ skipOccurrence(it.id, key); });
      });
      add("この回だけ別の日へ","",function(){ openOccurrenceMove(it); });
      add("カレンダーへ","primary",function(){ downloadICS([it], it.title); });
      var note=h('<div class="note mt-6">完了・編集は「定期予定」の一覧（一覧の下のリンク）から行ってください</div>');
      el.querySelector(".body").appendChild(note);
    } else {
      // AI が足した未確認の項目は、まず確認（題名と期日を直してから保存）を促す
      if(aiPending) add("確認する","main",function(){ openDialog(it); });
      // 完了（未確認でないもの）は、付箋の右の丸ボタン（下で付ける）。未確認のものは、ふつうの操作の中に置く
      if(aiPending) add("完了にする","",function(){ complete(it, el); });
      var tkP=toLocalISO(new Date()), tmP=tomorrowKey();
      if(it.pick===tkP||it.pick===tmP) add("一手から外す","",function(){ clearPick(it.id); });
      if(it.pick!==tkP) add("今日の一手にする","",function(){ setPick(it.id, tkP); });
      if(it.pick!==tmP) add("明日の一手にする","",function(){ setPick(it.id, tmP); });
      if(st==="over" && !isRepeating(it)){
        add("明日に延期","",function(){ animateCardOut(el, "postponing", "延期", function(){ postpone(it); }); });
      }
      if(isRepeating(it)){
        var key0=toLocalISO(parseItemDate(it));
        add("この回は休み","",function(){
          if(confirm(key0+" の回だけ取りやめます。よろしいですか？")) animateCardOut(el, "skipping", "休み", function(){ skipOccurrence(it.id, key0); });
        });
        add("この回だけ別の日へ","",function(){ openOccurrenceMove(it); });
      }
      // 繰り返しの予定は、回ごとに日を移すと一覧が崩れるので出さない（回の扱いは「この回は休み」か「この回だけ別の日へ」から）
      if(!isRepeating(it)) add("別の日へ","",function(){ openMoveRow(el, it); });
      add("カレンダーへ","primary",function(){ downloadICS([it], it.title); });
      // 未確認のあいだは「確認する」が編集を兼ねる（ふつうの編集で保存すると、未確認のままメモが隠れて分かりにくいため）
      if(!aiPending) add("編集","",function(){ openDialog(it); });
      add("雛形に保存","",function(){ saveAsTemplate(it); });
    }
  } else {
    var foldedLabel=h('<button type="button" class="done-summary" aria-expanded="false"></button>');
    foldedLabel.textContent="✓ 済　"+it.title;
    foldedLabel.setAttribute("aria-label","完了した予定: "+it.title+"（詳細を表示）");
    var memoView=el.querySelector(".memo-view");
    foldedLabel.onclick=function(){ var open=el.classList.toggle("expanded");
      if(open && memoView && !memoView.firstChild) memoView.innerHTML=linkify(stripAutoMarks(it.memo));
      foldedLabel.setAttribute("aria-expanded",open?"true":"false"); foldedLabel.setAttribute("aria-label","完了した予定: "+it.title+(open?"（詳細を隠す）":"（詳細を表示）")); };
    el.querySelector(".body").insertBefore(foldedLabel,el.querySelector(".body").firstChild);
    add("戻す","",function(){
      // カレンダーでは完了済みの定期予定も展開コピーが渡ることがあり、同期で db.items が差し替わる場合もあるため元の予定を引き直す（#257）
      var orig=db.items.filter(function(x){ return x.id===it.id; })[0];
      if(!orig || !orig.done){ render(); return; }
      // 完了の記録とEXPも取り消す（同じ締切を何度も完了→戻すでEXPが増えないように）
      if(orig.doneLog) db.completions=db.completions.filter(function(c){ return c.id!==orig.doneLog; });
      orig.done=false; delete orig.doneAt; delete orig.doneLog;
      // 最終回を「この回は休み」で完了にした予定を戻すとき、締切日自身が skip に残っていると各画面・通知から消えるため外す
      if(isRepeating(orig) && Array.isArray(orig.skip)){
        var dk=toLocalISO(parseItemDate(orig));
        if(orig.skip.indexOf(dk)>=0){
          orig.skip=orig.skip.filter(function(x){ return x!==dk; });
          if(!orig.skip.length) delete orig.skip;
        }
      }
      orig.seq=(orig.seq||0)+1; unnotePickDone(orig.id); save(); render(); scheduleAutoSync();
    });
  }
  add("削除","danger",function(){ if(confirm("「"+it.title+"」を削除します。よろしいですか？")){ animateCardOut(el, "deleting", "", function(){ deleteItem(it); }); } });
  var mainAct=acts.querySelector(".act.main");
  // 完了の丸ボタンを出すカード（未確認でない・未完了・複製でない）は、「…」を出して、ほかの操作をそこに畳む
  var roundDone=!aiPending && !it.done && !isCopy;
  if(mainAct || roundDone){
    var more=h('<div class="more" hidden></div>');
    Array.prototype.slice.call(acts.children).forEach(function(b){ if(b!==mainAct) more.appendChild(b); });
    var tg=h('<button type="button" class="act more-btn" aria-expanded="false" aria-label="ほかの操作" title="ほかの操作">…</button>');
    tg.onclick=function(){ more.hidden=!more.hidden; tg.setAttribute("aria-expanded", more.hidden?"false":"true"); };
    acts.appendChild(tg);
    acts.parentNode.appendChild(more);
  }
  if(roundDone){
    var doneBtn=h('<button type="button" class="done-btn" data-sfx="own" aria-label="'+escHtml("完了にする: "+it.title)+'" title="完了にする">✓</button>');
    doneBtn.onclick=function(){ complete(it, el); };
    el.querySelector(".title").appendChild(doneBtn);
  }
  // 付箋の地の色は、予定につけた色（個別の色が無ければカテゴリの色）を薄めたものにする（混ぜ方は CSS 側）
  el.style.setProperty("--card-col", itemColor(it));
  return el;
}

/* チェックの行を持つメモの HTML。ふつうの行はそのまま、チェックの行は押せる行（label）にする。
   完了済みのカードと繰り返しの複製は押せない（disabled）。チェックの行が CHECK_SHOW を超えたら、残りは畳んで「ほか N 件」にする */
function memoChecklistHtml(memo, locked){
  var rows=parseChecklist(memo), n=0, out='<div class="memo memo-list'+(locked?' locked':'')+'">', more='', hidden=0;
  var total=rows.filter(function(r){ return r.check; }).length, fold=total>CHECK_SHOW; // 畳むのは、チェックの行が上限より多いときだけ
  rows.forEach(function(r){
    var html;
    if(r.check){
      n++;
      html='<label class="chk-row"><input type="checkbox" class="chk-in" data-line="'+r.line+'"'+(r.checked?' checked':'')+(locked?' disabled':'')+'>'+
        '<span class="chk-box" aria-hidden="true"></span><span class="chk-text">'+linkify(r.text)+'</span></label>';
    } else {
      html='<div class="memo-line">'+linkify(r.text)+'</div>';
    }
    if(fold && (n>CHECK_SHOW || (n===CHECK_SHOW && !r.check))){ more+=html; if(r.check) hidden++; } else out+=html;
  });
  if(hidden) out+='<button type="button" class="memo-more">ほか '+hidden+'件</button><div class="memo-rest" hidden>'+more+'</div>';
  return out+'</div>';
}
/* カードのチェック欄を動くようにし、進み具合（点の並びと 3／7）を出す。押したらメモを書き換えて保存・同期する（描き直しはせず、その場で表示を直す） */
function wireChecklist(el, it){
  var prog=el.querySelector(".chk-prog");
  if(!prog) return;
  function showProgress(memo){
    var p=checklistProgress(memo); if(!p) return;
    var all=p.done===p.total, dots="";
    // 点の並び（済んだ数だけ塗る）。10 件を超えるときは点を出さず、数字だけ
    if(p.total<=10) for(var i=0;i<p.total;i++) dots+='<b'+(i<p.done?' class="on"':'')+'></b>';
    prog.className="chk-prog num"+(all?" all":"");
    prog.setAttribute("aria-label","チェックリスト "+p.done+"／"+p.total);
    prog.innerHTML=(dots?'<i aria-hidden="true">'+dots+'</i>':'')+'<span class="num">'+p.done+"／"+p.total+'</span>'+(all?" 済":"");
  }
  showProgress(it.memo);
  var more=el.querySelector(".memo-more");
  if(more) more.onclick=function(){ el.querySelector(".memo-rest").hidden=false; more.hidden=true; };
  Array.prototype.forEach.call(el.querySelectorAll("input.chk-in"), function(cb){
    if(techoStyle()) cb.setAttribute("data-sfx","own"); // 手帳風は専用の音（シュッ）。共通の音を重ねない
    cb.onchange=function(){
      // 同期で一覧が差し替わっていると、渡された項目は古いことがある。いまの項目のメモを書き換える
      var cur=db.items.find(function(x){ return x.id===it.id; });
      var line=parseInt(cb.getAttribute("data-line"),10);
      var next=cur?toggleChecklist(cur.memo, line):null;
      if(!cur || next===cur.memo){ cb.checked=!cb.checked; render(); return; }
      cur.memo=next; save(); scheduleAutoSync();
      if(techoStyle()) playSfx("tick"); // 手帳風：赤ペンでレ点を入れる「シュッ」
      showProgress(next);
      // 今日の一手の先頭（主役の欄に出ている項目）なら、主役の欄のチェックリストも古いままにしないので描き直す
      var headPick=picksFor(db.items, toLocalISO(new Date()))[0];
      if(headPick && headPick.id===cur.id) render();
    };
  });
}

/* ========== テーマ・トースト ========== */
function currentTheme(){
  var t=document.documentElement.getAttribute("data-theme");
  return THEMES.indexOf(t)>=0 ? t : resolveTheme(readSavedTheme(), themePrefersDark());
}
/* 画面に反映する（<html data-theme>・ブラウザ上端の色・◐ ボタンの説明）。保存はしない */
function applyTheme(t){
  t=t||currentTheme();
  document.documentElement.setAttribute("data-theme",t);
  var bg=getComputedStyle(document.documentElement).getPropertyValue("--color-background-body").trim();
  var meta=document.querySelector('meta[name="theme-color"]');
  if(meta && bg) meta.setAttribute("content",bg);
  var btn=document.getElementById("themeBtn");
  if(btn){
    var next=THEMES[(THEMES.indexOf(t)+1)%THEMES.length];
    btn.setAttribute("aria-label","テーマ："+THEME_NAMES[t]+"（押すと"+THEME_NAMES[next]+"に切り替え）");
  }
}
/* 選んだテーマを、この端末に保存して反映する。保存できなくても、その回は切り替わる */
function setTheme(t){ saveTheme(t); applyTheme(t); }
/* 旧設定（自動／ライト／ダーク）を一度だけ引き継ぐ：ライト→柿、ダーク→墨、自動はまだ選んでいない扱い */
function migrateLegacyTheme(){
  var old=db.settings && db.settings.theme;
  if(old===undefined) return;
  if(!readSavedTheme()){
    if(old==="light") saveTheme("kaki");
    else if(old==="dark") saveTheme("dark");
  }
  delete db.settings.theme; saveRaw();
}
try{
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change",function(){
    if(!readSavedTheme()){ applyTheme(resolveTheme(null, themePrefersDark())); render(); } // まだ選んでいない端末だけ、端末の設定に合わせる
  });
}catch(e){}

var toastEl=document.getElementById("toast"), toastTimer=null;
var toastMsgEl=document.getElementById("toastMsg"), toastActionEl=document.getElementById("toastAction");
function toast(msg, actionLabel, actionFn, ms){
  toastMsgEl.textContent=msg; toastEl.classList.add("on");
  if(actionLabel&&actionFn){
    toastActionEl.textContent=actionLabel;
    toastActionEl.hidden=false;
    toastActionEl.onclick=function(){ actionFn(); toastEl.classList.remove("on"); clearTimeout(toastTimer); };
  } else {
    toastActionEl.hidden=true;
    toastActionEl.onclick=null;
  }
  clearTimeout(toastTimer);
  toastTimer=setTimeout(function(){ toastEl.classList.remove("on"); }, ms||(actionLabel?5000:2600));
}
// 帯の × で閉じる（表示中の自動で消える時間も止める）
document.getElementById("toastClose").onclick=function(){ toastEl.classList.remove("on"); clearTimeout(toastTimer); };

