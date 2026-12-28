// 締切トラッカーの画面（app.js から分けたもの）：効果音・経験値・達成カレンダー・実績・カードの演出。即時関数で包まず、名前は全ファイルで共有する。
// 読み込み順は scripts/build.mjs の APP_SCRIPTS（index.html と同じ）。ファイルの先頭で実行する文は、読み込み順で前のファイルの名前しか使えない。
"use strict";

/* 効果音：Web Audio API でその場で作る（音声ファイルは使わない）。設定でオン/オフ、初期値はオフ。
   音を出す操作は、登録・完了・削除と画面の切り替えと、ボタンを押したとき。端末の設定（演出とは別）なので同期の対象外。
   土台の決まり：1操作1音（専用の音があるボタンには data-sfx="own" を付け、共通の音を重ねない）、
   すべての音をマスター→コンプレッサーに通す（続けて鳴っても割れない）、雑音は1秒ぶんを1回だけ作って使い回す、
   1秒以内に続けて鳴ったら小さくする、音ごとに高さと音量を少しずつばらつかせる */
var _audioCtx=null, _sfxOut=null, _noiseBuf=null, _lastSfxAt=0;
function soundOn(){ return db.settings.sound==="on"; }
function audioCtx(){
  if(_audioCtx) return _audioCtx;
  var AC=window.AudioContext||window.webkitAudioContext;
  if(!AC) return null;
  try{ _audioCtx=new AC(); }catch(e){ _audioCtx=null; }
  return _audioCtx;
}
/* 値を ±ratio の範囲でばらつかせる（rnd は 0〜1 を返す関数。テストでは差し替える） */
function jitter(value, ratio, rnd){
  var r=(rnd||Math.random)();
  return value*(1+(r*2-1)*ratio);
}
/* 前に鳴らした時刻から1秒以内なら、音量を半分にする */
function sfxGain(lastAt, now){
  return (lastAt && now-lastAt<1000) ? .5 : 1;
}
/* すべての音の出口：マスター（0.6）→ コンプレッサー → 出力。一度だけ作る */
function audioOut(ctx){
  if(_sfxOut) return _sfxOut;
  var master=ctx.createGain(); master.gain.value=.6;
  var comp=ctx.createDynamicsCompressor();
  comp.threshold.value=-18; comp.knee.value=12; comp.ratio.value=4; comp.attack.value=.003; comp.release.value=.15;
  master.connect(comp); comp.connect(ctx.destination);
  _sfxOut=master;
  return _sfxOut;
}
/* 雑音（1秒・モノラル）は一度だけ作る。使うときは読み出す位置を乱数で変える */
function noiseBuffer(ctx){
  if(_noiseBuf) return _noiseBuf;
  var n=ctx.sampleRate, buf=ctx.createBuffer(1, n, ctx.sampleRate), d=buf.getChannelData(0);
  for(var i=0;i<n;i++) d[i]=Math.random()*2-1;
  _noiseBuf=buf;
  return _noiseBuf;
}
/* 雑音の一部（長さ len 秒）を、乱数の位置から鳴らす。立ち上がりと消え際に短い傾き（3ms）を付けて「プツッ」を防ぐ */
function noiseShot(ctx, dst, t0, len, peak, filter, att){
  att=att||.003;
  var src=ctx.createBufferSource(), g=ctx.createGain();
  src.buffer=noiseBuffer(ctx);
  g.gain.setValueAtTime(.0001, t0);
  g.gain.exponentialRampToValueAtTime(Math.max(peak,.0002), t0+att);
  g.gain.exponentialRampToValueAtTime(.0001, t0+len);
  if(filter){ src.connect(filter); filter.connect(g); } else src.connect(g);
  g.connect(dst);
  src.start(t0, Math.random()*(1-len-.01), len+.01);
}
/* ブラウザは画面の操作がないと音を出せない（特にiPhone）。最初のタップ/キー入力で用意しておく */
function unlockAudio(){
  if(!soundOn()) return;
  var ctx=audioCtx();
  if(ctx && ctx.state==="suspended") ctx.resume().catch(function(){});
}
["pointerdown","keydown","touchend"].forEach(function(ev){ document.addEventListener(ev, unlockAudio, {passive:true}); });
/* 音の並び [周波数Hz, 開始秒, 長さ秒, 音量(省略時 .16)]。長さは余韻が消えるまで。
   やわらかい正弦波に、1オクターブ上の小さな倍音を重ねてベルのような響きにし、ゆっくり減衰させる。
   画面の切り替えは何度も鳴るので、短く小さくする */
var SFX={
  add:    [[660,0,.65],[880,.12,1.15]],                       // 登録：軽い2音（上がる）
  done:   [[523.25,0,.8],[659.25,.12,.9],[783.99,.24,1.8]],   // 完了：ド・ミ・ソ（明るい）
  remove: [[440,0,.65],[329.63,.12,1.2]],                     // 削除：2音（下がる）
  page:   [[1046.5,0,.16,.06],[1567.98,.05,.22,.045]]          // 画面の切り替え：ごく短い2音
};
/* 音を鳴らす。opts.delay（秒）で鳴らす時刻を遅らせられる（印のアニメーションの着地に合わせるため）。
   音ごとに高さ（±6%）と音量（±15%）を少しずつばらつかせる */
