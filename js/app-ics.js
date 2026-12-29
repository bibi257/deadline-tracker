// 締切トラッカーの画面（app.js から分けたもの）：日付・祝日・.ics 生成・カテゴリごとの通知。即時関数で包まず、名前は全ファイルで共有する。
// 読み込み順は scripts/build.mjs の APP_SCRIPTS（index.html と同じ）。ファイルの先頭で実行する文は、読み込み順で前のファイルの名前しか使えない。
"use strict";

/* ========== 日付ユーティリティ ========== */
var DOW=["日","月","火","水","木","金","土"];
var STATE_STAMP={over:["!","期限切れ"],today:["●","今日"],soon:["▲","3日以内"],near:["◆","7日以内"]};

/* 日付だけ（時刻なし）。例：11/17（火） */
function fmtDay(d){ return (d.getMonth()+1)+"/"+d.getDate()+"（"+DOW[d.getDay()]+"）"; }
function fmtDue(d,allDay){
  var s=fmtDay(d);
  return allDay?s:(s+" "+pad(d.getHours())+":"+pad(d.getMinutes()));
}
function statusOf(it){
  var now=new Date(), d=refDate(it);
  if(parseItemDate(it)<now) return "over"; // 終了済みかどうかは締切で判定する
  var n=daysBetween(now,d);
  if(n<=0) return "today";
  if(n<=3) return "soon";
  if(n<=7) return "near";
  return "far";
}
function remainText(it){
  var now=new Date(), d=refDate(it), due=parseItemDate(it);
  if(due<now){
    var od=daysBetween(due,now);
    return {n:od===0?"—":(od>=1000?"999+":od), u:od===0?"期限切れ":"日超過"};
  }
  var n=daysBetween(now,d);
  // 開始時刻を過ぎて締切前の予定は、同じ日（時間帯）でも数日にまたがる期間でも「進行中」とする（終日の開始日当日は下の「今日 開始」を保つ）
  if(it.start && !it.allDay && new Date(it.start)<=now && now<due) return {n:"—", u:"進行中"};
  if(n<0) return {n:"—", u:"進行中"};  // 終日の複数日期間で、開始日より後かつ締切以前
  if(n===0){
    if(it.allDay) return {n:"今日", u:it.start?"開始":"締切"};
    var h=Math.max(0,Math.floor((d-now)/3600000));
    return {n:h, u:"時間後", w:"今日"};
  }
  if(n===1) return {n:"明日", u:it.start?"開始":"締切"}; // 今日と同じく語で出す
  // 単位は1行4字まで。長いものは w に分ける。数字は3桁まで、1000以上は 999+ と出す
  if(n<=6) return {n:n, u:it.start?"日後開始":"日後", w:DOW[d.getDay()]+"曜"};
  return {n:n>=1000?"999+":n, u:it.start?"日後開始":"日後"};
}
function tileNumClass(r){
  if(typeof r.n==="string") return "word";
  if(r.n>=100) return "long";
  return "";
}

/* ========== 祝日 ==========
   出典：holiday_jp（内閣府「国民の祝日について」を元にしたデータ）
   最終更新：2026-08-20 ／ 収録範囲：2026〜2032年
   ※法改正や振替で変わることがある。収録範囲を過ぎたら更新すること（README参照） */
