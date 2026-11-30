/* LUNMONT 全站语言层：任意页面选 ES，自动套用 /i18n/es.json。
   首页已有 #langSwitch，本脚本只补语言条，不重复注入。 */
(function () {
  var KEY = 'lm_display_lang';
  var LANGS = ['en', 'zh', 'es'];
  var DICT = {};
  var OBSERVING = false;
  var timer = null;

  function read(key) { try { return localStorage.getItem(key) || ''; } catch (e) { return ''; } }
  function write(key, val) { try { localStorage.setItem(key, val); } catch (e) {} }

  function currentLang() {
    var q = '';
    try { q = (new URL(location.href).searchParams.get('lang') || '').toLowerCase().trim(); } catch (e) {}
    var l = q || read(KEY) || 'en';
    return LANGS.indexOf(l) >= 0 ? l : 'en';
  }

  function css() {
    if (document.getElementById('lmI18nCss')) return;
    var s = document.createElement('style');
    s.id = 'lmI18nCss';
    s.textContent = '.lm-lang{display:inline-flex;gap:4px;margin-left:12px;vertical-align:middle;letter-spacing:.04em}' +
      '.lm-lang button{padding:3px 7px;border:1px solid #4a382d;background:transparent;color:inherit;' +
      'font-size:11px;line-height:1.3;cursor:pointer;font-family:inherit}' +
      '.lm-lang button:hover{border-color:#c08b72}' +
      '.lm-lang button.on{background:#c08b72;color:#1e1512;border-color:#c08b72}';
    document.head.appendChild(s);
  }

  function go(lang) {
    write(KEY, lang);
    var u = new URL(location.href);
    if (lang === 'en') u.searchParams.delete('lang'); else u.searchParams.set('lang', lang);
    location.href = u.pathname + (u.search || '') + u.hash;
  }

  function switcher(lang) {
    if (document.getElementById('langSwitch') || document.getElementById('lmLangSwitch')) return;
    css();
    var box = document.createElement('span');
    box.className = 'lm-lang';
    box.id = 'lmLangSwitch';
    box.setAttribute('aria-label', 'Language / 语言 / Español');
    [['en', 'EN'], ['zh', '中文'], ['es', 'ES']].forEach(function (pair) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = pair[1];
      b.dataset.lang = pair[0];
      if (pair[0] === lang) b.className = 'on';
      b.onclick = function () { go(pair[0]); };
      box.appendChild(b);
    });
    var host = document.querySelector('nav .links') || document.querySelector('nav') ||
               document.querySelector('header') || document.body;
    host.insertBefore(box, host.firstChild);
  }

  function applyText(dict) {
    var skip = 'script,style,noscript,template,svg,[data-no-i18n],[data-content-key],[contenteditable="true"],#lmLangSwitch,#langSwitch';
    var isZh = currentLang() === 'zh';
    var cjk = /[\u4e00-\u9fff]/;
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: function (n) {
        var p = n.parentElement;
        if (!p || p.closest(skip)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    while (walker.nextNode()) {
      var node = walker.currentNode;
      var raw = node.nodeValue || '';
      var key = raw.trim();
      if (!key) continue;
      if (dict[key]) {
        var replacement = (raw.match(/^\s*/) || [''])[0] + dict[key] + (raw.match(/\s*$/) || [''])[0];
        if (node.nodeValue !== replacement) node.nodeValue = replacement;
      } else if (isZh && cjk.test(key) && key.indexOf('/') >= 0) {
        // 「English / 中文」双语同行节点：中文模式取中文段
        var parts = key.split(/\s*\/\s*/).filter(Boolean);
        var zhPart = null;
        for (var pi = parts.length - 1; pi >= 0; pi--) {
          if (cjk.test(parts[pi])) { zhPart = parts[pi]; break; }
        }
        if (zhPart && zhPart !== key) {
          node.nodeValue = (raw.match(/^\s*/) || [''])[0] + zhPart + (raw.match(/\s*$/) || [''])[0];
        }
      }
    }
    ['placeholder', 'title', 'aria-label', 'alt'].forEach(function (attr) {
      var nodes = document.querySelectorAll('[' + attr + ']');
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        if (el.closest(skip)) continue;
        var v = el.getAttribute(attr) || '';
        if (dict[v] && el.getAttribute(attr) !== dict[v]) el.setAttribute(attr, dict[v]);
      }
    });
    if (dict[document.title] && document.title !== dict[document.title]) document.title = dict[document.title];
    var m = document.querySelector('meta[name="description"]');
    if (m && dict[m.content] && m.content !== dict[m.content]) m.content = dict[m.content];
    var og = document.querySelector('meta[property="og:description"]');
    if (og && dict[og.content] && og.content !== dict[og.content]) og.content = dict[og.content];
  }

  function observe() {
    if (OBSERVING || !window.MutationObserver) return;
    OBSERVING = true;
    new MutationObserver(function () {
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () { applyText(DICT); }, 120);
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  function init() {
    var lang = currentLang();
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : lang;
    switcher(lang);
    // 2026-11-30：中文/西语都走各自词典；英文是源语言无需翻译。
    var DICT_URL = lang === 'es' ? '/i18n/es.json?v=20261130c'
                 : lang === 'zh' ? '/i18n/zh.json?v=20261130c' : '';
    if (!DICT_URL) return;
    fetch(DICT_URL, { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : {}; })
      .then(function (d) {
        DICT = (d && d.strings) || {};
        applyText(DICT);
        observe();
      })
      .catch(function () {});
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