function playSfx(kind, opts){
  opts=opts||{};
  if(!soundOn() || !(SFX[kind] || ["turn","tap","seal","kaisai","knock","pencil","tick","pita","ton","crumple","unfold"].indexOf(kind)>=0)) return;
  // 夜（22時〜7時）は、手帳風の脇役の音を鳴らさない（皆済は半分の音量で残す）。確認音（opts.always）は鳴らす
  var night=NIGHT_QUIET && techoStyle() && nightHour(new Date().getHours()) && !opts.always;
  if(night && TECHO_SIDE_KINDS.indexOf(kind)>=0) return;
  try{
    var ctx=audioCtx(); if(!ctx) return;
    if(ctx.state==="suspended") ctx.resume().catch(function(){});
    var now=Date.now();
    var bus=ctx.createGain(); // この音ぜんたいの音量（続けて鳴ったときは小さく、毎回少しばらつかせる）
    // 続けて鳴らす音（opts.follow：朱肉のあとの「ぺたっ」など）は、前の音の続きなので小さくしない
    bus.gain.value=(opts.follow?1:sfxGain(_lastSfxAt, now))*jitter(1, .15)*(opts.vol===undefined?1:opts.vol)*((night && kind==="kaisai")?.5:1);
    bus.connect(audioOut(ctx));
    if(!opts.follow) _lastSfxAt=now;
    var t0=ctx.currentTime+.02+(opts.delay||0);
    var pitch=jitter(1, .06);
    var tone=function(freq, s, len, peak){
      var osc=ctx.createOscillator(), g=ctx.createGain(), e=s+len;
      osc.type="sine"; osc.frequency.setValueAtTime(freq*pitch, s);
      g.gain.setValueAtTime(.0001, s);
      g.gain.exponentialRampToValueAtTime(peak, s+.015);
      g.gain.exponentialRampToValueAtTime(.0001, e);
      osc.connect(g); g.connect(bus);
      osc.start(s); osc.stop(e+.02);
    };
    if(kind==="turn"){ pageTurn(ctx, t0, bus); return; }
    if(kind==="tap"){ stampTap(ctx, t0, bus, pitch); return; }
    if(kind==="seal"){ stampSound(ctx, bus, t0, SEAL_PARAMS); return; }
    if(kind==="kaisai"){ kaisaiSound(ctx, bus, t0, opts.count); return; }
    if(kind==="ton"){ tonPair(ctx, bus, t0); return; }
    if(kind==="crumple"){ crumpleSound(ctx, bus, t0, 12+Math.floor(Math.random()*5)); return; }
    if(kind==="unfold"){ crumpleSound(ctx, bus, t0, 6); return; }
    if(kind==="knock"){ knockSound(ctx, bus, t0); return; }
    if(kind==="pencil"){ pencilSound(ctx, bus, t0); return; }
    if(kind==="tick"){ tickSound(ctx, bus, t0); return; }
    if(kind==="pita"){ pitaSound(ctx, bus, t0); return; }
    SFX[kind].forEach(function(n){
      var s=t0+n[1], peak=n[3]||.16;
      tone(n[0], s, n[2], peak);         // 基音
      tone(n[0]*2, s, n[2]*.5, peak/4);  // 倍音（早めに消えて、余韻は丸く残る）
    });
  }catch(e){ /* 音が出せなくても操作は止めない */ }
}

/* 完了の音の回数：毎日何十回も鳴る「ぺたっ」をどう控えるか。次の5つから1つ選ぶ（円卓の批評で最も点が高かった "first"）。
   first=その日の初回だけ「ぺたっ」、以降は無音／kaisai-only=完了は無音で皆済だけ／fade=1〜3回目は通常、4回目以降は半分の音量／
   knock=初回は「ぺたっ」、2件目以降は半分の「こつ」／three=先頭の3回だけ。皆済の「どん」はこの制限の外で、いつも全部鳴る */
var SEAL_MODE="first";
/* 手帳風の脇役の音（夜は鳴らさない）。皆済は含めない */
var TECHO_SIDE_KINDS=["seal","knock","pencil","tick","pita","turn","ton","crumple","unfold"];
/* 夜の静音（22時〜7時は、皆済以外の手帳風の音を止め、皆済は半分の音量）を使うか。既定はオフ（夜でも昼と同じに鳴る）。使うときは true にする */
var NIGHT_QUIET=false;
/* 夜（22時〜7時）か。時刻だけで決まる */
function nightHour(h){ return h>=22 || h<7; }
/* その日の n 回目（1から数える）の完了で、鳴らす音と音量を返す。{kind:"seal"|"knock"|null, vol} */
function sealLevel(n, mode){
  switch(mode){
    case "kaisai-only": return {kind:null, vol:0};
    case "fade":        return {kind:"seal", vol:n<=3?1:.5};
    case "knock":       return n<=1 ? {kind:"seal", vol:1} : {kind:"knock", vol:.5};
    case "three":       return n<=3 ? {kind:"seal", vol:1} : {kind:null, vol:0};
    default:            return n<=1 ? {kind:"seal", vol:1} : {kind:null, vol:0}; // "first"
  }
}
/* 今日、自分で完了にした回数（日付と組で端末内に覚える。日付が変わると0に戻る。同期しない） */
function sfxDay(){
  var today=toLocalISO(new Date());
  try{ var o=JSON.parse(store.get("sfx-day")); if(o && o.date===today && typeof o.manual==="number") return o; }catch(e){}
  return {date:today, manual:0};
}
function bumpManualCount(){
  var o=sfxDay(); o.manual++;
  store.set("sfx-day", JSON.stringify(o));
  return o.manual;
}
/* 手帳風の完了の音：朱肉（5回ごと）→ 回数に応じた「ぺたっ」 */
function techoCompleteSfx(n, delay){
  var lv=sealLevel(n, SEAL_MODE);
  if(n>0 && n%5===0){ playSfx("ton", {delay:delay}); delay+=.2; } // 朱肉を付け直す「とんとん」のあとに、ハンコ
  if(lv.kind) playSfx(lv.kind, {delay:delay, vol:lv.vol, follow:n%5===0});
}