var HOLIDAYS={
  // 2026年
  "2026-01-01":"元日",
  "2026-01-12":"成人の日",
  "2026-02-11":"建国記念の日",
  "2026-02-23":"天皇誕生日",
  "2026-03-20":"春分の日",
  "2026-04-29":"昭和の日",
  "2026-05-03":"憲法記念日",
  "2026-05-04":"みどりの日",
  "2026-05-05":"こどもの日",
  "2026-05-06":"こどもの日 振替休日",
  "2026-07-20":"海の日",
  "2026-08-11":"山の日",
  "2026-09-21":"敬老の日",
  "2026-09-22":"休日",
  "2026-09-23":"秋分の日",
  "2026-10-12":"スポーツの日",
  "2026-11-03":"文化の日",
  "2026-11-23":"勤労感謝の日",

  // 2027年
  "2027-01-01":"元日",
  "2027-01-11":"成人の日",
  "2027-02-11":"建国記念の日",
  "2027-02-23":"天皇誕生日",
  "2027-03-21":"春分の日",
  "2027-03-22":"春分の日 振替休日",
  "2027-04-29":"昭和の日",
  "2027-05-03":"憲法記念日",
  "2027-05-04":"みどりの日",
  "2027-05-05":"こどもの日",
  "2027-07-19":"海の日",
  "2027-08-11":"山の日",
  "2027-09-20":"敬老の日",
  "2027-09-23":"秋分の日",
  "2027-10-11":"スポーツの日",
  "2027-11-03":"文化の日",
  "2027-11-23":"勤労感謝の日",

  // 2028年
  "2028-01-01":"元日",
  "2028-01-10":"成人の日",
  "2028-02-11":"建国記念の日",
  "2028-02-23":"天皇誕生日",
  "2028-03-20":"春分の日",
  "2028-04-29":"昭和の日",
  "2028-05-03":"憲法記念日",
  "2028-05-04":"みどりの日",
  "2028-05-05":"こどもの日",
  "2028-07-17":"海の日",
  "2028-08-11":"山の日",
  "2028-09-18":"敬老の日",
  "2028-09-22":"秋分の日",
  "2028-10-09":"スポーツの日",
  "2028-11-03":"文化の日",
  "2028-11-23":"勤労感謝の日",

  // 2029年
  "2029-01-01":"元日",
  "2029-01-08":"成人の日",
  "2029-02-11":"建国記念の日",
  "2029-02-12":"建国記念の日 振替休日",
  "2029-02-23":"天皇誕生日",
  "2029-03-20":"春分の日",
  "2029-04-29":"昭和の日",
  "2029-04-30":"昭和の日 振替休日",
  "2029-05-03":"憲法記念日",
  "2029-05-04":"みどりの日",
  "2029-05-05":"こどもの日",
  "2029-07-16":"海の日",
  "2029-08-11":"山の日",
  "2029-09-17":"敬老の日",
  "2029-09-23":"秋分の日",
  "2029-09-24":"秋分の日 振替休日",
  "2029-10-08":"スポーツの日",
  "2029-11-03":"文化の日",
  "2029-11-23":"勤労感謝の日",

  // 2030年
  "2030-01-01":"元日",
  "2030-01-14":"成人の日",
  "2030-02-11":"建国記念の日",
  "2030-02-23":"天皇誕生日",
  "2030-03-20":"春分の日",
  "2030-04-29":"昭和の日",
  "2030-05-03":"憲法記念日",
  "2030-05-04":"みどりの日",
  "2030-05-05":"こどもの日",
  "2030-05-06":"こどもの日 振替休日",
  "2030-07-15":"海の日",
  "2030-08-11":"山の日",
  "2030-08-12":"山の日 振替休日",
  "2030-09-16":"敬老の日",
  "2030-09-23":"秋分の日",
  "2030-10-14":"スポーツの日",
  "2030-11-03":"文化の日",
  "2030-11-04":"文化の日 振替休日",
  "2030-11-23":"勤労感謝の日",

  // 2031年
  "2031-01-01":"元日",
  "2031-01-13":"成人の日",
  "2031-02-11":"建国記念の日",
  "2031-02-23":"天皇誕生日",
  "2031-02-24":"天皇誕生日 振替休日",
  "2031-03-21":"春分の日",
  "2031-04-29":"昭和の日",
  "2031-05-03":"憲法記念日",
  "2031-05-04":"みどりの日",
  "2031-05-05":"こどもの日",
  "2031-05-06":"こどもの日 振替休日",
  "2031-07-21":"海の日",
  "2031-08-11":"山の日",
  "2031-09-15":"敬老の日",
  "2031-09-23":"秋分の日",
  "2031-10-13":"スポーツの日",
  "2031-11-03":"文化の日",
  "2031-11-23":"勤労感謝の日",
  "2031-11-24":"勤労感謝の日 振替休日",

  // 2032年
  "2032-01-01":"元日",
  "2032-01-12":"成人の日",
  "2032-02-11":"建国記念の日",
  "2032-02-23":"天皇誕生日",
  "2032-03-20":"春分の日",
  "2032-04-29":"昭和の日",
  "2032-05-03":"憲法記念日",
  "2032-05-04":"みどりの日",
  "2032-05-05":"こどもの日",
  "2032-07-19":"海の日",
  "2032-08-11":"山の日",
  "2032-09-20":"敬老の日",
  "2032-09-21":"休日",
  "2032-09-22":"秋分の日",
  "2032-10-11":"スポーツの日",
  "2032-11-03":"文化の日",
  "2032-11-23":"勤労感謝の日"
};
function holidayName(key){ return HOLIDAYS[key]||null; }
function isHoliday(d){ return !!HOLIDAYS[toLocalISO(d)]; }
/* 土日祝のいずれかなら休日とみなす */
function isDayOff(d){ return d.getDay()===0||d.getDay()===6||isHoliday(d); }

