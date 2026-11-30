// 締切トラッカーの画面（app.js から分けたもの）：自作のプルダウン（選ぶだけのコンボボックス）。即時関数で包まず、名前は全ファイルで共有する。
// 元の select は隠して「値の置き場」として残す。値の読み書き（.value・onchange・disabled・選択肢の作り直し）は今までどおり select で行い、
// 隣に作ったボタンと一覧は、その表示を select に合わせるだけ。
// 名前：enhanceSelect（画面に付ける）・mselMove・mselTypeahead（純粋な関数。test/unit/select.test.js が確かめる）。
// ファイルの先頭では document に触れない（テストが vm に読み込むため）。
// 読み込み順は scripts/build.mjs の APP_SCRIPTS（index.html と同じ）。
"use strict";

/* 矢印・Home・End・PageUp・PageDown で動かしたあとの番号（0〜count-1。端で止まる）。関係ないキーと項目が無いときは -1 */
function mselMove(key, cur, count){
  if(!count) return -1;
  var last=count-1;
  switch(key){
    case "ArrowDown": return cur<0?0:Math.min(cur+1,last);
    case "ArrowUp": return cur<0?0:Math.max(cur-1,0);
    case "Home": return 0;
    case "End": return last;
    case "PageDown": return cur<0?0:Math.min(cur+10,last);
    case "PageUp": return cur<0?0:Math.max(cur-10,0);
  }
  return -1;
}

/* 打った文字で項目を探す（先頭一致・大文字小文字を区別しない）。一致した番号、無ければ -1。
   同じ1文字の連打は、今の項目の次から探す（次の一致へ回る）。それ以外は今の項目を含めて、打った文字列で探す */
function mselTypeahead(labels, text, from){
  var n=labels.length;
  if(!n || !text) return -1;
  var t=String(text).toLowerCase();
  var repeat=t.split("").every(function(ch){ return ch===t.charAt(0); });
  var prefix=repeat?t.charAt(0):t;
  // 今の項目が無い（from が -1）ときは先頭から。負の数から数えると、末尾の項目から探してしまう
  var start=repeat?from+1:Math.max(from,0);
  for(var k=0;k<n;k++){
    var i=((start+k)%n+n)%n;
    if(String(labels[i]).toLowerCase().indexOf(prefix)===0) return i;
  }
  return -1;
}

/* 注意：後から選択を変えるときは、必ず .value（または .selectedIndex）を使う。option.selected を直接変えると、表示に追いつかない。
   同じ select に2回呼んでも何もしない（data-msel="1" で見分ける）。opts.labelledby は見出しの id（無ければボタンの名前だけ） */