/* ---- 手帳風の音（手帳風の演出を選んでいるときだけ。ゲーム風は上の音のまま） ----
   ハンコ・朱肉・机の物音を、雑音と短い正弦波で合成する。iPhone のスピーカーは約200Hz未満をほとんど出せないので、
   重さは 300〜600Hz の帯域で出す。1つの合成関数 stampSound(p) に、長さ・高さ・音量などの値を渡して「ぺたっ」「どん」を作る */
var SEAL_PARAMS={ // 完了「ぺたっ」：ゴム印の柔らかい押しつぶし。小さく短く（約0.15秒）
  lp:{f0:1200, f1:350, time:.08, q:1.5, peak:.12, decay:.12},  // 胴：雑音をローパスに通し、通す高さを下げる
  body:{f0:300, f1:200, time:.06, peak:.05, decay:.1},         // 補助の胴：正弦波を下げる
  grain:{f:2500, q:1, peak:.05}                                // 刻印：6ms の粒
};
var DON_PARAMS={ // 皆済の「どん」：「ぺたっ」と同じ作りで、重く長い（約0.25秒）
  lp:{f0:1000, f1:250, time:.12, q:1.5, peak:.18, decay:.25},
  body:{f0:250, f1:160, time:.12, peak:.09, decay:.25},
  // 200〜800Hz の倍音を小さく足して、脳に低音を補わせる（iPhone で聞こえない帯域を避ける）。3kHz を超える成分は刻印の粒だけ
  partials:[[320,.02],[480,.015],[640,.012]],
  grain:{f:2500, q:1, peak:.06}
};
function stampSound(ctx, dst, t0, p, vol){
  var v=vol===undefined?1:vol; // 音量の倍率（皆済の「ぺたぺた」は、だんだん小さくする）
  var k=jitter(1, .08); // 毎回、フィルターの高さを少しばらつかせる
  if(p.lp){
    var lp=ctx.createBiquadFilter(); lp.type="lowpass"; lp.Q.value=p.lp.q;
    lp.frequency.setValueAtTime(p.lp.f0*k, t0); lp.frequency.exponentialRampToValueAtTime(p.lp.f1*k, t0+p.lp.time);
    noiseShot(ctx, dst, t0, p.lp.decay, p.lp.peak*v, lp);
  }
  var sine=function(f0, f1, time, peak, dec){
    var o=ctx.createOscillator(), g=ctx.createGain();
    o.type="sine"; o.frequency.setValueAtTime(f0*k, t0); o.frequency.exponentialRampToValueAtTime(f1*k, t0+time);
    g.gain.setValueAtTime(.0001, t0); g.gain.exponentialRampToValueAtTime(peak*v, t0+.004); g.gain.exponentialRampToValueAtTime(.0001, t0+dec);
    o.connect(g); g.connect(dst); o.start(t0); o.stop(t0+dec+.02);
  };
  if(p.body) sine(p.body.f0, p.body.f1, p.body.time, p.body.peak, p.body.decay);
  (p.partials||[]).forEach(function(q){ sine(q[0], q[0]*.97, p.body.time, q[1], p.body.decay); });
  if(p.grain){
    var bp=ctx.createBiquadFilter(); bp.type="bandpass"; bp.frequency.value=p.grain.f*k; bp.Q.value=p.grain.q;
    noiseShot(ctx, dst, t0, .006, p.grain.peak*v, bp);
  }
}
/* 朱肉「とんとん」：朱肉に印を付け直す音。ローパス 500Hz・40ms を 90ms 間隔で2回（その日の完了が5の倍数になったとき、「ぺたっ」の前に入る） */
function tonPair(ctx, dst, t0){
  var ton=function(at){
    var lp=ctx.createBiquadFilter(); lp.type="lowpass"; lp.frequency.value=500*jitter(1,.08);
    noiseShot(ctx, dst, at, .04, .07, lp);
  };
  ton(t0); ton(t0+.09);
}
/* 皆済「ぺたぺた…どん」（0.8秒以内）：その日に完了した件数（上限3）ぶん、「ぺたっ」を60ms間隔でだんだん小さく鳴らしてから、重い「どん」 */
function kaisaiSound(ctx, dst, t0, count){
  var pets=Math.max(1, Math.min(3, count||1)), vols=[1, .7, .5];
  for(var i=0;i<pets;i++) stampSound(ctx, dst, t0+i*.06, SEAL_PARAMS, vols[i]);
  stampSound(ctx, dst, t0+pets*.06+.12, DON_PARAMS);
}
/* 削除「くしゃっ」・ゴミ箱から戻す「かさっ」（0.15秒）：紙を丸める・広げる音。3ms の雑音の粒を、
   粒の長さの2倍以上の無音をはさんでまばらに並べる（砂嵐に聞こえないように）。粒ごとに中心 2〜5kHz の乱数 */
function crumpleSound(ctx, dst, t0, grains){
  var span=.15, slot=span/grains;
  for(var i=0;i<grains;i++){
    var bp=ctx.createBiquadFilter(); bp.type="bandpass"; bp.Q.value=2;
    bp.frequency.value=2000+Math.random()*3000;
    // 粒は 3ms。次の粒との間に 6ms 以上の無音が残るよう、枠の中の前のほうに置く
    noiseShot(ctx, dst, t0+i*slot+Math.random()*Math.max(0,slot-.009), .003, .05, bp);
  }
}
/* ボタン共通「こつ」（40ms 以内）：指先や鉛筆の尻で机を軽く叩く音 */
function knockSound(ctx, dst, t0){
  var k=jitter(1, .08);
  var bp=ctx.createBiquadFilter(); bp.type="bandpass"; bp.frequency.value=1800*k; bp.Q.value=4;
  noiseShot(ctx, dst, t0, .004, .035, bp);
  var o=ctx.createOscillator(), g=ctx.createGain();
  o.type="sine"; o.frequency.setValueAtTime(900*k, t0);
  g.gain.setValueAtTime(.0001, t0); g.gain.exponentialRampToValueAtTime(.02, t0+.003); g.gain.exponentialRampToValueAtTime(.0001, t0+.03);
  o.connect(g); g.connect(dst); o.start(t0); o.stop(t0+.04);
}