/* ========== .ics 生成 ========== */
function esc(s){ return String(s).replace(/\\/g,"\\\\").replace(/;/g,"\\;").replace(/,/g,"\\,").replace(/\r\n|\r|\n/g,"\\n"); }
function utc(d){
  return d.getUTCFullYear()+pad(d.getUTCMonth()+1)+pad(d.getUTCDate())+"T"+
         pad(d.getUTCHours())+pad(d.getUTCMinutes())+pad(d.getUTCSeconds())+"Z";
}
function dateOnly(d){ return d.getFullYear()+pad(d.getMonth()+1)+pad(d.getDate()); }
function fold(line){ // RFC5545: 1行75オクテット以内。日本語があるのでバイト数で折る
  var out="", cur="", b=0;
  for(var i=0;i<line.length;i++){
    var cp=line.codePointAt(i), ch=line[i];
    if(cp>0xFFFF){ ch=line.substr(i,2); i++; }
    var n = cp<0x80?1 : cp<0x800?2 : cp<0x10000?3 : 4;
    if(b+n>72){ out+=cur+"\r\n "; cur=""; b=0; }
    cur+=ch; b+=n;
  }
  return out+cur;
}
function alarm(trigger,label){
  return ["BEGIN:VALARM","ACTION:DISPLAY","DESCRIPTION:"+esc(label),
          "TRIGGER;VALUE=DATE-TIME:"+utc(trigger),"END:VALARM"];
}
/* 繰り返し予定用。絶対時刻だと初回しか鳴らないので、相対時間で指定する。
   期間ありの予定は終了(=締切)基準、期間なしは開始(=締切)基準にする */
