// 自作の日付ピッカー。input type="date" は値の置き場として残す。
// 読み込み時に document に触れない。純粋な関数 ddateCells はテスト対象。
"use strict";

function ddateKey(y,m,d){ return String(y).padStart(4,"0")+"-"+String(m+1).padStart(2,"0")+"-"+String(d).padStart(2,"0"); }
function ddateOffsetKey(base,days){ var d=new Date(base.getFullYear(),base.getMonth(),base.getDate()); d.setDate(d.getDate()+days); return ddateKey(d.getFullYear(),d.getMonth(),d.getDate()); }
function ddateAddMonths(y,m,d,delta){ var t=new Date(y,m+delta,1), last=new Date(t.getFullYear(),t.getMonth()+1,0).getDate(); return ddateKey(t.getFullYear(),t.getMonth(),Math.min(d,last)); }
function ddateCells(year,month){
  var first=new Date(year,month,1), start=new Date(year,month,1-first.getDay()), out=[];
  for(var i=0;i<42;i++){ var d=new Date(start); d.setDate(start.getDate()+i); out.push({key:ddateKey(d.getFullYear(),d.getMonth(),d.getDate()),day:d.getDate(),month:d.getMonth(),year:d.getFullYear(),current:d.getMonth()===month}); }
  return out;
}
function enhanceDate(inp,opts){
  if(typeof HTMLInputElement==="undefined" || !inp || inp.getAttribute("data-mdate")==="1") return;
  opts=opts||{}; inp.setAttribute("data-mdate","1"); enhanceDate.seq=(enhanceDate.seq||0)+1;
  if(!inp.id) inp.id="mdate-"+enhanceDate.seq;
  var id=inp.id, label=opts.labelledby||"", desc=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value"), dlg=inp.closest?inp.closest("dialog"):null;
  var wrap=document.createElement("div"); wrap.className="mdate";
  var btn=document.createElement("button"); btn.type="button"; btn.className="mdate-btn"; btn.id=id+"-mdate"; btn.setAttribute("aria-haspopup","dialog"); btn.setAttribute("aria-expanded","false"); btn.setAttribute("aria-controls",id+"-calendar");
  if(label) btn.setAttribute("aria-labelledby",label+" "+btn.id);
  var txt=document.createElement("span"); btn.appendChild(txt); var caret=document.createElement("span"); caret.className="msel-caret"; caret.setAttribute("aria-hidden","true"); btn.appendChild(caret);
  var pop=document.createElement("div"); pop.className="mdate-pop"; pop.id=id+"-calendar"; pop.setAttribute("role","dialog"); if(label) pop.setAttribute("aria-label", "日付を選択"); pop.hidden=true;
  var shortcuts=document.createElement("div"); shortcuts.className="mdate-shortcuts"; shortcuts.setAttribute("role","group"); shortcuts.setAttribute("aria-label","よく使う日付");
  var scItems=[["今日",0],["明日",1],["1週間後",7]].map(function(p){
    var b=document.createElement("button"); b.type="button"; b.className="mdate-sc"; b.textContent=p[0]; b.setAttribute("data-offset",String(p[1])); b.setAttribute("aria-pressed","false");
    b.addEventListener("click",function(){ put(ddateOffsetKey(new Date(),p[1])); close(true); });
    shortcuts.appendChild(b);
    return {btn:b,offset:p[1]};
  });
  var head=document.createElement("div"); head.className="mdate-head";
  function headBtn(c,aria,cls){var b=document.createElement("button");b.type="button";b.className=cls||"mdate-nav";b.textContent=c;b.setAttribute("aria-label",aria);return b;}
  var prev=headBtn("‹","前の月"), title=document.createElement("strong"), next=headBtn("›","次の月"); head.append(prev,title,next);
  var actions=document.createElement("div"); actions.className="mdate-actions";
  var grid=document.createElement("div"); grid.className="mdate-grid"; grid.setAttribute("role","grid");
  var weekdays=document.createElement("div"); weekdays.className="mdate-weekdays"; weekdays.setAttribute("role","row");
  ["日","月","火","水","木","金","土"].forEach(function(x){var w=document.createElement("span");w.className="mdate-weekday";w.setAttribute("role","columnheader");w.textContent=x;weekdays.appendChild(w);});
  var weeks=document.createElement("div"); weeks.className="mdate-weeks";
  var jumpToday=headBtn("今月へ戻る","今月へ戻る","mdate-jump");
  var clear=headBtn("日付を消す","日付を消す","mdate-clear"); actions.append(jumpToday,clear); grid.append(weekdays,weeks); pop.append(shortcuts,head,actions,grid);
  var parent=inp.parentNode; parent.insertBefore(wrap,inp); wrap.append(btn,pop,inp); inp.hidden=true;
  var open=false, view=new Date(), focusKey="", rendering=false;
  function value(){return desc.get.call(inp)||"";}
  function syncActions(){
    var now=new Date();
    jumpToday.hidden=(view.getFullYear()===now.getFullYear() && view.getMonth()===now.getMonth());
    clear.hidden=!!inp.required;
    actions.hidden=jumpToday.hidden && clear.hidden;
  }
  function sync(){var v=value();txt.textContent=v||"日付を選択"; btn.classList.toggle("is-empty",!v); btn.disabled=!!inp.disabled; syncActions(); if(open){if(v){var p=v.split("-").map(Number);view=new Date(p[0],p[1]-1,1);}render();}}
  function put(v){var old=value();desc.set.call(inp,v);sync();if(old!==value()){inp.dispatchEvent(new Event("input",{bubbles:true}));inp.dispatchEvent(new Event("change",{bubbles:true}));}}
  function render(deferActions){title.textContent=view.getFullYear()+"年"+(view.getMonth()+1)+"月"; var cells=ddateCells(view.getFullYear(),view.getMonth()); while(weeks.firstChild)weeks.removeChild(weeks.firstChild);
    var selected=value(), now=new Date(), today=ddateKey(now.getFullYear(),now.getMonth(),now.getDate());
    if(!deferActions) syncActions();
    scItems.forEach(function(sc){sc.btn.setAttribute("aria-pressed",ddateOffsetKey(now,sc.offset)===selected?"true":"false");});
    cells.forEach(function(c,i){if(i%7===0){var row=document.createElement("div");row.className="mdate-week";row.setAttribute("role","row");weeks.appendChild(row);}var b=document.createElement("button");b.type="button";b.className="mdate-day";b.textContent=String(c.day);b.setAttribute("data-date",c.key);var date=new Date(c.year,c.month,c.day);b.setAttribute("aria-label",(c.month+1)+"月"+c.day+"日 "+["日曜日","月曜日","火曜日","水曜日","木曜日","金曜日","土曜日"][date.getDay()]);b.setAttribute("role","gridcell");b.tabIndex=c.key===focusKey?0:-1;b.setAttribute("aria-pressed",c.key===selected?"true":"false");if(!c.current)b.classList.add("outside");if(c.key===selected)b.classList.add("selected");if(c.key===today){b.classList.add("today");b.setAttribute("aria-current","date");}if(c.key===focusKey)b.classList.add("keyboard-active");weeks.lastChild.appendChild(b);});
  }
  function show(){if(open||inp.disabled)return;open=true;var v=value(),n=new Date(),p=v?v.split("-").map(Number):null;view=p?new Date(p[0],p[1]-1,1):new Date(n.getFullYear(),n.getMonth(),1);focusKey=v||ddateKey(n.getFullYear(),n.getMonth(),n.getDate());render();pop.hidden=false;btn.setAttribute("aria-expanded","true");(grid.querySelector('[data-date="'+focusKey+'"]')||grid.querySelector(".mdate-day:not(.outside)")).focus();document.addEventListener("pointerdown",outside,true);}
  function close(back){if(!open)return;open=false;pop.hidden=true;btn.setAttribute("aria-expanded","false");document.removeEventListener("pointerdown",outside,true);if(back)btn.focus();}
  inp.openDatePicker=show;
  function outside(e){if(!wrap.contains(e.target))close(false);}
  function focusDate(key){focusKey=key;var p=key.split("-").map(Number);view=new Date(p[0],p[1]-1,1);rendering=true;try{render();var b=grid.querySelector('[data-date="'+focusKey+'"]');if(b)b.focus();}finally{rendering=false;}}
  function move(n){var p=(focusKey||value()||ddateKey(view.getFullYear(),view.getMonth(),1)).split("-").map(Number),d=new Date(p[0],p[1]-1,p[2]);d.setDate(d.getDate()+n);focusDate(ddateKey(d.getFullYear(),d.getMonth(),d.getDate()));}
  Object.defineProperty(inp,"value",{configurable:true,enumerable:true,get:desc.get,set:function(v){desc.set.call(this,v);sync();}});
  inp.addEventListener("change",sync); inp.addEventListener("input",sync);
  btn.addEventListener("click",function(){open?close(false):show();}); btn.addEventListener("keydown",function(e){if(!open&&(e.key==="ArrowDown"||e.key==="ArrowUp")){e.preventDefault();show();}});
  prev.addEventListener("click",function(){view.setMonth(view.getMonth()-1);render();}); next.addEventListener("click",function(){view.setMonth(view.getMonth()+1);render();});
  jumpToday.addEventListener("click",function(){var n=new Date();view=new Date(n.getFullYear(),n.getMonth(),1);focusKey=ddateKey(n.getFullYear(),n.getMonth(),n.getDate());render(true);var b=grid.querySelector(".today");if(b)b.focus();syncActions();});
  clear.addEventListener("click",function(){put("");close(true);});
  grid.addEventListener("click",function(e){var b=e.target.closest("[data-date]");if(b){put(b.getAttribute("data-date"));close(true);}});
  pop.addEventListener("keydown",function(e){if(e.key==="Escape"){e.preventDefault();e.stopPropagation();close(true);return;}if(e.target.hasAttribute("data-date")){if(e.key==="ArrowLeft"){e.preventDefault();move(-1);}else if(e.key==="ArrowRight"){e.preventDefault();move(1);}else if(e.key==="ArrowUp"){e.preventDefault();move(-7);}else if(e.key==="ArrowDown"){e.preventDefault();move(7);}else if(e.key==="Home"){e.preventDefault();move(-((new Date(e.target.dataset.date+"T00:00:00").getDay()+7)%7));}else if(e.key==="End"){e.preventDefault();move(6-new Date(e.target.dataset.date+"T00:00:00").getDay());}else if(e.key==="PageUp"||e.key==="PageDown"){e.preventDefault();var p=e.target.dataset.date.split("-").map(Number);focusDate(ddateAddMonths(p[0],p[1]-1,p[2],e.key==="PageUp"?-1:1));}else if(e.key==="Enter"||e.key===" "){e.preventDefault();put(e.target.getAttribute("data-date"));close(true);}}});
  pop.addEventListener("focusout",function(e){if(open&&!rendering&&!pop.contains(e.relatedTarget))close(false);});
  if(dlg){dlg.addEventListener("close",function(){close(false);});dlg.addEventListener("cancel",function(e){if(open){e.preventDefault();close(true);}});}
  if(inp.form)inp.form.addEventListener("reset",function(){setTimeout(sync,0);});
  if(window.MutationObserver)new MutationObserver(sync).observe(inp,{attributes:true,attributeFilter:["disabled","required"]}); sync();
}