/* 手帳風の細かい音。どれも雑音の粒が中心で、音程はない */
/* 登録：鉛筆「カリカリ」（約0.3秒）。ざらついた紙の上の黒鉛の引っかき音：雑音の粒を4〜6個、粒ごとに帯域・間隔・音量をばらつかせる */
function pencilSound(ctx, dst, t0){
  var n=4+Math.floor(Math.random()*3), at=t0;
  for(var i=0;i<n;i++){
    var bp=ctx.createBiquadFilter(); bp.type="bandpass"; bp.Q.value=3;
    bp.frequency.value=3000+Math.random()*2500;          // 中心 3〜5.5kHz
    noiseShot(ctx, dst, at, .015+Math.random()*.015, jitter(.05,.3), bp); // 1粒 15〜30ms、音量 ±30%
    at+=.04+Math.random()*.025;                          // 粒の間隔 40〜65ms
  }
}
/* メモのチェック・今日の一手の印：レ点「シュッ」（60ms）。赤ペンでレ点を入れる音：通す高さを 3.5→6kHz に上げる */
function tickSound(ctx, dst, t0){
  var k=jitter(1,.1);
  var bp=ctx.createBiquadFilter(); bp.type="bandpass"; bp.Q.value=2;
  bp.frequency.setValueAtTime(3500*k, t0); bp.frequency.exponentialRampToValueAtTime(6000*k, t0+.06);
  noiseShot(ctx, dst, t0, .06, .04, bp, .01);
}
/* 延期・この回は休み：控えめな「ぴたっ」（25ms、高い音なし）。付箋を貼り直す音 */
function pitaSound(ctx, dst, t0){
  var lp=ctx.createBiquadFilter(); lp.type="lowpass"; lp.frequency.value=800*jitter(1,.08);
  noiseShot(ctx, dst, t0, .025, .04, lp);
  var o=ctx.createOscillator(), g=ctx.createGain();
  o.type="sine"; o.frequency.setValueAtTime(320*jitter(1,.08), t0);
  g.gain.setValueAtTime(.0001, t0); g.gain.exponentialRampToValueAtTime(.02, t0+.004); g.gain.exponentialRampToValueAtTime(.0001, t0+.03);
  o.connect(g); g.connect(dst); o.start(t0); o.stop(t0+.04);
}

/* ボタンを押したときの音：ゲームの決定音のような、明るく弾む「ぽこっ」（約0.5秒）。
   音程が下から跳ね上がる三角波に、低めの胴の音と、きらめく高音、当たった瞬間の短い雑音を重ねる。
   スマホのスピーカーでも聞こえるよう、300Hz 以上を主にする。出口（マスター→コンプレッサー）は playSfx が用意する */
function stampTap(ctx, t0, dst, pitch){
  var k=.75*(pitch||1); // 基準の高さ（試聴で選んだ高さ）に、毎回のばらつきを掛ける
  var tone=function(f0, f1, bend, peak, dec, type){
    var o=ctx.createOscillator(), g=ctx.createGain();
    o.type=type; o.frequency.setValueAtTime(f0*k, t0); o.frequency.exponentialRampToValueAtTime(f1*k, t0+bend);
    g.gain.setValueAtTime(.0001, t0); g.gain.exponentialRampToValueAtTime(peak, t0+.003); g.gain.exponentialRampToValueAtTime(.0001, t0+dec);
    o.connect(g); g.connect(dst); o.start(t0); o.stop(t0+dec+.02);
  };
  tone(700, 1180, .045, .26, .5, "triangle");  // 跳ね上がる主な音
  tone(330, 250, .1, .22, .4, "sine");         // 胴
  tone(2360, 2360, .01, .07, .25, "sine");     // きらめき
  // 当たった瞬間の短い雑音（使い回す雑音の一部を、帯域フィルターに通す）
  var bp=ctx.createBiquadFilter(); bp.type="bandpass"; bp.frequency.value=3800; bp.Q.value=.6;
  noiseShot(ctx, dst, t0, .012, .1, bp);
}

/* ボタンを押したときの短い音。専用の音がある操作（data-sfx="own"）と、画面の切り替え（タブ）には重ねない（1操作1音）。
   無効のボタンと、操作できない間（読み込み中の inert）は鳴らさない */
document.addEventListener("click",function(e){
  if(!soundOn()) return;
  var t=e.target && e.target.closest ? e.target.closest("button, summary, input[type=checkbox], [role=button]") : null;
  if(!t || t.disabled || t.getAttribute("aria-disabled")==="true" || t.closest('[inert], .tab, [data-sfx="own"]')) return;
  playSfx(techoStyle()?"knock":"tap"); // 手帳風は机を叩く「こつ」、ゲーム風は明るい「ぽこっ」
});

/* 手帳風の画面の切り替え：紙をめくる「さっ」という音。雑音を帯域フィルターに通し、
   通す高さを上げながら短く鳴らす（約0.2秒） */
function pageTurn(ctx, t0, dst){
  var len=.22;
  var bp=ctx.createBiquadFilter();
  bp.type="bandpass"; bp.Q.value=1.2;
  bp.frequency.setValueAtTime(1800, t0);
  bp.frequency.exponentialRampToValueAtTime(5200, t0+len);
  noiseShot(ctx, dst, t0, len, .09, bp);
}