function relAlarm(minutesBefore,label,relatedEnd){
  return ["BEGIN:VALARM","ACTION:DISPLAY","DESCRIPTION:"+esc(label),
          "TRIGGER"+(relatedEnd?";RELATED=END":"")+":-PT"+minutesBefore+"M","END:VALARM"];
}
function veventOf(it){
  var due=parseItemDate(it);
  var begin=it.start?new Date(it.start):new Date(due.getTime()-30*60000);
  var end=due;
  var hasStart=!!it.start; // 通知の文言を「予定」にするか（Worker の hasStart と同じ判定）
  var span=hasStart&&daysBetween(new Date(it.start),due)!==0; // 期間の予定（開始日と締切日が違う日）。文言を「まで」の形にする
  var L=["BEGIN:VEVENT",
    "UID:"+esc(it.id)+"@deadline-tracker",
    "DTSTAMP:"+utc(new Date()),
    "SEQUENCE:"+(parseInt(it.seq,10)||0)];
  if(it.allDay){
    // 終日予定。DTENDは翌日を指す決まりなので1日足す
    var s=it.start?new Date(it.start):due;
    var e=new Date(due.getFullYear(),due.getMonth(),due.getDate()+1);
    L.push("DTSTART;VALUE=DATE:"+dateOnly(s));
    L.push("DTEND;VALUE=DATE:"+dateOnly(e));
  } else {
    L.push("DTSTART:"+utc(begin));
    L.push("DTEND:"+utc(end));
  }
  L.push("SUMMARY:"+esc(it.title));
  L.push("CATEGORIES:"+esc(it.cat||"その他"));
  if(it.place) L.push("LOCATION:"+esc(it.place));
  if(it.memo) L.push("DESCRIPTION:"+esc(it.memo));
  var repeating=!!(it.rep&&it.rep!=="none");
  if(repeating){
    var freq={weekly:"FREQ=WEEKLY",biweekly:"FREQ=WEEKLY;INTERVAL=2",monthly:"FREQ=MONTHLY",yearly:"FREQ=YEARLY"}[it.rep];
    if(freq) L.push("RRULE:"+freq+monthEndRule(it, due, begin)+(it.repCount>0?";COUNT="+it.repCount:""));
    // 取りやめた回はEXDATEで除外する。skipのキーは各回の「締切日」だが、
    // EXDATEは各回のDTSTARTと一致させる必要があるため、開始までの差だけずらす
    if(it.skip&&it.skip.length){
      it.skip.forEach(function(k){
        var parts=k.split("-");
        var exDue=new Date(+parts[0],+parts[1]-1,+parts[2],due.getHours(),due.getMinutes(),due.getSeconds());
        if(isNaN(exDue.getTime())) return;
        if(it.allDay){
          var s0=it.start?new Date(it.start):due;
          var dayGap=daysBetween(s0,due);
          L.push("EXDATE;VALUE=DATE:"+dateOnly(new Date(exDue.getFullYear(),exDue.getMonth(),exDue.getDate()-dayGap)));
        } else {
          L.push("EXDATE:"+utc(new Date(exDue.getTime()-(end-begin))));
        }
      });
    }
  }

  // 通知はカテゴリごとの設定（何日前に知らせるか）に従う。
  // N日前の通知は締切と同じ時刻、当日の通知は「当日リマインドの時刻」に鳴る
  var days=remindersFor(it.cat);
  if(repeating){
    // 毎回鳴らすため相対時間で指定する。締切＝予定の終了なので終了基準に揃える。
    // 終日予定の終了(DTEND)は翌日0時なので、締切(23:59)との差を足して
    // 繰り返しでない予定と同じ時刻に鳴るようにする
    var gap=it.allDay?Math.round((new Date(due.getFullYear(),due.getMonth(),due.getDate()+1)-due)/60000):0;
    days.forEach(function(n){
      if(n>0){ L=L.concat(relAlarm(n*24*60+gap, it.title+"："+reminderLabel(n,null,hasStart,span), true)); return; }
      var minsFrom9=(due.getHours()-db.settings.dayHour)*60+due.getMinutes();
      if(minsFrom9>0) L=L.concat(relAlarm(minsFrom9+gap, it.title+"："+reminderLabel(0,null,hasStart,span), true));
    });
  } else {
    days.forEach(function(n){
      if(n>0){ L=L.concat(alarm(new Date(due.getTime()-n*86400000), it.title+"："+reminderLabel(n,due,hasStart,span))); return; }
      var dayOf=new Date(due.getFullYear(),due.getMonth(),due.getDate(),db.settings.dayHour,0,0);
      if(dayOf<due) L=L.concat(alarm(dayOf, it.title+"："+reminderLabel(0,due,hasStart,span)));
    });
  }
  L.push("END:VEVENT");
  return L;
}
/* ========== カテゴリごとの通知（案F） ==========
   catReminders は { "カテゴリ名": [7,1,0] } の形で「何日前に知らせるか」を持つ（0は当日）。
   categories（文字列の配列）とは別の項目にして、古い版のアプリでも壊れないようにしている */
var REMINDER_DEFAULT=[7,1,0];
var REMINDER_CHOICES=[14,7,3,2,1,0];
function remindersFor(cat){
  var v=db.catReminders[cat||"その他"];
  return Array.isArray(v)?v:REMINDER_DEFAULT;
}
/* 通知の文言。due（締切の Date）を渡すと締切の日付を付ける（Worker の .ics と同じ文面。繰り返しの予定は回ごとに日付が変わるので渡さない）。
   hasStart は開始のある予定（時間帯・期間）のとき true。その場合は「締切」を「予定」と言う。
   span は期間の予定（開始日と締切日が違う日）のとき true。その場合は「まで」の形で言う（「2/3（火）まで・あと1週間」「明日 2/3（火）まで」） */
