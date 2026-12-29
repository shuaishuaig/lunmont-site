/* LUNMONT 全站语言层：任意页面选非英文语言，自动套用 /i18n/<lang>.json。
   2026-12-04 多语言全量：en/zh/es + 阿/葡/俄/日/韩/德/法/印尼/越/泰/马来/菲/意。
   2026-12-29 修复语言不对标：
   ① 字典文件历史上以 base64 存储（GitHub Contents 链路），r.json() 必败导致
      所有非英文语言回译从未生效——改为容错解析（JSON 失败再 base64 解码）。
   ② zh 不再跳过：/i18n/zh.json 以英文源文为键做中文回译，静态页中文模式对标。
   首页已有 #langSwitch，本脚本不重复注入语言条。 */
(function () {
  var KEY = 'lm_display_lang';
  var LANGS = [
    ['en', 'English'], ['zh', '中文'], ['es', 'Español'], ['ar', 'العربية'],
    ['pt', 'Português'], ['ru', 'Русский'], ['ja', '日本語'], ['ko', '한국어'],
    ['de', 'Deutsch'], ['fr', 'Français'], ['id', 'Bahasa Indonesia'],
    ['vi', 'Tiếng Việt'], ['th', 'ไทย'], ['ms', 'Bahasa Melayu'],
    ['fil', 'Filipino'], ['it', 'Italiano']
  ];
  var CODES = LANGS.map(function (p) { return p[0]; });
  var RTL = ['ar'];
  var DICT = {};
  var OBSERVING = false;
  var timer = null;

  function read(key) { try { return localStorage.getItem(key) || ''; } catch (e) { return ''; } }
  function write(key, val) { try { localStorage.setItem(key, val); } catch (e) {} }

  function currentLang() {
    var q = '';
    try { q = (new URL(location.href).searchParams.get('lang') || '').toLowerCase().trim(); } catch (e) {}
    var l = q || read(KEY) || 'en';
    return CODES.indexOf(l) >= 0 ? l : 'en';
  }

  function css() {
    if (document.getElementById('lmI18nCss')) return;
    var s = document.createElement('style');
    s.id = 'lmI18nCss';
    s.textContent = '.lm-lang{display:inline-flex;gap:4px;margin-left:12px;vertical-align:middle;letter-spacing:.04em}' +
      '.lm-lang select{padding:3px 6px;border:1px solid #4a382d;background:transparent;color:inherit;' +
      'font-size:11px;line-height:1.3;cursor:pointer;font-family:inherit;max-width:150px;border-radius:0}';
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
    box.setAttribute('aria-label', 'Language / 语言');
    var sel = document.createElement('select');
    LANGS.forEach(function (pair) {
      var o = document.createElement('option');
      o.value = pair[0];
      o.textContent = pair[1];
      if (pair[0] === lang) o.selected = true;
      sel.appendChild(o);
    });
    sel.onchange = function () { go(sel.value); };
    box.appendChild(sel);
    var host = document.querySelector('nav .links') || document.querySelector('nav') ||
               document.querySelector('header') || document.body;
    host.insertBefore(box, host.firstChild);
  }

  function parseDict(text) {
    if (!text) return {};
    try { return JSON.parse(text); } catch (e) {}
    // base64 存量兼容：解码后再试一次 JSON
    try {
      var bin = atob(text.replace(/\s+/g, ''));
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return JSON.parse(new TextDecoder('utf-8').decode(bytes));
    } catch (e2) { return {}; }
  }

  function applyText(dict) {
    var skip = 'script,style,noscript,template,svg,[data-no-i18n],[data-content-key],[contenteditable="true"],#lmLangSwitch,#langSwitch';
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
      if (!key || !dict[key]) continue;
      var replacement = (raw.match(/^\s*/) || [''])[0] + dict[key] + (raw.match(/\s*$/) || [''])[0];
      if (node.nodeValue !== replacement) node.nodeValue = replacement;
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
    if (RTL.indexOf(lang) >= 0) document.documentElement.dir = 'rtl';
    switcher(lang);
    if (lang === 'zh') {
      // privacy/terms/return 的 .en 对照栏、blog 的 .zh 补充段、h1 双语副题：
      // 中文模式下正文已被回译成中文，再显示对照块就是重复内容——隐藏。
      // 英文及其它语言模式保持原有双语并排布局，不受影响。
      var st = document.createElement('style');
      st.id = 'lmZhDedup';
      st.textContent = '.en{display:none!important}p.zh{display:none!important}' +
        'section{grid-template-columns:1fr!important}h1 small{display:none!important}';
      document.head.appendChild(st);
    }
    if (lang === 'en') return;
    // 字典文件小（几十 KB）且更新频繁：时间戳参数绕过 CDN 缓存，保证发布即生效
    fetch('/i18n/' + lang + '.json?t=' + Date.now(), { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.text() : ''; })
      .then(function (t) {
        var d = parseDict(t);
        DICT = (d && d.strings) || {};
        if (!Object.keys(DICT).length) return;
        // 2026-12-29 暴露给页面 JS（商城 chrome 拼接文案如「190 款产品」整节点匹配不到，
        // 由 shopT 渲染时直接查字典）：命中返回译文，未命中返回空串让调用方兜底。
        window.lmT = function (s) { return DICT[String(s || '').trim()] || ''; };
        applyText(DICT);
        observe();
        // 2026-12-29 通知页面 JS：字典就绪，拼接型文案（如「190 款产品」）需重渲染
        try { document.dispatchEvent(new Event('lm-dict-ready')); } catch (e) {}
      })
      .catch(function () {});
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
