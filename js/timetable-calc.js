// 時間割の計算（画面に依存しない）。即時関数で包み、DTTimetable の1つの名前だけを外に出す。db・store・document に触れない。
// データの形（db.timetable。端末間で同期する）：
//   { days: 5|6（月〜金／月〜土）, periods: [{s:"HH:MM", e:"HH:MM"}, …]（1限から順。1〜10コマ）,
//     classes: [{id, title, room?, teacher?, color?, slots:[{d:0〜5（月〜土）, p:0〜（0が1限）}]}],
//     id?, name?（今の学期の id と名前。例「2026年 前期」）,
//     terms?: [{id, name, days, periods, classes}, …]（しまってある、ほかの学期。12まで） }
// 学期は「今の学期」を db.timetable の上の段にそのまま置き、ほかの学期を terms にしまう。切り替えは入れ替えるだけ
// （画面のほかの処理は今までどおり db.timetable.classes などを読めばよい）。授業の id は学期をまたいで重ならない（newId）。
// 締切と授業は、締切の classId（授業の id）でつなぐ。授業を消したら、つないだ締切の classId も外す（画面の側）。
// 形と上限は worker/src/index.js の checkTimetable と同じ。
var DTTimetable=(function(){
  "use strict";
  var DAY_NAMES=["月","火","水","木","金","土"];
  // 既定の時限（90分・休み10分・昼休み50分）。大学ごとに違うので、時間割の設定で変えられる
  var DEFAULT_PERIODS=[
    {s:"09:00",e:"10:30"},{s:"10:40",e:"12:10"},{s:"13:00",e:"14:30"},
    {s:"14:40",e:"16:10"},{s:"16:20",e:"17:50"},{s:"18:00",e:"19:30"}
  ];
  var PERIODS_MAX=10, CLASSES_MAX=80, TEXT_MAX=40, TERMS_MAX=12;
  var TIME_RE=/^([01]\d|2[0-3]):[0-5]\d$/, ID_RE=/^[A-Za-z0-9_-]{1,40}$/, HEX_RE=/^#[0-9A-Fa-f]{6}$/;

  function isTime(s){ return typeof s==="string" && TIME_RE.test(s); }
  function text(v){ return typeof v==="string" ? v.trim().slice(0,TEXT_MAX) : ""; }
  function copyPeriods(list){ return list.map(function(p){ return {s:p.s, e:p.e}; }); }

  /* 空の時間割（既定の時限・月〜金） */
  function empty(){ return {days:5, periods:copyPeriods(DEFAULT_PERIODS), classes:[]}; }

  /* 受け取った値を、保存（Worker）の検査に通る形にそろえた新しい時間割を返す。壊れた値は既定に戻す。
     読み込み（load）・取り込み（adoptIncoming）の両方で使う。しまってある学期（terms）も同じように整える */
  function clean(raw){
    var out=cleanOne(raw);
    if(!raw || typeof raw!=="object" || Array.isArray(raw)) return out;
    if(typeof raw.id==="string" && ID_RE.test(raw.id)) out.id=raw.id;
    var name=text(raw.name); if(name) out.name=name;
    var seen=Object.create(null), terms=[];
    if(out.id) seen[out.id]=1;
    (Array.isArray(raw.terms)?raw.terms:[]).forEach(function(t){
      if(terms.length>=TERMS_MAX || !t || typeof t!=="object" || typeof t.id!=="string" || !ID_RE.test(t.id) || seen[t.id]) return;
      var nm=text(t.name); if(!nm) return;
      var one=cleanOne(t);
      seen[t.id]=1;
      terms.push({id:t.id, name:nm, days:one.days, periods:one.periods, classes:one.classes});
    });
    if(terms.length){
      out.terms=terms;
      if(!out.id){ out.id=newId(); } // ほかの学期があるときは、今の学期にも id を付ける（切り替えでしまうため）
      if(!out.name) out.name=UNNAMED;
    }
    return out;
  }
  /* 学期1つ分（曜日・時限・授業）を整える */
  function cleanOne(raw){
    var out=empty();
    if(!raw || typeof raw!=="object" || Array.isArray(raw)) return out;
    if(raw.days===6) out.days=6;
    if(Array.isArray(raw.periods)){
      // コマは時限を番号（0が1限）で指すので、途中の時限を抜いて番号をずらさない。壊れた時限はその番号の既定に置き換え、既定も無ければそこで切る
      var ps=[];
      for(var k=0;k<raw.periods.length && k<PERIODS_MAX;k++){
        var p=raw.periods[k];
        if(p && isTime(p.s) && isTime(p.e) && p.s<p.e) ps.push({s:p.s, e:p.e});
        else if(DEFAULT_PERIODS[k]) ps.push({s:DEFAULT_PERIODS[k].s, e:DEFAULT_PERIODS[k].e});
        else break;
      }
      if(ps.length) out.periods=ps;
    }
    var ids=Object.create(null), taken=Object.create(null);
    (Array.isArray(raw.classes)?raw.classes:[]).forEach(function(c){
      if(out.classes.length>=CLASSES_MAX) return;
      if(!c || typeof c!=="object" || typeof c.id!=="string" || !ID_RE.test(c.id) || ids[c.id]) return;
      var title=text(c.title); if(!title) return;
      var slots=[];
      (Array.isArray(c.slots)?c.slots:[]).forEach(function(s){
        if(!s || !Number.isInteger(s.d) || !Number.isInteger(s.p) || s.d<0 || s.d>5 || s.p<0 || s.p>=PERIODS_MAX) return;
        var k=s.d+":"+s.p;
        if(taken[k]) return; // 同じコマに2つの授業は置かない（先にあるほうを残す）
        taken[k]=1; slots.push({d:s.d, p:s.p});
      });
      if(!slots.length) return; // コマの無い授業は時間割に出せないので残さない
      var cls={id:c.id, title:title, slots:slots};
      var room=text(c.room), teacher=text(c.teacher);
      if(room) cls.room=room;
      if(teacher) cls.teacher=teacher;
      if(typeof c.color==="string" && HEX_RE.test(c.color)) cls.color=c.color.toUpperCase();
      ids[c.id]=1;
      out.classes.push(cls);
    });
    return out;
  }

  function classById(tt, id){
    if(!tt || typeof id!=="string") return null;
    for(var i=0;i<tt.classes.length;i++) if(tt.classes[i].id===id) return tt.classes[i];
    return null;
  }
  function classAt(tt, d, p){
    for(var i=0;i<tt.classes.length;i++){
      var c=tt.classes[i];
      for(var j=0;j<c.slots.length;j++) if(c.slots[j].d===d && c.slots[j].p===p) return c;
    }
    return null;
  }
  /* 題名が同じ授業（前後の空白は無視）。同じ名前のコマは同じ授業として扱う（月2と木2の英語など） */
  function classByTitle(tt, title, exceptId){
    var t=text(title);
    for(var i=0;i<tt.classes.length;i++){
      var c=tt.classes[i];
      if(c.title===t && c.id!==exceptId) return c;
    }
    return null;
  }
  /* 日付の曜日を、時間割の列の番号にする（月=0〜土=5。日曜は -1） */
  function dayIndex(date){ var w=date.getDay(); return w===0?-1:w-1; }
  /* 「月2・木2」のような、コマの書き方（曜日→時限の順） */
  function slotsLabel(cls){
    return cls.slots.slice().sort(function(a,b){ return a.d-b.d || a.p-b.p; })
      .map(function(s){ return DAY_NAMES[s.d]+(s.p+1); }).join("・");
  }
  /* 授業の、now より後で最初のコマの開始日時（7日以内に必ずある）。時限が設定に無いコマは数えない。無ければ null */
  function nextClassStart(cls, periods, now){
    var best=null;
    cls.slots.forEach(function(s){
      var per=periods[s.p]; if(!per) return;
      var hm=per.s.split(":");
      for(var k=0;k<=7;k++){
        var d=new Date(now.getFullYear(), now.getMonth(), now.getDate()+k, +hm[0], +hm[1]);
        if(dayIndex(d)!==s.d || d<=now) continue;
        if(!best || d<best) best=d;
        break;
      }
    });
    return best;
  }
  /* 「1コマ足す」で足す時限。既定の並びにあって前の時限の終了より後ならそれを、無ければ前の時限の終了の10分後から90分（23:59 まで） */
  function nextPeriod(periods){
    var last=periods[periods.length-1], def=DEFAULT_PERIODS[periods.length];
    if(!last) return {s:DEFAULT_PERIODS[0].s, e:DEFAULT_PERIODS[0].e};
    if(def && def.s>=last.e) return {s:def.s, e:def.e};
    var toMin=function(t){ var a=t.split(":"); return +a[0]*60 + +a[1]; };
    var toHM=function(m){ return String(Math.floor(m/60)).padStart(2,"0")+":"+String(m%60).padStart(2,"0"); };
    var s=Math.min(toMin(last.e)+10, 23*60+58);
    return {s:toHM(s), e:toHM(Math.min(s+90, 23*60+59))};
  }
  /* 題名から決まる色の番号（0〜n-1）。色を選んでいない授業は、この番号でカテゴリの色の並びから選ぶ */
  function colorIndex(title, n){
    var h=0;
    for(var i=0;i<title.length;i++) h=(h*31+title.charCodeAt(i))>>>0;
    return n>0 ? h%n : 0;
  }
  function newId(){ return "c"+Date.now().toString(36)+Math.random().toString(36).slice(2,6); }

  /* ---- 学期（プリセット） ---- */
  var UNNAMED="今の学期";
  function termName(tt){ return (tt && tt.name) || UNNAMED; }
  function termOf(tt){ return {id:tt.id||newId(), name:termName(tt), days:tt.days, periods:copyPeriods(tt.periods), classes:tt.classes.slice()}; }
  /* 今の学期と、しまってある学期の一覧（名前の順）。{id, name, current, count（授業の数）} */
  function termList(tt){
    var list=[{id:tt.id||"", name:termName(tt), current:true, count:tt.classes.length}];
    (tt.terms||[]).forEach(function(t){ list.push({id:t.id, name:t.name, current:false, count:t.classes.length}); });
    return list.sort(function(a,b){ return a.name<b.name?-1:a.name>b.name?1:0; });
  }
  /* どの学期かを問わず、id の授業を探す。{cls, term（今の学期なら null）} か null */
  function classAnyTerm(tt, id){
    var c=classById(tt, id); if(c) return {cls:c, term:null};
    var ts=tt.terms||[];
    for(var i=0;i<ts.length;i++){ var x=classById(ts[i], id); if(x) return {cls:x, term:ts[i]}; }
    return null;
  }
  function withTerms(cur, terms){
    var out={id:cur.id, name:cur.name, days:cur.days, periods:cur.periods, classes:cur.classes};
    if(terms.length) out.terms=terms;
    return out;
  }
  /* しまってある学期 termId に切り替えた、新しい時間割を返す（今の学期はしまう）。見つからなければ null */
  function switchTerm(tt, termId){
    var ts=tt.terms||[], target=null, rest=[];
    ts.forEach(function(t){ if(t.id===termId && !target) target=t; else rest.push(t); });
    if(!target) return null;
    rest.push(termOf(tt));
    return withTerms(target, rest);
  }
  /* 新しい学期を作って切り替えた、新しい時間割を返す。inherit なら曜日と時限を今の学期から引き継ぐ（授業は空）。上限なら null */
  function addTerm(tt, name, inherit){
    var ts=(tt.terms||[]).slice();
    if(ts.length>=TERMS_MAX) return null;
    ts.push(termOf(tt));
    var base=inherit?{days:tt.days, periods:copyPeriods(tt.periods)}:empty();
    return withTerms({id:newId(), name:text(name)||UNNAMED, days:base.days, periods:base.periods, classes:[]}, ts);
  }
  /* しまってある学期 termId を消した、新しい時間割を返す。{tt, classIds（消えた授業の id）}。見つからなければ null */
  function removeTerm(tt, termId){
    var ts=tt.terms||[], gone=null;
    var rest=ts.filter(function(t){ if(t.id===termId && !gone){ gone=t; return false; } return true; });
    if(!gone) return null;
    return {tt:withTerms(tt, rest), classIds:gone.classes.map(function(c){ return c.id; })};
  }

  return {DAY_NAMES:DAY_NAMES, DEFAULT_PERIODS:DEFAULT_PERIODS, PERIODS_MAX:PERIODS_MAX, CLASSES_MAX:CLASSES_MAX, TEXT_MAX:TEXT_MAX,
    TERMS_MAX:TERMS_MAX, UNNAMED:UNNAMED,
    isTime:isTime, empty:empty, clean:clean, termName:termName, termList:termList, classAnyTerm:classAnyTerm, switchTerm:switchTerm, addTerm:addTerm, removeTerm:removeTerm, classById:classById, classAt:classAt, classByTitle:classByTitle,
    dayIndex:dayIndex, slotsLabel:slotsLabel, nextClassStart:nextClassStart, nextPeriod:nextPeriod, colorIndex:colorIndex, newId:newId};
})();
