// 締切トラッカーの画面（app.js から分けたもの）：自作の時刻の選択（ボタンに「09:00」、押すと「時」と「分」の2列）。即時関数で包まず、名前は全ファイルで共有する。
// 元の input type="time" は隠して「値の置き場」として残す。値の読み書き（.value・change・required・disabled）は今までどおり input で行い、
// 隣に作ったボタンとパネルは、その表示を input に合わせるだけ（js/app-select.js の enhanceSelect と同じ考え方）。
// 名前：enhanceTime（画面に付ける）・mtimeHours・mtimeMinutes（純粋な関数。test/unit/timepick.test.js が確かめる）。
// ファイルの先頭では document に触れない（テストが vm に読み込むため）。
// 読み込み順は scripts/build.mjs の APP_SCRIPTS（index.html と同じ）。
"use strict";

/* 時の候補（00〜23） */
function mtimeHours(){
  var a=[];
  for(var i=0;i<24;i++) a.push((i<10?"0":"")+i);
  return a;
}
/* 分の候補：5分おき。今の分が5分おきでなければ、それも足す（10:42・23:59 などを、選び直さずにそのまま残せるように） */
function mtimeMinutes(cur){
  var a=[];
  for(var i=0;i<60;i+=5) a.push((i<10?"0":"")+i);
  if(/^[0-5]\d$/.test(cur||"") && a.indexOf(cur)<0){ a.push(cur); a.sort(); }
  return a;
}

/* 注意：後から値を変えるときは .value を使う（表示が追いつく）。同じ input に2回呼んでも何もしない（data-mtime="1" で見分ける）。
   opts.labelledby は見出しの id（ボタンの名前は「見出し 09:00」になる）。
   ラベル（label 要素）の中には置かない：パネルの項目を押すと、ラベルがボタンを押し直して、パネルが閉じてまた開くため */
