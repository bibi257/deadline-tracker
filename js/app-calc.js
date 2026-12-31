/* 画面・保存・通信に触れない計算（日付・繰り返し・全角→半角）。app.js から切り出した（docs/IMPROVEMENTS.md の 40）。
   theme-boot.js と同じく即時関数の中で定義し、DTCalc の1つの名前だけを外に出す。app.js は先頭で受け取り、今までどおりの名前で使う。
   テストは test/support/appFns.js がこのファイルを vm で読み、DTCalc から取り出す。関数の中身は app.js にあったときのまま */
(function(root){
"use strict";
function pad(n){ return (n<10?"0":"")+n; }

function toLocalISO(d){ return d.getFullYear()+"-"+pad(d.getMonth()+1)+"-"+pad(d.getDate()); }

function startOfDay(d){ return new Date(d.getFullYear(),d.getMonth(),d.getDate()); }

function daysBetween(a,b){ return Math.round((startOfDay(b)-startOfDay(a))/86400000); }

function parseItemDate(it){ return new Date(it.due); }

/* 残り日数の基準になる日時。期間つきの予定は「開始日」までを数える */
function refDate(it){ return it.start?new Date(it.start):parseItemDate(it); }

function isRepeating(it){ return !!(it.rep&&it.rep!=="none"); }

/* 月・年単位の繰り返しの基準日（何日の予定か） */
function anchorDayOf(it){ return it.repDay || parseItemDate(it).getDate(); }

function nextOccurrence(d, rep, anchorDay){
  var n=new Date(d);
  if(rep==="weekly") n.setDate(d.getDate()+7);
  else if(rep==="biweekly") n.setDate(d.getDate()+14);
  else if(rep==="monthly"||rep==="yearly"){
    var y=d.getFullYear()+(rep==="yearly"?1:0), m=d.getMonth()+(rep==="monthly"?1:0);
    var last=new Date(y,m+1,0).getDate();
    n=new Date(y,m,Math.min(anchorDay||d.getDate(),last),d.getHours(),d.getMinutes(),d.getSeconds());
  }
  return n;
}

/* nextOccurrence の逆。ひとつ前の回（月・年は基準日を保ち、その月に無い日は月末に丸める） */
function prevOccurrence(d, rep, anchorDay){
  var n=new Date(d);
  if(rep==="weekly") n.setDate(d.getDate()-7);
  else if(rep==="biweekly") n.setDate(d.getDate()-14);
  else if(rep==="monthly"||rep==="yearly"){
    var y=d.getFullYear()-(rep==="yearly"?1:0), m=d.getMonth()-(rep==="monthly"?1:0);
    var last=new Date(y,m+1,0).getDate();
    n=new Date(y,m,Math.min(anchorDay||d.getDate(),last),d.getHours(),d.getMinutes(),d.getSeconds());
  }
  return n;
}

function advanceRepeating(it){
  var skip=it.skip||[];
  var anchor=anchorDayOf(it);
  var due=parseItemDate(it), span=it.start?(due-new Date(it.start)):0;
  var left=it.repCount||0;
  do{
    if(left===1) return false; // 残り1回＝今の回が最終回
    if(left>1) left--;
    due=nextOccurrence(due, it.rep, anchor);
  } while(skip.indexOf(toLocalISO(due))>=0);
  // 月末(31日など)で丸めた後も元の日付に戻れるよう、基準の日を覚えておく
  if((it.rep==="monthly"||it.rep==="yearly") && !it.repDay) it.repDay=anchor;
  it.due=due.toISOString();
  if(it.start) it.start=new Date(due.getTime()-span).toISOString();
  if(it.repCount) it.repCount=left;
  it.seq=(it.seq||0)+1;
  return true;
}

/* 表示用に、繰り返しの回を指定範囲まで展開する（保存はせず、その場で作る）。
   includeSpan が真のときは、開始が範囲内で締切が範囲の少し先にかかる期間つき予定も拾えるよう、終了側だけ期間の長さぶん広げる */
function expandOccurrences(it, fromDate, toDate, includeSpan){
  var out=[];
  if(!it.rep||it.rep==="none"){ out.push(it); return out; }
  var skip=it.skip||[];  // 「この回だけ休み」にした日（YYYY-MM-DD）
  var d=parseItemDate(it), anchor=anchorDayOf(it);
  var span=it.start?(d-new Date(it.start)):0;
  var endLimit=(includeSpan && span>0)?new Date(toDate.getTime()+span):toDate;
  var limit=(it.repCount&&it.repCount>0)?it.repCount:60; // 無期限でも60回で打ち切る
  // 無期限の繰り返しは、締切が古くても表示範囲の手前まで先に送ってから数える。
  // 数え始めを保存された締切にすると、放置された予定は60回分が過去で尽きて将来の回が出ない
  var k0=0;
  if(!(it.repCount>0)){ for(;d<fromDate && k0<5000;k0++) d=nextOccurrence(d,it.rep,anchor); }
  for(var k=k0;k<k0+limit;k++){
    if(d>endLimit) break;
    if(d>=fromDate && skip.indexOf(toLocalISO(d))<0){
      var copy=Object.assign({},it);
      copy.due=d.toISOString();
      copy.isExpanded=true; // カレンダー表示用の複製であることを示す（元データではない）
      if(it.start) copy.start=new Date(d.getTime()-span).toISOString();
      if(k>0){ copy.occurrence=k; copy.done=false; } // 2回目以降は未完了として扱う
      out.push(copy);
    }
    d=nextOccurrence(d, it.rep, anchor);
  }
  return out;
}

/* 予定を別の日へ移したときの due・start。時刻と、開始〜締切の間隔は保つ。dateKey は "YYYY-MM-DD"（端末の日付）。
   開始が無いときは start を undefined で返す（呼び手は delete する）。終日は締切が 23:59 なので、そのまま 23:59 になる */
/* "YYYY-MM-DD" を n 日ずらした "YYYY-MM-DD"（Alt+↑↓ の移す先を出す） */
function shiftDateKey(dateKey, n){
  var p=dateKey.split("-"), d=new Date(+p[0], +p[1]-1, +p[2]+n);
  return toLocalISO(d);
}
function shiftToDay(it, dateKey){
  var p=dateKey.split("-"), due0=new Date(it.due);
  var due=new Date(+p[0], +p[1]-1, +p[2], due0.getHours(), due0.getMinutes(), due0.getSeconds(), due0.getMilliseconds());
  return {due:due.toISOString(), start:it.start?new Date(due.getTime()-(due0-new Date(it.start))).toISOString():undefined};
}

function monthEndRule(it, due, begin){
  if(it.rep!=="monthly" && it.rep!=="yearly") return "";
  var a=anchorDayOf(it);
  var first;
  if(it.allDay){ var s0=it.start?new Date(it.start):due; first={y:s0.getFullYear(), m:s0.getMonth(), d:s0.getDate()}; }
  else first={y:begin.getUTCFullYear(), m:begin.getUTCMonth(), d:begin.getUTCDate()};
  var diff=Math.round((Date.UTC(due.getFullYear(),due.getMonth(),due.getDate())-Date.UTC(first.y,first.m,first.d))/86400000);
  // 毎月・毎年1日の早朝（時刻つき）は UTC で前月末日になるため、「前月の末日」で指定する（#245。worker/src/ics.js と同じ規則）
  if(!it.allDay && due.getDate()===1 && a===1 && diff===1 && first.m!==due.getMonth()){
    return it.rep==="yearly" ? ";BYMONTH="+(first.m+1)+";BYMONTHDAY=-1" : ";BYMONTHDAY=-1";
  }
  if(a<29) return "";
  if(diff<0 || a-diff<1 || first.m!==due.getMonth()) return ""; // 月をまたぐ期間つきなどは従来どおり
  var rule=";BYMONTHDAY="+(a-diff)+","+(-(1+diff))+";BYSETPOS=1";
  return it.rep==="yearly" ? ";BYMONTH="+(first.m+1)+rule : rule;
}

function toHalfWidth(s){
  return s.replace(/[０-９Ａ-Ｚａ-ｚ：／＃]/g,function(c){ return String.fromCharCode(c.charCodeAt(0)-0xFEE0); }).replace(/\u3000/g," ");
}

/* ---- カテゴリーのアイコン（画像は端末内で 64px に縮小し、data URL の文字列として同期するデータに入れる） ---- */
var ICON_PX=64;
/* 1個の上限。画像 約8KB を base64 にした長さ＋先頭の「data:image/…;base64,」。Worker（worker/src/index.js）も同じ値で確かめる */
var ICON_MAX_CHARS=11000;
var ICON_RE=/^data:image\/(?:png|webp);base64,[A-Za-z0-9+\/]+=*$/;
/* アイコンとして保存できる値か。PNG・WebP の data URL で、上限以下のものだけ（SVG は中にスクリプトを持てるので通さない） */
function isIconData(v){ return typeof v==="string" && v.length<=ICON_MAX_CHARS && ICON_RE.test(v); }
/* カテゴリー名→アイコン の入れ物を検査して作り直す。壊れた値・大きすぎる値は捨てる。
   categories（名前の配列）を渡すと、そこに無い名前のアイコンも捨てる */
function cleanCatIcons(o, categories){
  var out=Object.create(null); if(!o||typeof o!=="object"||Array.isArray(o)) return out;
  Object.keys(o).forEach(function(k){
    if(categories && categories.indexOf(k)<0) return;
    if(isIconData(o[k])) out[k]=o[k];
  });
  return out;
}
/* 元の画像（幅 w・高さ h）から、中央の正方形を切り抜く範囲 */
function iconCropRect(w,h){
  var side=Math.min(w,h);
  return {sx:Math.floor((w-side)/2), sy:Math.floor((h-side)/2), side:side};
}
/* 縮小した画像を文字列にする。toData(type,quality) は canvas.toDataURL と同じ形の関数。
   WebP で画質を下げながら上限に収まるものを探し、WebP を書き出せないブラウザ（PNG が返る）では PNG を試す。収まらなければ null */
function encodeIcon(toData){
  var qs=[.9,.75,.6,.45,.3];
  for(var i=0;i<qs.length;i++){
    var v=toData("image/webp",qs[i]);
    if(typeof v!=="string" || v.indexOf("data:image/webp")!==0) break; // WebP を書き出せない
    if(isIconData(v)) return v;
  }
  var png=toData("image/png");
  return isIconData(png) ? png : null;
}

/* ゴミ箱に残す件数。1つの写真・メッセージから足す予定（最大50件。worker/src/discord-import.js の MAX_DEADLINES）を、まとめて削除しても全部戻せる数にする */
var TRASH_MAX=60;
/* Discord の取り込み（docs/DISCORD-IMPORT.md のフェーズ5）：削除した AI 追加の元メッセージID（dmid）の記録 dcDropped。
   Worker は、ここにある dmid の締切を次の回から足さない。形と上限は worker/src/index.js の checkData と同じ */
var DC_DROPPED_MAX=1000, DMID_RE=/^\d{1,25}$/;
function isDmid(v){ return typeof v==="string" && DMID_RE.test(v); }
/* 壊れた値・重複を捨て、上限を超えたら古いもの（先頭）から捨てる */
function dcCleanDropped(list){
  if(!Array.isArray(list)) return [];
  var seen=Object.create(null), out=[];
  list.forEach(function(x){ if(isDmid(x) && !seen[x]){ seen[x]=true; out.push(x); } });
  return out.length>DC_DROPPED_MAX ? out.slice(out.length-DC_DROPPED_MAX) : out;
}
/* 項目を削除したときに記録する。added は「この削除で足したか」、evicted は上限を超えて捨てた古い記録の配列（ふつうは空）。
   どちらも、元に戻すときに削除の前の記録へ戻すために使う */
function dcDropAdd(list, it){
  var dmid=it&&it.dmid;
  if(!isDmid(dmid) || list.indexOf(dmid)>=0) return {list:list, added:false, evicted:[]};
  var next=list.concat([dmid]);
  return {list:dcCleanDropped(next), added:true, evicted:next.length>DC_DROPPED_MAX?[next[0]]:[]};
}
/* 記録の計算だけ：rec（dcDropAdd の結果の added・evicted）にもとづき、足した分を取り除き、捨てた古い記録を先頭に戻す。
   ゴミ箱に同じ元メッセージの項目が残っているかは見ないので、app.js からは undoDcDropWithTrash を通して呼ぶ */
function dcDropUndo(list, it, rec){
  if(!rec || !rec.added || !it || !isDmid(it.dmid)) return list;
  var out=list.filter(function(x){ return x!==it.dmid; });
  var back=(Array.isArray(rec.evicted)?rec.evicted:[]).filter(function(x){ return isDmid(x) && out.indexOf(x)<0; });
  return dcCleanDropped(back.concat(out));
}

/* 時間帯の予定：同じ日の「開始（start）〜締切（due）」。終日・開始なし・数日にまたがる期間は対象外 */
function isTimeBlock(it){
  if(it.allDay || !it.start) return false;
  var s=new Date(it.start), d=parseItemDate(it);
  return s<d && toLocalISO(s)===toLocalISO(d);
}

/* 登録・編集画面の入力から、締切（due）と開始（start）を作る。
   endTime（終了時刻）があれば同じ日の時間帯で、time が開始・endTime が締切。
   なければ spanStart（期間の開始 {date, time}）があれば、それが開始。どちらもなければ開始なし（null）。
   終了が開始より後かどうかは呼び出し側で確かめる */
function buildDueStart(o){
  var due=new Date(o.date+"T"+o.time+":00"), start=null;
  if(o.endTime){ start=due; due=new Date(o.date+"T"+o.endTime+":00"); }
  else if(o.spanStart){ start=new Date(o.spanStart.date+"T"+o.spanStart.time+":00"); }
  return {due:due, start:start};
}

/* 開始が締切（due）より後なら、締切を残して開始を外し、true を返す。
   こういう項目が1件でもあると、Worker（itemrules.js の startAfterDue）が全体の保存を断り、同期が止まる */
function dropStartAfterDue(it, due){
  if(typeof it.start!=="string" || !(new Date(it.start)>new Date(due))) return false;
  delete it.start;
  return true;
}

/* WebClass で変わった新しい締切（wcNewDue。Worker の webclass-sync.js が、編集済みで上書きしない項目に付ける）を Date で返す。
   wcNewDue は保存の形（ISO）の日時。CSV の取り込みの wcDue（前回の CSV に書いてあった締切の文字）とは別のもの。
   知らせるものが無い（付いていない・読めない・完了した・繰り返しにした・いまの締切と同じ）ときは null */
function wcNewDueOf(it){
  if(!it || it.done || isRepeating(it) || typeof it.wcNewDue!=="string") return null;
  var d=new Date(it.wcNewDue);
  return isNaN(d) || +d===+new Date(it.due) ? null : d;
}

/* URL の末尾から、文の記号と、対になっていない閉じかっこを外す。
   「（https://a.example/x）」の「)」は外し、「https://a.example/Foo_(bar)」の「)」は残す */
function trimUrlEnd(raw){
  var extra={")":0, "]":0}, end=raw.length, i, c; // extra：開きかっこより多い、閉じかっこの数
  for(i=0;i<raw.length;i++){
    c=raw.charAt(i);
    if(c==="(") extra[")"]--; else if(c==="[") extra["]"]--;
    else if(c===")" || c==="]") extra[c]++;
  }
  for(;end>0;end--){
    c=raw.charAt(end-1);
    if(".,;:!?".indexOf(c)>=0) continue;
    if((c===")" || c==="]") && extra[c]>0){ extra[c]--; continue; }
    break;
  }
  return raw.slice(0,end);
}
/* メモの文字を、https の URL とそれ以外に分ける。[文字列 か {url, text}] を順に返す。text は元の文字のまま、url は正規化したもの。
   URL とみなすのは半角文字の続きだけ（日本語の文に続けて書いた URL の後ろを巻き込まない）。文末の句読点・閉じかっこは含めない */
function linkParts(text){
  // 使える文字は、空白・引用符（" '）・山かっこ・波かっこ・` を除いた半角の英数字と記号
  var out=[], last=0, re=/https:\/\/[!#-&(-;=?-_a-z|~]+/gi, m;
  text=String(text||"");
  while((m=re.exec(text))){
    var raw=trimUrlEnd(m[0]);
    var url=null;
    try{ url=new URL(raw); }catch(e){}
    re.lastIndex=m.index+raw.length;
    if(!url || url.protocol!=="https:" || !url.hostname) continue;
    if(m.index>last) out.push(text.slice(last,m.index));
    out.push({url:url.href, text:raw});
    last=m.index+raw.length;
  }
  if(last<text.length) out.push(text.slice(last));
  return out;
}
/* メモの中のリンクの一覧 [{url, label}]。同じ URL は1つにまとめる。label は「資料.pdf: https://…」の前の文字（文が続くときは、直前の一文だけ）、
   無ければすぐ上の行の【見出し】、どちらも無ければ URL。長ければ40字で省く */
function memoLinks(memo){
  function shorten(t){ return t.length>40?t.slice(0,39)+"…":t; }
  var out=[], seen=Object.create(null), heading="";
  String(memo||"").split("\n").forEach(function(line){
    var before="", found=false;
    linkParts(line).forEach(function(p){
      if(typeof p==="string"){ before=p.replace(/^.*[。！？]/,"").replace(/^[\s・\-*]+|[\s:：]+$/g,""); return; }
      found=true;
      if(!seen[p.url]){
        seen[p.url]=true;
        out.push({url:p.url, label:shorten(before||heading||p.text.replace(/^https:\/\//i,""))});
      }
      before="";
    });
    if(!found && line.trim()){ var h=/^【(.+)】$/.exec(line.trim()); heading=h?h[1]:""; }
    else if(found) heading="";
  });
  return out;
}
/* WebClass の自動取得の区切りの行を除く（読む人には要らないため）。区切りの文字は worker/src/webclass-sync.js の WC_AUTO_START・WC_AUTO_END と合わせる */
function stripAutoMarks(memo){ return String(memo||"").replace(/^=== WebClass自動取得.*===\n?/gm,"").trim(); }

root.DTCalc={TRASH_MAX, pad, toLocalISO, startOfDay, daysBetween, parseItemDate, refDate, isRepeating, anchorDayOf, nextOccurrence, prevOccurrence, advanceRepeating, expandOccurrences, shiftToDay, shiftDateKey, monthEndRule, toHalfWidth, isTimeBlock, buildDueStart, dropStartAfterDue, wcNewDueOf, linkParts, memoLinks, stripAutoMarks, ICON_PX, ICON_MAX_CHARS, isIconData, cleanCatIcons, iconCropRect, encodeIcon, DC_DROPPED_MAX, isDmid, dcCleanDropped, dcDropAdd, dcDropUndo};
})(typeof window!=="undefined"?window:this);