function enhanceSelect(sel, opts){
  // DOM が無い環境（テストの vm など）では何もしない。HTMLSelectElement は、ここで初めて参照する（読み込み時には触れない）
  if(typeof HTMLSelectElement==="undefined") return;
  if(!sel || sel.getAttribute("data-msel")==="1") return;
  opts=opts||{};
  sel.setAttribute("data-msel","1");
  enhanceSelect.seq=(enhanceSelect.seq||0)+1;
  if(!sel.id) sel.id="msel-"+enhanceSelect.seq;
  var id=sel.id, labelledby=opts.labelledby||"";
  var descValue=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,"value");
  var descIndex=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,"selectedIndex");
  var dlgEl=sel.closest?sel.closest("dialog"):null;

  /* 部品：select の前に「ボタン＋一覧」を作り、select はその中へ移して隠す */
  var wrap=document.createElement("div");
  wrap.className="msel";
  var btn=document.createElement("button");
  btn.type="button";
  btn.className="msel-btn";
  btn.id=id+"-msel";
  btn.setAttribute("role","combobox");
  btn.setAttribute("aria-haspopup","listbox");
  btn.setAttribute("aria-expanded","false");
  btn.setAttribute("aria-controls",id+"-list");
  btn.setAttribute("aria-labelledby",(labelledby?labelledby+" ":"")+btn.id);
  var val=document.createElement("span");
  val.className="msel-val";
  var caret=document.createElement("span");
  caret.className="msel-caret";
  caret.setAttribute("aria-hidden","true");
  btn.appendChild(val);
  btn.appendChild(caret);
  var list=document.createElement("ul");
  list.className="msel-list";
  list.id=id+"-list";
  list.setAttribute("role","listbox");
  if(labelledby) list.setAttribute("aria-labelledby",labelledby);
  list.hidden=true;
  var parent=sel.parentNode;
  parent.insertBefore(wrap,sel);
  wrap.appendChild(btn);
  wrap.appendChild(list);
  wrap.appendChild(sel);
  sel.hidden=true;

  var open=false, active=-1, tbuf="", tTime=0;

  /* 表示を select に追いつかせる */
  function labels(){
    return Array.prototype.map.call(sel.options,function(o){ return o.textContent; });
  }
  function renderList(){
    list.textContent="";
    for(var i=0;i<sel.options.length;i++){
      var o=sel.options[i];
      var li=document.createElement("li");
      li.className="msel-opt";
      li.id=id+"-opt-"+i;
      li.setAttribute("data-i",String(i));
      li.setAttribute("role","option");
      li.setAttribute("aria-selected",i===sel.selectedIndex?"true":"false");
      if(o.disabled) li.setAttribute("aria-disabled","true");
      var star=document.createElement("span");
      star.className="star";
      star.setAttribute("aria-hidden","true");
      li.appendChild(star);
      li.appendChild(document.createTextNode(o.textContent));
      list.appendChild(li);
    }
    if(active>=sel.options.length) active=sel.options.length-1;
    setActive(active,false);
  }
  function sync(){
    var idx=sel.selectedIndex;
    val.textContent=idx>=0?sel.options[idx].textContent:"";
    btn.disabled=!!sel.disabled;
    if(sel.disabled && open){ closeList(); return; }
    if(open) renderList();
  }

  /* 一覧：開く・閉じる・指す・選ぶ */
  function placeList(){
    wrap.classList.remove("is-up");
    var r=btn.getBoundingClientRect();
    var bottom=window.innerHeight, top=0;
    if(dlgEl){
      var d=dlgEl.getBoundingClientRect();
      bottom=Math.min(bottom,d.bottom);
      top=Math.max(top,d.top);
    }
    if(bottom-r.bottom<280 && r.top-top>bottom-r.bottom) wrap.classList.add("is-up");
  }
  function setActive(i,scroll){
    var items=list.children;
    if(i<0 || i>=items.length){ btn.removeAttribute("aria-activedescendant"); active=-1; return; }
    for(var k=0;k<items.length;k++){
      if(k===i) items[k].classList.add("is-active"); else items[k].classList.remove("is-active");
    }
    active=i;
    btn.setAttribute("aria-activedescendant",items[i].id);
    if(scroll && items[i].scrollIntoView) items[i].scrollIntoView({block:"nearest"});
  }
  function openList(at){
    if(open || sel.disabled) return;
    open=true;
    renderList();
    list.hidden=false;
    btn.setAttribute("aria-expanded","true");
    placeList();
    setActive(at!=null?at:(sel.selectedIndex>=0?sel.selectedIndex:0),true);
    document.addEventListener("pointerdown",outside,true);
  }
  function closeList(){
    if(!open) return;
    open=false;
    list.hidden=true;
    btn.setAttribute("aria-expanded","false");
    btn.removeAttribute("aria-activedescendant");
    wrap.classList.remove("is-up");
    document.removeEventListener("pointerdown",outside,true);
  }
  function outside(e){
    if(!wrap.contains(e.target)) closeList();
  }
  /* 選ぶ：値が変わったときだけ input と change を送る（プログラムからの代入では送らない） */
  function choose(i){
    if(i<0 || i>=sel.options.length || sel.options[i].disabled){ closeList(); return; }
    var before=sel.selectedIndex;
    sel.selectedIndex=i;
    closeList();
    btn.focus();
    if(before!==sel.selectedIndex){
      sel.dispatchEvent(new Event("input",{bubbles:true}));
      sel.dispatchEvent(new Event("change",{bubbles:true}));
    }
  }
  function typeahead(ch){
    var now=Date.now();
    if(now-tTime>500) tbuf="";
    tTime=now;
    tbuf+=ch;
    var i=mselTypeahead(labels(),tbuf,active);
    if(i>=0) setActive(i,true);
  }
  function isChar(e){
    return typeof e.key==="string" && e.key.length===1 && !e.ctrlKey && !e.metaKey && !e.altKey;
  }

  Object.defineProperty(sel,"value",{configurable:true,enumerable:true,
    get:descValue.get,
    set:function(v){ descValue.set.call(this,v); sync(); }});
  Object.defineProperty(sel,"selectedIndex",{configurable:true,enumerable:true,
    get:descIndex.get,
    set:function(v){ descIndex.set.call(this,v); sync(); }});
  if(window.MutationObserver){
    new MutationObserver(function(){ sync(); }).observe(sel,{childList:true,subtree:true,attributes:true,attributeFilter:["disabled","label"]});
  }
  // 「元に戻す」（reset）は値を直接変えるので、終わったあとに表示を合わせる
  if(sel.form) sel.form.addEventListener("reset",function(){ setTimeout(sync,0); });
  // ダイアログが閉じたら一覧も閉じる。Esc は一覧を閉じるだけ（ダイアログは閉じない）
  if(dlgEl){
    dlgEl.addEventListener("close",closeList);
    dlgEl.addEventListener("cancel",function(e){ if(open){ e.preventDefault(); closeList(); } });
  }

  /* 押す */
  btn.addEventListener("click",function(e){
    if(e.detail===0) return; // キーボードで押した分の click は、下の keydown で処理済み
    if(open) closeList(); else openList();
  });

  /* キーボード（フォーカスはボタンに置いたまま。指している項目は aria-activedescendant で示す） */
  btn.addEventListener("keydown",function(e){
    if(e.isComposing) return;
    var k=e.key;
    if(!open){
      if(k==="Enter" || k===" " || k==="ArrowDown" || k==="ArrowUp"){ e.preventDefault(); openList(); return; }
      if(k==="Home" || k==="End"){ e.preventDefault(); openList(k==="Home"?0:sel.options.length-1); return; }
      if(isChar(e)){ e.preventDefault(); openList(); typeahead(k); }
      return;
    }
    var freshBuf=tbuf && (Date.now()-tTime<=500);
    if(e.altKey && k==="ArrowUp"){ e.preventDefault(); choose(active); return; }
    var mv=mselMove(k,active,sel.options.length);
    if(mv>=0){ e.preventDefault(); setActive(mv,true); return; }
    if(k==="Enter" || (k===" " && !freshBuf)){ e.preventDefault(); choose(active); return; }
    if(k==="Escape"){ e.preventDefault(); e.stopPropagation(); closeList(); return; }
    if(k==="Tab"){ choose(active); return; } // 選んで閉じる。フォーカスはふつうに次へ（preventDefault しない）
    if(isChar(e)){ e.preventDefault(); typeahead(k); }
  });

  /* 一覧の項目：押すと選ぶ。乗ったら指す（押したときにフォーカスをボタンに残す） */
  list.addEventListener("mousedown",function(e){ e.preventDefault(); });
  list.addEventListener("click",function(e){
    var li=e.target.closest?e.target.closest(".msel-opt"):null;
    if(li) choose(Number(li.getAttribute("data-i")));
  });
  list.addEventListener("pointermove",function(e){
    var li=e.target.closest?e.target.closest(".msel-opt"):null;
    if(li){ var i=Number(li.getAttribute("data-i")); if(i!==active) setActive(i,false); }
  });

  sync();
}
