// テスト用の軽量 HTML パーサー＆ミニ DOM（外部依存 0 を維持しながら合成 HTML をアダプターへ通すため）。
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function decodeEntities(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function parseAttrs(raw) {
  const attrs = Object.create(null);
  const re = /([A-Za-z_:][A-Za-z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(raw))) {
    attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

function matchSimple(el, part) {
  if (!el || el.nodeType !== 1) return false;
  let rest = part.trim();
  if (!rest) return false;
  const tagM = /^([A-Za-z][A-Za-z0-9_-]*)/.exec(rest);
  if (tagM) {
    if (el.tagName !== tagM[1].toUpperCase()) return false;
    rest = rest.slice(tagM[0].length);
  }
  while (rest.length) {
    if (rest.startsWith('#')) {
      const m = /^#([A-Za-z0-9_-]+)/.exec(rest);
      if (!m || el.getAttribute('id') !== m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith('.')) {
      const m = /^\.([A-Za-z0-9_-]+)/.exec(rest);
      const cls = (el.getAttribute('class') || '').split(/\s+/).filter(Boolean);
      if (!m || !cls.includes(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith('[')) {
      const m = /^\[([A-Za-z0-9_:-]+)(?:(\*?=)(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/.exec(rest);
      if (!m) return false;
      const name = m[1].toLowerCase();
      if (!(name in el.attrs)) return false;
      if (m[2]) {
        const expected = m[3] ?? m[4] ?? m[5] ?? '';
        const actual = el.attrs[name];
        if (m[2] === '=' && actual !== expected) return false;
        if (m[2] === '*=' && !actual.includes(expected)) return false;
      }
      rest = rest.slice(m[0].length);
    } else {
      return false;
    }
  }
  return true;
}

function matchSelector(el, selector) {
  const parts = selector.trim().split(/\s+/);
  if (!matchSimple(el, parts[parts.length - 1])) return false;
  let cur = el.parent;
  for (let i = parts.length - 2; i >= 0; i--) {
    while (cur && !matchSimple(cur, parts[i])) cur = cur.parent;
    if (!cur) return false;
    cur = cur.parent;
  }
  return true;
}

function makeNodeList(items) {
  const api = {
    item(i) {
      return i >= 0 && i < items.length ? items[i] : null;
    },
    forEach(fn, thisArg) {
      items.forEach(fn, thisArg);
    },
    [Symbol.iterator]() {
      return items[Symbol.iterator]();
    },
  };
  return new Proxy(api, {
    get(target, prop) {
      if (prop === 'length') return items.length;
      if (typeof prop === 'string' && /^(0|[1-9]\d*)$/.test(prop)) {
        return items[Number(prop)];
      }
      if (prop in target) {
        const val = target[prop];
        return typeof val === 'function' ? val.bind(target) : val;
      }
      return undefined;
    },
    has(target, prop) {
      if (prop === 'length') return true;
      if (typeof prop === 'string' && /^(0|[1-9]\d*)$/.test(prop)) {
        return Number(prop) < items.length;
      }
      return prop in target;
    },
    ownKeys(target) {
      return [...items.map((_, i) => String(i)), ...Reflect.ownKeys(target)];
    },
  });
}

function makeElement(tag, attrs, parent) {
  const rawChildren = [];
  const childNodes = makeNodeList(rawChildren);
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attrs,
    parent,
    childNodes,
    _appendChild(node) {
      rawChildren.push(node);
    },
    getAttribute(name) {
      const k = String(name).toLowerCase();
      return k in attrs ? attrs[k] : null;
    },
    get textContent() {
      return rawChildren.map((c) => c.textContent).join('');
    },
    querySelectorAll(sel) {
      const selectors = sel.split(',').map((s) => s.trim()).filter(Boolean);
      const out = [];
      const visit = (node) => {
        for (const child of node.childNodes) {
          if (child.nodeType !== 1) continue;
          if (selectors.some((s) => matchSelector(child, s))) out.push(child);
          visit(child);
        }
      };
      visit(this);
      return makeNodeList(out);
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
  };
  return el;
}

export function parseMiniHtml(html, url = 'https://webclass.example.invalid/') {
  const root = makeElement('document', Object.create(null), null);
  root.nodeType = 9;
  root.URL = url;
  root.baseURI = url;
  const stack = [root];
  const src = String(html || '').replace(/<!--[\s\S]*?-->/g, '');
  const tokenRe = /<(\/?)([A-Za-z][A-Za-z0-9:-]*)([^>]*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = tokenRe.exec(src))) {
    const parent = stack[stack.length - 1];
    if (m[5] !== undefined) {
      const text = decodeEntities(m[5]);
      parent._appendChild({ nodeType: 3, textContent: text, parent });
      continue;
    }
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    const selfClose = m[4] === '/' || VOID_TAGS.has(tag);
    if (closing) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName === tag.toUpperCase()) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const el = makeElement(tag, parseAttrs(m[3] || ''), parent);
    parent._appendChild(el);
    if (!selfClose) stack.push(el);
  }
  return root;
}