function reminderLabel(n,due,hasStart,span){
  var rel=n===0?(span?"今日まで":hasStart?"今日の予定":"今日が締切"):n===1?(span?"明日まで":hasStart?"明日の予定":"明日が締切"):n%7===0?"あと"+(n/7)+"週間":"あと"+n+"日";
  if(!due) return rel;
  var date=fmtDay(due);
  if(span){
    if(n===0) return "今日 "+date+"まで";
    if(n===1) return "明日 "+date+"まで";
    return date+"まで・"+rel;
  }
  if(n===0) return hasStart?"今日 "+date+"の予定":"今日 "+date+"が締切";
  if(n===1) return hasStart?"明日 "+date+"の予定":"明日 "+date+"が締切";
  return hasStart?date+"の予定・"+rel:date+"が締切・"+rel;
}
/* 外から来た値（Cloudflare・JSON）を検証する。壊れた値は捨てて既定に戻す */
function cleanCatReminders(v){
  var out={};
  if(!v || typeof v!=="object" || Array.isArray(v)) return out;
  Object.keys(v).forEach(function(k){
    if(!Array.isArray(v[k])) return;
    var arr=v[k].filter(function(n){ return typeof n==="number" && n>=0 && n<=60 && Math.floor(n)===n; });
    arr=arr.filter(function(n,i){ return arr.indexOf(n)===i; }).sort(function(a,b){ return b-a; });
    out[k]=arr;
  });
  return out;
}

function buildICS(items){
  var L=["BEGIN:VCALENDAR","VERSION:2.0","PRODID:-//deadline-tracker//JP","CALSCALE:GREGORIAN","METHOD:PUBLISH"];
  items.forEach(function(it){ L=L.concat(veventOf(it)); });
  L.push("END:VCALENDAR");
  return L.map(fold).join("\r\n")+"\r\n";
}
/* .ics の中身をファイルとして保存する */
function saveIcsFile(text,name){
  var blob=new Blob([text],{type:"text/calendar;charset=utf-8"});
  var url=URL.createObjectURL(blob);
  var a=document.createElement("a");
  a.href=url; a.download=(name||"deadlines").replace(/[\\/:*?"<>|]/g,"_")+".ics";
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(function(){ URL.revokeObjectURL(url); },1500);
  toast("カレンダーファイルを書き出しました");
}
function downloadICS(items,name){
  if(!items.length){ toast("書き出す予定がありません"); return; }
  saveIcsFile(buildICS(items),name);
}
/* Cloudflare から配信しているときは、未完了の全件の .ics を Worker に作らせる（購読用の .ics と同じ規則・同じ文面にするため。
   規則を2か所で直さずに済む）。使うのは次の全部がそろったときだけ:
     - 書き出すのが未完了の全件（list の件数が全件と同じ。絞り込んだ一部は、この端末で作る）
     - この端末に未同期の変更が無い（Worker の内容がこの端末と同じ）
     - アクセスキーがある
   キーが無い・通信できない・失敗したとき、中身が空のときは、この端末で作る（オフラインでも書き出せる） */
function icsViaWorkerOk(list){
  if(CF!==true || !list.length || list.length!==activeItems().length) return false;
  return !hasUnsyncedChanges();
}
function cfFetchIcs(cfg,dayHour){
  // 当日リマインドの時刻は端末ごとの設定で Worker は知らないので、渡す
  return fetch(cfg.api.replace(/\/data$/,"/ics")+"?dayHour="+encodeURIComponent(dayHour),{headers:cfg.headers, cache:"no-store"})
    .then(function(res){
      if(!res.ok) throw new Error("HTTP "+res.status);
      return res.text();
    });
}
function downloadIcsPreferWorker(list,name){
  var local=function(){ downloadICS(list,name); };
  return (CF===null ? cfDetect() : Promise.resolve()) // 起動直後は、配信元の判定が終わるのを待つ
    .then(function(){
      if(!icsViaWorkerOk(list)) return null;
      return getStoredCfConfig().then(function(cfg){ return cfg ? cfFetchIcs(cfg, db.settings.dayHour) : null; });
    })
    .then(function(text){
      if(text && /^BEGIN:VCALENDAR/.test(text) && text.indexOf("BEGIN:VEVENT")>=0) saveIcsFile(text,name);
      else local();
    })
    .catch(local);
}

