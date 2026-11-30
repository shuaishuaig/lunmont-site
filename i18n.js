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
    var staticPage = !!document.querySelector('[data-ck]');

    /* ---- 2026-11-30 全站可编辑化：静态页走 D1 内容（编辑保存即时生效） ---- */
    if (staticPage) {
      var key = '';
      try { key = sessionStorage.getItem('lunmont_admin_key') || ''; } catch (e) {}
      var isAdmin = /[?&]admin=1/.test(location.search) && key;

      // 访客 zh/es：拉 D1 合并视图，data-ck 精确覆盖（优先于静态词典）
      // base/en：SSR 已把 D1 base 内容直出进 HTML，无需再动
      if (lang === 'zh' || lang === 'es') {
        fetch('/api/content?lang=' + lang, { credentials: 'same-origin' })
          .then(function (r) { return r.ok ? r.json() : {}; })
          .then(function (d) {
            var map = (d && d.content) || {};
            document.querySelectorAll('[data-ck]').forEach(function (el) {
              var k = el.getAttribute('data-ck');
              if (Object.prototype.hasOwnProperty.call(map, k)) el.textContent = map[k];
            });
            // 词典兜底：D1 没有的键（新页/漏灌）仍按静态词典翻译
            var DICT_URL2 = lang === 'es' ? '/i18n/es.json?v=20261130c' : '/i18n/zh.json?v=20261130c';
            fetch(DICT_URL2, { credentials: 'same-origin' })
              .then(function (r) { return r.ok ? r.json() : {}; })
              .then(function (dd) { DICT = (dd && dd.strings) || {}; applyText(DICT); observe(); })
              .catch(function () {});
          })
          .catch(function () {});
      } else {
        // base/en 访客也拉一次词典兜底（SSR 未覆盖的新键）
        var needDict = !/[?&]admin=1/.test(location.search) || !isAdmin;
        if (needDict) {
          fetch('/i18n/zh.json?v=20261130c', { credentials: 'same-origin' })
            .then(function (r) { return r.ok ? r.json() : {}; })
            .then(function (dd) { DICT = (dd && dd.strings) || {}; observe(); })
            .catch(function () {});
        }
      }

      if (isAdmin) setupStaticEditor();
      return;
    }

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

  /* ---- 静态页可视化编辑条（首页自带 #editBar，不走这里） ---- */
  function setupStaticEditor() {
    var s = document.createElement('style');
    s.textContent = '.lm-editbar{position:fixed;bottom:0;left:0;right:0;z-index:99999;display:flex;' +
      'align-items:center;gap:10px;padding:9px 14px;background:#1e1512;color:#e8ddc9;' +
      'font:13px/1.4 system-ui,sans-serif;border-top:2px solid #c08b72;flex-wrap:wrap}' +
      '.lm-editbar button{padding:6px 14px;border:1px solid #c08b72;background:#c08b72;color:#1e1512;' +
      'cursor:pointer;font-size:12px;border-radius:4px}' +
      '.lm-editbar button.ghost{background:transparent;color:#e8ddc9}' +
      '.lm-editbar select{padding:4px 6px;background:#2a1e18;color:#e8ddc9;border:1px solid #4a382d}' +
      '.lm-editbar .st{font-size:12px;color:#9c8577;min-width:120px}' +
      '[data-ck][contenteditable="true"]{outline:1px dashed #c08b72;outline-offset:2px;min-height:1em}' +
      '[data-ck][contenteditable="true"]:focus{outline:2px solid #d9a441;background:rgba(217,164,65,.06)}';
    document.head.appendChild(s);
    var bar = document.createElement('div');
    bar.className = 'lm-editbar';
    bar.innerHTML = '<b>静态页编辑</b>' +
      '<label>编辑语言 <select id="lmEditLang"><option value="base">基础（原版）</option>' +
      '<option value="zh">中文</option><option value="es">Español</option></select></label>' +
      '<button type="button" id="lmSave">保存文案</button>' +
      '<button type="button" class="ghost" id="lmCancel">放弃修改</button>' +
      '<span class="st" id="lmSt"></span>';
    document.body.appendChild(bar);
    var BASELINE = snapshotStatic();
    var sel = bar.querySelector('#lmEditLang');
    var st = bar.querySelector('#lmSt');
    function snapshotStatic() {
      var c = {};
      document.querySelectorAll('[data-ck]').forEach(function (el) {
        c[el.getAttribute('data-ck')] = (el.innerText || '').replace(/\r/g, '').trim();
      });
      return c;
    }
    function setEditable(on) {
      document.querySelectorAll('[data-ck]').forEach(function (el) {
        if (on) { el.setAttribute('contenteditable', 'true'); el.setAttribute('spellcheck', 'false'); }
        else { el.removeAttribute('contenteditable'); }
      });
    }
    function loadLang(loc) {
      st.textContent = '读取 ' + loc + ' 文案…';
      fetch('/api/content?lang=' + encodeURIComponent(loc), { credentials: 'same-origin' })
        .then(function (r) { return r.ok ? r.json() : {}; })
        .then(function (d) {
          var map = (d && d.content) || {};
          document.querySelectorAll('[data-ck]').forEach(function (el) {
            var k = el.getAttribute('data-ck');
            if (Object.prototype.hasOwnProperty.call(map, k)) el.textContent = map[k];
          });
          BASELINE = snapshotStatic();
          st.textContent = '已载入 ' + loc + '，直接点文字修改';
        })
        .catch(function () { st.textContent = '读取失败'; });
    }
    setEditable(true);
    sel.onchange = function () { loadLang(sel.value); };
    bar.querySelector('#lmSave').onclick = function () {
      var content = snapshotStatic();
      if (!Object.keys(content).length) { st.textContent = '无可保存内容'; return; }
      st.textContent = '保存中…';
      fetch('/api/content?lang=' + encodeURIComponent(sel.value), {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': (function () { try { return sessionStorage.getItem('lunmont_admin_key') || ''; } catch (e) { return ''; } })() },
        body: JSON.stringify({ content: content, note: '静态页可视化编辑' })
      }).then(function (r) {
        return r.json().then(function (b) { return { s: r.status, b: b }; });
      }).then(function (res) {
        if (res.s === 401) { st.textContent = '密钥失效，请重新登录 /admin.html'; return; }
        if (res.s !== 200 || !res.b.ok) { st.textContent = '保存失败：' + (res.b.error || res.s); return; }
        BASELINE = snapshotStatic();
        st.textContent = '已保存 ' + res.b.saved + ' 键（' + sel.value + '），访客刷新即生效';
      }).catch(function () { st.textContent = '网络异常'; });
    };
    bar.querySelector('#lmCancel').onclick = function () { loadLang(sel.value); };
    window.addEventListener('beforeunload', function (e) {
      var now = snapshotStatic(), diff = false;
      for (var k in now) { if (BASELINE[k] !== now[k]) { diff = true; break; } }
      if (diff) { e.preventDefault(); e.returnValue = ''; }
    });
    st.textContent = '可视化编辑中：直接点页面文字修改';
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