/* 経験値：期限内に早く終えるほど多い。100 EXP ごとにレベルが1上がる（この端末だけの記録） */
var EXP_PER_LEVEL=100;
function levelOf(exp){ return Math.floor((exp||0)/EXP_PER_LEVEL)+1; }
var KIND_LABEL={early:"前倒しボーナス", ontime:"期限内にクリア", late:"遅れてもクリア", auto:"自動完了"};
function rewardOf(log, before){
  var after=before+log.exp;
  return {gain:log.exp, bonus:KIND_LABEL[log.kind]||"", level:levelOf(after), levelUp:levelOf(after)>levelOf(before),
          into:after%EXP_PER_LEVEL, fromInto:before%EXP_PER_LEVEL};
}

/* ミッション達成の演出：画面中央に帯を出し、タイトル・獲得EXP・レベルを見せて自動で消える。
   タップでもすぐ閉じる。画面の操作は止めない（帯の外はそのまま触れる） */
/* ---- 今日の全クリア・レベル表示・連続日数・小さな演出 ---- */
var ALL_CLEAR_BONUS=20;
/* 今日が締切のもの（定期予定の今日の回を含む）がすべて片付いたら、1日1回だけボーナスを記録する */
function grantAllClearBonus(){
  var t=todayItems();
  if(t.due.length || t.routines.length) return null;
  var today=toLocalISO(new Date());
  if(db.completions.some(function(c){ return c.kind==="bonus" && toLocalISO(new Date(c.doneAt))===today; })) return null;
  var now=new Date();
  var c={id:"c"+now.getTime().toString(36)+Math.random().toString(36).slice(2,6), title:"本日のクエスト全クリア",
         cat:"ボーナス", due:now.toISOString(), doneAt:now.toISOString(), lead:0, kind:"bonus", exp:ALL_CLEAR_BONUS, src:"bonus"};
  db.completions.push(c); trimCompletions(); save();
  return c;
}
function playAllClear(exp){
  var old=document.querySelector(".quest"); if(old) old.remove();
  var sparks="";
  for(var k=0;k<20;k++){ var a=k/20*Math.PI*2, d=110+(k%4)*34;
    sparks+='<i data-st="--x:'+Math.round(Math.cos(a)*d*1.9)+'px;--y:'+Math.round(Math.sin(a)*d*.6)+'px;--d:'+(k%5)*50+'ms"></i>'; }
  var el=h('<div class="quest allclear" role="status" aria-live="polite"><div class="quest-band">'+
    '<div class="quest-sparks" aria-hidden="true">'+sparks+'</div>'+
    '<div class="quest-kicker">ALL CLEAR</div>'+
    '<div class="quest-title">本日のクエスト全クリア！</div>'+
    '<div class="quest-sub">今日が締切のものは、すべて片付きました</div>'+
    '<div class="quest-reward"><span class="quest-exp">BONUS EXP +'+exp+'</span></div>'+
    '</div></div>');
  var gone=false;
  function close(){ if(gone) return; gone=true; el.classList.add("out"); setTimeout(function(){ el.remove(); }, 260); }
  el.onclick=close; document.body.appendChild(el); setTimeout(close, 2400);
}

/* 連続日数：自分で完了にした日（自動完了・ボーナスは除く）が、今日または昨日から何日続いているか */
function streakInfo(){
  var days={};
  db.completions.forEach(function(c){ if(c.kind!=="auto" && c.kind!=="bonus") days[toLocalISO(new Date(c.doneAt))]=1; });
  var d=new Date(), todayKey=toLocalISO(d), doneToday=!!days[todayKey], n=0;
  if(!doneToday) d.setDate(d.getDate()-1);
  while(days[toLocalISO(d)]){ n++; d.setDate(d.getDate()-1); }
  // 直近7日（6日前〜今日）に自分で完了した日があるか。ヘッダーのマスに使う
  var week=[], t=new Date();
  for(var k=6;k>=0;k--){ var x=new Date(t.getFullYear(),t.getMonth(),t.getDate()-k); week.push({key:toLocalISO(x), on:!!days[toLocalISO(x)]}); }
  return {n:n, doneToday:doneToday, week:week};
}

/* ---- 達成カレンダーと実績バッジ（完了の記録 db.completions から毎回計算する。データは増やさない） ----
   数えるのは、自分で完了にした記録だけ（自動完了 kind:"auto" と、全クリアのボーナス kind:"bonus" は数えない） */
function isOwnCompletion(c){ return c.kind!=="auto" && c.kind!=="bonus"; }
var ACTIVITY_WEEKS=26;
/* 1日の完了件数を、色の5段階（GitHub の草と同じ）にする：0件・1件・2件・3〜4件・5件以上 */
function activityLevel(n){ return n<=0?0:n===1?1:n===2?2:n<=4?3:4; }
/* 達成カレンダー：今日を含む週までの26週（日曜はじまり・182マス）。マスごとに、その日の完了件数・色の段階（level 0〜4）・前倒しで終えた日か。
   cells は週ごとに7つずつ（日〜土）並ぶ。今日より先のマスは future:true */