function enhanceTime(inp, opts){
  // DOM が無い環境（テストの vm など）では何もしない
  if(typeof HTMLInputElement==="undefined") return;
  if(!inp || inp.getAttribute("data-mtime")==="1") return;
  opts=opts||{};
  inp.setAttribute("data-mtime","1");
  enhanceTime.seq=(enhanceTime.seq||0)+1;
  if(!inp.id) inp.id="mtime-"+enhanceTime.seq;
  var id=inp.id, labelledby=opts.labelledby||"";
  var desc=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value");
  var dlgEl=inp.closest?inp.closest("dialog"):null;

  /* 部品：input の前に「ボタン＋パネル」を作り、input はその中へ移して隠す。見た目は自作のプルダウン（.msel）と同じ */
  var wrap=document.createElement("div");
  wrap.className="msel mtime";
  var btn=document.createElement("button");
  btn.type="button";
  btn.className="msel-btn";
  btn.id=id+"-mtime";
  btn.setAttribute("aria-haspopup","dialog");
  btn.setAttribute("aria-expanded","false");
  btn.setAttribute("aria-controls",id+"-pop");
  if(labelledby) btn.setAttribute("aria-labelledby",labelledby+" "+btn.id);
  var val=document.createElement("span");
  val.className="msel-val";
  var caret=document.createElement("span");
  caret.className="msel-caret";
  caret.setAttribute("aria-hidden","true");
  btn.appendChild(val);
  btn.appendChild(caret);
  var pop=document.createElement("div");
  pop.className="msel-list mtime-pop";
  pop.id=id+"-pop";
  pop.setAttribute("role","dialog");
  if(labelledby) pop.setAttribute("aria-labelledby",labelledby);
  pop.hidden=true;
  var cols=document.createElement("div");
  cols.className="mtime-cols";
  var colH=document.createElement("div"), colM=document.createElement("div");
  colH.className=colM.className="mtime-col";
  colH.setAttribute("role","group"); colH.setAttribute("aria-label","時");
  colM.setAttribute("role","group"); colM.setAttribute("aria-label","分");
  cols.appendChild(colH);
  cols.appendChild(colM);
  var foot=document.createElement("div");
  foot.className="mtime-foot";
  var clr=document.createElement("button");
  clr.type="button";
  clr.className="btn mtime-clear";
  clr.textContent="時刻を消す";
  foot.appendChild(clr);
  pop.appendChild(cols);
  pop.appendChild(foot);
  inp.parentNode.insertBefore(wrap,inp);
  wrap.appendChild(btn);
  wrap.appendChild(pop);
  wrap.appendChild(inp);
  inp.hidden=true;

  var open=false;

  /* 表示を input に追いつかせる */
  function parts(){
    var m=/^(\d{2}):(\d{2})/.exec(desc.get.call(inp)||"");
    return m?[m[1],m[2]]:null;
  }
  function sync(){
    var p=parts();
    val.textContent=p?p[0]+":"+p[1]:"--:--";
    if(p) btn.classList.remove("is-empty"); else btn.classList.add("is-empty");
    btn.disabled=!!inp.disabled;
    if(inp.disabled && open){ closePop(false); return; }
    if(open) render();
  }
  function opt(text, kind, on){
    var b=document.createElement("button");
    b.type="button";
    b.className="msel-opt mtime-opt";
    b.setAttribute("data-k",kind);
    b.setAttribute("data-v",text);
    b.setAttribute("aria-pressed",on?"true":"false");
    var star=document.createElement("span");
    star.className="star";
    star.setAttribute("aria-hidden","true");
    star.textContent="✦";
    b.appendChild(star);
    b.appendChild(document.createTextNode(text));
    return b;
  }
  function render(){
    var p=parts(), sh=colH.scrollTop, sm=colM.scrollTop; // 選び直しても、列のスクロールの位置はそのまま
    colH.textContent="";
    colM.textContent="";
    mtimeHours().forEach(function(x){ colH.appendChild(opt(x,"h",!!p && p[0]===x)); });
    mtimeMinutes(p?p[1]:"").forEach(function(x){ colM.appendChild(opt(x,"m",!!p && p[1]===x)); });
    // 必須の欄（締切の時刻・時限）は消せない。任意の欄（終了）だけ「時刻を消す」を出す
    foot.hidden=!!inp.required || !p;
    colH.scrollTop=sh; colM.scrollTop=sm;
  }
  function pressed(col){ return col.querySelector('[aria-pressed="true"]'); }
  /* 選んでいる項目を列の真ん中に。空の欄は、時は 09 のあたりを見せる（真夜中から探させない） */
  function reveal(col){
    var b=pressed(col)||(col===colH?col.querySelector('[data-v="09"]'):null);
    if(b) col.scrollTop=b.offsetTop-col.clientHeight/2+b.offsetHeight/2;
  }

  /* パネル：開く・閉じる */
  function place(){
    wrap.classList.remove("is-up");
    var r=btn.getBoundingClientRect();
    var bottom=window.innerHeight, top=0;
    if(dlgEl){
      var d=dlgEl.getBoundingClientRect();
      bottom=Math.min(bottom,d.bottom);
      top=Math.max(top,d.top);
    }
    if(bottom-r.bottom<300 && r.top-top>bottom-r.bottom) wrap.classList.add("is-up");
  }
  function openPop(){
    if(open || inp.disabled) return;
    open=true;
    render();
    pop.hidden=false;
    btn.setAttribute("aria-expanded","true");
    place();
    reveal(colH); reveal(colM);
    var f=pressed(colH)||colH.querySelector('[data-v="09"]');
    if(f) f.focus({preventScroll:true});
    document.addEventListener("pointerdown",outside,true);
  }
  function closePop(back){
    if(!open) return;
    open=false;
    pop.hidden=true;
    btn.setAttribute("aria-expanded","false");
    wrap.classList.remove("is-up");
    document.removeEventListener("pointerdown",outside,true);
    if(back) btn.focus();
  }
  function outside(e){
    if(!wrap.contains(e.target)) closePop(false);
  }

  /* 値を入れる：変わったときだけ input と change を送る（プログラムからの代入では送らない） */
  function put(v){
    var before=desc.get.call(inp);
    desc.set.call(inp,v);
    sync();
    if(before!==desc.get.call(inp)){
      inp.dispatchEvent(new Event("input",{bubbles:true}));
      inp.dispatchEvent(new Event("change",{bubbles:true}));
    }
  }
  /* 時を選ぶと、分はそのまま（空なら 00）でパネルは開いたまま。分を選ぶと閉じる */
  function choose(kind, v){
    var p=parts();
    if(kind==="h"){
      put(v+":"+(p?p[1]:"00"));
      var b=colH.querySelector('[data-v="'+v+'"]');
      if(b) b.focus({preventScroll:true});
    }else{
      put((p?p[0]:"09")+":"+v);
      closePop(true);
    }
  }

  Object.defineProperty(inp,"value",{configurable:true,enumerable:true,
    get:desc.get,
    set:function(v){ desc.set.call(this,v); sync(); }});
  if(window.MutationObserver){
    new MutationObserver(function(){ sync(); }).observe(inp,{attributes:true,attributeFilter:["disabled","required"]});
  }
  if(inp.form) inp.form.addEventListener("reset",function(){ setTimeout(sync,0); });
  // ダイアログが閉じたらパネルも閉じる。Esc はパネルを閉じるだけ（ダイアログは閉じない）
  if(dlgEl){
    dlgEl.addEventListener("close",function(){ closePop(false); });
    dlgEl.addEventListener("cancel",function(e){ if(open){ e.preventDefault(); closePop(true); } });
  }

  /* 押す */
  btn.addEventListener("click",function(){ if(open) closePop(false); else openPop(); });
  btn.addEventListener("keydown",function(e){
    if(!open && (e.key==="ArrowDown" || e.key==="ArrowUp")){ e.preventDefault(); openPop(); }
  });
  // パネルの中を押しても、ボタンや項目からフォーカスを動かさない（押した項目は choose で選ぶ）
  pop.addEventListener("mousedown",function(e){ e.preventDefault(); });
  pop.addEventListener("click",function(e){
    var b=e.target.closest?e.target.closest(".mtime-opt"):null;
    if(b){ choose(b.getAttribute("data-k"), b.getAttribute("data-v")); return; }
    if(e.target.closest && e.target.closest(".mtime-clear")){ put(""); closePop(true); }
  });
  /* キーボード：↑↓ で同じ列の前後、←→ で時と分の列を行き来、Esc で閉じる。Enter・Space は項目のボタンを押す */
  pop.addEventListener("keydown",function(e){
    var k=e.key, cur=document.activeElement;
    if(k==="Escape"){ e.preventDefault(); e.stopPropagation(); closePop(true); return; }
    if(!cur || !cur.classList || !cur.classList.contains("mtime-opt")) return;
    var col=cur.parentNode, items=Array.prototype.slice.call(col.children), i=items.indexOf(cur), to=null;
    if(k==="ArrowDown") to=items[Math.min(i+1,items.length-1)];
    else if(k==="ArrowUp") to=items[Math.max(i-1,0)];
    else if(k==="Home") to=items[0];
    else if(k==="End") to=items[items.length-1];
    else if(k==="ArrowRight" || k==="ArrowLeft"){
      var other=col===colH?colM:colH;
      to=pressed(other)||other.querySelector(".mtime-opt");
    }
    if(to){ e.preventDefault(); to.focus(); if(to.scrollIntoView) to.scrollIntoView({block:"nearest"}); }
  });
  // フォーカスが部品の外へ出たら（Tab など）閉じる
  wrap.addEventListener("focusout",function(){
    setTimeout(function(){ if(open && !wrap.contains(document.activeElement)) closePop(false); },0);
  });

  sync();
}
