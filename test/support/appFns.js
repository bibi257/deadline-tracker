// 画面のスクリプト（app-*.js と app.js）は、読み込むと画面を作ってしまう。そこでテストでは、必要な関数だけをソースから取り出して、
// 偽の画面まわり（store・db・fetch・confirm など）を渡した vm の中で動かす。
// 取り出しは、ファイルごとに行頭から探す（ファイルをまたいで同じ名前があれば、ここで気づける）。
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { APP_SCRIPTS } from '../../scripts/build.mjs';

// 画面に依存しない計算は app-calc.js（DTCalc）、WebClass の CSV は webclass-import.js（DTWebClass）。どちらも即時関数で、名前を1つだけ出す
const CALC_SRC = readFileSync(new URL('../../js/app-calc.js', import.meta.url), 'utf8');
// 取り出しの対象：上の2つ以外の画面のスクリプト（読み込み順。名前はファイルどうしで共有する）
const FILES = APP_SCRIPTS
  .filter((name) => name !== 'js/app-calc.js' && name !== 'js/webclass-import.js')
  .map((name) => ({ name, src: readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8') }));

/** 画面のスクリプト（app-*.js と app.js）の中身を、読む順に1つの文字列にする。文字列で確かめるテストに使う */
export function appSourceAll() {
  return APP_SCRIPTS
    .filter((name) => name === 'js/app.js' || name.startsWith('js/app-'))
    .map((name) => readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8'))
    .join('\n');
}

/** 見つかった場所（ファイル・行頭の位置）。見つからない・2つ以上あるときは、どのファイルかを付けて例外にする */
function locate(found, what) {
  if (found.length === 0) throw new Error(`画面のスクリプトに ${what} が見つかりません`);
  if (found.length > 1) throw new Error(`画面のスクリプトに ${what} が ${found.length} つあります（${found.map((x) => x.file).join('、')}）`);
  return found[0];
}

/**
 * 行頭から始まる関数 `function name(...){ ... }` を探し、ソース（と、そのファイル名）を返す。
 * 終わりの位置は、`}` を1つずつ候補にして「そこまでを構文として読めるか」で決める（最初に読めた所が、その関数の終わり）。
 * 途中の `}` で切ると波かっこが閉じず必ず読めないので、書き方（1行で書く・閉じの } を行頭に置かない）が変わっても壊れない。
 * 取り出せなければ（見つからない・最後まで読めない）例外にする
 */
function findFunction(name) {
  const marker = `\nfunction ${name}(`;
  const found = [];
  for (const { name: file, src } of FILES) {
    for (let at = src.indexOf(marker); at >= 0; at = src.indexOf(marker, at + 1)) found.push({ file, src, start: at + 1 });
  }
  const { file, src, start } = locate(found, `function ${name}`);
  for (let end = src.indexOf('}', start); end >= 0; end = src.indexOf('}', end + 1)) {
    const code = src.slice(start, end + 1);
    try {
      new vm.Script(code); // 読めなければ SyntaxError
    } catch {
      continue;
    }
    return { file, code };
  }
  throw new Error(`${file} の ${name} の終わりが見つかりません`);
}

/** 行頭から始まる関数のソースを返す（findFunction の中身だけ） */
export function extractFunction(name) {
  return findFunction(name).code;
}

/** 行頭から始まる、1行の定数 `var NAME=...;` のソースと、そのファイル名 */
function findVar(name) {
  const re = new RegExp(`\\nvar ${name}=[^\\n]*;[ \\t]*(?=\\n)`, 'g');
  const found = [];
  for (const { name: file, src } of FILES) {
    for (const m of src.matchAll(re)) found.push({ file, code: m[0].slice(1) });
  }
  const { file, code } = locate(found, `1行の var ${name}=...;`);
  new vm.Script(code); // 読めなければ SyntaxError
  return { file, code };
}

/** 行頭から始まる、1行の定数 `var NAME=...;` のソースを返す */
export function extractVar(name) {
  return findVar(name).code;
}

/**
 * 指定した関数（と、vars に指定した1行の定数）だけを、globals を渡した vm の中に読み込んで、その globals（コンテキスト）を返す。
 * 読み込んだ名前が関数として定義されていることも確かめる（取り出し範囲を誤ると、ここで失敗する）
 */
export function loadAppFunctions(names, globals = {}, vars = []) {
  const ctx = vm.createContext({ Date, Math, JSON, Object, Array, String, Number, Promise, setTimeout, clearTimeout, ...globals });
  // app-calc.js を同じコンテキストで読む（偽の Date などもそのまま効く）。画面のスクリプトと同じく、計算の関数は DTCalc から受け取る
  vm.runInContext(CALC_SRC, ctx, { filename: 'js/app-calc.js' });
  const calc = ctx.DTCalc || ctx.window?.DTCalc; // 偽の window を渡したテストでは、そちらに付く
  for (const k of Object.keys(calc)) if (!(k in globals)) ctx[k] = calc[k];
  for (const v of vars) {
    const { file, code } = findVar(v);
    vm.runInContext(code, ctx, { filename: `${file}:var ${v}` });
  }
  for (const n of names) {
    if (Object.hasOwn(calc, n)) continue; // app-calc.js から受け取り済み
    const { file, code } = findFunction(n);
    vm.runInContext(code, ctx, { filename: `${file}:${n}` });
    if (typeof ctx[n] !== 'function') throw new Error(`${file} の ${n} を関数として読み込めませんでした`);
  }
  return ctx;
}