function buildActivityGrid(completions, today){
  var byDay={}, clearDays={};
  (completions||[]).forEach(function(c){
    // 皆済した日（全クリアのボーナス kind:"bonus" の記録がある日）。件数には含めず、印だけ付ける。
    // 完了の記録は COMPLETION_LIMIT（500件）を超えると古いものから消える（trimCompletions）ので、
    // 1日に完了する件数が多い人ほど、古い週の皆済の印は残らない（目安：1日5件なら約100日＝14週ぶん）
    if(c.kind==="bonus") clearDays[toLocalISO(new Date(c.doneAt))]=true;
    if(!isOwnCompletion(c)) return;
    var k=toLocalISO(new Date(c.doneAt));
    var e=byDay[k]||(byDay[k]={n:0, early:false});
    e.n++; if(c.kind==="early") e.early=true;
  });
  var t=startOfDay(today);
  var first=new Date(t.getFullYear(), t.getMonth(), t.getDate()-t.getDay()-(ACTIVITY_WEEKS-1)*7);
  var todayKey=toLocalISO(t), cells=[], activeDays=0, total=0, kaisaiDays=0;
  for(var k=0;k<ACTIVITY_WEEKS*7;k++){
    var d=new Date(first.getFullYear(), first.getMonth(), first.getDate()+k), key=toLocalISO(d);
    var future=key>todayKey, e=byDay[key]||{n:0, early:false}, n=future?0:e.n;
    if(n){ activeDays++; total+=n; }
    if(!future && clearDays[key]) kaisaiDays++;
    cells.push({key:key, dow:d.getDay(), n:n, level:activityLevel(n), early:!future&&e.early, allClear:!future&&!!clearDays[key], future:future, today:key===todayKey});
  }
  return {cells:cells, weeks:ACTIVITY_WEEKS, activeDays:activeDays, total:total, kaisaiDays:kaisaiDays};
}
/* 上の「月」の目盛り：月が替わる週の列に月の数字を置く（列は 1 から数える）。
   最初の列が月の途中で、次の目盛りが近すぎる（3列未満）ときは、最初の目盛りを省く */
function activityMonthLabels(cells){
  var labels=[], prev=-1;
  for(var w=0;w<cells.length/7;w++){
    var m=new Date(cells[w*7].key+"T00:00:00").getMonth();
    if(m!==prev){ labels.push({col:w+1, month:m+1}); prev=m; }
  }
  if(labels.length>1 && labels[1].col-labels[0].col<3) labels.shift();
  return labels;
}
/* 完了した日の並び（YYYY-MM-DD の昇順・重複なし）から、いちばん長い連続日数 */
function longestStreak(dayKeys){
  var keys=Array.from(new Set(dayKeys)).sort(), best=0, run=0, prev=null;
  keys.forEach(function(k){
    var d=new Date(k+"T00:00:00");
    run=(prev && daysBetween(prev,d)===1) ? run+1 : 1;
    if(run>best) best=run;
    prev=d;
  });
  return best;
}
/* 実績バッジ。current は今の値、goal は達成の条件、done は達成済みか */
var BADGE_DEFS=[{id:"streak7", name:"連続7日", desc:"7日続けて、毎日1件以上完了した", goal:7}, {id:"early10", name:"前倒し10回", desc:"締切の24時間以上前に完了した回数", goal:10}, {id:"clear5", name:"全クリア5日", desc:"今日の締切をすべて片付けた日の数", goal:5}, {id:"lv10", name:"Lv.10", desc:"レベル10に到達した", goal:10}];
function buildBadges(completions, expCarry){
  var list=completions||[], exp=(expCarry||0);
  list.forEach(function(c){ exp+=(c.exp||0); });
  var current={
    streak7:longestStreak(list.filter(isOwnCompletion).map(function(c){ return toLocalISO(new Date(c.doneAt)); })),
    early10:list.filter(function(c){ return c.kind==="early"; }).length,
    clear5:new Set(list.filter(function(c){ return c.kind==="bonus"; }).map(function(c){ return toLocalISO(new Date(c.doneAt)); })).size,
    lv10:levelOf(exp)
  };
  return BADGE_DEFS.map(function(b){
    var cur=current[b.id];
    return {id:b.id, name:b.name, desc:b.desc, goal:b.goal, current:Math.min(cur,b.goal), done:cur>=b.goal};
  });
}
/* 完了タブの先頭：GitHub の草のような、直近26週のマス。色は件数の5段階。前倒しで終えた日は青い枠。
   色だけに頼らず、各マスに日付と件数を title に入れ、押すと下に同じ文が出る（スマホでも読める） */
function achievementGrid(){
  var g=buildActivityGrid(db.completions, new Date());
  var el=h('<section class="ach" aria-label="達成カレンダー"><div class="ach-head"><b>達成カレンダー</b><span class="note">直近'+g.weeks+'週・完了した日 '+g.activeDays+'日／'+g.total+'件</span></div>'+
    '<div class="ach-board"><span></span><div class="ach-months" aria-hidden="true"></div>'+
    '<div class="ach-dows" aria-hidden="true"><span>月</span><span>水</span><span>金</span></div>'+
    '<div class="ach-grid" role="img" aria-label="直近'+g.weeks+'週に完了した日は '+g.activeDays+'日、合計 '+g.total+'件'+(g.kaisaiDays?'、その日の締切を全部片付けた（皆済の）日は '+g.kaisaiDays+'日':'')+'"></div></div>'+
    '<p class="ach-pick note" role="status">マスを押すと、その日の件数が出ます</p>'+
    '<div class="ach-legend note">少<span class="ach-sw g0"></span><span class="ach-sw g1"></span><span class="ach-sw g2"></span><span class="ach-sw g3"></span><span class="ach-sw g4"></span>多'+
    '<span class="ach-sw g1 early"></span>前倒しで完了した日<span class="ach-key"><span class="ach-sw kaisai"></span>✓＝その日の締切を全部片付けた日</span></div></section>');
  var grid=el.querySelector(".ach-grid"), months=el.querySelector(".ach-months"), pick=el.querySelector(".ach-pick");
  activityMonthLabels(g.cells).forEach(function(l){
    months.appendChild(h('<span data-st="grid-column:'+l.col+'">'+l.month+'月</span>'));
  });
  g.cells.forEach(function(c){
    var d=new Date(c.key+"T00:00:00");
    var label=(d.getMonth()+1)+"/"+d.getDate()+"（"+DOW[d.getDay()]+"）"+(c.future?"":" "+c.n+"件"+(c.early?"・前倒し":"")+(c.allClear?"・皆済":""));
    var cell=h('<i class="'+(c.future?"gf":"g"+c.level)+(c.early?" early":"")+(c.allClear?" kaisai":"")+(c.today?" now":"")+'" title="'+escHtml(label)+'" data-label="'+escHtml(label)+'"></i>');
    cell.onclick=function(){ pick.textContent=label; };
    grid.appendChild(cell);
  });
  return el;
}
/* 設定の「演出」の節に並べる実績バッジ（未達成は薄く、進み具合を文字で出す） */
function achievementBadges(){
  var el=h('<div class="ach-badges"><div class="ach-head"><b>実績バッジ</b></div><ul></ul></div>');
  var ul=el.querySelector("ul");
  buildBadges(db.completions, db.expCarry).forEach(function(b){
    ul.appendChild(h('<li class="'+(b.done?"done":"todo")+'"><span class="ach-mark" aria-hidden="true">'+(b.done?"✓":"◇")+'</span>'+
      '<span><b>'+escHtml(b.name)+'</b><span class="note">'+escHtml(b.desc)+'</span></span>'+
      '<span class="ach-state">'+(b.done?"達成":"未達成 "+b.current+"/"+b.goal)+'</span></li>'));
  });
  return el;
}

