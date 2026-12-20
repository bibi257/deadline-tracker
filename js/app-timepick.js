// 締切トラッカーの画面（app.js から分けたもの）：自作の時刻の選択（ボタンに「09:00」、押すと「時」と「分」の2列）。即時関数で包まず、名前は全ファイルで共有する。
// 元の input type="time" は隠して「値の置き場」として残す。値の読み書き（.value・change・required・disabled）は今までどおり input で行い、
// 隣に作ったボタンとパネルは、その表示を input に合わせるだけ（js/app-select.js の enhanceSelect と同じ考え方）。
// 名前：enhanceTime（画面に付ける）・mtimeHours・mtimeMinutes（純粋な関数。test/unit/timepick.test.js が確かめる）。
// 操作の決まり：タッチ／マウスのスクロールは、値が入っている欄だけ停止後（80ms）に帯の値へ追従する（空の欄には入れない）。
// キーボードの ↑↓・Home・End はフォーカスと帯の表示位置だけを動かし、Enter／Space で確定する。Esc（またはダイアログの cancel）は開いたときの値に戻して閉じる。「完了」とパネル外の操作は今の値を保つ。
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
  var ITEM_H=44, PRESETS=["09:00","12:00","17:00","23:59"];
  function reducedMotion(){
    return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }
  var pop=document.createElement("div");
  pop.className="msel-list mtime-pop";
  pop.id=id+"-pop";
  pop.setAttribute("role","dialog");
  if(labelledby) pop.setAttribute("aria-labelledby",labelledby);
  pop.hidden=true;
  var presetsRow=document.createElement("div");
  presetsRow.className="mtime-presets";
  presetsRow.setAttribute("role","group");
  presetsRow.setAttribute("aria-label","よく使う時刻");
  var presetBtns=PRESETS.map(function(t){
    var b=document.createElement("button");
    b.type="button";
    b.className="mtime-preset";
    b.setAttribute("data-preset",t);
    b.setAttribute("aria-pressed","false");
    b.textContent=t;
    presetsRow.appendChild(b);
    return b;
  });
  var wheel=document.createElement("div");
  wheel.className="mtime-wheel";
  var band=document.createElement("div");
  band.className="mtime-band";
  band.setAttribute("aria-hidden","true");
  var colH=document.createElement("div"), colM=document.createElement("div");
  colH.className=colM.className="mtime-col";
  colH.setAttribute("role","group"); colH.setAttribute("aria-label","時");
  colM.setAttribute("role","group"); colM.setAttribute("aria-label","分");
  var colon=document.createElement("span");
  colon.className="mtime-colon";
  colon.setAttribute("aria-hidden","true");
  colon.textContent=":";
  wheel.appendChild(band);
  wheel.appendChild(colH);
  wheel.appendChild(colon);
  wheel.appendChild(colM);
  var foot=document.createElement("div");
  foot.className="mtime-foot";
  var clr=document.createElement("button");
  clr.type="button";
  clr.className="btn mtime-clear";
  clr.textContent="時刻を消す";
  var doneBtn=document.createElement("button");
  doneBtn.type="button";
  doneBtn.className="btn fill mtime-done";
  doneBtn.textContent="完了";
  foot.appendChild(clr);
  foot.appendChild(doneBtn);
  pop.appendChild(presetsRow);
  pop.appendChild(wheel);
  pop.appendChild(foot);
  inp.parentNode.insertBefore(wrap,inp);
  wrap.appendChild(btn);
  wrap.appendChild(pop);
  wrap.appendChild(inp);
  inp.hidden=true;

  var open=false, lastMinsKey="", openValue="";
  var progH=false, progM=false, progTimerH=0, progTimerM=0, snapTimerH=0, snapTimerM=0;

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
    b.className="mtime-opt";
    b.setAttribute("data-k",kind);
    b.setAttribute("data-v",text);
    b.setAttribute("aria-pressed",on?"true":"false");
    b.textContent=text;
    return b;
  }
  function markCol(col, targetVal){
    Array.prototype.forEach.call(col.children,function(b){
      b.setAttribute("aria-pressed",(targetVal!==null && b.getAttribute("data-v")===targetVal)?"true":"false");
    });
  }
  function render(){
    var p=parts();
    if(!colH.children.length){
      mtimeHours().forEach(function(x){ colH.appendChild(opt(x,"h",false)); });
    }
    var mins=mtimeMinutes(p?p[1]:"");
    var minsKey=mins.join(",");
    if(minsKey!==lastMinsKey){
      var sm=colM.scrollTop;
      colM.textContent="";
      mins.forEach(function(x){ colM.appendChild(opt(x,"m",false)); });
      lastMinsKey=minsKey;
      // 分の一覧が変わると項目の位置がずれる（5分おきでない値が消える・増える）。前のスクロール位置を戻すと、
      // 帯の数字と選んだ値が食い違うので、選んでいる分を帯に合わせる
      if(p) scrollToVal(colM,p[1],false); else colM.scrollTop=sm;
    }
    markCol(colH,p?p[0]:null);
    markCol(colM,p?p[1]:null);
    var cur=p?p[0]+":"+p[1]:"";
    presetBtns.forEach(function(b){
      b.setAttribute("aria-pressed",b.getAttribute("data-preset")===cur?"true":"false");
    });
    // 必須の欄（締切の時刻・時限）は消せない。任意の欄（終了）だけ「時刻を消す」を出す
    clr.hidden=!!inp.required || !p;
  }
  function pressed(col){ return col.querySelector('[aria-pressed="true"]'); }
  function scrollToVal(col, targetVal, smooth){
    var b=col.querySelector('[data-v="'+targetVal+'"]');
    if(!b) return;
    var items=Array.prototype.slice.call(col.children), idx=items.indexOf(b);
    if(idx<0) return;
    var top=idx*ITEM_H;
    var isH=(col===colH);
    var useSmooth=!!smooth && !reducedMotion();
    if(isH){
      clearTimeout(snapTimerH); clearTimeout(progTimerH); progH=true;
      progTimerH=setTimeout(function(){ progH=false; },useSmooth?320:160);
    }else{
      clearTimeout(snapTimerM); clearTimeout(progTimerM); progM=true;
      progTimerM=setTimeout(function(){ progM=false; },useSmooth?320:160);
    }
    if(useSmooth && col.scrollTo) col.scrollTo({top:top,behavior:"smooth"});
    else col.scrollTop=top;
  }
  /* 選んでいる項目を中央のバンドに合わせる。空の欄は 09:00 を中央に見せる（値はまだ入れない） */
  function reveal(col){
    var p=parts();
    var targetVal=p?(col===colH?p[0]:p[1]):(col===colH?"09":"00");
    scrollToVal(col,targetVal,false);
  }
  function centeredVal(col, fallback){
    var items=col.children;
    if(!items.length) return fallback;
    var idx=Math.round(col.scrollTop/ITEM_H);
    if(idx<0) idx=0;
    if(idx>=items.length) idx=items.length-1;
    return items[idx].getAttribute("data-v")||fallback;
  }
  /* スクロールが止まったら、帯の値に合わせる。ただし空の欄（任意の「終了」など）は、眺めているだけかもしれないので
     値を入れない（入れると締切の意味や自動完了が変わる）。空の欄に入れるのは、項目かプリセットを押したときだけ */
  function wireSnap(col, kind){
    col.addEventListener("scroll",function(){
      if(!open) return;
      if(kind==="h" && progH) return;
      if(kind==="m" && progM) return;
      if(kind==="h"){
        clearTimeout(snapTimerH);
        snapTimerH=setTimeout(function(){
          if(!open || progH) return;
          var v=centeredVal(col,"09"), p=parts();
          if(p && p[0]!==v) put(v+":"+p[1]);
        },80);
      }else{
        clearTimeout(snapTimerM);
        snapTimerM=setTimeout(function(){
          if(!open || progM) return;
          var v=centeredVal(col,"00"), p=parts();
          if(p && p[1]!==v) put(p[0]+":"+v);
        },80);
      }
    },{passive:true});
  }

  /* パネル：開く・閉じる（上下と右端のはみ出しを避ける） */
  function place(){
    wrap.classList.remove("is-up");
    wrap.classList.remove("is-right");
    var r=btn.getBoundingClientRect();
    var bottom=window.innerHeight, top=0, right=window.innerWidth;
    if(dlgEl){
      var d=dlgEl.getBoundingClientRect();
      bottom=Math.min(bottom,d.bottom);
      top=Math.max(top,d.top);
      right=Math.min(right,d.right);
    }
    if(bottom-r.bottom<360 && r.top-top>bottom-r.bottom) wrap.classList.add("is-up");
    var popW=pop.offsetWidth||268;
    if(r.left+popW>right-8) wrap.classList.add("is-right");
  }
  function openPop(){
    if(open || inp.disabled) return;
    open=true;
    openValue=desc.get.call(inp)||"";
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
    clearTimeout(snapTimerH); clearTimeout(snapTimerM);
    clearTimeout(progTimerH); clearTimeout(progTimerM);
    progH=progM=false;
    pop.hidden=true;
    btn.setAttribute("aria-expanded","false");
    wrap.classList.remove("is-up");
    wrap.classList.remove("is-right");
    document.removeEventListener("pointerdown",outside,true);
    if(back) btn.focus();
  }
  /* Esc（またはダイアログの cancel）は、開いたときの値に戻して閉じる */
  function cancelPop(){
    if(!open) return;
    if((desc.get.call(inp)||"")!==openValue) put(openValue);
    closePop(true);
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
  /* 項目クリック時は中央へ滑らかに吸着して値を反映。パネルは「完了」で閉じる */
  function choose(kind, v){
    var p=parts();
    if(kind==="h"){
      put(v+":"+(p?p[1]:"00"));
      scrollToVal(colH,v,true);
      var bh=colH.querySelector('[data-v="'+v+'"]');
      if(bh) bh.focus({preventScroll:true});
    }else{
      put((p?p[0]:"09")+":"+v);
      scrollToVal(colM,v,true);
      var bm=colM.querySelector('[data-v="'+v+'"]');
      if(bm) bm.focus({preventScroll:true});
    }
  }

  Object.defineProperty(inp,"value",{configurable:true,enumerable:true,
    get:desc.get,
    set:function(v){ desc.set.call(this,v); sync(); }});
  if(window.MutationObserver){
    new MutationObserver(function(){ sync(); }).observe(inp,{attributes:true,attributeFilter:["disabled","required"]});
  }
  if(inp.form) inp.form.addEventListener("reset",function(){ setTimeout(sync,0); });
  // ダイアログが閉じたらパネルも閉じる。Esc は開いたときの値に戻してパネルを閉じるだけ（ダイアログは閉じない）
  if(dlgEl){
    dlgEl.addEventListener("close",function(){ closePop(false); });
    dlgEl.addEventListener("cancel",function(e){ if(open){ e.preventDefault(); cancelPop(); } });
  }

  wireSnap(colH,"h");
  wireSnap(colM,"m");

  /* 押す */
  btn.addEventListener("click",function(){ if(open) closePop(false); else openPop(); });
  btn.addEventListener("keydown",function(e){
    if(!open && (e.key==="ArrowDown" || e.key==="ArrowUp")){ e.preventDefault(); openPop(); }
  });
  // パネルの中を押しても、ボタンや項目からフォーカスを動かさない
  pop.addEventListener("mousedown",function(e){ e.preventDefault(); });
  pop.addEventListener("click",function(e){
    var pr=e.target.closest?e.target.closest(".mtime-preset"):null;
    if(pr){
      var pv=pr.getAttribute("data-preset"), pp=pv.split(":");
      put(pv);
      scrollToVal(colH,pp[0],true);
      scrollToVal(colM,pp[1],true);
      return;
    }
    var b=e.target.closest?e.target.closest(".mtime-opt"):null;
    if(b){ choose(b.getAttribute("data-k"), b.getAttribute("data-v")); return; }
    if(e.target.closest && e.target.closest(".mtime-done")){
      closePop(true); // 空のままなら空のまま閉じる（パネルの外を押したときと同じ）
      return;
    }
    if(e.target.closest && e.target.closest(".mtime-clear")){ put(""); closePop(true); }
  });
  /* キーボード：↑↓ で同じ列の前後、←→ で時と分の列を行き来、Esc で開いたときの値に戻して閉じる。Enter・Space は項目のボタンを押す */
  pop.addEventListener("keydown",function(e){
    var k=e.key, cur=document.activeElement;
    if(k==="Escape"){ e.preventDefault(); e.stopPropagation(); cancelPop(); return; }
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
    if(to){
      e.preventDefault();
      scrollToVal(to.parentNode,to.getAttribute("data-v"),false);
      to.focus({preventScroll:true});
    }
  });
  // フォーカスが部品の外へ出たら（Tab など）閉じる
  wrap.addEventListener("focusout",function(){
    setTimeout(function(){ if(open && !wrap.contains(document.activeElement)) closePop(false); },0);
  });

  sync();
}