/* 連続日数の印。ラジオ体操カードのように、直近7日のうち自分で完了した日のマスを塗る（右端が今日） */
function streakHtml(st, warn){
  var cells=st.week.map(function(w,i){
    return '<i class="'+(w.on?"on":"")+(i===st.week.length-1?" today":"")+'"></i>';
  }).join("");
  var onDays=st.week.filter(function(w){ return w.on; }).length;
  var full=(onDays===st.week.length); // 直近7日すべて完了した日がある＝皆勤
  var label="連続 "+st.n+"日"+(warn?"・今日まだ":"")+"。直近7日で完了した日："+onDays+"日"+(full?"（皆勤）":"");
  return '<span class="lv-streak'+(warn?' warn':'')+'" role="img" aria-label="'+label+'" title="'+(warn?"今日1件完了すると連続記録が続きます":full?"直近7日、毎日1件以上完了しました（皆勤）":"毎日1件以上完了した日数（マスは左が6日前、右端が今日）")+'">'+
    '<small>連続</small><b class="num">'+st.n+'</b>日<span class="lv-cells" aria-hidden="true">'+cells+'</span>'+
    (full?'<span class="lv-kaikin" aria-hidden="true">皆勤</span>':'')+
    (warn?'<span class="lv-todo">今日まだ</span>':'')+'</span>';
}

/* ヘッダーのレベル・EXPゲージ・連続日数。ゲージは前回表示した値から伸ばす */
var _lvShownExp=null;
function renderLevelBar(){
  var bar=document.getElementById("lvlBar"); if(!bar) return;
  var exp=totalExp(), lv=levelOf(exp), into=exp%EXP_PER_LEVEL, st=streakInfo();
  var flash=bar.querySelector(".sync-flash");
  var warn=st.n>0 && !st.doneToday && new Date().getHours()>=18; // 今日まだ完了が無く、途切れそう
  bar.innerHTML='<span class="lv-num">Lv.'+lv+'</span>'+
    '<span class="lv-gauge" title="次のレベルまで '+(EXP_PER_LEVEL-into)+' EXP"><b></b></span>'+
    '<span class="lv-exp">'+into+'/'+EXP_PER_LEVEL+'</span>'+
    (st.n?streakHtml(st, warn):'');
  if(flash) bar.appendChild(flash);
  var g=bar.querySelector(".lv-gauge b");
  var toPct=into/EXP_PER_LEVEL*100;
  if(_lvShownExp!==null && _lvShownExp!==exp && motionOn()){
    var fromPct=(levelOf(_lvShownExp)<lv)?0:(_lvShownExp%EXP_PER_LEVEL)/EXP_PER_LEVEL*100;
    g.style.width=fromPct+"%";
    g.offsetWidth; // 開始位置を確定させてから伸ばす
    g.classList.add("grow");
    if(levelOf(_lvShownExp)<lv) bar.querySelector(".lv-num").classList.add("up");
  }
  g.style.width=toPct+"%";
  _lvShownExp=exp;
}

/* カードを消すときの短い演出（延期は右へ流す・休みは打ち消し線・削除はしぼませる）。
   データの更新 fn() はすぐに行い（演出中に閉じても操作は残る）、
   画面に残した「写し」だけを同じ位置で動かしてから消す */
function animateCardOut(card, cls, stamp, fn){
  if(!card || !motionOn() || !card.isConnected){ fn(); return; }
  var r=card.getBoundingClientRect();
  var ghost=card.cloneNode(true);
  ghost.classList.add("ghost","leaving",cls);
  ghost.style.cssText+=";position:fixed;left:"+r.left+"px;top:"+r.top+"px;width:"+r.width+"px;height:"+r.height+"px;margin:0;z-index:40";
  ghost.querySelectorAll("button").forEach(function(b){ b.disabled=true; });
  if(stamp) ghost.appendChild(h('<span class="out-stamp" aria-hidden="true">'+stamp+'</span>'));
  fn();
  document.body.appendChild(ghost);
  setTimeout(function(){ ghost.remove(); }, cls==="deleting"?340:760);
}

function calColorMode(){ return store.get("cal-color-mode")==="status"?"status":"cat"; }

/* 開いて最初の表示だけ、サマリーの数字を 0 から数え上げる */
var _countedUp=false;
function countUpSummary(){
  if(_countedUp) return;
  var nums=document.querySelectorAll(".sum-cell .num[data-to]");
  if(!nums.length) return;
  _countedUp=true;
  if(!motionOn()) return;
  nums.forEach(function(n){
    var to=parseInt(n.getAttribute("data-to"),10)||0; if(!to) return;
    var t0=null, dur=Math.min(700, 200+to*90);
    n.textContent="0";
    function step(ts){ if(t0===null) t0=ts; var k=Math.min(1,(ts-t0)/dur);
      n.textContent=Math.round(to*(1-Math.pow(1-k,3))); if(k<1) requestAnimationFrame(step); }
    requestAnimationFrame(step);
  });
}

/* 登録の演出：「クエスト受注！」の帯を出し、今クリアした場合の報酬を見せる。
   完了の演出より短く、タップでもすぐ閉じる */
var justAddedId=null;
function playQuestAccept(it){
  var old=document.querySelector(".quest"); if(old) old.remove();
  var now=new Date(), due=parseItemDate(it), hours=(due-now)/3600000;
  var exp=hours<0?5:hours<24?10:10+Math.min(40, 5*Math.floor(hours/24)); // logCompletion と同じ計算
  var days=daysBetween(now, due);
  var left=hours<0?"締切を過ぎています":days<=0?"今日が締切":days===1?"明日が締切":"あと"+days+"日";
  var el=h('<div class="quest accept" role="status" aria-live="polite">'+
    '<div class="quest-band">'+
      '<div class="quest-kicker">NEW QUEST</div>'+
      '<div class="quest-title">クエスト受注！</div>'+
      '<div class="quest-name">「'+escHtml(it.title)+'」</div>'+
      '<div class="quest-sub">締切 '+fmtDue(due,it.allDay)+'　'+left+(isRepeating(it)?'　<i class="rt-mark" aria-hidden="true">↻</i> 定期クエスト':'')+'</div>'+
      '<div class="quest-reward"><span class="quest-exp">報酬 EXP +'+exp+'</span><span class="quest-bonus">'+(hours>=24?"早く片付けるほど増える":"今クリアした場合")+'</span></div>'+
    '</div></div>');
  var gone=false;
  function close(){ if(gone) return; gone=true; el.classList.add("out"); setTimeout(function(){ el.remove(); }, 260); }
  el.onclick=close;
  document.body.appendChild(el);
  setTimeout(close, 1600);
}
/* 登録したばかりのカードを一度だけ光らせ、見える位置まで寄せる */
function highlightJustAdded(){
  if(!justAddedId) return;
  var id=justAddedId; justAddedId=null;
  var card=document.querySelector('.card[data-id="'+(window.CSS&&CSS.escape?CSS.escape(id):id)+'"]');
  if(!card) return;
  if(motionOn()) card.classList.add("fresh");
  try{ card.scrollIntoView({block:"nearest", behavior:motionOn()?"smooth":"auto"}); }catch(e){}
}

function playQuestClear(title, rw, sub, onClose){
  var old=document.querySelector(".quest"); if(old) old.remove();
  var fromPct=rw.levelUp?0:rw.fromInto/EXP_PER_LEVEL*100, toPct=rw.into/EXP_PER_LEVEL*100;
  var sparks="";
  for(var k=0;k<14;k++){
    var a=k/14*Math.PI*2, d=90+(k%3)*38;
    sparks+='<i data-st="--x:'+Math.round(Math.cos(a)*d*1.8)+'px;--y:'+Math.round(Math.sin(a)*d*.55)+'px;--d:'+(k%4)*40+'ms"></i>';
  }
  var el=h('<div class="quest" role="status" aria-live="polite">'+
    '<div class="quest-band"><div class="quest-sparks" aria-hidden="true">'+sparks+'</div>'+
      '<div class="quest-kicker">MISSION COMPLETE</div>'+
      '<div class="quest-title">ミッション達成！</div>'+
      '<div class="quest-name">「'+escHtml(title)+'」</div>'+
      (sub?'<div class="quest-sub">'+escHtml(sub)+'</div>':'')+
      '<div class="quest-reward"><span class="quest-exp">EXP +'+rw.gain+'</span><span class="quest-bonus">'+rw.bonus+'</span></div>'+
      '<div class="quest-lv"><span>Lv.'+rw.level+'</span><span class="quest-bar"><b data-st="--from:'+fromPct+'%;--to:'+toPct+'%"></b></span><span>'+rw.into+'/'+EXP_PER_LEVEL+'</span></div>'+
      (rw.levelUp?'<div class="quest-up">LEVEL UP!　Lv.'+(rw.level-1)+' → Lv.'+rw.level+'</div>':'')+
    '</div></div>');
  var gone=false;
  function close(){ if(gone) return; gone=true; el.classList.add("out"); setTimeout(function(){ el.remove(); if(onClose) onClose(); }, 260); }
  el.onclick=close;
  document.body.appendChild(el);
  setTimeout(close, rw.levelUp?2600:2000);
}

/* 完了したカードを畳み、終わったら then() で描き直す。演出中はボタンを止めて二重処理を防ぐ */
function foldCard(card, then){
  if(card.classList.contains("clearing")) return;
  card.classList.add("clearing");
  card.querySelectorAll("button").forEach(function(b){ b.disabled=true; });
  var finished=false;
  function finish(){ if(finished) return; finished=true; then(); }
  setTimeout(function(){
    card.style.height=card.offsetHeight+"px";
    card.offsetHeight; // 高さを確定させてから畳む
    card.classList.add("folding");
    setTimeout(finish, 320);
  }, 700);
  setTimeout(finish, 1600); // 念のための保険（タブが裏に回ってタイマーが遅れた場合など）
}

