// LUNMONT site worker: static assets + products/content APIs backed by D1.
// Writes (POST/DELETE) require header X-Admin-Key matching D1 settings.admin_key.
//
// 管理入口（2026-11-13）：首页不再有「管理模式」链接，改为 /admin 登录页。
// 关键：门禁在服务端 —— 所有写接口不论走哪个前端都先过 checkAdmin，
// 前端登录只决定「能不能拿到输入框」，绝不承担鉴权职责。

// build-tag: 2026-12-31 d1-kv-stale-guard
const MAX_IMAGE = 700000; // dataURL char cap, keeps request body < 1MiB
const MAX_CONTENT_VALUE = 4000;

// products：去重键 ukey 是业务主键（sku 优先，其次 名称+分类），配合唯一索引保证
// 「同一产品反复发布只会更新、不会多出一条」。image 只是内容，绝不能拿来当判重依据
// ——dataURL 每次压缩字节都不同，按 image 判重必然重复。
const SCHEMA = `CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  category TEXT DEFAULT '',
  image TEXT NOT NULL,
  sku TEXT DEFAULT '',
  ukey TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
)`;
// ⚠️ SQLite 限制：ALTER TABLE ADD COLUMN 不允许非常量默认值（datetime('now') 会直接报错），
// 所以补列一律不带默认值；新建表才用 DEFAULT (datetime('now'))。
const PRODUCTS_DDL = [
  "ALTER TABLE products ADD COLUMN sku TEXT DEFAULT ''",
  "ALTER TABLE products ADD COLUMN ukey TEXT DEFAULT ''",
  "ALTER TABLE products ADD COLUMN updated_at TEXT",
  // 变体分组：同一产品不同花色/颜色共用一个 parent_sku（= 产品卡键）。
  // 空串表示「独立成卡」（老数据行为，绝不改变已有卡片数量）。
  "ALTER TABLE products ADD COLUMN parent_sku TEXT DEFAULT ''",
  // 色点两色 + 是否双色纹路（碎花/豹纹/条纹）。由 tools/_extract_sku_colors.py 从产品图实测得出，
  // 前端色点模式直接吃这三个值，不再靠色名猜色。
  "ALTER TABLE products ADD COLUMN color TEXT DEFAULT ''",
  "ALTER TABLE products ADD COLUMN color2 TEXT DEFAULT ''",
  "ALTER TABLE products ADD COLUMN pattern INTEGER DEFAULT 0",
  // 分类归纳（tools/_gen_site_taxonomy.py 产物）：一张卡 = 一个产品，
  // 四个维度都是卡级属性，所以同 parent_sku 的行写相同的值。
  "ALTER TABLE products ADD COLUMN material TEXT DEFAULT ''",
  "ALTER TABLE products ADD COLUMN size_type TEXT DEFAULT ''",
  // styles 是多值（几何+镶钻），逗号分隔存储；查询一律在应用层 split，不做 SQL LIKE
  "ALTER TABLE products ADD COLUMN styles TEXT DEFAULT ''",
  "ALTER TABLE products ADD COLUMN family TEXT DEFAULT ''",
  // 商城价格（USD，两位小数用 REAL 存）。0 = 未定价（前端显示「询价」，购物车拒加）。
  "ALTER TABLE products ADD COLUMN price REAL DEFAULT 0",
  // 批发档价格：/products/prices 与批发客价格覆盖都写读此列，
  // 但历史迁移从未建过它（products_v6 只加了 price）→ D1_ERROR: no such column。
  // 必须补进 DDL 并 bump 迁移键，否则老库永远缺列（2026-11-26 修复）。
  "ALTER TABLE products ADD COLUMN price_wholesale REAL DEFAULT 0"
];
const PRODUCTS_MIGRATION_KEY = 'products_v7';
let productsReady = false;

// 稳定业务键：有 sku 用 sku（产品改了名/换了图也认得出来），否则用 名称+分类。
// 归一化必须与迁移回填共用同一个函数，否则回填出来的键和运行时算的对不上=白填。
function productKey(p) {
  const sku = String((p && p.sku) || '').trim().toLowerCase();
  if (sku) return 'sku:' + sku.slice(0, 80);
  const norm = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const name = norm(p && p.name).slice(0, 120);
  const cat = norm(p && p.category).slice(0, 60);
  return 'nm:' + name + '|' + cat;
}

// 图片 URL 键：只对 http(s) 图有效（dataURL 每次压缩都不一样，绝不能当键）。
// 用途是「历史行过渡」——老 149 行没有 sku，且名称+分类大量重名，
// 只有图片 URL 是逐行唯一的，用它当历史键才不会把多行压成一个键。
function imageKey(image) {
  const s = String(image || '').trim();
  if (!/^https?:\/\//i.test(s)) return '';
  return 'img:' + s.replace(/[?#].*$/, '').replace(/\s+/g, '').toLowerCase().slice(0, 200);
}

// 老行（无 ukey）的回填键：优先图片 URL，其次 名称+分类
function backfillKey(p) {
  return imageKey(p && p.image) || productKey(p);
}

// 「接管」候选键：带 sku 发布时新键查不到，就用这些老键找同一条历史行，
// 找到就地改写键，绝不新增。顺序=图片优先（唯一性最强），再名称+分类。
function adoptKeys(item) {
  const out = [];
  const img = imageKey(item.image);
  if (img) out.push(img);
  const nm = productKey({ name: item.name, category: item.category });
  if (out.indexOf(nm) < 0) out.push(nm);
  return out;
}

const CONTENT_SCHEMA = `CREATE TABLE IF NOT EXISTS site_content (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '',
  updated_at TEXT DEFAULT (datetime('now'))
)`;

// 2026-11-22 SEO：产品英文内容独立表。绝不给 products 加列——cleanProduct/upsertMany
// 是全列写入，加了列却不在写入清单里会被每次发布清零（项目铁律）。独立表按 sku 关联，
// 后台产品编辑（name/category/image/price）照旧，SEO 文案单独维护、互不干扰。
const PRODUCT_SEO_SCHEMA = `CREATE TABLE IF NOT EXISTS product_seo (
  sku TEXT PRIMARY KEY,
  name_en TEXT DEFAULT '',
  name_zh TEXT DEFAULT '',
  slug TEXT DEFAULT '',
  description_en TEXT DEFAULT '',
  updated_at TEXT DEFAULT (datetime('now'))
)`;

const SETTINGS_SCHEMA = `CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
)`;

/* ================= 区块布局（2026-11-26） =================
   首页 7 个内置区块（data-block）的排序/显隐 + 自定义区块（模板化，纯文字+可选链接，
   不开 HTML 注入口子）。布局存 settings.layout_json；自定义区块的**文字内容**走
   /api/content 链路（cx_ 前缀 key），这里只存结构。访客 GET 公开可读，写需 admin。 */
const LAYOUT_V = 1;
const BUILTIN_BLOCKS = ['nav', 'hero', 'stats', 'products', 'admin', 'contact', 'footer'];
// locked：不可隐藏也不可删除（导航/产品/联系/页脚是功能骨架，admin 区是上架入口）
const LOCKED_BLOCKS = ['nav', 'products', 'contact', 'footer'];
const LAYOUT_TYPES = {
  cta: ['title', 'sub', 'btn', 'link'],
  feature: ['title', 'sub', 'text', 'btn', 'link'],
  faq: ['title', 'q1', 'a1', 'q2', 'a2', 'q3', 'a3'],
  trust: ['title', 'i1', 'i2', 'i3', 'i4'],
};
const CUSTOM_ID_RE = /^x[0-9a-z]{3,12}$/;

// 归一化校验：非法返回 null（调用方 400）。宽容缺省：order 缺项由前端按默认补齐。
function cleanLayout(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const custom = raw.custom && typeof raw.custom === 'object' && !Array.isArray(raw.custom)
    ? raw.custom : {};
  const ckeys = Object.keys(custom);
  if (ckeys.length > 12) return null;
  const outCustom = {};
  for (const id of ckeys) {
    if (!CUSTOM_ID_RE.test(id)) return null;
    const blk = custom[id];
    if (!blk || typeof blk !== 'object' || Array.isArray(blk)) return null;
    const type = String(blk.type || '');
    const allowed = LAYOUT_TYPES[type];
    if (!allowed) return null;
    // 字段是嵌套对象 {type, fields:{title:…}}（与前端 draftLayout.custom 同形）
    const fieldsIn = blk.fields && typeof blk.fields === 'object' && !Array.isArray(blk.fields)
      ? blk.fields : {};
    const fields = {};
    for (const f of Object.keys(fieldsIn)) {
      if (allowed.indexOf(f) < 0) return null;   // 多余字段直接拒绝，防止塞任意数据
      const v = String(fieldsIn[f] == null ? '' : fieldsIn[f]).slice(0, f === 'link' ? 300 : 600);
      if (f === 'link' && v && !/^(https:\/\/[^\s"]+|\/[^\s"]*|#[\w-]{1,60})$/.test(v)) return null;
      fields[f] = v;
    }
    outCustom[id] = { type, fields };
  }
  const orderIn = Array.isArray(raw.order) ? raw.order : [];
  const order = [];
  const seen = new Set();
  for (const x of orderIn) {
    const id = String(x || '');
    if (BUILTIN_BLOCKS.indexOf(id) < 0 && !outCustom[id]) return null;
    if (seen.has(id)) return null;
    seen.add(id); order.push(id);
  }
  // 内置区块缺失 = 隐藏该区块（锁定骨架除外，绝不隐藏）；统一补齐避免两侧口径分叉
  const hiddenIn = Array.isArray(raw.hidden) ? raw.hidden : [];
  const hidden = [];
  for (const x of hiddenIn) {
    const id = String(x || '');
    if (BUILTIN_BLOCKS.indexOf(id) < 0 && !outCustom[id]) return null;
    if (LOCKED_BLOCKS.indexOf(id) >= 0) continue;  // 锁定区块忽略隐藏请求，不整体拒绝
    if (seen.has(id) && hidden.indexOf(id) < 0) hidden.push(id);
  }
  for (const b of BUILTIN_BLOCKS) {
    if (!seen.has(b)) { order.push(b); if (LOCKED_BLOCKS.indexOf(b) < 0 && hidden.indexOf(b) < 0) hidden.push(b); }
  }
  return { v: LAYOUT_V, order, hidden, custom: outCustom };
}

async function readLayout(env) {
  const raw = await readSetting(env, 'layout_json');
  if (!raw) return null;
  try { return cleanLayout(JSON.parse(raw)); } catch { return null; }
}

// 内容版本：page/locale 从第一版就留列，避免以后加双语要做全量数据迁移。
// 每次保存生成一版完整快照；回滚 = 把某历史版写回 site_content 并再记一版。
const VERSIONS_SCHEMA = `CREATE TABLE IF NOT EXISTS content_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  page TEXT NOT NULL DEFAULT 'home',
  locale TEXT NOT NULL DEFAULT 'zh',
  version INTEGER NOT NULL,
  content_json TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT 'admin',
  created_at TEXT DEFAULT (datetime('now'))
)`;
const PAGE = 'home';
// 'base' = 历史单语主表（site_content），保持兼容：老工具不传 lang 时行为完全不变。
// en/zh/es = 独立 i18n 行，编辑某语言绝不覆盖其它语言或主表原文。
// 2026-12-04 多语言全量：+13 语言（阿/葡/俄/日/韩/德/法/印尼/越/泰/马来/菲/意），
// 译文行同样存 site_content_i18n；缺行按 deriveLocaleValue 回退英文，绝不串语言。
const LOCALE = 'base';
const EXTRA_LOCALES = ['ar', 'pt', 'ru', 'ja', 'ko', 'de', 'fr', 'id', 'vi', 'th', 'ms', 'fil', 'it'];
const LOCALES = ['en', 'zh', 'es'].concat(EXTRA_LOCALES);
// 西语兜底译文：D1 没有 es 行时展示这里；管理员保存的 es 行优先。
const ES_CONTENT = {"nav_brand":"LUNMONT","nav_products":"Productos","nav_contact":"Contacto","hero_kicker":"ACCESORIOS PARA EL CABELLO · MAYOREO","hero_title":"Pinzas y accesorios para el cabello\nMayoreo desde Yiwu","hero_sub":"Pinzas de acetato · Mayoreo · OEM y ODM · Envío global","hero_cta":"Solicitar cotización","stat1_label":"Productos","stat2_num":"MOQ bajo","stat2_label":"Pedidos flexibles","stat3_num":"Exportación","stat3_label":"Exportación directa","products_kicker":"COLECCIONES","products_title":"Colecciones de productos","empty_text":"Aún no hay productos. Accede al «Modo administración» y sube las imágenes de tus productos para generar las tarjetas automáticamente.","admin_title":"Subir imágenes de productos","admin_hint":"Al seleccionar las imágenes se comprimen y se generan las tarjetas de producto automáticamente; puedes seleccionar varias y subirlas a la vez. El nombre del producto es opcional; la categoría determina la clasificación de la tarjeta.","contact_kicker":"CONTACTO","contact_title":"Pedidos personalizados y de mayoreo bienvenidos","contact_sub":"Yiwu Cenova Import and Export Co., Ltd. · Yiwu, Zhejiang","contact_email":"lunmontfa@gmail.com","footer_left":"© 2026 LUNMONT · Yiwu Cenova Import and Export Co., Ltd.","footer_right":"MAYOREO DE ACCESORIOS PARA EL CABELLO","seo_title":"Fabricante de pinzas y accesorios para el cabello | LUNMONT","seo_desc":"LUNMONT es un fabricante de pinzas y accesorios para el cabello de Yiwu que ofrece pinzas de acetato, pinzas de garra y pedidos de mayoreo personalizados con MOQ bajo. Solicita una cotización hoy.","filter_all":"Todos","form_title":"Enviar consulta","form_name":"Nombre","form_contact":"Correo electrónico o WhatsApp","form_msg":"Número de artículo, cantidad, puerto de destino","form_submit":"Enviar consulta","wa_btn":"Consultar por WhatsApp","wa_phone":"8618268820516","foot_about":"Sobre nosotros","foot_factory":"Fábrica","foot_certificates":"Certificaciones","foot_privacy":"Política de privacidad","foot_returns":"Devoluciones","foot_terms":"Términos del servicio"};
const I18N_SCHEMA = `CREATE TABLE IF NOT EXISTS site_content_i18n (
  locale TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL DEFAULT '',
  updated_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (locale, key)
)`;
let i18nReady = false;
async function ensureI18n(env) {
  if (i18nReady) return;
  await env.DB.prepare(I18N_SCHEMA).run();
  i18nReady = true;
}
function localeOf(request) {
  try {
    const u = new URL(request.url);
    const v = String(u.searchParams.get('lang') || u.searchParams.get('locale') || '').toLowerCase().trim();
    if (LOCALES.indexOf(v) >= 0) return v;
    if (v === 'base') return 'base';
  } catch (e) {}
  return LOCALE;
}
// 老数据多是「English / 中文」同行存放；没有该语言行时按此拆分兜底，
// 不写回主表、不改历史数据，只用于展示与编辑器的初始值。
function deriveLocaleValue(v, loc, key) {
  if (loc === 'base' || typeof v !== 'string') return v;
  const parts = v.split(/\s*\/\s*/).map(s => s.trim()).filter(Boolean);
  // 2026-11-30 修复：西语兜底只许用于 es；zh/en 单语值原样返回，
  // 否则中文页 hero 标题会显示西班牙语（ES_CONTENT 串语言 bug）。
  if (parts.length < 2) return loc === 'es' ? (ES_CONTENT[key] || v) : v;
  const cjk = /[\u4e00-\u9fff]/;
  let en = parts[0], zh = parts[parts.length - 1];
  if (cjk.test(en) && !cjk.test(zh)) { const t = en; en = zh; zh = t; }
  if (loc === 'zh') return zh;
  if (loc === 'es') return ES_CONTENT[key] || en;   // 兜底英文，绝不编造西语
  return en;
}

// 草稿：一份「未发布」的完整内容快照，按 page+locale 只存一行。
// 存草稿绝不写 site_content、绝不发版；只有 /content/publish 才把草稿写回线上并留版本。
const DRAFT_SCHEMA = `CREATE TABLE IF NOT EXISTS content_drafts (
  page TEXT NOT NULL DEFAULT 'home',
  locale TEXT NOT NULL DEFAULT 'zh',
  content_json TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  updated_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (page, locale)
)`;

// 文字样式覆盖层：每个文案字段可选一组白名单属性。
// 关键安全口径：绝不接受任意 CSS 字符串，只按属性白名单 + 值格式逐项校验，
// 前端也不拼 style 属性，而是生成一条 <style> 规则（不进 DOM 文本，不污染 innerText）。
const STYLES_SCHEMA = `CREATE TABLE IF NOT EXISTS content_styles (
  key TEXT PRIMARY KEY,
  css_json TEXT NOT NULL,
  updated_at TEXT DEFAULT (datetime('now'))
)`;

// 询盘：访客提交的采购意向。公开只写、管理模式可读/删。
// 防滥用：蜜罐字段（人类看不见，机器人会填）+ 长度截断 + 频率上限（同 IP 每小时）。
const INQUIRIES_SCHEMA = `CREATE TABLE IF NOT EXISTS inquiries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL DEFAULT '',
  contact TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL DEFAULT '',
  product TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  status TEXT DEFAULT 'new',
  admin_note TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now'))
)`;
// 2026-12-06 询盘管理增强（P0-2）：status(new/replied/archived) + admin_note 内部备注。
// ⚠️ 线上旧表已存在，CREATE IF NOT EXISTS 不会补列 —— 必须走 ALTER 常量默认值（SQLite 合法）。
const INQUIRIES_DDL = [
  "ALTER TABLE inquiries ADD COLUMN status TEXT DEFAULT 'new'",
  "ALTER TABLE inquiries ADD COLUMN admin_note TEXT DEFAULT ''"
];
let inquiriesReady = false;
async function ensureInquiries(env) {
  if (inquiriesReady) return;
  await env.DB.prepare(INQUIRIES_SCHEMA).run();
  for (const ddl of INQUIRIES_DDL) {
    try { await env.DB.prepare(ddl).run(); } catch (e) { /* 列已存在：忽略 */ }
  }
  inquiriesReady = true;
}

// ⚠️ 与前端 FONT_STACKS / ART_PRESETS 的 key 必须完全一致（改一处同步改另一处）。
// 只接受枚举 key；真正的 CSS 声明由前端常量表查表生成，服务端绝不接收任意 CSS 字符串，
// 任一非法属性/值 -> cleanStyles 返回 null -> 整个 POST 400，不会写入半套样式。
const FONT_KEYS = ['serif', 'songti', 'fangsong', 'kaiti', 'sans', 'heiti', 'yuanti', 'light',
  'georgia', 'times', 'helvetica', 'palatino', 'impact', 'script', 'mono', 'trebuchet'];
const ART_KEYS = ['shadow', 'glow', 'emboss', 'retro', 'stroke', 'hollow',
  'neon', 'outline', 'gold', 'rainbow'];
const STYLE_PROPS = {
  fontSize: v => Number.isInteger(Number(v)) && Number(v) >= 8 && Number(v) <= 120,
  fontWeight: v => ['300', '400', '500', '600', '700', '800'].indexOf(String(v)) >= 0,
  color: v => /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(String(v)) ||
              /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(?:,\s*(?:0|1|0?\.\d{1,3})\s*)?\)$/.test(String(v)),
  align: v => ['left', 'center', 'right'].indexOf(String(v)) >= 0,
  lineHeight: v => Number(v) >= 0.8 && Number(v) <= 2.5,
  letterSpacing: v => Number(v) >= -0.05 && Number(v) <= 0.5,
  fontFamily: v => FONT_KEYS.indexOf(String(v)) >= 0,
  fontStyle: v => ['normal', 'italic'].indexOf(String(v)) >= 0,
  textTransform: v => ['none', 'uppercase', 'lowercase', 'capitalize'].indexOf(String(v)) >= 0,
  textDecoration: v => ['none', 'underline', 'overline', 'line-through'].indexOf(String(v)) >= 0,
  art: v => ART_KEYS.indexOf(String(v)) >= 0
};

// AI 文案编辑：密钥只存 D1 settings，绝不进公开仓库；AI 只返回数据，永不返回代码。
// 品牌词库 / 历史语气样本 / 禁用词本机没有，就不硬编（文档禁止代理自己编文案素材）。
const AI_SYS_PROMPT = `你是网站文案编辑。输入包含页面 slug、语言 locale、若干字段（key / 中文名 / 当前文本 / 单条提示词 / maxLen 字数上限），以及一条全局提示词。
要求：
1. 给出 2 到 3 个互不相同、都可直接采用的改写方案。
2. 严格返回单个 JSON 对象，不要 HTML、Markdown、代码块围栏或解释文字。
3. 顶层结构只能是：{"candidates":[{"why":"一句话说明该方案","risk":"低或中或高","edits":{"<key>":"改写后的纯文本"}}]}
4. 每个 edits 的键只能来自给出的 key，值必须是纯文本字符串；没有提示词的字段保持原文并原样返回。
5. 每个字段值不得超过该字段的 maxLen（中文按字、英文按字符）；保持原文语言，不要编造公司名、电话、邮箱等事实信息。
6. 不要新增顶层键，不要返回数组以外形式的 candidates。`;

// 长度上限按字段类型封顶 + 原文长度自适应，不硬编码任何具体文案或 key 名。
function aiLimit(key, text) {
  const n = [...String(text || '')].length;
  let cap = 80;
  if (/(title|kicker|brand|num|cta|label)$/.test(key)) cap = 40;
  else if (/(sub|hint|desc|text)$/.test(key)) cap = 160;
  return Math.min(cap, Math.max(24, Math.ceil(n * 1.5) + 8));
}

// 只接受纯文本；含 HTML / 代码围栏 / 常见 Markdown 的值直接判非法（连带整个候选丢弃）。
function cleanAIText(v, limit) {
  if (typeof v !== 'string') return null;
  const s = v.replace(/\r/g, '').trim();
  if (/[<>]|```|\*\*|\]\(/.test(s)) return null;
  const chars = [...s];
  const truncated = chars.length > limit;
  return { text: truncated ? chars.slice(0, limit).join('') : s, truncated };
}

function normalizeCandidates(parsed, marks, rejects) {
  let p = parsed;
  // 容错：模型偶发回老的扁平格式 {key:text}，包成单候选，不让整次生成白跑
  if (p && !p.candidates && typeof p === 'object' && !Array.isArray(p) &&
      marks.some(m => typeof p[m.key] === 'string')) {
    p = { candidates: [{ why: '按提示词改写', risk: '低', edits: p }] };
  }
  const list = Array.isArray(p && p.candidates) ? p.candidates.slice(0, 3) : [];
  if (!list.length) { rejects.push('缺 candidates 数组'); return []; }
  const allowed = new Set(marks.map(m => m.key));
  const out = [];
  list.forEach((c, i) => {
    const tag = '候选' + (i + 1);
    if (!c || typeof c !== 'object' || Array.isArray(c)) { rejects.push(tag + ' 不是对象'); return; }
    const em = c.edits;
    if (!em || typeof em !== 'object' || Array.isArray(em)) { rejects.push(tag + ' 缺 edits 对象'); return; }
    const extra = Object.keys(em).filter(k => !allowed.has(k));
    if (extra.length) { rejects.push(tag + ' 含非白名单字段 ' + extra[0]); return; }
    const edits = [];
    let bad = false, truncated = false;
    for (const m of marks) {
      const lim = aiLimit(m.key, m.text);
      const v = Object.prototype.hasOwnProperty.call(em, m.key) ? em[m.key] : m.text;
      const r = cleanAIText(v, lim);
      if (!r) { rejects.push(tag + ' 字段 ' + m.key + ' 含标记/代码或非字符串'); bad = true; break; }
      truncated = truncated || r.truncated;
      edits.push({ key: m.key, before: m.text, after: r.text, maxLen: lim });
    }
    if (bad) return;
    const sig = edits.map(e => e.after).join('\u0001');
    if (out.some(o => o._sig === sig)) { rejects.push(tag + ' 与已有方案重复'); return; }
    out.push({
      id: 'c' + (i + 1),
      why: String(c.why || '方案 ' + (i + 1)).replace(/[<>]/g, '').slice(0, 120),
      risk: /^(低|中|高)$/.test(String(c.risk || '')) ? String(c.risk) : '低',
      truncated, edits, _sig: sig
    });
  });
  return out.map(o => {
    const copy = Object.assign({}, o);
    delete copy._sig;
    return copy;
  });
}

async function readAIConfig(env) {
  const r = await env.DB.prepare(
    "SELECT key, value FROM settings WHERE key IN ('ai_key','ai_base','ai_model')"
  ).all();
  const cfg = {};
  for (const row of (r.results || [])) cfg[row.key] = row.value;
  return cfg;
}

function parseAIJson(txt) {
  const t = (txt || '').trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  const m = t.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch (e) { return null; }
}

/* 中文改动自动同步 EN/ES：只翻本次变更的 key，绝不覆盖管理员手改的其它语言行。 */
const AUTO_SYNC_TARGETS = ['en', 'es'];
function zhSourceText(v, loc) {
  if (typeof v !== 'string') return '';
  const s = v.trim();
  if (!s) return '';
  const cjk = /[\u4e00-\u9fff]/;
  if (loc === 'zh') return cjk.test(s) ? s : '';
  if (loc === 'base') {
    // 老主表常是「English / 中文」同行；只取中文段作为翻译源
    if (!cjk.test(s)) return '';
    const parts = s.split(/\s*\/\s*/).map(x => x.trim()).filter(Boolean);
    const zh = parts.filter(x => cjk.test(x));
    return (zh.length ? zh.join(' / ') : s).slice(0, MAX_CONTENT_VALUE);
  }
  return '';
}
function cleanTranslatedValue(v) {
  if (typeof v !== 'string') return '';
  return v.replace(/[（(][^）)]*[\u4e00-\u9fff][^）)]*[）)]/g, '')
    .replace(/[\u4e00-\u9fff]+/g, '')
    .replace(/\s+\/+\s*$/g, '')
    .replace(/\s*([,.;:])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
async function aiTranslateChanged(cfg, changed, target) {
  const lang = target === 'en' ? 'English' : 'Spanish';
  const items = Object.keys(changed).map(k => ({ key: k, text: changed[k] }));
  let lastErr = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const sys = '你是外贸网站本地化译者。把输入 JSON 数组里的 text 翻成 ' + lang + '。' +
      '只输出一个 JSON 对象 {key:译文}，key 原样返回，不要 markdown、不要解释。' +
      '品牌 LUNMONT、邮箱、电话、网址、货号、数字代码、统一社会信用代码保持原样。' +
      '不要保留中文；换行写成反斜杠加 n；B2B 简洁自然。' +
      (attempt ? ' 上次输出不是合法 JSON，这次务必只输出合法 JSON 对象。' : '');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 45000);
    let resp, raw = '';
    try {
      resp = await fetch((cfg.ai_base || 'https://api.deepseek.com') + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.ai_key },
        body: JSON.stringify({
          model: cfg.ai_model || 'deepseek-chat',
          messages: [{ role: 'system', content: sys }, { role: 'user', content: JSON.stringify(items) }],
          temperature: 0.15, max_tokens: 4000
        }),
        signal: ctrl.signal
      });
      raw = await resp.text();
    } catch (e) {
      clearTimeout(timer);
      lastErr = String(e && e.message || e).slice(0, 120);
      continue;
    }
    clearTimeout(timer);
    if (!resp.ok) { lastErr = 'HTTP ' + resp.status; continue; }
    let content = '';
    try { content = (JSON.parse(raw).choices[0].message.content) || ''; } catch (e) { content = raw; }
    const parsed = parseAIJson(content);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      lastErr = '译文不是 JSON 对象';
      continue;
    }
    const out = {};
    for (const k of Object.keys(changed)) {
      const v = cleanTranslatedValue(parsed[k]);
      if (v) out[k] = v.slice(0, MAX_CONTENT_VALUE);
    }
    if (Object.keys(out).length) return out;
    lastErr = '译文全为空';
  }
  throw new Error(lastErr || 'translation failed');
}
async function autoSyncTranslations(env, loc, before, after) {
  const changed = {};
  for (const k of Object.keys(after || {})) {
    if ((before || {})[k] === after[k]) continue;
    const src = zhSourceText(after[k], loc);
    if (src) changed[k] = src;
  }
  const keys = Object.keys(changed);
  if (!keys.length) return null;
  let cfg = {};
  try { cfg = await readAIConfig(env); } catch (e) { cfg = {}; }
  if (!cfg.ai_key) return { error: 'AI_NOT_CONFIGURED', keys: keys.length };
  const result = { source: loc, keys: keys.length };
  for (const target of AUTO_SYNC_TARGETS) {
    try {
      const map = await aiTranslateChanged(cfg, changed, target);
      await writeContentMap(env, map, target);
      const cur = await readContentMap(env, target);
      await saveVersion(env, Object.assign({}, cur, map), '中文修改自动同步 ' + target, target);
      result[target] = Object.keys(map).length;
    } catch (e) {
      result[target + 'Error'] = String(e && e.message || e).slice(0, 120);
    }
  }
  return result;
}

// Keep in sync with the [data-content-key] skeleton in index.html.
// First request after deploy seeds these idempotently; no console/DDL step needed.
const DEFAULT_CONTENT = {
  'nav_brand': 'LUNMONT',
  'nav_products': '产品展示',
  'nav_contact': '联系我们',
  'hero_kicker': 'HAIR ACCESSORIES · WHOLESALE',
  'hero_title': '以细节见质感的\n发夹与饰品批发',
  'hero_sub': 'LUNMONT（义乌市玥岑进出口有限公司）· 支持小批量起订与出口订单',
  'hero_cta': '获取产品目录',
  'stat1_label': '展示产品',
  'stat2_num': '小批量',
  'stat2_label': '灵活起订',
  'stat3_num': '出口',
  'stat3_label': '进出口直营',
  'products_kicker': 'COLLECTIONS',
  'products_title': '产品系列',
  'empty_text': '暂无产品，请稍后再看或直接联系我们。',
  'admin_title': '上传产品图片',
  'admin_hint': '选择图片后自动压缩并生成产品卡片，可多选一次上传多张。产品名选填，分类决定卡片归类。',
  'contact_kicker': 'CONTACT',
  'contact_title': '欢迎来样订制与批发合作',
  'contact_sub': '义乌市玥岑进出口有限公司 · 浙江义乌',
  'contact_email': 'lunmontfa@gmail.com',
  'footer_left': '© 2026 LUNMONT · 义乌市玥岑进出口有限公司',
  'footer_right': 'HAIR ACCESSORIES WHOLESALE',
  'filter_all': '全部',
  'form_title': '在线询盘 · Send Inquiry',
  'form_name': '姓名 / Name',
  'form_contact': '邮箱或 WhatsApp / Email or WhatsApp',
  'form_msg': '询盘内容（想询价的款号、数量、目的港）',
  'form_submit': '发送询盘 Send',
  'wa_btn': 'WhatsApp 咨询',
  // 2026-11-25 后台可编辑性：WhatsApp 号码（纯数字带国家码）不再写死在前端，
  // 首页加载时用本键重写 wa.me 链接；改号码 = 改文案，不用发版。
  'wa_phone': '8618268820516',
  'foot_about': '关于我们 About',
  'foot_factory': '工厂 Factory',
  'foot_certificates': '资质 Certificates',
  'foot_privacy': '隐私政策 Privacy',
  'foot_returns': '退换货 Returns',
  'foot_terms': '服务条款 Terms',
  'seo_title': 'LUNMONT — 发夹与饰品批发 | 义乌市玥岑进出口有限公司',
  'seo_desc': 'LUNMONT（义乌市玥岑进出口有限公司）— 发夹与饰品批发，支持小批量起订与出口订单。Yiwu Cenova Import and Export Co., Ltd.'
};

let contentReady = false;
// 建表只需一次：D1 每次 CREATE TABLE IF NOT EXISTS 都有往返开销，
// 不缓存会让 GET /api/styles 从 ~1s 变成 6s+。
let stylesReady = false;
async function ensureStyles(env) {
  if (stylesReady) return;
  await env.DB.prepare(STYLES_SCHEMA).run();
  stylesReady = true;
}

// products 迁移（只做一次，用 settings 标记位判定，避免每次冷启动都跑）。
// schema 版本沿革：taxonomy-v5（分类四列）→ products_v6（price）→ shop-checkout-v1（商城）。
// 版本号 = PRODUCTS_MIGRATION_KEY：每次要给 products 加列都必须升版本，
// 否则标记已存在 → 补列被跳过 → SELECT 新列报错 → 被 catch 成空数组（产品区整块消失且静默）。
// 步骤：建表 → 补列 → 按 productKey 回填 ukey → 尽力建唯一索引。
// ⚠️ 迁移里**绝不删数据**：历史重复只统计进 settings 供 /products/dedupe 预览，
// 真正删除必须人来显式调用（默认 dryRun）。删行放在自动迁移里=一次判重口径失误就清库。
async function ensureProducts(env) {
  if (productsReady) return;
  await ensureReadIndexes(env);
  await env.DB.prepare(SETTINGS_SCHEMA).run();
  const flag = await env.DB.prepare("SELECT value FROM settings WHERE key=?")
    .bind(PRODUCTS_MIGRATION_KEY).first();
  if (flag && flag.value === '1') { productsReady = true; return; }

  await env.DB.prepare(SCHEMA).run();
  for (const ddl of PRODUCTS_DDL) {
    try { await env.DB.prepare(ddl).run(); } catch (e) { /* 列已存在：忽略 */ }
  }

  // 补列可能部分失败：先确认所有列都能读（含 updated_at 与变体三列），读不到就抛出去
  // —— 宁可不设标记也不能谎报迁移成功（否则标记=1 后永远补不上缺的列）。
  // 注意这里用 SELECT * 不写死列名，缺列时 SQLite 也不会因此报错。
  const all = await env.DB.prepare('SELECT * FROM products').all();
  const rows = all.results || [];
  const cols = rows.length ? Object.keys(rows[0]) : [];
  if (rows.length) {
    for (const need of ['updated_at', 'parent_sku', 'color', 'color2', 'pattern',
                        'material', 'size_type', 'styles', 'family', 'price',
                        'price_wholesale']) {
      if (cols.indexOf(need) < 0) throw new Error('products migration incomplete: missing column ' + need);
    }
  }
  const backfill = [];
  for (const p of rows) {
    // 已有 sku 键的行不动；空键/老键按 backfillKey 归一（图片优先，避免重名塌缩）
    const k = (p.ukey && p.ukey.indexOf('sku:') === 0) ? p.ukey : backfillKey(p);
    if (p.ukey !== k) backfill.push(env.DB.prepare('UPDATE products SET ukey=? WHERE id=?').bind(k, p.id));
  }
  if (backfill.length) await env.DB.batch(backfill);
  // 只统计、不删除；有重复时索引建不上，应用层 upsert 仍然能保证不新增
  let dupes = 0;
  try {
    const dup = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM (SELECT ukey FROM products WHERE ukey<>'' GROUP BY ukey HAVING COUNT(*)>1)"
    ).first();
    dupes = (dup && dup.n) || 0;
  } catch (e) { /* 统计失败不影响主流程 */ }
  try {
    await env.DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_products_ukey ON products(ukey)').run();
  } catch (e) { /* 存在历史重复：索引建不上，交给 /products/dedupe 人工确认 */ }

  const stmts = [
    env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value='1'")
      .bind(PRODUCTS_MIGRATION_KEY),
    env.DB.prepare("INSERT INTO settings (key, value) VALUES ('products_dupe_groups', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .bind(String(dupes))
  ];
  await env.DB.batch(stmts);
  productsReady = true;
}

// 历史重复体检 + 清理（仅在人工显式调用时删行，默认只预览）
async function dupeReport(env) {
  const r = await env.DB.prepare(
    "SELECT ukey, COUNT(*) AS n, MIN(id) AS first_id, MAX(id) AS last_id FROM products WHERE ukey<>'' GROUP BY ukey HAVING COUNT(*)>1"
  ).all();
  return r.results || [];
}

// 单条产品入参清洗：字段截断 + 图片格式/体积校验，返回 ukey 供 upsert 判重
const HEX_RE = /^#[0-9a-fA-F]{6}$/;
function cleanColor(v) {
  const s = String(v || '').trim();
  return HEX_RE.test(s) ? s.toLowerCase() : '';
}
// present(body, key)：字段「缺省」与「显式清空」必须区分。
// 2026-12-05 修复：旧口径 body.x || '' 让任何省略字段的调用（首页 admin 只传
// name/category/image 上传、第三方脚本、未来新增入口）在命中已有行时把
// sku/变体/四维/price 整列清零——数据删除型 bug，且发布链只有批发价走
// /products/prices 单独写（price_wholesale 不在 batch 列里），清零后无法自愈。
// 新口径：body 里没这个键 = 不改（沿用库内现值）；显式传空串 = 清空。
function hasField(body, key) { return !!body && Object.prototype.hasOwnProperty.call(body, key); }
function cleanProduct(body) {
  const name = String((body && body.name) || '').trim().slice(0, 120);
  const category = String((body && body.category) || '').trim().slice(0, 60);
  const image = String((body && body.image) || '');
  const sku = String((body && body.sku) || '').trim().slice(0, 80);
  // 变体分组键：空 = 独立成卡。只允许 sku 形态，避免脏值把不相干的行并成一张卡。
  const parent = String((body && body.parent_sku) || '').trim().slice(0, 80);
  const parent_sku = (parent && parent !== sku) ? parent : '';
  const color = cleanColor(body && body.color);
  const color2 = cleanColor(body && body.color2) || color;
  const pattern = (body && (body.pattern === 1 || body.pattern === true)) ? 1 : 0;
  // 分类归纳：卡级属性，styles 多值用逗号拼接（前端 split，不做 SQL LIKE）
  const material = String((body && body.material) || '').trim().slice(0, 24);
  const size_type = String((body && (body.size_type || body.size)) || '').trim().slice(0, 12);
  const rawStyles = body && body.styles;
  const styles = (Array.isArray(rawStyles) ? rawStyles : String(rawStyles || '').split(','))
    .map(s => String(s || '').trim()).filter(Boolean).slice(0, 6).join(',');
  const family = String((body && body.family) || '').trim().slice(0, 16);
  // 商城价格：负数/非法=0（未定价）；上限封顶防手滑；保留两位小数
  let price = Number(body && body.price);
  price = (isFinite(price) && price > 0) ? Math.min(Math.round(price * 100) / 100, 1000000) : 0;
  if (!name) return { error: 'name required', status: 400 };
  if (!image.startsWith('data:image/') && !/^https?:\/\//.test(image))
    return { error: 'image must be data URL or http(s) URL', status: 400 };
  if (image.length > MAX_IMAGE) return { error: 'image too large', status: 413 };
  // 可选字段缺省登记：命中已有行时这些字段沿用库内现值（见 mergeAbsent）
  const absent = [];
  for (const k of ['sku', 'parent_sku', 'color', 'color2', 'pattern',
                   'material', 'size_type', 'styles', 'family', 'price']) {
    if (!hasField(body, k)) absent.push(k);
  }
  return { name, category, image, sku, ukey: productKey({ sku, name, category }),
           parent_sku, color, color2, pattern, material, size_type, styles, family, price,
           _absent: absent };
}

// 把「请求里没带的字段」回填成库内现值，并按合并后的 sku 重算 ukey。
// 只在命中已有行时调用；新建行缺省字段仍按空/0 落库（语义不变）。
function mergeAbsent(it, ex) {
  if (!ex || !it._absent || !it._absent.length) return it;
  const out = Object.assign({}, it);
  for (const k of it._absent) {
    if (k === 'sku') out.sku = String(ex.sku || '').trim().slice(0, 80);
    else if (k === 'parent_sku') out.parent_sku = String(ex.parent_sku || '').trim().slice(0, 80);
    else if (k === 'color' || k === 'color2') out[k] = cleanColor(ex[k]);
    else if (k === 'pattern') out.pattern = Number(ex.pattern || 0) === 1 ? 1 : 0;
    else if (k === 'material') out.material = String(ex.material || '').slice(0, 24);
    else if (k === 'size_type') out.size_type = String(ex.size_type || '').slice(0, 12);
    else if (k === 'styles') out.styles = String(ex.styles || '').slice(0, 180);
    else if (k === 'family') out.family = String(ex.family || '').slice(0, 16);
    else if (k === 'price') {
      const n = Number(ex.price || 0);
      out.price = (isFinite(n) && n > 0) ? Math.min(Math.round(n * 100) / 100, 1000000) : 0;
    }
  }
  if (out.color2 === '' ) out.color2 = out.color;
  out.ukey = productKey({ sku: out.sku, name: out.name, category: out.category });
  delete out._absent;
  return out;
}

// 批量幂等写入：一次读全表判重 + 一次 DB.batch 提交，2 个往返搞定任意条数。
// 逐条 INSERT/UPDATE 会变成几百次往返（D1 每次往返成本高），批量发布必须走这条路。
// 同样带「接管」：sku: 键没命中时用 nm: 键找历史行，命中就原地改写键，绝不新增。
async function upsertMany(env, items) {
  // ORDER BY id：同键多行（历史重复）时 Map 后写覆盖，命中的是最新那条
  const all = await env.DB.prepare(
    'SELECT id, name, category, image, sku, ukey, parent_sku, color, color2, pattern, ' +
    'material, size_type, styles, family, price FROM products ORDER BY id'
  ).all();
  const cur = new Map();
  for (const p of (all.results || [])) cur.set(p.ukey, p);
  let created = 0, updated = 0, unchanged = 0, adopted = 0;
  const stmts = [];
  const sameVariant = (ex, it) =>
    (ex.parent_sku || '') === it.parent_sku && (ex.color || '') === it.color &&
    (ex.color2 || '') === it.color2 && Number(ex.pattern || 0) === Number(it.pattern || 0) &&
    (ex.material || '') === (it.material || '') && (ex.size_type || '') === (it.size_type || '') &&
    (ex.styles || '') === (it.styles || '') && (ex.family || '') === (it.family || '') &&
    Number(ex.price || 0) === Number(it.price || 0);
  for (let item0 of items) {
    let ex = cur.get(item0.ukey);
    let adoptFrom = null;
    if (!ex && item0.ukey.indexOf('sku:') === 0) {
      for (const lk of adoptKeys(item0)) {
        if (lk === item0.ukey) continue;
        const old = cur.get(lk);
        if (old) { ex = old; adoptFrom = lk; break; }
      }
    }
    // 命中已有行：请求缺省的字段沿用库内现值，绝不清零（mergeAbsent 可能重算 ukey）
    const it = ex ? mergeAbsent(item0, ex) : item0;
    if (it !== item0) {
      const re = cur.get(it.ukey);
      if (re && re !== ex) { unchanged++; continue; }  // 合并后撞了别的行：跳过，绝不覆盖
      ex = cur.get(it.ukey) || ex;
    }
    if (!ex) {
      created++;
      // 不用 ON CONFLICT：唯一索引在「存在历史重复」时建不上，依赖它会让整批插入失败
      stmts.push(env.DB.prepare(
        "INSERT INTO products (name, category, image, sku, ukey, parent_sku, color, color2, pattern, " +
        "material, size_type, styles, family, price, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))"
      ).bind(it.name, it.category, it.image, it.sku, it.ukey,
             it.parent_sku, it.color, it.color2, it.pattern,
             it.material, it.size_type, it.styles, it.family, it.price));
      cur.set(it.ukey, { id: -1, name: it.name, category: it.category, image: it.image,
                         sku: it.sku, ukey: it.ukey, parent_sku: it.parent_sku,
                         color: it.color, color2: it.color2, pattern: it.pattern,
                         material: it.material, size_type: it.size_type,
                         styles: it.styles, family: it.family, price: it.price });
      continue;
    }
    const changed = ex.name !== it.name || (ex.category || '') !== it.category ||
      ex.image !== it.image || (ex.sku || '') !== it.sku || ex.ukey !== it.ukey ||
      !sameVariant(ex, it);
    if (adoptFrom) {
      // 同批里两个不同 sku 抢同一历史行时，第二个不能再接管（键已被前一个占掉）
      if (cur.get(it.ukey)) { unchanged++; continue; }
      adopted++;
      cur.delete(adoptFrom);
    }
    if (changed) {
      updated++;
      stmts.push(env.DB.prepare(
        "UPDATE products SET name=?, category=?, image=?, sku=?, ukey=?, parent_sku=?, color=?, color2=?, " +
        "pattern=?, material=?, size_type=?, styles=?, family=?, price=?, updated_at=datetime('now') WHERE ukey=?"
      ).bind(it.name, it.category, it.image, it.sku, it.ukey,
             it.parent_sku, it.color, it.color2, it.pattern,
             it.material, it.size_type, it.styles, it.family, it.price, ex.ukey));
    } else unchanged++;
    cur.set(it.ukey, { id: ex.id, name: it.name, category: it.category, image: it.image,
                       sku: it.sku, ukey: it.ukey, parent_sku: it.parent_sku,
                       color: it.color, color2: it.color2, pattern: it.pattern,
                       material: it.material, size_type: it.size_type,
                       styles: it.styles, family: it.family, price: it.price });
  }
  if (stmts.length) await env.DB.batch(stmts);
  return { created, updated, unchanged, adopted };
}

// 幂等写入：同一 ukey 只会有一行。created/updated/unchanged 三态回给调用方，
// unchanged 直接不写库（重复发布同一份内容 = 零写入、零耗时、零脏数据）。
//
// ⚠️ 「接管」逻辑（去重能不能落地的关键）：历史行是按 nm:（名称+分类）建的键，
// 而升级后带 sku 发布算出的是 sku: 键 —— 只按新键查会查不到 → 重复发布反而多出 149 条。
// 所以新键没命中时，再用 nm: 键找一次，命中就把该行「接管」成 sku: 键（原地更新，不新增）。
async function upsertProduct(env, item) {
  const COLS = 'id, name, category, image, sku, ukey, parent_sku, color, color2, pattern, ' +
               'material, size_type, styles, family, price';
  let ex = await env.DB.prepare('SELECT ' + COLS + ' FROM products WHERE ukey=?')
    .bind(item.ukey).first();
  let adopted = false;
  if (!ex && item.ukey.indexOf('sku:') === 0) {
    for (const lk of adoptKeys(item)) {
      if (lk === item.ukey) continue;
      const old = await env.DB.prepare('SELECT ' + COLS + ' FROM products WHERE ukey=?')
        .bind(lk).first();
      if (old) { ex = old; adopted = true; break; }
    }
  }
  if (ex) item = mergeAbsent(item, ex);
  if (ex) {
    const changed = ex.name !== item.name || (ex.category || '') !== item.category ||
      ex.image !== item.image || (ex.sku || '') !== item.sku || ex.ukey !== item.ukey ||
      (ex.parent_sku || '') !== item.parent_sku || (ex.color || '') !== item.color ||
      (ex.color2 || '') !== item.color2 || Number(ex.pattern || 0) !== Number(item.pattern || 0) ||
      (ex.material || '') !== (item.material || '') || (ex.size_type || '') !== (item.size_type || '') ||
      (ex.styles || '') !== (item.styles || '') || (ex.family || '') !== (item.family || '') ||
      Number(ex.price || 0) !== Number(item.price || 0);
    if (changed) {
      await env.DB.prepare(
        "UPDATE products SET name=?, category=?, image=?, sku=?, ukey=?, parent_sku=?, color=?, color2=?, " +
        "pattern=?, material=?, size_type=?, styles=?, family=?, price=?, updated_at=datetime('now') WHERE id=?"
      ).bind(item.name, item.category, item.image, item.sku, item.ukey,
             item.parent_sku, item.color, item.color2, item.pattern,
             item.material, item.size_type, item.styles, item.family, item.price, ex.id).run();
    }
    return { id: ex.id, action: changed ? 'updated' : 'unchanged', adopted };
  }
  try {
    const r = await env.DB.prepare(
      "INSERT INTO products (name, category, image, sku, ukey, parent_sku, color, color2, pattern, " +
      "material, size_type, styles, family, price, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))"
    ).bind(item.name, item.category, item.image, item.sku, item.ukey,
           item.parent_sku, item.color, item.color2, item.pattern,
           item.material, item.size_type, item.styles, item.family, item.price).run();
    return { id: r.meta && r.meta.last_row_id, action: 'created' };
  } catch (e) {
    // ① 极端情况：变体列还没补上（迁移失败）→ 退回只写基础列，保证写入不瘫
    if (/no such column/i.test(String(e && e.message || e))) {
      const r2 = await env.DB.prepare(
        'INSERT INTO products (name, category, image, sku, ukey) VALUES (?, ?, ?, ?, ?)'
      ).bind(item.name, item.category, item.image, item.sku, item.ukey).run();
      return { id: r2.meta && r2.meta.last_row_id, action: 'created' };
    }
    // ② 并发下被唯一索引挡住的第二条：退化成更新，既不报错也不会多出一条
    const again = await env.DB.prepare('SELECT id FROM products WHERE ukey=?').bind(item.ukey).first();
    if (!again) throw e;
    await env.DB.prepare(
      "UPDATE products SET name=?, category=?, image=?, sku=?, updated_at=datetime('now') WHERE id=?"
    ).bind(item.name, item.category, item.image, item.sku, again.id).run();
    return { id: again.id, action: 'updated' };
  }
}

function json(body, status = 200, cookies = [], maxAge = 0) {
  const headers = { 'Content-Type': 'application/json' };
  if (maxAge > 0) headers['Cache-Control'] = 'public, max-age=' + maxAge;
  else if (maxAge < 0) headers['Cache-Control'] = 'no-store';
  if (cookies && cookies.length) headers['Set-Cookie'] = cookies;
  return new Response(JSON.stringify(body), { status, headers });
}

/* =====================================================================
   D1 读放大守卫（2026-12-30）
   免费层 5,000,000 行读/天。/products 单次全表扫 ~6000 行 + product_seo/
   product_ops join，访客每次开页都打 D1 → 几百 PV 就爆配额（实测已爆）。
   治理：匿名访客的公开 GET 走 colo 级 Cache API（caches.default）+
   浏览器 max-age，同 TTL 窗口内每个 colo 只读 D1 一次。
   ⚠️ 登录客户（lm_cust cookie）与管理员（X-Admin-Key）一律绕开缓存——
   批发档/专属价绝不能经缓存漏给零售访客；管理面板必须永远看最新值。
   缓存键 = 完整 URL（含 ?lang/?tier 参数），未登录请求无 cookie，
   同 URL 必同匿名零售视角，键天然安全。
   ===================================================================== */
// 浏览器 max-age 保持短（5 分钟，改价后客户页刷新即见新值）；
// colo 级缓存单独拉长到 1 小时（putCache 里 COLO_TTL）——D1 行读额度
// 只被「每个 colo 第一次穿透」消耗，拉长 colo 是把日消耗砍 12 倍的关键。
const API_CACHE_TTL = {
  '/products': 300, '/content': 300, '/styles': 300,
  '/snaps': 300, '/snaps-layout': 300, '/display': 300, '/seo/categories': 300,
  '/seo/products': 300, '/layout': 300, '/hero': 300, '/shop/payment-config': 300
};
// 2027-01-01 额度守卫调优：读链是 colo → KV → D1，D1 穿透频率只由 KV_TTL 决定，
// colo 只挡同节点 KV 未命中时的重复。所以 colo 保持 300s（管理改后访客最坏 5 分钟
// 见旧值），KV_TTL 提到 1 小时 + 写路径显式 purgeCache（秒级生效）。
const COLO_TTL = 300;       // 每 colo 节点缓存 5 分钟
// 2027-01-01 额度守卫：KV_TTL 1h→24h。新鲜度由 bumpVer 版本换轨保证（写后秒级
// 失效），TTL 只决定孤儿键清理与「无版本变更时的重读」——拉长后无变更日 D1
// 穿透≈0。KV 免费读 10万/天（实测 363/天）、写 1000/天（实测 45/天），余量充足。
const KV_TTL = 86400;       // KV 全局快照 24 小时：D1 穿透只随版本变更发生
// SSR 落地页 HTML（/p /c /blog）专用长 TTL：内容低频变，爬虫长尾是 D1 头号黑洞。
const SSR_KV_TTL = 86400;   // 24 小时（对应写路径 purge 后即时更新）
// 2027-01-01 缓存键归一化：外部推广链接常带 utm_*/fbclid/gclid/?x= 等追踪/探针参数，
// 若原样进缓存键，每个唯一组合都是一次 D1 穿透（500 万行/天头号黑洞）。
// 白名单只保留影响响应内容的业务参数，其余一律丢弃 → 追踪参数不再打穿缓存。
const CACHE_QUERY_ALLOW = ['lang', 'locale', 'tier', 'cat', 'sty', 'sz', 'fam',
                           'q', 'sort', 'style', 'size', 'family', 'page'];
function canonicalQuery(url) {
  let qs = '';
  for (const k of CACHE_QUERY_ALLOW) {
    for (const v of url.searchParams.getAll(k)) {
      qs += (qs ? '&' : '') + encodeURIComponent(k) + '=' + encodeURIComponent(v);
    }
  }
  return qs;
}
function anonCacheKey(request, url) {
  if (request.method !== 'GET') return null;
  if (parseCookies(request)[CUST_COOKIE]) return null;
  if (request.headers.get('X-Admin-Key') || request.headers.get('Authorization')) return null;
  // ?flat=1 / ?stats=1 是管理与对账视图，不缓存
  if (url.searchParams.get('flat') === '1' || url.searchParams.get('stats') === '1') return null;
  const qs = canonicalQuery(url);
  try { return new Request(url.origin + url.pathname + (qs ? '?' + qs : ''), { method: 'GET' }); } catch (e) { return null; }
}
// 2027-01-01 P0-5：坏数据守卫升级——除 D1_ERROR 串外，再按响应结构判错：
// 顶层带 detail 的「错误空态」（{products:[],detail}/{content:{},detail} 等）
// 绝不写 colo/KV；HTML 响应体里没有该结构，走 content-type 分支跳过。
function isBadCacheBody(resp, body0) {
  if (resp.status !== 200) return true;
  if (body0.indexOf("D1_ERROR") >= 0) return true;
  const ct = resp.headers.get('Content-Type') || '';
  if (ct.indexOf('json') < 0) return false;
  try {
    const j0 = JSON.parse(body0);
    if (j0 && typeof j0 === 'object' && !Array.isArray(j0) && j0.detail !== undefined) return true;
  } catch (e) { return true; }
  return false;
}
// 2027-01-01 P0-3 缓存失效=分族版本号盐。KV 快照键里嵌「族:版本」，管理写路径
// bumpVer(family) 一次 KV 写 → 该族全部快照即时换轨（旧条目 TTL 自然过期），
// 比逐个 delete 省 KV 写额度。族分三档，避免「改一个产品把 5000 个 PDP 快照全打穿」：
//   products：/api/products|display|seo* + SSR /p /c（商品写才失效）
//   posts：   /blog* + CMS 写
//   ui：      content/styles/layout/snaps/hero/payment-config（版式文案写失效）
// sitemap 依赖 products+posts，键带两族版本组合。
// isolate 内 15s memo：访客读链每请求最多多 1 次 KV get（免费 10 万/日充裕）。
let _ver = { obj: null, ts: 0 };
async function verMap(env) {
  if (!env || !env.KV) return {};
  const now = Date.now();
  if (_ver.obj && now - _ver.ts < 15000) return _ver.obj;
  let o = {};
  try { o = JSON.parse(await env.KV.get('ver') || '{}') || {}; } catch (e) { o = {}; }
  _ver = { obj: o, ts: now };
  return o;
}
async function bumpVer(env, fam) {
  if (!env || !env.KV) return;
  let o = {};
  try { o = JSON.parse(await env.KV.get('ver') || '{}') || {}; } catch (e) {}
  o[fam] = (parseInt(o[fam], 10) || 0) + 1;
  try { await env.KV.put('ver', JSON.stringify(o)); } catch (e) { return; }
  _ver = { obj: o, ts: Date.now() };
}
function famOf(path) {
  if (/^\/api\/(products|display|seo)/.test(path) || /^\/(p|c)\//.test(path)) return 'products';
  if (/^\/blog/.test(path) || /^\/api\/(blog|posts)/.test(path)) return 'posts';
  return 'ui';
}
async function verFor(env, path) {
  const o = await verMap(env);
  if (path === '/sitemap.xml' || path === '/sitemap') {
    return 'P' + (parseInt(o.products, 10) || 0) + 'B' + (parseInt(o.posts, 10) || 0);
  }
  const f = famOf(path);
  return f + ':' + (parseInt(o[f], 10) || 0);
}
async function putCache(ckey, resp, env, url) {
  if (!ckey) return resp;
  // 只缓存好数据：D1 出错（额度耗尽等）时返回的「空表+detail」绝不进
  // colo/KV —— 否则错误空表霸占缓存窗口，站点整段显示空产品且不再重试。
  let body0 = null;
  try { body0 = await resp.clone().text(); } catch (e) { return resp; }
  if (isBadCacheBody(resp, body0)) return resp;
  // colo 缓存条目用长 TTL（COLO_TTL），与返回给浏览器的短 max-age 解耦：
  // 克隆改写 Cache-Control 再 put，原响应（带浏览器 max-age）照常返回。
  try {
    const h = new Headers(resp.headers);
    h.set('Cache-Control', 'public, max-age=' + COLO_TTL);
    await caches.default.put(ckey, new Response(body0, { status: resp.status, headers: h }));
  } catch (e) { /* 缓存写失败不影响出数据 */ }
  // KV 全局快照（serve-stale）：跨 colo 共享，D1 穿透频率从「每 colo 每窗口」
  // 降到「全局每 KV_TTL 一次」。额度爆了也照常回吐旧数据 → 站点不空、无重试风暴。
  try {
    if (env && env.KV && url) {
      await env.KV.put(kvKey(url, await verFor(env, url.pathname)), body0, { expirationTtl: KV_TTL,
        metadata: { ct: resp.headers.get('Content-Type') || 'application/json' } });
    }
  } catch (e) { /* KV 写失败不影响出数据 */ }
  return resp;
}
// SSR HTML 专用写入（KV TTL 更长；colo 仍用 COLO_TTL，putCache 统一处理）
async function putSsrCache(ckey, resp, env, url) {
  if (!ckey) return resp;
  let body0 = null;
  try { body0 = await resp.clone().text(); } catch (e) { return resp; }
  if (resp.status !== 200 || body0.indexOf("D1_ERROR") >= 0) return resp;
  try {
    const h = new Headers(resp.headers);
    h.set('Cache-Control', 'public, max-age=' + COLO_TTL);
    await caches.default.put(ckey, new Response(body0, { status: resp.status, headers: h }));
  } catch (e) {}
  try {
    if (env && env.KV && url) {
      await env.KV.put(kvKey(url, await verFor(env, url.pathname)), body0, { expirationTtl: SSR_KV_TTL,
        metadata: { ct: 'text/html; charset=utf-8' } });
    }
  } catch (e) {}
  return resp;
}
// KV 键同样归一化，与 anonCacheKey 口径一致（去追踪参数）
function kvKey(url, v) { return "g:" + (v || 'ui:0') + ":" + url.pathname + "?" + canonicalQuery(url); }
// 从 colo 缓存读（命中即返回，不再打 D1）
async function matchCache(ckey) {
  if (!ckey) return null;
  try { return await caches.default.match(ckey); } catch (e) { return null; }
}
// KV 全局快照读（serve-stale 兜底 + 回填 colo）
async function matchKv(env, url, ckey) {
  if (!env || !env.KV || !ckey) return null;
  try {
    const v = await env.KV.getWithMetadata(kvKey(url, await verFor(env, url.pathname)), { type: 'text' });
    if (v == null || typeof v.value !== 'string') return null;
    const h = new Headers({ 'Content-Type': (v.metadata && v.metadata.ct) || 'application/json',
                            'Cache-Control': 'public, max-age=' + COLO_TTL,
                            'X-Kv-Stale': '1' });
    const r = new Response(v.value, { status: 200, headers: h });
    try { await caches.default.put(ckey, r.clone()); } catch (e) { /* 回填失败无妨 */ }
    return r;
  } catch (e) { return null; }
}

/* =====================================================================
   2027-01-01 R2 目录快照（免费额度平替，可选降级）：
   R2 读按「对象请求次数」计（免费 1000万次/月），不按行。把 /api/products
   匿名零售全量响应（单次 ~6000 行 D1 全表扫）存成单个 R2 对象，
   访客读一次只算 1 次 R2 Class B，D1 行读归零。
   env.R2 未绑定时全部跳过，自动降级回 D1/colO/KV，零风险。
   版本绑定 products+ui 族：任一族 bumpVer 后旧快照自动失效，无需删除。
   ===================================================================== */
const R2_CATALOG_KEY = 'catalog/retail.json';
async function matchR2Catalog(env) {
  if (!env || !env.R2) return null;
  try {
    const obj = await env.R2.get(R2_CATALOG_KEY);
    if (!obj) return null;
    const w = JSON.parse(await obj.text());
    const o = await verMap(env);
    if (!w || typeof w.body !== 'string') return null;
    if (w.pv !== (parseInt(o.products, 10) || 0) || w.uv !== (parseInt(o.ui, 10) || 0)) return null;
    if (w.body.indexOf('D1_ERROR') >= 0) return null;
    return w.body;
  } catch (e) { return null; }
}
async function putR2Catalog(env, body) {
  if (!env || !env.R2 || !body || body.indexOf('D1_ERROR') >= 0) return;
  try {
    const o = await verMap(env);
    await env.R2.put(R2_CATALOG_KEY, JSON.stringify({
      pv: parseInt(o.products, 10) || 0, uv: parseInt(o.ui, 10) || 0, body
    }), { httpMetadata: { contentType: 'application/json' } });
  } catch (e) { /* R2 写失败不影响出数据 */ }
}

/* =====================================================================
   2027-01-01 D1 目录 blob 快照（R2 的免开通平替，读链第四层）：
   零售目录 JSON gzip+base64 分片存 settings 表（catalog_v 元行 + catalog_0..N）。
   匿名 GET /api/products 在 D1 全表扫之前先点查这几行：
   ~6000 行 → ~6 行（1000 倍）。写路径与 R2 同点触发（仅 D1 穿透成功产出后），
   写额度 ~6 行/次（免费 10万/天，无压力）。版本绑定同 R2：bumpVer 后自动失效。
   分片 ≤90KB/行，避开 D1 单语句 100KB 上限。
   ===================================================================== */
const CAT_CHUNK = 90000;
async function gzipB64(str) {
  const cs = new CompressionStream('gzip');
  const buf = new Uint8Array(await new Response(new Blob([str]).stream().pipeThrough(cs)).arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 8192) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 8192));
  return btoa(bin);
}
async function ungzipB64(b64) {
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  const ds = new DecompressionStream('gzip');
  return await new Response(new Blob([buf]).stream().pipeThrough(ds)).text();
}
async function matchCatalogBlob(env) {
  if (!env || !env.DB) return null;
  try {
    const m = await env.DB.prepare("SELECT value FROM settings WHERE key='catalog_v'").first();
    if (!m || !m.value) return null;
    const meta = JSON.parse(m.value);
    const o = await verMap(env);
    if (!meta || typeof meta.n !== 'number' || meta.n < 1) return null;
    if (meta.pv !== (parseInt(o.products, 10) || 0) || meta.uv !== (parseInt(o.ui, 10) || 0)) return null;
    const keys = [];
    for (let i = 0; i < meta.n; i++) keys.push('catalog_' + i);
    const r = await env.DB.prepare(
      "SELECT key, value FROM settings WHERE key IN (" + keys.map(() => '?').join(',') + ")"
    ).bind(...keys).all();
    const rows = r.results || [];
    if (rows.length !== meta.n) return null;
    const byKey = {};
    for (const row of rows) byKey[row.key] = row.value;
    let all = '';
    for (let i = 0; i < meta.n; i++) { const c = byKey['catalog_' + i]; if (!c) return null; all += c; }
    const body = await ungzipB64(all);
    if (!body || body.indexOf('D1_ERROR') >= 0) return null;
    return body;
  } catch (e) { return null; }
}
async function putCatalogBlob(env, body) {
  if (!env || !env.DB || !body || body.indexOf('D1_ERROR') >= 0) return;
  try {
    const b64 = await gzipB64(body);
    if (b64.length > 8000000) return; // 异常膨胀保护
    const n = Math.ceil(b64.length / CAT_CHUNK);
    const o = await verMap(env);
    const stmts = [env.DB.prepare(
      "INSERT INTO settings (key, value) VALUES ('catalog_v', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
    ).bind(JSON.stringify({ pv: parseInt(o.products, 10) || 0, uv: parseInt(o.ui, 10) || 0, n }))];
    for (let i = 0; i < n; i++) {
      stmts.push(env.DB.prepare(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
      ).bind('catalog_' + i, b64.slice(i * CAT_CHUNK, (i + 1) * CAT_CHUNK)));
    }
    await env.DB.batch(stmts);
  } catch (e) { /* blob 写失败不影响出数据 */ }
}

/* =====================================================================
   2026-12-30 读索引（每个 isolate 冷启动时执行一次，全部 IF NOT EXISTS）：
   - products(lower(sku))：/p/<sku>/ 与 /api/products 的按 sku 查不再全表扫
   - products(parent_sku)：花色组图查询
   - products(category)：/c/<slug>/ 分类页
   - product_seo(lower(slug)) / product_seo(lower(sku))：PDP 按 slug/sku 点查（原 SELECT * 全表）
   - product_ops(lower(sku))：单 sku 运营查询
   任何一条失败（例如当日额度耗尽）不设 flag，下次冷启动继续尝试。
   ===================================================================== */
let _readIdxReady = false;
let _readIdxFailAt = 0;
async function ensureReadIndexes(env) {
  if (_readIdxReady) return;
  if (_readIdxFailAt && Date.now() - _readIdxFailAt < 60000) return;
  const ddls = [
    'CREATE INDEX IF NOT EXISTS idx_products_sku_l ON products(lower(sku))',
    // 2027-01-01 P0：花色组图查询 WHERE (parent_sku=? OR sku=?) 的 sku=? 半边
    // 只有 lower(sku) 表达式索引，原列无索引 → SQLite 无法 index_union，
    // 退化成大范围扫描（实测 442 行/次 × 2980 次 = 11.27M 行，一条查询吃掉 2 倍日额度）。
    // 补原列索引后 OR 两支各自走索引取并集，单次读 ~442 行 → ~10 行。
    'CREATE INDEX IF NOT EXISTS idx_products_sku ON products(sku)',
    'CREATE INDEX IF NOT EXISTS idx_products_parent ON products(parent_sku)',
    'CREATE INDEX IF NOT EXISTS idx_products_category ON products(category)',
    'CREATE INDEX IF NOT EXISTS idx_product_seo_slug_l ON product_seo(lower(slug))',
    'CREATE INDEX IF NOT EXISTS idx_product_seo_sku_l ON product_seo(lower(sku))',
    'CREATE INDEX IF NOT EXISTS idx_product_ops_sku_l ON product_ops(lower(sku))'
  ];
  let ok = true;
  for (const ddl of ddls) {
    try { await env.DB.prepare(ddl).run(); } catch (e) { ok = false; }
  }
  if (ok) _readIdxReady = true; else _readIdxFailAt = Date.now();
}

/* =====================================================================
   商城后端：客户注册/登录 + 购物车下单 + 付款（PayPal 在线 / 万里汇 B2B 汇款）
   =====================================================================
   口径：
   - 金额一律 USD，服务端用「分」(cents) 整数计算，绝不浮点累加。
   - 商品价格来自 products.price（工作站发布同步），0 = 未定价（只能询价，不能下单）。
   - 客户会话 = D1 表 cust_sessions + HttpOnly Cookie（lm_cust），密钥不进 cookie。
   - 密码 PBKDF2-SHA256(WebCrypto) + 每用户随机盐；服务端不存明文，日志不打印。
   - 下单时 items 用「产品行 id」从服务端重查价格并快照进 items_json —— 前端传的价格一律不信。
   - PayPal：商户密钥只存 D1 settings；下单/请款都在服务端完成并核对金额，
     前端 SDK 只负责弹收银台。未配置密钥时接口回 503，结账自动引导走「汇款」。
   - 汇款（万里汇 B2B 信用卡收款账号）：无公开自助 API，走「客户下单→提交回执→
     管理端核对到账→标记已收款」的人工确认闭环，收款账号在管理端配置。
   - 邮件通知：可选 Cloudflare Email 发信绑定（env.SEND_EMAIL）。没配置就跳过，
     绝不阻塞下单。
*/

// 客户价格档：retail=零售（公开注册默认），wholesale=批发（后台开号/改档）。
// ⚠️ 档位只影响"看到哪个价"，绝不作为鉴权凭据——鉴权永远是会话本身。
const TIERS = ['retail', 'wholesale'];

const CUSTOMERS_SCHEMA = `CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  pass_hash TEXT NOT NULL DEFAULT '',
  pass_salt TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  company TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  tier TEXT NOT NULL DEFAULT 'retail',
  active INTEGER NOT NULL DEFAULT 1,
  admin_note TEXT NOT NULL DEFAULT '',
  created_at TEXT DEFAULT (datetime('now'))
)`;

// 老库补列：SQLite 的 ALTER TABLE 一次只能加一列，且**不许非常量默认值**
// （`DEFAULT (datetime('now'))` 会直接报错）。必须逐条执行，任一条失败不影响其余。
const CUSTOMERS_DDL = [
  "ALTER TABLE customers ADD COLUMN tier TEXT NOT NULL DEFAULT 'retail'",
  'ALTER TABLE customers ADD COLUMN active INTEGER NOT NULL DEFAULT 1',
  "ALTER TABLE customers ADD COLUMN admin_note TEXT NOT NULL DEFAULT ''",
  // 波C-1：手动标签（逗号分隔，配合 RFM 自动分层做群发筛选）
  "ALTER TABLE customers ADD COLUMN tags TEXT NOT NULL DEFAULT ''"
];

// 波C-2：一客一价。批发老客户逐 SKU 专属价（USD），命中即优先于零售/批发档。
const CUSTOMER_PRICES_SCHEMA = `CREATE TABLE IF NOT EXISTS customer_prices (
  customer_id INTEGER NOT NULL,
  sku TEXT NOT NULL,
  price REAL NOT NULL DEFAULT 0,
  updated_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (customer_id, sku)
)`;
async function customerPriceMap(env, customerId) {
  const m = {};
  if (!customerId) return m;
  try {
    const r = await env.DB.prepare('SELECT sku, price FROM customer_prices WHERE customer_id=?').bind(customerId).all();
    for (const row of (r.results || [])) {
      const p = Number(row.price || 0);
      if (row.sku && p > 0) m[String(row.sku)] = p;
    }
  } catch (e) { /* 表未建/查询失败 = 无专属价，零售链不受影响 */ }
  return m;
}

const SESSIONS_SCHEMA = `CREATE TABLE IF NOT EXISTS cust_sessions (
  token TEXT PRIMARY KEY,
  customer_id INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
)`;

const ORDERS_SCHEMA = `CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  num TEXT NOT NULL UNIQUE,
  customer_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_payment',
  pay_method TEXT NOT NULL DEFAULT '',
  currency TEXT NOT NULL DEFAULT 'USD',
  subtotal_cents INTEGER NOT NULL DEFAULT 0,
  shipping_cents INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL DEFAULT 0,
  items_json TEXT NOT NULL DEFAULT '[]',
  ship_name TEXT NOT NULL DEFAULT '',
  ship_phone TEXT NOT NULL DEFAULT '',
  ship_country TEXT NOT NULL DEFAULT '',
  ship_address TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  receipt TEXT NOT NULL DEFAULT '',
  pay_ref TEXT NOT NULL DEFAULT '',
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
)`;

// 2026-12-06 波B：发货信息补列（ALTER 只允许常量默认值）
const ORDERS_DDL = [
  "ALTER TABLE orders ADD COLUMN ship_carrier TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE orders ADD COLUMN ship_tracking TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE orders ADD COLUMN shipped_at TEXT DEFAULT ''"
];
// 订单状态时间线：谁/何时/从什么到什么/备注（管理端展示 + 审计友好）
const ORDER_EVENTS_SCHEMA = `CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  num TEXT NOT NULL,
  from_status TEXT NOT NULL DEFAULT '',
  to_status TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT 'admin',
  created_at TEXT DEFAULT (datetime('now'))
)`;
async function logOrderEvent(env, num, fromS, toS, note, actor) {
  try {
    await env.DB.prepare('INSERT INTO order_events (num, from_status, to_status, note, actor) VALUES (?,?,?,?,?)')
      .bind(String(num || '').slice(0, 40), String(fromS || '').slice(0, 30), String(toS || '').slice(0, 30),
        String(note || '').slice(0, 300), String(actor || 'admin').slice(0, 20)).run();
  } catch (e) { /* 事件表失败绝不影响订单主流程 */ }
}

// 订单状态机：管理端可推进；客户端只能撤销未付款单。
const ORDER_STATUSES = ['pending_payment', 'awaiting_confirmation', 'paid',
                        'processing', 'shipped', 'delivered', 'cancelled', 'refunded'];
const CUST_COOKIE = 'lm_cust';
const SESSION_DAYS = 30;
let shopReady = false;
// 波D-1：商品运营旁表（products 表铁律不加列）。stock: -1=不管库存, 0=售罄, >0=件数。
// hide_at/show_at: 'YYYY-MM-DD HH:MM'（UTC，同 datetime('now') 口径），惰性定时上下架：
// 请求时比较 now，不需要任何后台任务。
const PRODUCT_OPS_SCHEMA = `CREATE TABLE IF NOT EXISTS product_ops (
  sku TEXT PRIMARY KEY,
  moq INTEGER NOT NULL DEFAULT 0,
  stock INTEGER NOT NULL DEFAULT -1,
  hide_at TEXT DEFAULT '',
  show_at TEXT DEFAULT '',
  updated_at TEXT DEFAULT (datetime('now'))
)`;
// 波D-3：多图画廊（PDP 用）。sku+url 联合主键防重复插同一张图。
const PRODUCT_GALLERY_SCHEMA = `CREATE TABLE IF NOT EXISTS product_gallery (
  sku TEXT NOT NULL,
  url TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (sku, url)
)`;

// 波E：博客 CMS。published=0 的草稿访客不可见（管理预览走 ?draft=1 需 admin）。
const POSTS_SCHEMA = `CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  meta_desc TEXT DEFAULT '',
  body_html TEXT DEFAULT '',
  cover TEXT DEFAULT '',
  tags TEXT DEFAULT '',
  published INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
)`;

// 波F：后台操作审计。只记「改变了线上状态」的写操作，一行动作+目标+摘要。
// 审计是尽力而为的旁路：写失败绝不影响业务操作本身（auditLog 吞异常）。
const ADMIN_AUDIT_SCHEMA = `CREATE TABLE IF NOT EXISTS admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  target TEXT DEFAULT '',
  detail TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now'))
)`;

function famOfRoute(rt) {
  if (/^\/(products|seo)/.test(rt) || /^\/display/.test(rt) ||
      /^\/shop-admin\/(product-ops|gallery|customer-prices)/.test(rt)) return 'products';
  if (/^\/shop-admin\/post/.test(rt)) return 'posts';
  if (/^\/shop-admin\/(sitecheck|inquiries)/.test(rt) || /^\/inquiries/.test(rt) ||
      /^\/admin\//.test(rt) || /^\/shop\//.test(rt) || /^\/ai-/.test(rt)) return '';
  return 'ui';
}
async function auditLog(env, action, target, detail) {
  try {
    if (env && env._wr) {
      const f = famOfRoute(env._wr);
      if (f) await bumpVer(env, f);
    }
  } catch (e) {}
  try {
    await env.DB.prepare('INSERT INTO admin_audit (action, target, detail) VALUES (?, ?, ?)')
      .bind(String(action || '').slice(0, 40), String(target || '').slice(0, 120),
            String(detail || '').slice(0, 400)).run();
  } catch (e) { /* 审计失败不阻断业务 */ }
}

// ---- 访客看板（2027-01-01）：D1 自建 PV/UV 采集 ----
// 每次 HTML 页面 GET 旁路落一行（waitUntil，绝不影响响应）；visitor=sha256(ip+UA前120)
// 前16位（不落明文 IP，GDPR 友好）。B2B 站流量低，日增几十行量级，D1 写入可忽略。
// 保留 180 天（ensureVisits 冷启动清一次/进程）。GA4 是增强层，这里是零依赖底账。
const VISITS_SCHEMA = `CREATE TABLE IF NOT EXISTS page_views (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day TEXT NOT NULL,
  path TEXT NOT NULL,
  ref_host TEXT DEFAULT '',
  country TEXT DEFAULT '',
  device TEXT DEFAULT '',
  visitor TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
)`;
let visitsReady = false;
async function ensureVisits(env) {
  if (visitsReady) return;
  await env.DB.prepare(VISITS_SCHEMA).run();
  try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS pv_day ON page_views (day)').run(); } catch (e) {}
  try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS pv_day_path ON page_views (day, path)').run(); } catch (e) {}
  try { await env.DB.prepare("DELETE FROM page_views WHERE day < date('now','-180 day')").run(); } catch (e) {}
  visitsReady = true;
}
// 爬虫/工具 UA 不记（bot 家族名 + 本机对账用的 curl/8.0 白名单 UA）
const BOT_UA = /bot|crawl|spider|headless|python-requests|scrapy|go-http|axios|curl\/8\.0/i;
async function recordVisit(env, request, path) {
  try {
    await ensureVisits(env);
    const ip = request.headers.get('CF-Connecting-IP') || '0.0.0.0';
    const ua = String(request.headers.get('User-Agent') || '');
    const enc = new TextEncoder();
    const h = await crypto.subtle.digest('SHA-256', enc.encode(ip + '|' + ua.slice(0, 120)));
    const visitor = hexOf(h).slice(0, 16);
    const ref = request.headers.get('Referer') || '';
    let refHost = '';
    try { refHost = ref ? String(new URL(ref).hostname || '').slice(0, 80) : ''; } catch (e) { refHost = ''; }
    if (refHost && /(^|\.)lunmont\.(com|asia)$/i.test(refHost)) refHost = '(站内)';
    const dev = /ipad|tablet/i.test(ua) ? 'tablet'
      : (/mobile|iphone|android/i.test(ua) ? 'mobile' : 'desktop');
    let country = String(request.headers.get('CF-IPCountry') || '').toUpperCase();
    if (!/^[A-Z]{2}$/.test(country) || country === 'XX') country = '';
    const day = new Date().toISOString().slice(0, 10);
    await env.DB.prepare(
      'INSERT INTO page_views (day, path, ref_host, country, device, visitor) VALUES (?,?,?,?,?,?)'
    ).bind(day, String(path).slice(0, 160), refHost, country, dev, visitor).run();
  } catch (e) { /* 埋点失败绝不影响页面 */ }
}

// 博客正文白名单净化（无 DOM 库，纯正则）：只放行常见排版标签 + 安全属性，
// 其余整个标签剥掉。绝不允许 script/style/事件属性/javascript: URL。
function sanitizePostHtml(raw) {
  let s = String(raw || '').slice(0, 200000);
  s = s.replace(/<\s*(script|style|iframe|object|embed|form|input|link|meta|base)\b[\s\S]*?<\s*\/\s*\1\s*>/gi, '');
  s = s.replace(/<\s*(script|style|iframe|object|embed|form|input|link|meta|base)\b[^>]*\/?>/gi, '');
  s = s.replace(/<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g, (m, close, tag, attrs) => {
    const T = tag.toLowerCase();
    const OK = ['h1','h2','h3','h4','p','ul','ol','li','table','thead','tbody','tr','td','th',
                'strong','b','em','i','u','s','a','img','br','hr','blockquote','pre','code',
                'span','div','figure','figcaption','sup','sub','small','details','summary'];
    if (OK.indexOf(T) < 0) return '';
    if (close) return '</' + T + '>';
    let out = '';
    const attrRe = /\b([a-zA-Z-]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
    let am;
    while ((am = attrRe.exec(attrs))) {
      const an = am[1].toLowerCase();
      const av = am[3] !== undefined ? am[3] : am[4];
      if (an === 'href' && T === 'a') {
        if (/^https?:\/\//i.test(av) || av.startsWith('/') || av.startsWith('#')) out += ' href="' + av.replace(/"/g, '&quot;') + '"';
      } else if (an === 'src' && T === 'img') {
        if (/^https?:\/\//i.test(av) || av.startsWith('/')) out += ' src="' + av.replace(/"/g, '&quot;') + '"';
      } else if (an === 'alt' || an === 'title') {
        out += ' ' + an + '="' + av.replace(/"/g, '&quot;') + '"';
      } else if (an === 'target' && /^(_blank|_self)$/i.test(av)) {
        out += ' target="' + av + '" rel="noopener noreferrer"';
      }
      // style/class 一律不保留 —— 后台版式统一由模板控制
    }
    if (T === 'img') out += ' loading="lazy"';
    return '<' + T + out + '>';
  });
  return s;
}
function slugify(v) {
  return String(v || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 80);
}

let _opsCache = { at: 0, map: null };
async function productOpsMap(env) {
  // {sku: {moq, stock, hide_at, show_at}}；表没建好时静默空表 = 全部不限
  // 2026-12-30：isolate 内 60s 内存缓存（/products 每请求全表读 product_ops 太贵）
  const now = Date.now();
  if (_opsCache.map && now - _opsCache.at < 60000) return _opsCache.map;
  try {
    const r = await env.DB.prepare('SELECT sku, moq, stock, hide_at, show_at FROM product_ops').all();
    const m = {};
    for (const o of (r.results || [])) m[String(o.sku || '').toLowerCase()] = o;
    _opsCache = { at: now, map: m };
    return m;
  } catch (e) { return {}; }
}
let _seoNameCache = { at: 0, map: null };
async function productSeoNameMap(env) {
  // 2026-12-30：isolate 内 60s 内存缓存（/products 每请求全表读 product_seo 太贵）
  const now = Date.now();
  if (_seoNameCache.map && now - _seoNameCache.at < 60000) return _seoNameCache.map;
  const sr = await env.DB.prepare("SELECT sku, name_en, name_zh FROM product_seo").all();
  const m = {};
  for (const s of (sr.results || [])) if (s.sku) m[String(s.sku).toLowerCase()] = s;
  _seoNameCache = { at: now, map: m };
  return m;
}
// 惰性定时上下架判定：ops 缺省=可见。show_at 未到 → 隐藏；hide_at 已过 → 隐藏。
function opsHidden(ops, nowIso) {
  if (!ops) return false;
  const show = String(ops.show_at || ''), hide = String(ops.hide_at || '');
  if (show && nowIso < show) return true;
  if (hide && nowIso >= hide) return true;
  return false;
}

async function ensureShop(env) {
  if (shopReady) return;
  await env.DB.batch([
    env.DB.prepare(CUSTOMERS_SCHEMA),
    env.DB.prepare(SESSIONS_SCHEMA),
    env.DB.prepare(ORDERS_SCHEMA),
    env.DB.prepare(ORDER_EVENTS_SCHEMA),
    env.DB.prepare(CUSTOMER_PRICES_SCHEMA),
    env.DB.prepare(PRODUCT_OPS_SCHEMA),
    env.DB.prepare(PRODUCT_GALLERY_SCHEMA),
    env.DB.prepare(POSTS_SCHEMA),
    env.DB.prepare(ADMIN_AUDIT_SCHEMA)
  ]);
  // 老库补列：逐条跑，已存在会抛错，吞掉即可（列已在 = 目标状态已达成）。
  // 不能塞进上面的 batch：batch 是原子的，一条 ALTER 失败会连带 CREATE 一起回滚。
  for (const sql of CUSTOMERS_DDL.concat(ORDERS_DDL)) {
    try { await env.DB.prepare(sql).run(); } catch (e) { /* 列已存在 */ }
  }
  shopReady = true;
}

function hexOf(buf) {
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function saltHex() { return hexOf(crypto.getRandomValues(new Uint8Array(16))); }
function randToken() { return hexOf(crypto.getRandomValues(new Uint8Array(32))); }

async function hashPassword(password, salt) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const saltBytes = Uint8Array.from(salt.match(/.{2}/g).map(h => parseInt(h, 16)));
  // ⚠️ Cloudflare Workers 的 WebCrypto 上限：PBKDF2 iterations ≤ 100000（超了直接
  // NotSupportedError 抛穿整个 Worker → CF 1101）。不要"更安全"地调大数字。
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations: 100000, hash: 'SHA-256' }, key, 256);
  return hexOf(bits);
}

// 恒定时间比较：不把「前缀相同」的时序信息漏给计时侧信道
function constEqual(a, b) {
  const s1 = String(a || ''), s2 = String(b || '');
  if (s1.length !== s2.length) return false;
  let diff = 0;
  for (let i = 0; i < s1.length; i++) diff |= s1.charCodeAt(i) ^ s2.charCodeAt(i);
  return diff === 0;
}

function cleanEmail(v) {
  const s = String(v || '').trim().toLowerCase().slice(0, 160);
  return /^[^\s@,;]{1,80}@[^\s@,;.][^\s@,;]{0,80}\.[a-z]{2,10}$/i.test(s) ? s : '';
}

function parseCookies(request) {
  const raw = request.headers.get('Cookie') || '';
  const out = {};
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function sessionCookie(token, maxAgeDays) {
  const secure = 'Secure; ';
  return CUST_COOKIE + '=' + encodeURIComponent(token) +
    '; Path=/; HttpOnly; ' + secure + 'SameSite=Lax; Max-Age=' + (maxAgeDays * 86400);
}

// 读会话 -> 客户行。过期即删。返回 null = 未登录。
async function currentCustomer(env, request) {
  const token = parseCookies(request)[CUST_COOKIE] || '';
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  try {
    const row = await env.DB.prepare(
      'SELECT s.token, s.expires_at, c.id, c.email, c.name, c.company, c.country, c.phone, ' +
      "COALESCE(c.tier,'retail') AS tier, COALESCE(c.active,1) AS active " +
      'FROM cust_sessions s JOIN customers c ON c.id = s.customer_id WHERE s.token=?'
    ).bind(token).first();
    if (!row) return null;
    const exp = Date.parse(String(row.expires_at).replace(' ', 'T') + 'Z');
    if (!isFinite(exp) || exp < Date.now()) {
      await env.DB.prepare('DELETE FROM cust_sessions WHERE token=?').bind(token).run();
      return null;
    }
    // 被后台停用的账户：会话当场作废，不留"停用后还能下单"的口子
    if (Number(row.active) === 0) {
      try { await env.DB.prepare('DELETE FROM cust_sessions WHERE token=?').bind(token).run(); } catch (e) {}
      return null;
    }
    return row;
  } catch (e) { return null; }
}

async function createSession(env, customerId) {
  const token = randToken();
  await env.DB.prepare(
    "INSERT INTO cust_sessions (token, customer_id, expires_at) VALUES (?, ?, datetime('now','+" + SESSION_DAYS + " day'))"
  ).bind(token, customerId).run();
  // 顺带清过期会话（写入路径低频，够用；不必定时任务）
  try { await env.DB.prepare("DELETE FROM cust_sessions WHERE expires_at < datetime('now')").run(); } catch (e) {}
  return token;
}

async function readSetting(env, key) {
  try {
    const r = await env.DB.prepare('SELECT value FROM settings WHERE key=?').bind(key).first();
    return (r && r.value) || '';
  } catch (e) { return ''; }
}

// 邮件：Cloudflare Email Sending 绑定（env.SEND_EMAIL，dashboard 配发信地址）。
// 未配置/失败都只记状态，绝不抛错打断订单流程。
async function sendMailSafe(env, to, subject, html) {
  if (!env.SEND_EMAIL || typeof EmailMessage === 'undefined' || !cleanEmail(to))
    return 'skipped';
  try {
    const from = await readSetting(env, 'shop_from_email');
    if (!from) return 'skipped';
    await env.SEND_EMAIL.send(new EmailMessage(from, to, subject,
      { headers: { 'Content-Type': 'text/html; charset=utf-8' } }, html || ''));
    return 'sent';
  } catch (e) { return 'failed'; }
}

function money(cents) { return (Number(cents || 0) / 100).toFixed(2); }

// ---- GA4 埋点 / Search Console 验证（2026-12-06 P0-5）----
// 配置存 D1 settings：ga4_id（G-XXXXXXXXXX）、gsc_verify（google-site-verification 内容）。
// 未配置时返回空串 = 零开销、零外部请求；60 秒进程内缓存，避免每页查库。
let _gaCache = { head: '', ts: 0 };
async function analyticsHead(env) {
  const now = Date.now();
  if (now - _gaCache.ts < 60000) return _gaCache.head;
  let head = '';
  try {
    const gid = String(await readSetting(env, 'ga4_id') || '').trim();
    const gsc = String(await readSetting(env, 'gsc_verify') || '').trim();
    const parts = [];
    if (gsc && /^[a-zA-Z0-9_-]{10,120}$/.test(gsc)) {
      parts.push('<meta name="google-site-verification" content="' + escHtml(gsc) + '">');
    }
    if (gid && /^G-[A-Z0-9-]{4,44}$/.test(gid)) {
      parts.push('<script async src="https://www.googletagmanager.com/gtag/js?id=' + escHtml(gid) + '"></script>');
      parts.push('<script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}' +
        "gtag('js',new Date());gtag('config','" + gid.replace(/'/g, '') + "');</script>");
    }
    head = parts.join('\n');
  } catch (e) { head = ''; }
  _gaCache = { head: head, ts: now };
  return head;
}

function orderRow(o) {
  let items = [];
  try { items = JSON.parse(o.items_json) || []; } catch (e) {}
  return {
    id: o.id, num: o.num, status: o.status, pay_method: o.pay_method || '',
    currency: o.currency || 'USD',
    subtotal: money(o.subtotal_cents), total: money(o.total_cents),
    items, ship_name: o.ship_name, ship_phone: o.ship_phone,
    ship_country: o.ship_country, ship_address: o.ship_address,
    ship_carrier: o.ship_carrier || '', ship_tracking: o.ship_tracking || '',
    shipped_at: o.shipped_at || '',
    note: o.note || '', receipt: o.receipt || '',
    created_at: o.created_at, updated_at: o.updated_at
  };
}

// PayPal REST（sandbox / live 由 settings.paypal_env 决定）
async function paypalBase(env) {
  const mode = await readSetting(env, 'paypal_env');
  return mode === 'live' ? 'https://api-m.paypal.com' : 'https://sandbox.api.paypal.com';
}
async function paypalAccessToken(env) {
  const cid = await readSetting(env, 'paypal_client_id');
  const sec = await readSetting(env, 'paypal_secret');
  if (!cid || !sec) return null;
  try {
    const resp = await fetch((await paypalBase(env)) + '/v1/oauth2/token', {
      method: 'POST',
      headers: {
        'Authorization': 'Basic ' + btoa(cid + ':' + sec),
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: 'grant_type=client_credentials'
    });
    if (!resp.ok) return null;
    const j = await resp.json();
    return j && j.access_token ? j.access_token : null;
  } catch (e) { return null; }
}

// 下单核心：客户端下单与购物车结账共用。返回 {error,status} 或订单行。
// tier 由调用方从登录会话传入（wholesale 才用批发价），绝不从前端 body 取。
async function createOrder(env, customerId, body, tier) {
  const rawItems = Array.isArray(body && body.items) ? body.items.slice(0, 50) : [];
  const want = [];
  for (const it of rawItems) {
    const id = Number(it && it.id), qty = Number(it && it.qty);
    if (!Number.isInteger(id) || id <= 0) return { error: 'bad item id', status: 400 };
    if (!Number.isInteger(qty) || qty <= 0 || qty > 999999) return { error: 'bad quantity', status: 400 };
    want.push({ id, qty });
  }
  if (!want.length) return { error: 'cart empty', status: 400 };
  const payMethod = String((body && body.pay_method) || '');
  if (['', 'paypal', 'wire'].indexOf(payMethod) < 0) return { error: 'bad pay_method', status: 400 };
  const shipName = String((body && body.ship_name) || '').trim().slice(0, 120);
  const shipPhone = String((body && body.ship_phone) || '').trim().slice(0, 60);
  const shipCountry = String((body && body.ship_country) || '').trim().slice(0, 60);
  const shipAddress = String((body && body.ship_address) || '').trim().slice(0, 500);
  const note = String((body && body.note) || '').trim().slice(0, 2000);
  if (!shipName || !shipAddress) return { error: 'shipping name/address required', status: 400 };

  // 服务端重查价格（前端传的价格一概不信）；未定价=不可售
  // ⚠️ 价格档只能从登录会话读，绝不接受前端传 tier —— 否则零售客自报批发档就能低价下单
  const ids = [...new Set(want.map(w => w.id))];
  const useWholesale = String(tier || 'retail') === 'wholesale';
  let sql = 'SELECT id, name, sku, image, price, price_wholesale FROM products WHERE id IN (' +
    ids.map(() => '?').join(',') + ')';
  let found;
  try {
    found = await env.DB.prepare(sql).bind(...ids).all();
  } catch (e) {
    // price_wholesale 列未补齐：退回零售价查询，保证下单不瘫
    found = await env.DB.prepare(
      'SELECT id, name, sku, image, price FROM products WHERE id IN (' +
      ids.map(() => '?').join(',') + ')'
    ).bind(...ids).all();
  }
  const byId = new Map((found.results || []).map(p => [p.id, p]));
  // 波C-2：一客一价（服务端权威，按 sku 命中即覆盖零售/批发档）
  const cpMap = await customerPriceMap(env, customerId);
  // 波D-1：运营约束服务端权威（MOQ / 库存 / 定时下架窗口），前端提示只是体验层
  let opsMap = {};
  try { await ensureShop(env); opsMap = await productOpsMap(env); } catch (e) { opsMap = {}; }
  const nowIso = new Date().toISOString().replace('T', ' ').slice(0, 19);
  let subtotal = 0;
  const snapshot = [];
  for (const w of want) {
    const p = byId.get(w.id);
    if (!p) return { error: 'product not found: ' + w.id, status: 404 };
    const o = p.sku ? opsMap[String(p.sku).toLowerCase()] : null;
    if (o) {
      if (opsHidden(o, nowIso)) return { error: 'product unavailable: ' + (p.sku || p.id), status: 409 };
      const moq = Number(o.moq || 0);
      if (moq > 0 && w.qty < moq)
        return { error: 'min order qty for ' + (p.sku || p.id) + ' is ' + moq, status: 400, moq };
      const st = Number(o.stock);
      if (st === 0) return { error: 'sold out: ' + (p.sku || p.id), status: 409 };
      if (st > 0 && w.qty > st)
        return { error: 'only ' + st + ' left for ' + (p.sku || p.id), status: 400, left: st };
    }
    const whole = Number(p.price_wholesale || 0);
    let unit = (useWholesale && whole > 0) ? whole : Number(p.price || 0);
    const cp = p.sku ? cpMap[String(p.sku)] : 0;
    if (cp > 0) unit = cp;
    const cents = Math.round(unit * 100);
    if (cents <= 0) return { error: 'product not priced: ' + (p.sku || p.id), status: 400 };
    subtotal += cents * w.qty;
    snapshot.push({ id: p.id, sku: p.sku || '', name: p.name || '', image: p.image || '',
                    price_cents: cents, qty: w.qty });
  }
  if (subtotal > 500000000) return { error: 'order too large', status: 400 };

  // 订单号：LM + 日期 + 4 位随机（撞了重摇，最多试 5 次）
  let num = '';
  for (let i = 0; i < 5 && !num; i++) {
    const d = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const cand = 'LM' + d + '-' + randToken().slice(0, 4).toUpperCase();
    const dup = await env.DB.prepare('SELECT id FROM orders WHERE num=?').bind(cand).first();
    if (!dup) num = cand;
  }
  if (!num) return { error: 'order number collision, retry', status: 500 };

  await env.DB.prepare(
    "INSERT INTO orders (num, customer_id, status, pay_method, subtotal_cents, total_cents, " +
    "items_json, ship_name, ship_phone, ship_country, ship_address, note) " +
    "VALUES (?, ?, 'pending_payment', ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(num, customerId, payMethod, subtotal, subtotal,
         JSON.stringify(snapshot), shipName, shipPhone, shipCountry, shipAddress, note).run();
  const row = await env.DB.prepare('SELECT * FROM orders WHERE num=?').bind(num).first();
  await logOrderEvent(env, num, '', 'pending_payment', 'order created', 'customer');
  return { order: row };
}

async function notifyOrder(env, order, customerEmail, isNew) {
  const rows = await env.DB.prepare('SELECT email, name, company FROM customers WHERE id=?')
    .bind(order.customer_id).first();
  const cEmail = rows && rows.email;
  const summary = orderRow(order);
  const lines = summary.items.map(it =>
    '<tr><td>' + escHtml(it.sku || String(it.id)) + '</td><td>' + escHtml(it.name) +
    '</td><td>' + it.qty + '</td><td>$' + money(it.price_cents) + '</td></tr>').join('');
  // 波B-3：模板化。settings.tpl_new / tpl_update / tpl_ship 存在则用模板渲染
  // （变量 {num} {name} {status} {total} {carrier} {tracking} {tracklink} {items_html}），
  // 换行转 <br>；不存在则用内置英文+中文混排模板。
  const tplKey = summary.ship_tracking ? 'tpl_ship' : (isNew ? 'tpl_new' : 'tpl_update');
  let tpl = '';
  try { tpl = String(await readSetting(env, tplKey) || ''); } catch (e) { tpl = ''; }
  let html;
  if (tpl) {
    const vars = {
      num: summary.num, name: (rows && rows.name) || summary.ship_name || 'there',
      status: summary.status, total: '$' + summary.total,
      carrier: summary.ship_carrier, tracking: summary.ship_tracking,
      tracklink: summary.ship_tracking ? ('https://t.17track.net/zh-cn/#nums=' + encodeURIComponent(summary.ship_tracking)) : '',
      items_html: '<table border="1" cellspacing="0" cellpadding="6" style="border-collapse:collapse;font-size:13px"><tr><td>SKU</td><td>Product</td><td>Qty</td><td>Unit</td></tr>' + lines + '</table>'
    };
    let body = tpl.replace(/\{(\w+)\}/g, (m0, k) => (k in vars ? escHtml(String(vars[k])) : m0))
      .replace(/\r?\n/g, '<br>');
    html = '<div style="font-family:sans-serif;max-width:560px">' + body + '</div>';
  } else {
    html = '<div style="font-family:sans-serif;max-width:560px">' +
      '<h2>LUNMONT ' + (isNew ? '订单确认 Order Confirmed' : '订单更新 Order Update') + '</h2>' +
      '<p>订单号 / Order No.: <b>' + escHtml(summary.num) + '</b></p>' +
      '<p>状态 / Status: <b>' + escHtml(summary.status) + '</b></p>' +
      (summary.ship_tracking ? ('<p>Carrier: <b>' + escHtml(summary.ship_carrier || '') + '</b> · Tracking: <b>' + escHtml(summary.ship_tracking) + '</b><br>' +
        '<a href="https://t.17track.net/zh-cn/#nums=' + encodeURIComponent(summary.ship_tracking) + '">Track your parcel 物流跟踪</a></p>') : '') +
      '<table border="1" cellspacing="0" cellpadding="6" style="border-collapse:collapse;font-size:13px">' +
      '<tr><td>SKU</td><td>Product</td><td>Qty</td><td>Unit</td></tr>' + lines + '</table>' +
      '<p><b>Total: $' + summary.total + ' ' + escHtml(summary.currency) + '</b>（运费另议）</p>' +
      '<p>收货：' + escHtml(summary.ship_name) + ' ' + escHtml(summary.ship_phone) +
      '<br>' + escHtml(summary.ship_address) + ' ' + escHtml(summary.ship_country) + '</p>' +
      '</div>';
  }
  const adminEmail = await readSetting(env, 'shop_notify_email');
  const subj = summary.ship_tracking ? ('Your LUNMONT order ' + summary.num + ' has shipped') : ('LUNMONT order ' + summary.num);
  const r1 = cEmail ? await sendMailSafe(env, cEmail, subj, html) : 'none';
  const r2 = adminEmail ? await sendMailSafe(env, adminEmail, '[新订单] ' + summary.num + ' $' + summary.total, html) : 'none';
  return { customer: r1, admin: r2 };
}
function escHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// 登录暴力尝试限速（本 isolate 计数，尽力而为）
const loginFails = new Map(); // key: ip|email -> {n, until}
function loginThrottle(ip, email) {
  const k = String(ip || '') + '|' + String(email || '');
  const rec = loginFails.get(k);
  const now = Date.now();
  if (rec && rec.until > now && rec.n >= 12) return true;
  if (rec && rec.until <= now) loginFails.delete(k);
  return false;
}
function loginFailRecord(ip, email) {
  const k = String(ip || '') + '|' + String(email || '');
  const rec = loginFails.get(k);
  const now = Date.now();
  if (!rec || rec.until <= now) loginFails.set(k, { n: 1, until: now + 15 * 60 * 1000 });
  else { rec.n++; rec.until = now + 15 * 60 * 1000; }
  if (loginFails.size > 5000) loginFails.clear();
}

// 2027-01-01 P0-4 加固：①恒定时间比较（防时序侧信道，项目自带 constEqual）；
// ②isolate memoize 60s——此前每次管理请求（含爆破尝试）固定烧 1 行 D1 读，
// 攻击者可借爆破打穿每日读额度。换密钥接口写成功后会立即清缓存。
let _admMemo = { at: 0, val: null };
async function adminKeyOf(env) {
  const now = Date.now();
  if (_admMemo.val !== null && now - _admMemo.at < 60000) return _admMemo.val;
  try {
    const r = await env.DB.prepare("SELECT value FROM settings WHERE key='admin_key'").first();
    _admMemo = { at: now, val: (r && r.value) || '' };
    return _admMemo.val;
  } catch (e) { return null; }   // D1 读失败：不缓存，下次重试
}
async function checkAdmin(env, request) {
  const key = request.headers.get('X-Admin-Key') || '';
  if (!key) return false;
  const cur = await adminKeyOf(env);
  if (cur === null) return false;
  return constEqual(cur, key);
}

async function ensureContent(env) {
  if (contentReady) return;
  await env.DB.prepare(CONTENT_SCHEMA).run();
  const keys = Object.keys(DEFAULT_CONTENT);
  const sql = 'INSERT OR IGNORE INTO site_content (key, value) VALUES ' +
    keys.map(() => '(?, ?)').join(', ');
  const params = [];
  for (const k of keys) params.push(k, DEFAULT_CONTENT[k]);
  await env.DB.prepare(sql).bind(...params).run();
  contentReady = true;
}

async function readContentMap(env, locale = LOCALE) {
  await ensureContent(env);
  const r = await env.DB.prepare('SELECT key, value FROM site_content').all();
  const base = {};
  for (const row of (r.results || [])) base[row.key] = row.value;
  if (locale === LOCALE) return base;
  await ensureI18n(env);
  const ir = await env.DB.prepare('SELECT key, value FROM site_content_i18n WHERE locale=?')
    .bind(locale).all();
  const c = {};
  for (const k of Object.keys(base)) c[k] = deriveLocaleValue(base[k], locale, k);
  for (const row of (ir.results || [])) c[row.key] = row.value;  // 已保存的译文优先
  return c;
}

function sameContent(a, b) {
  const ka = Object.keys(a || {}).sort();
  const kb = Object.keys(b || {}).sort();
  if (ka.length !== kb.length) return false;
  return ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}

async function saveVersion(env, content, note, locale = LOCALE) {
  await env.DB.prepare(VERSIONS_SCHEMA).run();
  const r = await env.DB.prepare(
    'SELECT COALESCE(MAX(version), 0) AS v FROM content_versions WHERE page=? AND locale=?'
  ).bind(PAGE, locale).first();
  const v = ((r && r.v) || 0) + 1;
  await env.DB.prepare(
    'INSERT INTO content_versions (page, locale, version, content_json, note, created_by) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(PAGE, locale, v, JSON.stringify(content), String(note || '').slice(0, 120), 'admin').run();
  if (v > 120) {
    await env.DB.prepare('DELETE FROM content_versions WHERE page=? AND locale=? AND version<=?')
      .bind(PAGE, locale, v - 120).run();
  }
  return v;
}

// 草稿/发布的内容校验比旧 /content 更严：key 必须在默认文案白名单内，防止写入任意键。
// 2026-11-30 全站可编辑化：静态页元素键（打键脚本 tools/_rekey_static_pages.py 产出）
const PAGE_KEY_RE = /^(about|factory|certificates|blog|privacy|terms|return)_\d+_[a-z0-9]+$/;

// SSR 注入：把 D1 内容写进静态 HTML 的 [data-ck] 元素（访客与爬虫直出可见，
// 编辑保存即时全站生效，无需重新部署）。只替换 map 里存在且页面含该键的元素。
const STATIC_PAGE_HTML = /^\/(about|factory|certificates|blog|privacy|terms|return)(\/[\w-]+)*\/?$/;
let _ssrCache = { map: null, ts: 0 };
async function ssrContentMap(env) {
  const now = Date.now();
  if (_ssrCache.map && now - _ssrCache.ts < 30000) return _ssrCache.map;
  let map = {};
  try { map = await readContentMap(env, 'base'); } catch (e) { map = {}; }
  _ssrCache = { map: map, ts: now };
  return map;
}
function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function injectCk(html, map) {
  for (const k of Object.keys(map)) {
    if (k.indexOf('cx_') === 0 || (!PAGE_KEY_RE.test(k) && !/^(nav_|foot_)/.test(k))) continue;
    if (html.indexOf('data-ck="' + k + '"') < 0) continue;
    const val = String(map[k] == null ? '' : map[k])
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const re = new RegExp('(<([a-z0-9]+)[^>]*data-ck="' + escRe(k) + '"[^>]*>)([\\s\\S]*?)(<\\/\\2>)', 'i');
    html = html.replace(re, function (m0, open, tag, inner, close) { return open + val + close; });
  }
  return html;
}

function cleanContentInput(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return null;
  const allowed = Object.keys(DEFAULT_CONTENT);
  const keys = Object.keys(c);
  if (!keys.length || keys.length > 160) return null;
  const clean = {};
  for (const k of keys) {
    // cx_ 前缀 = 区块布局的自定义区块文案（2026-11-26），不在默认白名单也放行
    // 静态页键（2026-11-30 全站可编辑化）：about_01_p / privacy_12_li 等页面级元素键
    if (!/^[a-z0-9_]{1,40}$/.test(k) || (allowed.indexOf(k) < 0 && k.indexOf('cx_') !== 0 && !PAGE_KEY_RE.test(k))) return null;
    if (typeof c[k] !== 'string') return null;
    clean[k] = c[k].slice(0, MAX_CONTENT_VALUE);
  }
  return clean;
}

// 数值属性统一归一化成数字（含小位数），枚举/颜色统一成字符串。
// 关键：前端提交数字、回读也必须是数字，否则面板回显与脏检查会出现 "72" !== 72 的假差异。
const STYLE_NUMERIC = { fontSize: 0, fontWeight: 0, lineHeight: 2, letterSpacing: 3 };
function normStyleValue(p, v) {
  if (Object.prototype.hasOwnProperty.call(STYLE_NUMERIC, p)) {
    const d = STYLE_NUMERIC[p];
    const n = Number(v);
    if (!isFinite(n)) return null;
    return d === 0 ? Math.round(n) : Number(n.toFixed(d));
  }
  return String(v).slice(0, 40);
}

// 样式校验：key 必须是默认文案白名单字段；属性与值逐项过白名单，任一非法即整体拒绝。
function cleanStyles(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const allowed = Object.keys(DEFAULT_CONTENT);
  const keys = Object.keys(input);
  if (keys.length > 160) return null;
  const out = {};
  for (const k of keys) {
    if (allowed.indexOf(k) < 0 && k.indexOf('cx_') !== 0) return null;
    const s = input[k];
    if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
    const o = {};
    for (const p of Object.keys(s)) {
      if (!Object.prototype.hasOwnProperty.call(STYLE_PROPS, p)) return null;
      if (!STYLE_PROPS[p](s[p])) return null;
      const nv = normStyleValue(p, s[p]);
      if (nv === null) return null;
      o[p] = nv;
    }
    if (Object.keys(o).length) out[k] = o;
  }
  return out;
}

async function readDraft(env, locale = LOCALE) {
  await env.DB.prepare(DRAFT_SCHEMA).run();
  const row = await env.DB.prepare(
    'SELECT content_json, note, updated_at FROM content_drafts WHERE page=? AND locale=?'
  ).bind(PAGE, locale).first();
  if (!row) return null;
  let content = {};
  try { content = JSON.parse(row.content_json) || {}; } catch { return null; }
  return { content, note: row.note || '', updated_at: row.updated_at || '' };
}

async function writeContentMap(env, c, locale = LOCALE) {
  const keys = Object.keys(c);
  if (!keys.length) return;
  if (locale !== LOCALE) await ensureI18n(env);
  const table = locale === LOCALE ? 'site_content' : 'site_content_i18n';
  const sql = `INSERT INTO ${table} (` + (locale === LOCALE ? 'key' : 'locale, key') +
    `, value, updated_at) VALUES ` +
    keys.map(() => (locale === LOCALE ? '(?, ?, datetime(\'now\'))' : '(?, ?, ?, datetime(\'now\'))')).join(', ') +
    ` ON CONFLICT(${locale === LOCALE ? 'key' : 'locale, key'}) DO UPDATE SET ` +
    `value=excluded.value, updated_at=excluded.updated_at`;
  const params = [];
  for (const k of keys) {
    if (locale !== LOCALE) params.push(locale);
    params.push(k, c[k].slice(0, MAX_CONTENT_VALUE));
  }
  await env.DB.prepare(sql).bind(...params).run();
}

/* =====================================================================
   2026-11-22 SEO 落地页（Worker SSR）
   - /p/<slug>          产品详情（Product + BreadcrumbList Schema）
   - /c/<slug>          分类页（CollectionPage + ItemList Schema）
   - /sitemap.xml       动态 sitemap（D1 产品 + 静态页）
   - /api/seo/products  SEO 文案读写（GET 公开 / POST 需 X-Admin-Key）
   数据与后台编辑完全隔离：products 表一个字段都不动，英文文案存 product_seo。
   ===================================================================== */
const SEO_ORIGIN = 'https://www.lunmont.com';

// 类目中文 → 英文 slug/title。新类目在此登记；未登记时回退通用映射，绝不 404。
const CATEGORY_I18N = {
  '醋酸发夹': { slug: 'acetate-hair-clips', en: 'Acetate Hair Clips' },
  '经典发夹': { slug: 'classic-hair-clips', en: 'Classic Hair Clips' },
  '珍珠系列': { slug: 'pearl-hair-accessories', en: 'Pearl Hair Accessories' },
  '金属抓夹': { slug: 'metal-claw-clips', en: 'Metal Claw Clips' },
  '流行配饰': { slug: 'fashion-hair-accessories', en: 'Fashion Hair Accessories' },
  '其他': { slug: 'other-hair-accessories', en: 'Other Hair Accessories' }
};
function catI18n(cat) {
  if (CATEGORY_I18N[cat]) return CATEGORY_I18N[cat];
  // 未登记类目：slug 用 unicode-safe 兜底并转小写（URL 规范），title 保留原文（不编造英文）
  const slug = ('cat-' + String(cat || 'all').replace(/[^\w\u4e00-\u9fa5]+/g, '-')).replace(/^-+|-+$/g, '').toLowerCase().slice(0, 40);
  return { slug, en: String(cat || 'Hair Accessories') };
}

// 2026-11-30 SEO 修复④：分类页 FAQ 工厂（与页面可见 FAQ 一致）
function CATEGORY_FAQS(ci) {
  const c = ci.en.toLowerCase();
  return [
    ['Do you offer low MOQ wholesale for ' + c + '?',
     'Yes. LUNMONT supports small-batch trial orders for ' + c + '. Send us the SKUs and quantities you need and we will confirm MOQ and price.'],
    ['Can I get custom colors or private-label packaging?',
     'Custom colors, finishes and packaging are available for ' + c + '. Share reference images or specifications and we will confirm feasibility before production.'],
    ['Where do you ship ' + c + ' from?',
     'All orders ship from Yiwu, Zhejiang, China. We can quote by sea, air or express based on your destination.'],
    ['How do I request a quotation?',
     'Use the contact form or WhatsApp on our homepage, or email us with item numbers, target quantity and destination port. We reply within 24 hours.']
  ];
}

// 2026-11-30 SEO 修复④：每个分类的专属 Buying Guide 段落（独特内容，防薄页）
const CATEGORY_GUIDE = {
  '醋酸发夹': [
    'Acetate hair clips are our core product line. Each clip is cut from cellulose acetate sheet — a plant-based, biodegradable material sourced mainly from Italy — then tumbled for hours to achieve the glass-like gloss you see in the photos. Compared with injection-molded plastic claws, acetate clips are heavier in hand, more color-transparent, and will not yellow or snap along a weld line.',
    'For wholesale buyers, the practical difference shows up on the shelf: acetate reads as a premium hair accessory at retail, supporting a higher selling price than commodity claw clips. Our acetate range covers matte tortoise, glossy tortoise, solid candy colors, marble swirls and printed finishes, in claw sizes from mini bang clips (4 cm) to large updo sharks (13 cm).',
    'When choosing SKUs for your market, note that Europe and North America favor larger 11–13 cm claw clips for updos and thicker hair, while Asian retail moves more 6–9 cm mid-size clips and mini sets. We can mix container orders across all sizes and colors with a low MOQ per design, so you can test the assortment before committing.'
  ],
  '经典发夹': [
    'Our classic hair clips cover the everyday workhorse styles that reorder steadily: metal alligator clips, snap clips, sectioning pins, duckbill clips and simple slide combs. These are the SKUs salons, cosmetics chains and value retailers restock every season.',
    'Construction matters here. Each metal clip uses spring steel with triple electroplating (copper-nickel-chrome) for rust resistance, and the dipped plastic tips on salon pins are heat-sealed so they will not slip during wet combing. Snap clips are rated for thousands of open-close cycles.',
    'Bulk buyers usually order classic clips in carded retail sets — 12, 24 or 50 pieces per card — or in loose poly bags for repackaging. Custom card printing with your logo is available from moderate MOQ, and we ship mixed colorways in the same carton.'
  ],
  '珍珠系列': [
    'Pearl hair accessories combine our metal and acetate base components with freshwater-style pearls set by hand or machine, depending on the design. The range includes pearl-cream claw clips, pearl-studded headbands, bridal hair pins and ponytail wraps.',
    'Pearl quality is the number-one complaint buyers hear from their customers, so we use ABS shell pearls with a uniform coating and reinforced center holes that will not crack during setting. Wedding and boutique buyers can specify cream, white or ivory tones matched to a sample.',
    'This line performs well for bridal, church, holiday-gift and formal-wear markets. Mixed pearl assortments ship from Yiwu with the same low-MOQ flexibility as our clip lines.'
  ],
  '金属抓夹': [
    'Metal claw clips are made from stamped steel or zinc alloy with a polished, plated or powder-coated finish, then fitted with a high-tension spring. They hold heavy or thick hair far more securely than same-size plastic claws and are the go-to choice for the professional salon section.',
    'We control two details that decide repeat orders in this category: spring tension (we supply soft, medium and hard springs so retailers can match regional hair types) and edge finishing (rolled edges prevent scratching during use and shipping).',
    'Custom plating in gold, gunmetal, matte black and rose gold is available, with laser logo engraving on request. Metal claws ship assembled in individual poly bags or blister cards.'
  ],
  '流行配饰': [
    'This line tracks fast-moving fashion demand: satin scrunchies, wide headbands, banana clips, claw sets, ribbon bows and seasonal prints. Styles refresh with the fashion calendar, and we release new designs from Yiwu market intelligence every month.',
    'Trend items are high-turn, low-ticket accessories that drive basket size at checkout — the reason boutique chains and marketplace sellers keep stocking them. Our satin scrunchies are cut from double-layer sand-washed silk-like fabric with no raw seam, and printed patterns use color-fast sublimation.',
    'Because fashion cycles are short, we keep stocked capacity for rapid reorder — popular SKUs ship within 7–15 days — and support small trial quantities so you can test new designs without dead-stock risk.'
  ],
  '其他': [
    'Beyond hair accessories, our Yiwu sourcing network supplies related fashion-accessory categories on the same export service: hair-care tools, compact mirrors, cosmetic bags and small seasonal items. If you are consolidating a mixed container from Yiwu, we can source and quality-check these lines together with your main order.',
    'Everything runs through the same process — sample confirmation, inline inspection before packing, and export documentation from Yiwu. Send us a reference photo or a link and we will quote with landed-cost options.',
    'Customization is available on most items: color, material, packaging and logo. Trial orders are welcome for any SKU in this section.'
  ]
};

let productSeoReady = false;
async function ensureProductSeo(env) {
  if (productSeoReady) return;
  await env.DB.prepare(PRODUCT_SEO_SCHEMA).run();
  // 2026-12-29 中文模式修复：老表 CREATE IF NOT EXISTS 不会补列，显式 ALTER 加 name_zh。
  // 列已存在时 SQLite 报错，catch 忽略；进程级 flag 避免每请求重复建表/ALTER。
  try { await env.DB.prepare("ALTER TABLE product_seo ADD COLUMN name_zh TEXT DEFAULT ''").run(); } catch (e) {}
  await ensureReadIndexes(env);
  productSeoReady = true;
}

function seoTitle(p, seo) {
  const en = (seo && seo.name_en) || '';
  const base = en || String(p.name || '').slice(0, 60);
  return (base + ' | LUNMONT').slice(0, 65);
}
function seoDesc(p, seo) {
  const d = (seo && seo.description_en) || '';
  if (d) return String(d).slice(0, 160);
  const cat = catI18n(p.category).en;
  const sku = p.sku ? (' (SKU ' + p.sku + ')') : '';
  return ('Wholesale ' + cat + sku + ' from LUNMONT, a Yiwu hair accessories manufacturer. '
        + 'Low MOQ, custom designs, worldwide export. Request a quote.').slice(0, 160);
}
function productSlug(p, seo) {
  if (seo && seo.slug) return String(seo.slug).slice(0, 80);
  const sku = String(p.sku || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return sku || ('item-' + p.id);
}
function absImage(img) {
  const s = String(img || '');
  if (/^https?:\/\//i.test(s)) return s.replace(/^https?:\/\/[^/]+/, SEO_ORIGIN);
  return s;
}

function seoPageHead(title, desc, canonical, extraSchema, opts) {
  // 2026-11-23 SEO 补齐：og 完整套件（og:image/site_name/locale）+ twitter:image + robots 显式声明。
  // opts: { ogImage, ogType } —— PDP 用 product + 产品图，分类页用 first 产品图。
  const o = opts || {};
  // 2026-11-30 SEO 修复：产品图缺失时 og 兜底品牌图，绝不引用已下线的旧 SKU 图
  const ogSrc = o.ogImage || (SEO_ORIGIN + '/assets/brand-hero.jpg');
  const ogImg = '<meta property="og:image" content="' + escHtml(ogSrc) + '">\n' +
      '<meta property="og:image:alt" content="' + escHtml(o.ogImageAlt || title) + '">\n' +
      '<meta name="twitter:image" content="' + escHtml(ogSrc) + '">\n';
  return '<!doctype html>\n<html lang="en">\n<head>\n' +
    '<meta charset="utf-8">\n<meta name="viewport" content="width=device-width,initial-scale=1">\n' +
    '<meta name="robots" content="index,follow">\n' +
    '<title>' + escHtml(title) + '</title>\n' +
    '<meta name="description" content="' + escHtml(desc) + '">\n' +
    '<link rel="canonical" href="' + escHtml(canonical) + '">\n' +
    '<link rel="alternate" hreflang="en" href="' + escHtml(canonical) + '">\n' +
    '<link rel="alternate" hreflang="x-default" href="' + escHtml(canonical) + '">\n' +
    '<meta property="og:type" content="' + escHtml(o.ogType || 'website') + '">\n' +
    '<meta property="og:site_name" content="LUNMONT">\n' +
    '<meta property="og:locale" content="en_US">\n' +
    '<meta property="og:title" content="' + escHtml(title) + '">\n' +
    '<meta property="og:description" content="' + escHtml(desc) + '">\n' +
    '<meta property="og:url" content="' + escHtml(canonical) + '">\n' +
    ogImg +
    '<meta name="twitter:card" content="summary_large_image">\n' +
    (o.head || '') + '\n' +
    '<script type="application/ld+json">' + JSON.stringify(extraSchema) + '</script>\n' +
    '<style>' +
    '*{box-sizing:border-box}body{margin:0;background:#fffdf9;color:#0f0e0c;font:16px/1.7 "PingFang SC","Microsoft YaHei",system-ui,sans-serif}' +
    'nav{padding:18px 6vw;border-bottom:1px solid #e7e1d8;display:flex;gap:24px;align-items:center}' +
    'nav a{color:#0f0e0c;text-decoration:none;font-size:14px}.logo{font-weight:700;letter-spacing:.3em}' +
    'main{max-width:1080px;margin:0 auto;padding:40px 6vw 80px}' +
    '.crumb{font-size:13px;color:#7d7770;margin-bottom:20px}.crumb a{color:#9a7b4f;text-decoration:none}' +
    'h1{font-size:clamp(24px,4vw,38px);margin:0 0 12px;line-height:1.3}' +
    '.sub{color:#7d7770;margin-bottom:32px}' +
    '.hero-img{width:100%;max-height:520px;object-fit:contain;background:#f4efe7;margin-bottom:28px}' +
    'h2{font-size:20px;margin:32px 0 12px;border-bottom:1px solid #e7e1d8;padding-bottom:8px}' +
    'table{border-collapse:collapse;width:100%;font-size:14px}td,th{border:1px solid #e7e1d8;padding:10px 14px;text-align:left}th{background:#f6f1e8;width:32%}' +
    '.cta{display:inline-block;margin:28px 8px 0 0;padding:13px 30px;background:#0f0e0c;color:#fff;text-decoration:none;font-size:14px}' +
    '.cta.alt{background:transparent;color:#0f0e0c;border:1px solid #0f0e0c}' +
    '.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:20px}' +
    '.card{border:1px solid #e7e1d8;padding:12px;text-decoration:none;color:inherit;display:block}' +
    '.card img{width:100%;aspect-ratio:1;object-fit:cover;background:#f4efe7}' +
    '.card h3{font-size:14px;margin:10px 0 0;line-height:1.4}' +
    '.faq{border-bottom:1px solid #e7e1d8;padding:14px 0}.faq h3{font-size:16px;margin:0 0 6px}.faq p{margin:0;color:#3d3a35}' +
    '.gal{display:flex;gap:10px;flex-wrap:wrap;margin:-16px 0 8px}' +
    '.gth{border:2px solid #e7e1d8;background:#f4efe7;padding:0;width:76px;height:76px;cursor:pointer}' +
    '.gth:hover,.gth.on{border-color:#9a7b4f}.gth img{width:100%;height:100%;object-fit:cover}' +
    '.keybar{border:1px solid #ece6dd;border-radius:10px;background:#faf7f1;padding:12px 16px;margin-bottom:26px}' +
    '.kb-h{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;gap:12px}' +
    '.kb-t{font-size:12px;letter-spacing:.12em;color:#9a7b4f;font-weight:700}' +
    '.kb-sub{color:#7d7770;font-weight:400;letter-spacing:0;margin-left:8px;font-size:12px}' +
    '.kb-all{font-size:12px;color:#9a7b4f;text-decoration:none;border:1px solid #d8c9ae;border-radius:20px;padding:4px 14px;background:#fff;white-space:nowrap}' +
    '.kb-all:hover{background:#9a7b4f;color:#fff}' +
    '.keylist{display:flex;gap:10px;overflow-x:auto;padding-bottom:2px}' +
    '.keyitem{flex:0 0 auto;display:flex;align-items:center;gap:9px;background:#fff;border:1px solid #e7e1d8;border-radius:10px;padding:6px 14px 6px 6px;text-decoration:none;color:inherit}' +
    '.keyitem:hover{border-color:#9a7b4f;box-shadow:0 4px 12px rgba(154,123,79,.14)}' +
    '.keyitem img{width:44px;height:44px;border-radius:7px;object-fit:cover;background:#f4efe7}' +
    '.ki-t{display:flex;flex-direction:column;max-width:150px}' +
    '.ki-n{font-size:12px;line-height:1.35;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}' +
    '.ki-s{font-size:10px;color:#9a918a;margin-top:2px}' +
    '.ggrid{display:grid;grid-template-columns:repeat(3,1fr);grid-auto-rows:minmax(90px,1fr);gap:3px;background:#f4efe7;border:1px solid #ece6dd;border-radius:10px;overflow:hidden;max-width:760px;margin:0 auto}' +
    '.ggrid img{width:100%;height:100%;object-fit:cover;display:block;cursor:zoom-in;background:#fff}' +
    '.ggrid img.big{grid-column:span 2;grid-row:span 2}' +
    '.gnote{text-align:center;font-size:12px;color:#7d7770;margin:8px 0 0}' +
    '.lightbox{position:fixed;inset:0;background:rgba(10,8,6,.88);display:none;align-items:center;justify-content:center;z-index:99;cursor:zoom-out}' +
    '.lightbox.on{display:flex}.lightbox img{max-width:92vw;max-height:88vh;object-fit:contain;border-radius:6px}' +
    'footer{border-top:1px solid #e7e1d8;padding:28px 6vw;font-size:13px;color:#7d7770;text-align:center}' +
    '</style></head>\n<body>' +
    '<nav><a class="logo" href="/">LUNMONT</a><a href="/">Home</a><a href="/#products">Products</a><a href="/#contact">Contact</a></nav>\n<main>';
}
function seoPageFoot() {
  return '</main><footer>© 2026 LUNMONT · Yiwu Cenova Import and Export Co., Ltd. · ' +
    '<a href="/privacy">Privacy</a> · <a href="/return">Returns</a> · <a href="/terms">Terms</a></footer></body></html>';
}
function crumb(items) {
  return '<div class="crumb">' + items.map((x, i) =>
    x.href ? '<a href="' + escHtml(x.href) + '">' + escHtml(x.name) + '</a>' : escHtml(x.name)
  ).join(' / ') + '</div>';
}

async function renderProductPage(env, slug) {
  await ensureProductSeo(env);
  // 2026-12-30 D1 读守卫：按 slug/sku 点查（原来每请求 SELECT * FROM product_seo 全表 + products 全表扫）
  const slugL = String(slug || '').toLowerCase();
  const rawSkuL = slugL.replace(/^sku:/, '');
  const PROD_COLS = 'id, name, category, image, sku, parent_sku, material, size_type, styles, family, price';
  let seo = null;
  try {
    seo = await env.DB.prepare('SELECT * FROM product_seo WHERE lower(slug)=? LIMIT 1').bind(slugL).first();
  } catch (e) { seo = null; }
  let p = null;
  // 先按 sku 找（最稳，走 products(lower(sku)) 索引），再按 product_seo.slug 反查 sku
  if (rawSkuL) {
    try {
      p = await env.DB.prepare('SELECT ' + PROD_COLS + ' FROM products WHERE lower(sku)=? LIMIT 1').bind(rawSkuL).first();
    } catch (e) { p = null; }
  }
  if (!p && seo && seo.sku) {
    try {
      p = await env.DB.prepare('SELECT ' + PROD_COLS + ' FROM products WHERE lower(sku)=? LIMIT 1').bind(String(seo.sku).toLowerCase()).first();
    } catch (e) { p = null; }
  }
  if (!p) return null;
  if (!seo && p.sku) {
    try {
      seo = await env.DB.prepare('SELECT * FROM product_seo WHERE lower(sku)=? LIMIT 1').bind(String(p.sku).toLowerCase()).first();
    } catch (e) { /* 缺 seo 行也能渲染 */ }
  }
  // 波D-1：运营约束进入 SSR —— 定时下架的产品 PDP 直接 404（访客与搜索引擎一致，
  // 避免隐藏产品还留在 sitemap/收录里）；MOQ 写进规格表让页面内容真实。
  let ops = null;
  try {
    ops = await env.DB.prepare(
      'SELECT moq, stock, hide_at, show_at FROM product_ops WHERE sku=?'
    ).bind(String(p.sku || '').toLowerCase()).first();
  } catch (e) { ops = null; }
  const nowIsoP = new Date().toISOString().replace('T', ' ').slice(0, 19);
  if (opsHidden(ops, nowIsoP)) return null;
  // 波D-3：画廊图（最多 8 张进页面）
  let galleryImgs = [];
  try {
    const g = await env.DB.prepare(
      'SELECT url FROM product_gallery WHERE sku=? ORDER BY sort, created_at LIMIT 8'
    ).bind(String(p.sku || '').toLowerCase()).all();
    galleryImgs = (g.results || []).map(x => absImage(x.url)).filter(Boolean);
  } catch (e) { galleryImgs = []; }
  // 2026-12-21 同产品组图：parent_sku 组内全部花色图（一产品一组图，绝不串产品）
  let groupRows = [];
  try {
    const grpKey = String(p.parent_sku || p.sku || '').trim();
    if (grpKey) {
      const g2 = await env.DB.prepare(
        'SELECT sku, name, image FROM products WHERE (parent_sku=? OR sku=?) AND image IS NOT NULL AND image<>\'\' ORDER BY sku LIMIT 9'
      ).bind(grpKey, grpKey).all();
      groupRows = g2.results || [];
    }
  } catch (e) { groupRows = []; }
  const groupImgs = groupRows.map(r => absImage(r.image)).filter(Boolean);
  const title = seoTitle(p, seo);
  const desc = seoDesc(p, seo);
  const canonical = SEO_ORIGIN + '/p/' + encodeURIComponent(productSlug(p, seo)) + '/';
  const cat = catI18n(p.category);
  const nameEn = (seo && seo.name_en) || String(p.name || '');
  const img = absImage(p.image);
  const specs = [];
  if (p.sku) specs.push(['SKU', escHtml(p.sku)]);
  if (ops && Number(ops.moq) > 0) specs.push(['MOQ', escHtml(String(Number(ops.moq))) + ' pcs']);
  if (ops && Number(ops.stock) >= 0) specs.push(['Availability', Number(ops.stock) === 0
    ? 'Currently out of stock — inquire for restock' : String(Number(ops.stock)) + ' pcs in stock']);
  if (p.material) specs.push(['Material', escHtml(p.material)]);
  if (p.size_type) specs.push(['Size', escHtml(p.size_type)]);
  if (p.styles) specs.push(['Style', escHtml(String(p.styles).replace(/,/g, ', '))]);
  if (p.family) specs.push(['Collection', escHtml(p.family)]);
  if (p.category) specs.push(['Category', escHtml(cat.en)]);
  const specHtml = specs.length
    ? '<h2>Key Specifications</h2><table>' + specs.map(r => '<tr><th>' + r[0] + '</th><td>' + r[1] + '</td></tr>').join('') + '</table>'
    : '';
  // 2026-11-23 SEO 补齐：应用场景 + FAQ（与 FAQPage Schema 一致，内容真实可核验）
  const catLower = cat.en.toLowerCase();
  const faqs = [
    ['What is the MOQ for ' + catLower + ' like ' + nameEn + '?',
     'We support small-batch trial orders. Please contact us with your target quantity and we will confirm the exact MOQ and price for SKU ' + (p.sku || nameEn) + '.'],
    ['Do you offer custom colors or designs for this product?',
     'Yes. Custom colors, finishes and packaging can be discussed. Send reference images or a specification with your inquiry and we will confirm feasibility and any additional cost before production.'],
    ['How do you ship orders from China?',
     'We export from Yiwu, Zhejiang, China and can quote based on your destination port or door address by sea, air or express. Shipping method, lead time and documents are confirmed per order.'],
    ['Can I get a sample before placing a bulk order?',
     'Yes. Sample confirmation of color, material and finish is part of our standard order flow before bulk production.']
  ];
  const faqHtml = '<h2>FAQ</h2>' + faqs.map(f =>
    '<div class="faq"><h3>' + escHtml(f[0]) + '</h3><p>' + escHtml(f[1]) + '</p></div>').join('');
  // Product.image 数组 = 主图 + 同产品花色组 + 画廊（Google 富结果吃多图画廊）
  const allImgs = [...new Set([img, ...groupImgs, ...galleryImgs].filter(Boolean))].slice(0, 9);
  const schema = {
    '@context': 'https://schema.org', '@graph': [
      { '@type': 'Product', '@id': canonical + '#product', name: nameEn,
        image: allImgs.length ? allImgs : undefined,
        description: desc, sku: p.sku || undefined,
        brand: { '@type': 'Brand', name: 'LUNMONT' },
        manufacturer: { '@type': 'Organization', name: 'Yiwu Cenova Import and Export Co., Ltd.' },
        category: cat.en },
      { '@type': 'BreadcrumbList', '@id': canonical + '#breadcrumb', itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: SEO_ORIGIN + '/' },
        { '@type': 'ListItem', position: 2, name: cat.en, item: SEO_ORIGIN + '/c/' + cat.slug + '/' },
        { '@type': 'ListItem', position: 3, name: nameEn, item: canonical }
      ] },
      { '@type': 'FAQPage', '@id': canonical + '#faq', mainEntity: faqs.map(f => ({
        '@type': 'Question', name: f[0],
        acceptedAnswer: { '@type': 'Answer', text: f[1] } })) }
    ]
  };
  // 2026-11-23 SEO 补齐：相关产品（同分类其它 SKU，内链 + 页面厚度）
  // 2026-12-21 升级为「商品键」导航条：置顶到页首，客人看完这款直接点下一款。
  let keybarHtml = '';
  let relatedHtml = '';
  try {
    const rel = await env.DB.prepare(
      'SELECT id, name, image, sku, parent_sku FROM products WHERE category=? AND image IS NOT NULL AND image<>\'\' AND (parent_sku IS NULL OR parent_sku<>?) AND sku<>? ORDER BY id DESC LIMIT 6'
    ).bind(p.category, String(p.parent_sku || p.sku || ''), String(p.sku || '')).all();
    // 2026-12-30 D1 读守卫：只查这 6 个 sku 的 seo 行（原全表 SELECT）
    const relMap = {};
    try {
      const relSkus = [...new Set((rel.results || []).map(r => String(r.sku || '')).filter(Boolean))];
      if (relSkus.length) {
        const sr2 = await env.DB.prepare(
          'SELECT sku, slug, name_en FROM product_seo WHERE sku IN (' + relSkus.map(() => '?').join(',') + ')'
        ).bind(...relSkus).all();
        for (const s of (sr2.results || [])) if (s.sku) relMap[s.sku] = s;
      }
    } catch (e) { /* 缺 seo 降级 */ }
    const items = (rel.results || []).map(r => {
      const seoR = relMap[r.sku];
      const rn = (seoR && seoR.name_en) || String(r.name || '');
      const rh = '/p/' + encodeURIComponent(productSlug(r, seoR)) + '/';
      const ri = absImage(r.image);
      return '<a class="keyitem" href="' + escHtml(rh) + '">' +
        (ri ? '<img src="' + escHtml(ri) + '" alt="' + escHtml(rn) + '" loading="lazy">' : '') +
        '<span class="ki-t"><span class="ki-n">' + escHtml(rn.slice(0, 60)) + '</span>' +
        '<span class="ki-s">' + escHtml(String(r.sku || '')) + '</span></span></a>';
    }).join('');
    if (items) {
      keybarHtml = '<div class="keybar"><div class="kb-h"><span class="kb-t">MORE STYLES · 更多款式' +
        '<span class="kb-sub">看完这款，继续挑 →</span></span>' +
        '<a class="kb-all" href="/c/' + cat.slug + '/">All ' + escHtml(cat.en) + ' ›</a></div>' +
        '<div class="keylist">' + items + '</div></div>';
      relatedHtml = ''; // 键条已承担相关产品导航，底部不再重复
    }
  } catch (e) { /* 相关产品失败不影响主页面 */ }
  // 同产品组图宫格：≥3 张花色 → 1大+小图网格；否则退回单大图
  const gridImgs = [...new Set(groupImgs.length ? groupImgs : [img, ...galleryImgs].filter(Boolean))].slice(0, 9);
  let heroHtml = '';
  if (gridImgs.length >= 3) {
    heroHtml = '<div class="ggrid">' + gridImgs.map((u, i) =>
      '<img' + (i === 0 ? ' class="big" id="pdpHero"' : ' id="pdpHero' + i + '"') +
      ' src="' + escHtml(u) + '" alt="' + escHtml(nameEn) + (i ? ' style ' + (i + 1) : '') + '" loading="' + (i ? 'lazy' : 'eager') + '">'
    ).join('') + '</div>' +
      '<p class="gnote">' + gridImgs.length + ' styles in this set · tap any image to zoom</p>';
  } else if (img) {
    heroHtml = '<img class="hero-img" id="pdpHero" src="' + escHtml(img) + '" alt="' + escHtml(nameEn + ' - ' + cat.en) + '" width="1080" height="800">' +
      (galleryImgs.length ? '<div class="gal">' + [img, ...galleryImgs].filter(Boolean).map(u =>
        '<button class="gth" data-u="' + escHtml(u) + '"><img src="' + escHtml(u) + '" alt="' + escHtml(nameEn) + ' view" loading="lazy"></button>'
      ).join('') + '</div>' : '');
  }
  const body =
    keybarHtml +
    crumb([{ name: 'Home', href: '/' }, { name: cat.en, href: '/c/' + cat.slug + '/' }, { name: nameEn }]) +
    '<h1>' + escHtml(nameEn) + '</h1>' +
    '<p class="sub">' + escHtml(cat.en) + (p.sku ? ' · SKU ' + escHtml(p.sku) : '') + ' · Wholesale &amp; Custom Orders</p>' +
    heroHtml +
    '<h2>Product Overview</h2><p>' + escHtml(desc) + '</p>' + specHtml +
    '<h2>Application Scenarios</h2>' +
    '<p>This ' + escHtml(cat.en.toLowerCase()) + ' is selected by wholesalers and retailers for everyday hair styling and fashion accessory lines. ' +
    'Common retail uses include daily wear, office and casual styling, gift and occasion collections, and salon or boutique displays. ' +
    'For private-label buyers it works well as a staple SKU in mixed hair-accessory orders shipped from Yiwu.</p>' +
    '<h2>Wholesale &amp; Customization</h2>' +
    '<p>LUNMONT supplies hair accessories to wholesalers, retailers and distributors worldwide. ' +
    'Low minimum order quantities, custom colors and designs, and export service from Yiwu, China. ' +
    'Contact us for the latest wholesale price and lead time.</p>' +
    faqHtml + relatedHtml +
    '<a class="cta" href="/#contact">Request a Quote</a>' +
    '<a class="cta alt" href="/c/' + cat.slug + '/">More ' + escHtml(cat.en) + '</a>' +
    '<div class="lightbox" id="lb"><img alt=""></div>' +
    (gridImgs.length >= 3 ? '<script>var lb=document.getElementById("lb"),lbi=lb.querySelector("img");' +
      'document.querySelectorAll(".ggrid img").forEach(function(im){im.onclick=function(){lbi.src=im.src;lb.classList.add("on")}});' +
      'lb.onclick=function(){lb.classList.remove("on")};</script>' : '') +
    (galleryImgs.length ? '<script>document.querySelectorAll(".gth").forEach(function(b){b.onclick=function(){' +
      'var h=document.getElementById("pdpHero");if(h)h.src=b.getAttribute("data-u");' +
      'document.querySelectorAll(".gth").forEach(function(x){x.classList.remove("on")});b.classList.add("on")}});</script>' : '');
  return new Response(seoPageHead(title, desc, canonical, schema, { ogImage: img || undefined, ogType: 'product', head: await analyticsHead(env) }) + body + seoPageFoot(), {
    status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }
  });
}

async function renderCategoryPage(env, slug) {
  await ensureProductSeo(env);
  let catKey = null;
  for (const k of Object.keys(CATEGORY_I18N)) {
    if (CATEGORY_I18N[k].slug === slug) { catKey = k; break; }
  }
  // 2026-11-26 口径对齐：未登记类目（catI18n 兜底 slug）也可开落地页——
  // 从库内实际 category 反查，保证 /c/ 页与首页左树 ↗ 深链永远一致
  if (!catKey) {
    try {
      await ensureProducts(env);
      const cs = await env.DB.prepare('SELECT DISTINCT category FROM products').all();
      for (const row of (cs.results || [])) {
        const c = String(row.category || '').trim();
        if (c && catI18n(c).slug === slug) { catKey = c; break; }
      }
    } catch (e) { /* 库查询失败按原逻辑 return null */ }
  }
  if (!catKey) return null;
  // 反查命中的未登记类目在 CATEGORY_I18N 里没有条目，统一走 catI18n（兜底 slug 同源）
  const ci = catI18n(catKey);
  const rows = await env.DB.prepare(
    'SELECT id, name, category, image, sku, price FROM products WHERE category=? ORDER BY id DESC LIMIT 200'
  ).bind(catKey).all();
  // 2026-12-30 D1 读守卫：按本类目 sku 批量点查 seo（原 SELECT ... FROM product_seo 全表）
  const seoBySku = {};
  try {
    const cSkus = [...new Set((rows.results || []).map(p => String(p.sku || '')).filter(Boolean))];
    for (let i = 0; i < cSkus.length; i += 50) {
      const chunk = cSkus.slice(i, i + 50);
      const sr = await env.DB.prepare(
        'SELECT sku, slug, name_en FROM product_seo WHERE sku IN (' + chunk.map(() => '?').join(',') + ')'
      ).bind(...chunk).all();
      for (const s of (sr.results || [])) if (s.sku) seoBySku[s.sku] = s;
    }
  } catch (e) { /* product_seo 缺表：降级为无英文名 */ }
  const canonical = SEO_ORIGIN + '/c/' + ci.slug + '/';
  const title = ci.en + ' Manufacturer & Wholesale | LUNMONT';
  const desc = ('Wholesale ' + ci.en + ' from LUNMONT, a Yiwu hair accessories supplier. ' +
    'Browse ' + (rows.results || []).length + ' designs with low MOQ and custom options. Request a quote.').slice(0, 160);
  // 2026-11-23 SEO 补齐：分类页 FAQ（与 FAQPage Schema 一致）
  const catFaqs = CATEGORY_FAQS(ci);
  const schema = {
    '@context': 'https://schema.org', '@graph': [
      { '@type': 'CollectionPage', '@id': canonical + '#page', name: ci.en, description: desc, url: canonical },
      { '@type': 'ItemList', numberOfItems: (rows.results || []).length,
        itemListElement: (rows.results || []).slice(0, 50).map((p, i) => ({
          '@type': 'ListItem', position: i + 1,
          url: SEO_ORIGIN + '/p/' + encodeURIComponent(productSlug(p, seoBySku[p.sku])) + '/'
        })) },
      { '@type': 'BreadcrumbList', '@id': canonical + '#breadcrumb', itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: SEO_ORIGIN + '/' },
        { '@type': 'ListItem', position: 2, name: ci.en, item: canonical }
      ] },
      { '@type': 'FAQPage', '@id': canonical + '#faq', mainEntity: catFaqs.map(f => ({
        '@type': 'Question', name: f[0],
        acceptedAnswer: { '@type': 'Answer', text: f[1] } })) }
    ]
  };
  const firstImg = (rows.results || []).map(p => absImage(p.image)).filter(Boolean)[0];
  const cards = (rows.results || []).map(p => {
    const s = seoBySku[p.sku];
    const nm = (s && s.name_en) || String(p.name || '');
    const href = '/p/' + encodeURIComponent(productSlug(p, s)) + '/';
    const im = absImage(p.image);
    return '<a class="card" href="' + escHtml(href) + '">' +
      (im ? '<img src="' + escHtml(im) + '" alt="' + escHtml(nm + ' - ' + ci.en) + '" loading="lazy">' : '') +
      '<h3>' + escHtml(nm) + '</h3></a>';
  }).join('');
  const body =
    crumb([{ name: 'Home', href: '/' }, { name: ci.en }]) +
    '<h1>' + escHtml(ci.en) + ' Wholesale</h1>' +
    '<p class="sub">Explore ' + (rows.results || []).length + ' ' + escHtml(ci.en.toLowerCase()) +
    ' designs. Low MOQ, custom colors and worldwide export from Yiwu, China.</p>' +
    '<div class="grid">' + cards + '</div>' +
    '<h2>Buying Guide</h2>' +
    ((CATEGORY_GUIDE[catKey] || []).map(par => '<p>' + par + '</p>')).join('') +
    '<h2>Why Source From LUNMONT</h2>' +
    '<p>LUNMONT is a Yiwu-based manufacturer and wholesale supplier of hair accessories. ' +
    'We support small-batch orders, custom designs and export shipping. Use the filters on our ' +
    'main site to narrow by style, size and color, or contact us with a SKU list for a quote.</p>' +
    (Object.keys(CATEGORY_I18N).filter(k2 => k2 !== catKey).slice(0, 5).length
      ? '<p>Other collections: ' + Object.keys(CATEGORY_I18N).filter(k2 => k2 !== catKey).slice(0, 5)
          .map(k2 => '<a href="/c/' + CATEGORY_I18N[k2].slug + '/">' + escHtml(CATEGORY_I18N[k2].en) + '</a>').join(' · ') + '</p>'
      : '') +
    '<h2>FAQ</h2>' + catFaqs.map(f =>
      '<div class="faq"><h3>' + escHtml(f[0]) + '</h3><p>' + escHtml(f[1]) + '</p></div>').join('') +
    // 2026-11-30 SEO 修复③：中文参数深链不再暴露给爬虫，改指首页产品区
    '<a class="cta alt" href="/#products">Browse &amp; filter all ' +
    escHtml(ci.en) + ' on our site</a>' +
    '<a class="cta" href="/#contact">Request a Quote</a>';
  return new Response(seoPageHead(title, desc, canonical, schema, { ogImage: firstImg || undefined, head: await analyticsHead(env) }) + body + seoPageFoot(), {
    status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=1800' }
  });
}

async function ensurePosts(env) {
  try { await env.DB.prepare(POSTS_SCHEMA).run(); } catch (e) { /* 已存在 */ }
}
async function renderBlogList(env, request) {
  await ensurePosts(env);
  // 草稿预览不走服务端（浏览器导航带不了 X-Admin-Key），由 blog-preview.html 本地渲染。
  let rows = [];
  try {
    rows = (await env.DB.prepare(
      'SELECT slug, title, meta_desc, cover, tags, published, updated_at FROM posts WHERE published=1 ORDER BY updated_at DESC LIMIT 60'
    ).all()).results || [];
  } catch (e) { rows = []; }
  // 平滑接管：一篇未发布且非草稿预览时返回 null ⇒ 落回原静态采购指南页；
  // 首篇文章上线后 CMS 自动接管 /blog/。
  if (!rows.length) return null;
  const canonical = SEO_ORIGIN + '/blog/';
  const title = 'Hair Accessories Sourcing Blog | LUNMONT';
  const desc = 'Practical guides on sourcing hair clips and accessories from Yiwu: MOQ, materials, quality checks, trends and import tips for wholesale buyers.';
  const cards = rows.map(p => {
    const href = '/blog/' + encodeURIComponent(p.slug) + '/';
    const tags = String(p.tags || '').split(',').filter(Boolean).slice(0, 3);
    return '<a class="card" href="' + escHtml(href) + '">' +
      (p.cover ? '<img src="' + escHtml(absImage(p.cover)) + '" alt="' + escHtml(p.title) + '" loading="lazy">' : '') +
      '<h3>' + escHtml(p.title) + (Number(p.published) ? '' : ' <small>[draft]</small>') + '</h3>' +
      '<p style="font-size:13px;color:#7d7770;margin:6px 0 0">' + escHtml(p.meta_desc || '').slice(0, 120) + '</p>' +
      (tags.length ? '<p style="font-size:11px;color:#9a7b4f;margin:6px 0 0">' + tags.map(t => '#' + escHtml(t.trim())).join(' ') + '</p>' : '') +
      '</a>';
  }).join('');
  const schema = {
    '@context': 'https://schema.org', '@type': 'Blog', '@id': canonical + '#blog',
    name: 'LUNMONT Sourcing Blog', url: canonical,
    publisher: { '@type': 'Organization', name: 'Yiwu Cenova Import and Export Co., Ltd.' }
  };
  const body =
    crumb([{ name: 'Home', href: '/' }, { name: 'Blog' }]) +
    '<h1>Sourcing &amp; Buying Guides</h1>' +
    '<p class="sub">Field notes from a Yiwu hair accessories manufacturer: how to evaluate materials, set trial-order MOQ, run quality checks and pick styles that retail well. Written for wholesalers, retailers and distributors.</p>' +
    (rows.length ? '<div class="grid">' + cards + '</div>'
      : '<p>No articles published yet — our sourcing guides are on the way. In the meantime, <a href="/#contact" style="color:#9a7b4f">contact us</a> for product questions.</p>') +
    '<a class="cta" href="/#products">Browse Products</a>' +
    '<a class="cta alt" href="/#contact">Request a Quote</a>';
  return new Response(seoPageHead(title, desc, canonical, schema, { head: await analyticsHead(env) }) + body + seoPageFoot(), {
    status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=600' }
  });
}
async function renderBlogPost(env, slug) {
  await ensurePosts(env);
  let p = null;
  try {
    p = await env.DB.prepare(
      'SELECT * FROM posts WHERE slug=? AND published=1'
    ).bind(slug.toLowerCase()).first();
  } catch (e) { return null; }
  if (!p) return null;
  const canonical = SEO_ORIGIN + '/blog/' + encodeURIComponent(p.slug) + '/';
  const title = String(p.title || '').slice(0, 70) + ' | LUNMONT';
  const desc = String(p.meta_desc || '').slice(0, 160) || String(p.title || '');
  const cover = absImage(p.cover || '');
  // 正文已在保存时净化；这里再净化一次（防御历史脏数据/直接改库）
  const bodyHtml = sanitizePostHtml(p.body_html || '');
  const schema = {
    '@context': 'https://schema.org', '@graph': [
      { '@type': 'BlogPosting', '@id': canonical + '#article', headline: String(p.title || '').slice(0, 200),
        description: desc, url: canonical,
        image: cover || undefined,
        datePublished: p.created_at || undefined, dateModified: p.updated_at || undefined,
        author: { '@type': 'Organization', name: 'LUNMONT Sourcing Team' },
        publisher: { '@type': 'Organization', name: 'Yiwu Cenova Import and Export Co., Ltd.' } },
      { '@type': 'BreadcrumbList', '@id': canonical + '#breadcrumb', itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: SEO_ORIGIN + '/' },
        { '@type': 'ListItem', position: 2, name: 'Blog', item: SEO_ORIGIN + '/blog/' },
        { '@type': 'ListItem', position: 3, name: String(p.title || '') }
      ] }
    ]
  };
  const body =
    crumb([{ name: 'Home', href: '/' }, { name: 'Blog', href: '/blog/' }, { name: String(p.title || '') }]) +
    '<article style="max-width:760px;margin:0 auto">' +
    '<h1>' + escHtml(String(p.title || '')) + '</h1>' +
    '<p class="sub" style="font-size:13px">Updated ' + escHtml(String(p.updated_at || '').slice(0, 10)) + ' · LUNMONT sourcing team</p>' +
    (cover ? '<img class="hero-img" src="' + escHtml(cover) + '" alt="' + escHtml(String(p.title || '')) + '">' : '') +
    '<div class="post">' + bodyHtml + '</div>' +
    '<p style="margin-top:34px"><a class="cta" href="/#contact">Talk to us about sourcing</a> ' +
    '<a class="cta alt" href="/blog/">More guides</a></p>' +
    '</article>';
  const extraCss = 'h2{margin-top:28px}article p{margin:14px 0}article ul,article ol{padding-left:26px;margin:14px 0}article li{margin:6px 0}' +
    'article table{margin:16px 0}article img{max-width:100%;height:auto;border-radius:8px;margin:14px 0}' +
    'article blockquote{border-left:3px solid #9a7b4f;margin:16px 0;padding:6px 18px;color:#5c554c;background:#f8f4ec}';
  return new Response(
    seoPageHead(title, desc, canonical, schema, { ogType: 'article', ogImage: cover || undefined, head: await analyticsHead(env) })
      .replace(/<\/style>\s*$/, extraCss + '</style>') + body + seoPageFoot(), {
    status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=1800' }
  });
}

async function renderSitemap(env) {
  await ensureProductSeo(env);
  const staticUrls = [
    ['/', 'weekly', '1.0'], ['/privacy', 'yearly', '0.3'], ['/return', 'yearly', '0.3'],
    ['/terms', 'yearly', '0.3'], ['/about', 'monthly', '0.5'],
    ['/factory', 'monthly', '0.5'], ['/certificates', 'monthly', '0.4'],
    ['/blog', 'monthly', '0.5']  // 2026-11-23 采购指南（静态页 site/blog.html）
  ];
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';
  for (const [u, f, pr] of staticUrls) {
    xml += '  <url><loc>' + SEO_ORIGIN + u + '</loc><changefreq>' + f + '</changefreq><priority>' + pr + '</priority></url>\n';
  }
  const cats = [];
  const seenCat = new Set();
  for (const k of Object.keys(CATEGORY_I18N)) { cats.push('/c/' + CATEGORY_I18N[k].slug + '/'); seenCat.add(CATEGORY_I18N[k].slug); }
  const rows = await env.DB.prepare('SELECT id, sku, name, category FROM products ORDER BY id DESC LIMIT 5000').all();
  // 库内实际出现但未登记的类目也进 sitemap（与 renderCategoryPage 反查放开同口径）
  for (const p of (rows.results || [])) {
    const c = String(p.category || '').trim();
    if (!c) continue;
    const sl = catI18n(c).slug;
    if (!seenCat.has(sl)) { seenCat.add(sl); cats.push('/c/' + sl + '/'); }
  }
  const seoRows = await env.DB.prepare('SELECT sku, slug FROM product_seo').all();
  const seoBySku = {};
  for (const s of (seoRows.results || [])) if (s.sku) seoBySku[s.sku] = s;
  // 波D-1：定时下架的产品不进 sitemap（与 PDP 404 同口径，搜索引擎自动衰减）
  // 波E：已发布博客进 sitemap
  try {
    const bp = await env.DB.prepare('SELECT slug FROM posts WHERE published=1 ORDER BY updated_at DESC LIMIT 200').all();
    for (const s of (bp.results || [])) {
      if (s.slug) cats.push('/blog/' + encodeURIComponent(String(s.slug)) + '/');
    }
  } catch (e) { /* 表未建 = 还没有博客 */ }
  let opsHiddenSet = new Set();
  try {
    const nowS = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const opsRows = await env.DB.prepare('SELECT sku, hide_at, show_at FROM product_ops').all();
    for (const o of (opsRows.results || [])) {
      if (opsHidden(o, nowS)) opsHiddenSet.add(String(o.sku || '').toLowerCase());
    }
  } catch (e) { /* 表未建 = 无隐藏 */ }
  for (const p of (rows.results || [])) {
    if (opsHiddenSet.has(String(p.sku || '').toLowerCase())) continue;
    cats.push('/p/' + encodeURIComponent(productSlug(p, seoBySku[p.sku])) + '/');
  }
  // 2026-11-30 SEO 修复：URL 去重（sitemap 不允许重复 <loc>）
  const seenUrl = new Set();
  for (const u of cats) {
    if (seenUrl.has(u)) continue; seenUrl.add(u);
    xml += '  <url><loc>' + SEO_ORIGIN + u + '</loc><changefreq>weekly</changefreq><priority>0.7</priority></url>\n';
  }
  xml += '</urlset>\n';
  return new Response(xml, {
    status: 200, headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }
  });
}

async function handleSeoApi(env, request, route, method) {
  if (route === '/seo/products' && method === 'GET') {
    await ensureProductSeo(env);
    const r = await env.DB.prepare('SELECT sku, name_en, slug, description_en FROM product_seo ORDER BY sku').all();
    return json({ ok: true, items: r.results || [] });
  }
  if (route === '/seo/products' && method === 'POST') {
    if (!(await checkAdmin(env, request))) return json({ error: 'unauthorized' }, 401);
    let body;
    try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
    const items = body && body.items;
    if (!Array.isArray(items) || !items.length || items.length > 300)
      return json({ error: 'items array 1..300 required' }, 400);
    await ensureProductSeo(env);
    const stmts = [];
    for (const it of items) {
      const sku = String((it && it.sku) || '').trim().slice(0, 80);
      if (!sku) continue;
      const name_en = String(it.name_en || '').trim().slice(0, 120);
      const slug = String(it.slug || '').trim().toLowerCase().slice(0, 80);
      const description_en = String(it.description_en || '').trim().slice(0, 300);
      stmts.push(env.DB.prepare(
        "INSERT INTO product_seo (sku, name_en, slug, description_en, updated_at) VALUES (?, ?, ?, ?, datetime('now')) " +
        "ON CONFLICT(sku) DO UPDATE SET name_en=excluded.name_en, slug=excluded.slug, " +
        "description_en=excluded.description_en, updated_at=excluded.updated_at"
      ).bind(sku, name_en, slug, description_en));
    }
    if (stmts.length) await env.DB.batch(stmts);
    await bumpVer(env, 'products');
    return json({ ok: true, saved: stmts.length });
  }
  return null;
}

export default {
  async fetch(request, env, ctx) {
    const { method } = request;
    const url = new URL(request.url);
    const path = url.pathname;
    // 访客看板：GET HTML 才记（admin 面板、非页面路径除外）。waitUntil 异步落库，
    // 响应零延迟；recordVisit 内部全 try/catch，绝不拖垮页面。
    const recordPageVisit = function (p) {
      if (method !== 'GET' || !ctx || typeof ctx.waitUntil !== 'function') return;
      if (BOT_UA.test(request.headers.get('User-Agent') || '')) return;
      if (/^\/(admin|i18n\/|api\/)/i.test(p)) return;
      ctx.waitUntil(recordVisit(env, request, p));
    };

    // 2026-12-30 D1 读放大防护：挡「curl 全站扫描」——非白名单 curl UA 直接 403，不触 D1。
    // 白名单：本机工具 UA curl/8.0、带 X-Admin-Key 的调用、?flat=1/?seo=1 对账探测、登录客户 cookie。
    const _ua = request.headers.get('User-Agent') || '';
    if (/^curl\//i.test(_ua) && !/^curl\/8\.0\b/i.test(_ua) &&
        !request.headers.get('X-Admin-Key') && !url.searchParams.get('flat') && !url.searchParams.get('seo') &&
        !(request.headers.get('Cookie') || '').includes('lm_cust=')) {
      return new Response('Forbidden', { status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
    }

    // 2026-11-22 SEO：规范域归一到 www.lunmont.com（Google 只索引一个域，消除三域重复内容）
    // 只在入口做 301，不碰静态资源 / API 逻辑，后台编辑功能完全不变。
    // workers.dev 调试域保留放行（内部用，不进 sitemap）。
    // 2026-11-25 修复：301 只重定向 GET/HEAD。POST 走 301 会跨源（lunmont.com→www），
    // 重定向响应无 CORS 头 → 浏览器 fetch 直接抛网络错误（admin 登录"网络异常"根因）。
    // POST/PUT 等 API 请求不会被搜索引擎索引，放行不重定向无 SEO 损失。
    // ⚠️ 2026-11-30：必须在 wrangler.jsonc 开 assets.run_worker_first=true。
    // 默认 CF Assets 先返回静态 HTML，apex 根路径不会经过这段 301 → 页面留在 lunmont.com，
    // 页内 /api/* 又被这里 301 到 www 且无 CORS → fetch 全挂，页面停在硬编码旧文案。
    const host = (url.hostname || '').toLowerCase();
    if ((method === 'GET' || method === 'HEAD') && (host === 'lunmont.com' || host === 'lunmont.asia')) {
      const canonical = new URL(request.url);
      canonical.hostname = 'www.lunmont.com';
      return new Response(null, {
        status: 301,
        headers: { 'Location': canonical.toString(), 'Cache-Control': 'public, max-age=3600' }
      });
    }

    // 2026-11-22 SEO 落地页：必须在静态资源放行之前拦截。
    // CF Workers Static Assets 的路由优先级：Worker 先跑，只有 Worker 放行才查 assets。
    // 路径用 /p/ /c/ 全新前缀，绝不与现有页面（/products /privacy）冲突。
    // 2027-01-01 P0-2：SSR 落地页（/p /c /blog /sitemap）统一走 colo+KV 双层缓存。
    // 此前只有 sitemap 有缓存，5000+ 产品 URL 的爬虫长尾完全裸穿 D1（单次 150-800 行读），
    // 是日读额度的头号黑洞。缓存键归一去 query（SSR 内容与 ?lang 无关，英文版式权威）；
    // 登录客户/管理员不吃此层（SSR 页面无个性化内容，但保守起见 cookie 命中直接穿透）。
    const ssrCacheGet = async function (p) {
      if (request.headers.get('X-Admin-Key')) return { hit: null };
      if ((request.headers.get('Cookie') || '').indexOf(CUST_COOKIE + '=') >= 0) return { hit: null };
      const su = new URL(request.url); su.search = '';
      const skey = new Request(su.href, { method: 'GET' });
      const hit = await matchCache(skey);
      if (hit) return { hit, su, skey, fromColo: true };
      const kvHit = await matchKv(env, su, skey);
      if (kvHit) return { hit: kvHit, su, skey };
      return { hit: null, su, skey };
    };
    const ssrCachePut = async function (slot, r) {
      if (!slot || !slot.skey) return;
      try { await putSsrCache(slot.skey, r.clone(), env, slot.su); } catch (e) {}
    };
    if (method === 'GET' || method === 'HEAD') {
      try {
        if (path === '/sitemap.xml' || path === '/sitemap') {
          // 2026-12-31 D1 额度守卫：sitemap 一次读 products+product_seo+
          // product_ops+posts ≈ 9000 行，爬虫高频命中之前完全裸奔。
          // 走 colo+KV 双层（同 /api 口径），1 小时全局最多穿透一次。
          const st = await ssrCacheGet(path);
          if (st.hit) return method === 'HEAD' ? new Response(null, { status: 200, headers: st.hit.headers }) : st.hit;
          const r = await renderSitemap(env);
          await ssrCachePut(st, r);
          return method === 'HEAD' ? new Response(null, { status: 200, headers: r.headers }) : r;
        }
        const pm = path.match(/^\/p\/([^\/]+)\/?$/);
        if (pm) {
          // 2026-11-30 SEO 修复：无尾斜杠 301 到 canonical 口径 /p/xxx/
          if (!path.endsWith('/')) {
            return new Response(null, { status: 301, headers: { 'Location': path + '/', 'Cache-Control': 'public, max-age=3600' } });
          }
          const stp = await ssrCacheGet(path);
          if (stp.hit) { recordPageVisit(path); return method === 'HEAD' ? new Response(null, { status: 200, headers: stp.hit.headers }) : stp.hit; }
          const r = await renderProductPage(env, decodeURIComponent(pm[1]));
          if (r) { await ssrCachePut(stp, r); recordPageVisit(path); return method === 'HEAD' ? new Response(null, { status: 200, headers: r.headers }) : r; }
        }
        const cm = path.match(/^\/c\/([^\/]+)\/?$/);
        if (cm) {
          if (!path.endsWith('/')) {
            return new Response(null, { status: 301, headers: { 'Location': path + '/', 'Cache-Control': 'public, max-age=3600' } });
          }
          const stc = await ssrCacheGet(path);
          if (stc.hit) { recordPageVisit(path); return method === 'HEAD' ? new Response(null, { status: 200, headers: stc.hit.headers }) : stc.hit; }
          const r = await renderCategoryPage(env, decodeURIComponent(cm[1]));
          if (r) { await ssrCachePut(stc, r); recordPageVisit(path); return method === 'HEAD' ? new Response(null, { status: 200, headers: r.headers }) : r; }
        }
        // 波E：博客 CMS —— /blog/ 列表、/blog/<slug>/ 详情，静态放行前拦截。
        // 原静态 site/blog.html 采购指南被 CMS 取代（run_worker_first=true，Worker 先命中）。
        // 注意：拦截失败（无已发布文章）时仍照常返回列表页（空态有引导文案），
        // 绝不回退到旧静态页造成两套「博客」并存。
        if (path === '/blog' || path === '/blog/') {
          // 草稿/带参视图不缓存（缓存键归一会吞掉 query），仅纯路径走双层缓存
          const blCacheable = !(url.search || '').replace(/[?&]$/, '');
          const stb = blCacheable ? await ssrCacheGet(path) : { hit: null };
          if (stb.hit) { recordPageVisit(path); return method === 'HEAD' ? new Response(null, { status: 200, headers: stb.hit.headers }) : stb.hit; }
          const r = await renderBlogList(env, request);
          if (r) { if (blCacheable) await ssrCachePut(stb, r); recordPageVisit(path); return method === 'HEAD' ? new Response(null, { status: 200, headers: r.headers }) : r; }
          // 无文章：放行给静态 blog.html（老采购指南继续在线）
        }
        const bm = path.match(/^\/blog\/([^\/]+)\/?$/);
        if (bm) {
          if (!path.endsWith('/')) {
            return new Response(null, { status: 301, headers: { 'Location': path + '/', 'Cache-Control': 'public, max-age=3600' } });
          }
          const stbp = await ssrCacheGet(path);
          if (stbp.hit) { recordPageVisit(path); return method === 'HEAD' ? new Response(null, { status: 200, headers: stbp.hit.headers }) : stbp.hit; }
          const r = await renderBlogPost(env, decodeURIComponent(bm[1]));
          if (r) { await ssrCachePut(stbp, r); recordPageVisit(path); return method === 'HEAD' ? new Response(null, { status: 200, headers: r.headers }) : r; }
          // 文章不存在：落到后面的静态/404 回退逻辑
        }
      } catch (e) {
        // SEO 页渲染失败绝不影响主站：放行给静态资源/原有逻辑
      }
    }

    // 2027-01-01 源文件卫生（P0）：部署目录里的后端源码/备份/内部配置绝不对外回吐。
    // wrangler 该版本 assets 无 exclude 字段，worker 先跑（run_worker_first:true）直接拦 404。
    // /products.js 是已下线的旧静态产品包（首页现走 /api + /data-snapshot.json），一并封死。
    if (method === 'GET' || method === 'HEAD') {
      if (/^\/(worker\.mjs|site-config\.json|README\.md|products\.js)$/i.test(path) ||
          /\.bak([-.]|$)/i.test(path) || /\.backup$/i.test(path) ||
          path.startsWith('/.wrangler/') || path.startsWith('/_site_retired')) {
        return new Response('Not Found', { status: 404,
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
      }
    }

    // 静态资源放行 + 补 CORS：产品图要给「色点取色编辑器」用 canvas 读像素，
    // 没有 Access-Control-Allow-Origin 时 img 能显示但画布被污染，getImageData 全 0。
    if (!path.startsWith('/api/')) {
      const res = await env.ASSETS.fetch(request);
      // 全站西语：所有静态 HTML 注入同一个 i18n.js；它有 #langSwitch 时自动跳过。
      if (method !== 'HEAD' && res.status === 200 && !path.startsWith('/i18n/') &&
          /text\/html/i.test(res.headers.get('Content-Type') || '')) {
        recordPageVisit(path);
        try {
          let html = await res.text();
          const hHtml = new Headers(res.headers);
          hHtml.set('Content-Type', 'text/html; charset=utf-8');
          // 2026-11-30 全站可编辑化：静态页 [data-ck] 元素注入 D1 内容（SSR 直出）
          if (STATIC_PAGE_HTML.test(path)) {
            try { html = injectCk(html, await ssrContentMap(env)); } catch (e) { /* 注入失败原样返回 */ }
          }
          // 2026-12-06 P0-5：GA4 埋点 + GSC 验证 meta 注入（未配置=空串零开销）
          try {
            const ah = await analyticsHead(env);
            if (ah && html.indexOf('googletagmanager.com/gtag') < 0 && html.indexOf('google-site-verification') < 0) {
              // 同 i18n 注入：锚定最后一个 </head>，防命中 JS 字符串字面量
              const hAnchor = html.toLowerCase().lastIndexOf('</head>');
              if (hAnchor >= 0) html = html.slice(0, hAnchor) + ah + html.slice(hAnchor);
            }
          } catch (e) { /* 注入失败保持原样 */ }
          if (!html.includes('/i18n.js')) {
            // 🔴 锚定「最后一个」</body>，绝不能用 replace('</body>') 命中第一个：
            // 首页内联 JS 里的字符串字面量（如博客草稿预览 HTML）也含 </body>，
            // 且出现在真实 </body> 之前 —— 命中字符串内部会把 <script> 插进脚本块，
            // 其中的 </script> 提前闭合脚本，导致后半页 JS 全部当成正文渲染（2026-12-06 事故）。
            const anchor = html.lastIndexOf('</body>');
            const injected = anchor >= 0
              ? html.slice(0, anchor) + '<script src="/i18n.js?v=20261229c" defer></script>' + html.slice(anchor)
              : html;
            return new Response(injected, { status: 200, headers: hHtml });
          }
          return new Response(html, { status: 200, headers: hHtml });
        } catch (e) { /* 注入失败保持原样 */ }
      }
      const isImg = /\.(jpe?g|png|webp|gif|avif|svg)$/i.test(path);
      if (!isImg) {
        // 2026-11-23 SEO 补齐：CF assets 未命中会返回空 body 的 404，
        // Google 抓取到空 404 无法回收链接权重。改为回退渲染 site/404.html（状态仍 404）。
        if (res.status === 404) {
          try {
            const notFoundReq = new Request(new URL('/404.html', request.url).toString(), { headers: request.headers });
            const nf = await env.ASSETS.fetch(notFoundReq);
            if (nf.status === 200) {
              const h = new Headers(nf.headers);
              h.set('Content-Type', 'text/html; charset=utf-8');
              return new Response(nf.body, { status: 404, statusText: 'Not Found', headers: h });
            }
          } catch (e) { /* 回退失败则原样返回空 404 */ }
        }
        return res;
      }
      const h = new Headers(res.headers);
      h.set('Access-Control-Allow-Origin', '*');
      h.set('Cross-Origin-Resource-Policy', 'cross-origin');
      // 图片内容不变，缓存策略沿用 assets 层；这里只补 CORS 头
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
    }
    const route = path.slice(4); // after /api
    env._wr = route;  // 2027-01-01: auditLog 写后缓存失效按路由分族
    // 2027-01-01 安全加固：密钥若仍是出厂默认 lunmont2026，除「换密钥/登录」外
    // 所有写接口一律 403（adminKeyOf 有 60s memoize，成本≈0）。当前线上密钥已换，
    // 此项只防「重置/回退到出厂值」后的裸奔窗口。
    if (method !== 'GET' && method !== 'HEAD' && route !== '/admin/key' && route !== '/admin/login' &&
        !route.startsWith('/inquiries') && !route.startsWith('/shop/')) {
      const ak = await adminKeyOf(env);
      if (ak === 'lunmont2026') return json({ error: 'default admin key in use — rotate via /api/admin/key' }, 403);
    }

    // D1 读放大守卫：公开 GET 先查 colo 缓存（详见 API_CACHE_TTL 注释）
    const ttl = API_CACHE_TTL[route] || 0;
    const ckey = ttl > 0 ? anonCacheKey(request, url) : null;
    // 匿名才吃 max-age；登录客户/管理员响应一律 no-store（批发档/专属价/管理回显绝不进浏览器缓存）
    const age = ckey ? ttl : (ttl > 0 ? -1 : 0);
    if (ckey) {
      const hit = await matchCache(ckey);
      if (hit) return hit;
      // colo 未命中先看 KV 全局快照：全地球同 URL 每小时最多穿透 D1 一次
      const kvHit = await matchKv(env, url, ckey);
      if (kvHit) return kvHit;
    }

    // 2026-11-22 SEO 文案 API（独立 product_seo 表，不碰 products）
    if (route === '/seo/products' && (method === 'GET' || method === 'POST')) {
      const r = await handleSeoApi(env, request, route, method);
      if (r) {
        // 2026-12-30：公开 GET 全表读 product_seo（几千行/次）→ 走 colo 缓存（管理员/客户绕开见 anonCacheKey）
        if (method === 'GET' && ttl > 0) {
          try {
            const h = new Headers(r.headers);
            h.set('Cache-Control', ckey ? ('public, max-age=' + ttl) : 'no-store');
            const r2 = new Response(r.body, { status: r.status, headers: h });
            return await putCache(ckey, r2, env, url);
          } catch (e) { /* 缓存包装失败原样返回 */ }
        }
        return r;
      }
    }

    // 2026-11-26 SEO 对齐：线上品类 → 英文 slug 映射（公开只读，带商品数）。
    // 首页类目树/筛选深链与 /c/ 落地页共用同一口径，工作站⑬也能直接展示落地页地址。
    if (route === '/seo/categories' && method === 'GET') {
      try {
        await ensureProducts(env);
        const r = await env.DB.prepare('SELECT category, COUNT(*) AS n FROM products GROUP BY category ORDER BY n DESC').all();
        const categories = (r.results || []).map(row => {
          const cat = String(row.category || '').trim();
          const i = catI18n(cat || '其他');
          return { category: cat, count: row.n, slug: i.slug, en: i.en, path: '/c/' + i.slug + '/' };
        });
        return putCache(ckey, json({ ok: true, categories }, 200, [], age), env, url);
      } catch (e) {
        return json({ ok: false, categories: [], error: String(e && e.message || e).slice(0, 120) }, 500, [], -1);
      }
    }

    // 2026-12-29 中文名回填（中文模式修复）：只写 product_seo.name_zh，绝不碰 name_en。
    // 复用 X-Admin-Key 门禁；ON CONFLICT 更新 name_zh，新建行 name_en 留空（英文卡名
    // 已在 products.name，nameEn join 不到不影响英文模式）。
    if (route === '/seo/name-zh' && method === 'POST') {
      if (!(await checkAdmin(env, request))) return json({ error: 'unauthorized' }, 401);
      let body;
      try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      const items = Array.isArray(body && body.items) ? body.items : null;
      if (!items || !items.length || items.length > 300) return json({ error: 'items array 1..300 required' }, 400);
      try {
        await ensureProductSeo(env);
        const stmts = [];
        for (const it of items) {
          const sku = String((it && it.sku) || '').trim().slice(0, 80);
          const name_zh = String((it && it.name_zh) || '').trim().slice(0, 120);
          if (!sku || !name_zh) continue;
          stmts.push(env.DB.prepare(
            "INSERT INTO product_seo (sku, name_zh, updated_at) VALUES (?, ?, datetime('now')) " +
            "ON CONFLICT(sku) DO UPDATE SET name_zh=excluded.name_zh, updated_at=excluded.updated_at"
          ).bind(sku, name_zh));
        }
        if (stmts.length) await env.DB.batch(stmts);
        await bumpVer(env, 'products');
        return json({ ok: true, saved: stmts.length });
      } catch (e) {
        return json({ error: 'save failed', detail: String(e && e.message || e).slice(0, 160) }, 500);
      }
    }

    // —— 管理登录校验（公开：登录本身就是换取校验结果）——
    // ⚠️ 登录页本体是静态文件 site/admin.html：CF 的 assets 层在 Worker 之前处理
    // assets 先回 404，所以页面只能走静态文件，Worker 只保留这个 JSON 接口。
    if (route === '/admin/login' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      // 2026-12-05 安全修复：管理登录口此前完全无限速 —— 密钥一旦偏弱即可被脚本
      // 无限爆破（客户登录口反而有 12 次/15min 限速）。复用同一套限速器。
      const ip = (request.headers.get('CF-Connecting-IP') || '').slice(0, 64);
      if (loginThrottle(ip, 'admin')) return json({ error: 'too many attempts, wait 15 min' }, 429);
      // 复用同一把内部密钥做比对（probe = 伪造一个只带 X-Admin-Key 的请求）
      const probe = new Request(request.url, { headers: { 'X-Admin-Key': String((body && body.key) || '') } });
      if (!(await checkAdmin(env, probe))) {
        loginFailRecord(ip, 'admin');
        return json({ error: 'unauthorized' }, 401);
      }
      loginFails.delete(ip + '|admin');
      // 顺带回是否还是出厂密钥：前端登录后提示「该换密钥了」，但绝不回密钥本身
      let weak = false;
      try {
        const r = await env.DB.prepare("SELECT value FROM settings WHERE key='admin_key'").first();
        weak = !!r && r.value === 'lunmont2026';
      } catch (e) { weak = false; }
      return json({ ok: true, weakDefaultKey: weak });
    }

    // 2026-12-05 管理密钥更换接口：旧密钥过门禁（X-Admin-Key）+ 新密钥 12-128 位。
    // 此前换密钥只能进 CF 控制台手改 D1（用户没有自动化 Token，见长期备忘），
    // 导致密钥轮换事实上从不发生。写成功后前端需同步 sessionStorage 并重登录。
    if (route === '/admin/key' && method === 'POST') {
      if (!(await checkAdmin(env, request))) return json({ error: 'unauthorized' }, 401);
      let body;
      try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      const nk = String((body && body.newKey) || '').trim();
      if (nk.length < 12 || nk.length > 128 || /\s/.test(nk))
        return json({ error: 'new key must be 12-128 chars, no spaces' }, 400);
      try {
        await env.DB.prepare(SETTINGS_SCHEMA).run();
        await env.DB.prepare(
          "INSERT INTO settings (key, value) VALUES ('admin_key', ?) " +
          'ON CONFLICT(key) DO UPDATE SET value=excluded.value'
        ).bind(nk).run();
        _admMemo = { at: 0, val: null };
        return json({ ok: true, hint: '请立即用新密钥重新登录，并更新工作站 .platform_keys.json::siteAdminKey' });
      } catch (e) {
        return json({ error: 'key change failed', detail: String(e && e.message || e).slice(0, 120) }, 500);
      }
    }

    if (route === '/products' && method === 'GET') {
      // 2027-01-01 R2 目录快照：匿名零售视角在 D1 之前优先读 R2（1 次对象读替代 ~6000 行全表扫）。
      // 仅 ckey 存在（匿名/无 flat|stats/无 admin|cust cookie）且非 tier=auto 时命中，
      // 绝不让批发专属价或管理视图吃到公开快照。命中再回填 colo+KV，跨 colo 也不再打 D1。
      if (ckey && url.searchParams.get('tier') !== 'auto') {
        const r2Body = await matchR2Catalog(env);
        if (r2Body) {
          const r2Resp = new Response(r2Body, { status: 200, headers: {
            'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=' + age,
            'X-Catalog-R2': '1' } });
          return putCache(ckey, r2Resp, env, url);
        }
        // R2 未开通/未命中 → D1 blob 快照（~6 行点查替代 ~6000 行全表扫）
        const blobBody = await matchCatalogBlob(env);
        if (blobBody) {
          const bResp = new Response(blobBody, { status: 200, headers: {
            'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=' + age,
            'X-Catalog-Blob': '1' } });
          return putCache(ckey, bResp, env, url);
        }
      }
      // ⚠️ 必须先跑迁移：变体列（parent_sku/color/color2/pattern）只在 ensureProducts 里补，
      // 之前 GET 不调用它 → 新列永远不存在 → 下面的 SELECT 报错 → 静默降级成老字段。
      // 迁移失败也绝不阻塞出数据：catch 住继续走老查询。
      try { await ensureProducts(env); } catch (e) { /* 迁移失败：下面自动降级 */ }
      // 绝不 SELECT 迁移中才补的列（updated_at 曾因 SQLite 限制加不上，
      // 一条 SELECT 报错就被 catch 成空数组 —— 首页产品区会整体消失，且完全静默）
      let rows = [];
      let hasVariant = true;
      let hasTaxonomy = true;
      try {
        const r = await env.DB.prepare(
          'SELECT id, name, category, image, sku, parent_sku, color, color2, pattern, ' +
          'material, size_type, styles, family, price, price_wholesale ' +
          'FROM products ORDER BY id DESC LIMIT 6000'
        ).all();
        rows = r.results || [];
      } catch (e) {
        // price/taxonomy 列未补齐时单独降级：退回只有变体列的查询（price=0 前端显示询价）
        hasTaxonomy = false;
        try {
          const r = await env.DB.prepare(
            'SELECT id, name, category, image, sku, parent_sku, color, color2, pattern ' +
            'FROM products ORDER BY id DESC LIMIT 6000'
          ).all();
          rows = r.results || [];
        } catch (e) {
          hasVariant = false; // 变体列未补齐 -> 退回老查询，产品区照常出数据
          try {
            const r = await env.DB.prepare(
              'SELECT id, name, category, image, sku FROM products ORDER BY id DESC LIMIT 6000'
            ).all();
            rows = r.results || [];
          } catch (e1) {
            // 兜底：老 schema 只有四列时也要能出数据
            try {
              const r2 = await env.DB.prepare(
                'SELECT id, name, category, image FROM products ORDER BY id DESC LIMIT 6000'
              ).all();
              rows = r2.results || [];
            } catch (e2) {
              return json({ products: [], detail: String(e2 && e2.message || e2).slice(0, 160) }, 200, [], -1);
            }
          }
        }
      }
      // 波D-1：商品运营旁表（MOQ/库存/定时上下架）。ensureShop 是进程级 once，
      // product_ops 缺表时 productOpsMap 静默空表 = 全部不限，绝不因运营表拖垮产品区。
      let opsMap = {};
      try { await ensureShop(env); opsMap = await productOpsMap(env); } catch (e) { opsMap = {}; }
      const nowIso = new Date().toISOString().replace('T', ' ').slice(0, 19);
      const opsOf = (p) => (p && p.sku) ? opsMap[String(p.sku).toLowerCase()] : null;
      // 扁平行也带运营标记（管理后台/发布对账 ?flat=1 消费）
      for (const p of rows) {
        const o = opsOf(p);
        p.moq = o ? Number(o.moq || 0) : 0;
        p.stock = o ? Number(o.stock) : -1;
        if (!Number.isInteger(p.stock)) p.stock = -1;
        p.ops_hidden = opsHidden(o, nowIso);
      }
      // 定时隐藏的行绝不进访客视图；?flat=1（管理/对账）保留全量便于运营
      const adminFlat = url.searchParams.get('flat') === '1';
      if (!adminFlat) rows = rows.filter(p => !p.ops_hidden);
      // 2026-12-24 修复「英文模式卡片全中文」：products 表绝不动，英文名从
      // product_seo.name_en 按 sku join 后挂到行上（nameEn）。查询失败静默跳过，
      // 前端拿不到 nameEn 时保持旧行为（显示原名）。
      try {
        const seoBySku = await productSeoNameMap(env);
        for (const p of rows) {
          const se = seoBySku[String(p.sku || '').toLowerCase()];
          if (se && se.name_en) p.nameEn = se.name_en;
          if (se && se.name_zh) p.nameZh = se.name_zh;
        }
      } catch (e) { /* product_seo 缺表：降级为无英文名 */ }
      const out = { products: rows, grouped: hasVariant, taxonomy: hasTaxonomy };
      // 批发档客户看到的价格换成 price_wholesale（为 0 时保持零售价）。
      // 会话探测失败一律当零售客，绝不因为鉴权异常把批发价漏给访客。
      let viewerTier = 'retail';
      let viewerCust = null;
      if (url.searchParams.get('tier') === 'auto') {
        try {
          await ensureShop(env);
          const vc = await currentCustomer(env, request);
          if (vc && vc.tier === 'wholesale') viewerTier = 'wholesale';
          viewerCust = vc || null;
        } catch (e) { viewerTier = 'retail'; }
      }
      // 波C-2：登录客户的专属价（sku 级）参与展示价计算，优先级最高
      const cpMap = viewerCust ? await customerPriceMap(env, viewerCust.id) : {};
      out.tier = viewerTier;
      // 变体分组视图：同一 parent_sku 的行收成一张卡（父行自身带图，作为卡片主图）。
      // 2026-12-29 修复父行分裂：cleanProduct 规定 parent==sku 时父行 parent_sku 置空，
      // 旧逻辑给父行开 'row:'+id 独立卡，导致「父花色 + 其余花色」拆成两张卡（如 3D Rose
      // Pink 单独成卡、Red/Blue/白 另聚一卡）。改为 key = parent_sku || sku：父行按自身
      // sku 与花色行同键聚合；无花色行的单品行 key=sku 仍各自成卡，老数据行为不变。
      // ?flat=1 返回扁平行（发布对账 / 管理后台用）。
      if (hasVariant && url.searchParams.get('flat') !== '1') {
        const byKey = new Map();
        for (const p of rows) {
          const key = String(p.parent_sku || p.sku || ('row:' + p.id));
          let card = byKey.get(key);
          if (!card) {
            card = { key, parent_sku: p.parent_sku || '', id: p.id, name: p.name,
                     nameEn: p.nameEn || '', nameZh: p.nameZh || '',
                     category: p.category, image: p.image, sku: p.sku, variants: [],
                     material: p.material || '', size: p.size_type || '',
                     styles: p.styles ? String(p.styles).split(',').filter(Boolean) : [],
                     family: p.family || '', price: Number(p.price || 0) };
            byKey.set(key, card);
          }
          // 卡级属性散落在各行时，哪行有值就用哪行（分类只写在其中一行也不会丢）
          // 2026-12-29：父行（sku==key 且无 parent_sku）后到（id DESC 下花色行排前），
          // 卡片主图必须用父行封面（=产品库 images[0]），覆盖建卡时首花色的图。
          if (!p.parent_sku && String(p.sku || '') === key && p.image) card.image = p.image;
          // 同理：卡级中文名以父行为准（花色行可能残留旧的带【】回填值）
          if (!p.parent_sku && String(p.sku || '') === key && p.nameZh) card.nameZh = p.nameZh;
          if (!card.nameEn && p.nameEn) card.nameEn = p.nameEn;
          if (!card.nameZh && p.nameZh) card.nameZh = p.nameZh;
          if (!card.material && p.material) card.material = p.material;
          if (!card.size && p.size_type) card.size = p.size_type;
          if (!card.family && p.family) card.family = p.family;
          if ((!card.styles || !card.styles.length) && p.styles)
            card.styles = String(p.styles).split(',').filter(Boolean);
          const opx = opsOf(p) || {};
          card.variants.push({
            id: p.id, sku: p.sku, image: p.image, name: p.name, nameEn: p.nameEn || '', nameZh: p.nameZh || '',
            color: p.color || '', color2: p.color2 || p.color || '',
            pattern: Number(p.pattern || 0) === 1, price: Number(p.price || 0),
            moq: Number(opx.moq || 0) || 0,
            stock: Number.isInteger(Number(opx.stock)) ? Number(opx.stock) : -1
          });
          // 卡价 = 各花色里的最低有效价（未定价 0 不参与比较）；全 0 时保持 0=询价
          const pv = Number(p.price || 0);
          if (pv > 0 && (!card.price || pv < card.price)) card.price = pv;
          const pw = Number(p.price_wholesale || 0);
          if (pw > 0 && (!card.price_wholesale || pw < card.price_wholesale)) card.price_wholesale = pw;
          // 波C-2：专属价（花色级 + 卡级最低）
          const cp = cpMap[String(p.sku || '')] || 0;
          if (cp > 0) {
            card.variants[card.variants.length - 1].price = cp;
            if (!card.custom_min || cp < card.custom_min) card.custom_min = cp;
          }
        }
        // 批发档覆盖：接口明确换了价就删掉零售价，避免前端两套价并存导致显示错乱
        if (viewerTier === 'wholesale') {
          for (const card of byKey.values()) {
            if (card.price_wholesale > 0) { card.price = card.price_wholesale; card.tier = 'wholesale'; }
          }
        }
        // 专属价最优先（覆盖批发档显示），并打标供前端显示 "Your price"
        for (const card of byKey.values()) {
          if (card.custom_min > 0) { card.price = card.custom_min; card.tier = 'custom'; }
        }
        // 花色名从名称末尾提取（「… 粉红色5.9cm」-> 粉红色5.9cm），前端直接显示
        for (const card of byKey.values()) {
          card.variants.forEach(v => { v.label = v.name || v.sku || ''; });
          card.variant_count = card.variants.length;
          // 波D-1 卡级运营聚合：
          //   moq   = 各花色最大值（保证任一花色起订量都够）
          //   stock = 任一花色不管库存(-1) → 卡不管库存(-1)；否则取所有花色最大值（可购上限）
          //   sold_out = 仅当每个花色都显式 stock=0（都设了且都售罄）
          const sts = card.variants.map(v => Number.isInteger(v.stock) ? v.stock : -1);
          card.moq = Math.max(0, ...card.variants.map(v => Number(v.moq) || 0));
          card.sold_out = sts.length > 0 && sts.every(s => s === 0);
          card.stock = sts.some(s => s === -1) ? -1 : Math.max(...sts);
          const avail = sts.filter(s => s > 0);
          if (avail.length && !card.sold_out) card.low_stock = Math.min(...avail);
        }
        out.cards = [...byKey.values()];
      }
      // ?stats=1 需要 admin：给「发布对账」用，返回总行数/唯一键数/重复组数
      if (url.searchParams.get('stats') === '1') {
        if (!(await checkAdmin(env, request))) return json({ error: 'unauthorized' }, 401);
        try {
          const s = await env.DB.prepare(
            "SELECT COUNT(*) AS rows, COUNT(DISTINCT ukey) AS keys FROM products"
          ).first();
          const dups = await dupeReport(env);
          out.stats = {
            rows: (s && s.rows) || rows.length,
            keys: (s && s.keys) || 0,
            dupes: dups.length
          };
        } catch (e) {
          out.stats = { rows: rows.length, keys: 0, dupes: 0,
                        detail: String(e && e.message || e).slice(0, 160) };
        }
      }
      // 前台展示开关(2026-11-26):hide_names=1 时首页产品卡只显示图片不显示名称
      // 2026-12-29 封面模式:cover_mode='sku' → 卡片主图用第一张 SKU 花色图；
      // 默认 'library' → 用产品库封面（父行 images[0]，与选品目录一致）。
      out.display = { hideNames: (await readSetting(env, 'hide_names')) === '1',
                      coverMode: (await readSetting(env, 'cover_mode')) === 'sku' ? 'sku' : 'library' };
      const prodResp = json(out, 200, [], age);
      // 回填 R2 目录快照 / D1 blob 快照（仅匿名零售视角、无 ?stats/flat、结果非错误空态）
      if (ckey && url.searchParams.get('tier') !== 'auto' && url.searchParams.get('stats') !== '1') {
        try {
          const catBody = await prodResp.clone().text();
          await putR2Catalog(env, catBody);
          await putCatalogBlob(env, catBody);
        } catch (e) {}
      }
      return putCache(ckey, prodResp, env, url);
    }

    if (route === '/display' && method === 'GET') {
      // 公开可读:前台渲染时查询;只回布尔展示开关,无敏感信息
      // 2027-01-01 P1-4：两次串行 readSetting 合并为单条 IN 查询（省 1 次 D1 往返）
      let dMap = {};
      try {
        const dr = await env.DB.prepare("SELECT key, value FROM settings WHERE key IN ('hide_names','cover_mode')").all();
        for (const r0 of (dr.results || [])) dMap[r0.key] = r0.value;
      } catch (e) {}
      return putCache(ckey, json({ hideNames: dMap.hide_names === '1',
                    coverMode: dMap.cover_mode === 'sku' ? 'sku' : 'library' }, 200, [], age), env, url);
    }
    if (route === '/display' && method === 'POST') {
      if (!(await checkAdmin(env, request))) return json({ error: 'unauthorized' }, 401);
      let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      const v = body && body.hideNames ? '1' : '0';
      await env.DB.prepare(
        "INSERT INTO settings (key, value) VALUES ('hide_names', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
      ).bind(v).run();
      // cover_mode 可选：只在请求显式带该键时才写，避免旧前端保存 hideNames 时把它清空
      let cm = (await readSetting(env, 'cover_mode')) === 'sku' ? 'sku' : 'library';
      if (body && Object.prototype.hasOwnProperty.call(body, 'coverMode')) {
        cm = body.coverMode === 'sku' ? 'sku' : 'library';
        await env.DB.prepare(
          "INSERT INTO settings (key, value) VALUES ('cover_mode', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
        ).bind(cm).run();
      }
      await bumpVer(env, 'products'); await bumpVer(env, 'ui');
      return json({ ok: true, hideNames: v === '1', coverMode: cm });
    }

    // 波F：多币种展示表读写（仅显示层，USD 结算权威不变）。
    // GET 管理视图回显全表；POST {rates:{EUR:0.92,RUB:90,...}, at:'YYYY-MM-DD'}。
    // 白名单币种 + 正数校验，币种最多 6 个，防手滑也防注入。
    if (route === '/shop-admin/display-fx' && method === 'GET') {
      if (!(await checkAdmin(env, request))) return json({ error: 'unauthorized' }, 401);
      let fx = {};
      try { const raw = await readSetting(env, 'display_fx'); if (raw) fx = JSON.parse(raw); } catch (e) {}
      return json({ ok: true, fx });
    }
    if (route === '/shop-admin/display-fx' && method === 'POST') {
      if (!(await checkAdmin(env, request))) return json({ error: 'unauthorized' }, 401);
      let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      const ALLOW = ['EUR', 'GBP', 'RUB', 'CNY', 'JPY', 'AUD', 'CAD', 'AED', 'SAR'];
      const rates = (body && body.rates && typeof body.rates === 'object') ? body.rates : {};
      const out = {};
      for (const cur of Object.keys(rates)) {
        const C = cur.toUpperCase();
        if (ALLOW.indexOf(C) < 0) continue;
        const v = Number(rates[cur]);
        if (C === 'USD' || !(v > 0) || v > 10000) continue;
        out[C] = Math.round(v * 10000) / 10000;
        if (Object.keys(out).length >= 6) break;
      }
      out.at = /^\d{4}-\d{2}-\d{2}$/.test(String(body && body.at || ''))
        ? String(body.at) : new Date().toISOString().slice(0, 10);
      await env.DB.prepare(
        "INSERT INTO settings (key, value) VALUES ('display_fx', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
      ).bind(JSON.stringify(out)).run();
      await auditLog(env, 'display-fx', Object.keys(out).filter(k => k !== 'at').join(','), 'rates updated');
      return json({ ok: true, fx: out });
    }

    if (route === '/content' && method === 'GET') {
      try {
        const loc = localeOf(request);
        const content = await readContentMap(env, loc);
        return putCache(ckey, json({ content, locale: loc, locales: LOCALES }, 200, [], age), env, url);
      } catch (e) {
        return json({ content: {}, detail: String(e && e.message || e).slice(0, 120) }, 200, [], -1);
      }
    }

    if (route === '/styles' && method === 'GET') {
      // 样式必须对访客公开可读：访客加载首页就要应用，否则刷新后看不到自定义样式
      try {
        await ensureStyles(env);
        const r = await env.DB.prepare('SELECT key, css_json FROM content_styles').all();
        const styles = {};
        for (const row of (r.results || [])) {
          try {
            const o = JSON.parse(row.css_json);
            if (!o || typeof o !== 'object' || Array.isArray(o)) continue;
            // 回读同样过一遍归一化：老行/脏行（字符串数字、未知属性）统一成标准形态
            const out = {};
            for (const p of Object.keys(o)) {
              if (!Object.prototype.hasOwnProperty.call(STYLE_PROPS, p)) continue;
              if (!STYLE_PROPS[p](o[p])) continue;
              const nv = normStyleValue(p, o[p]);
              if (nv !== null) out[p] = nv;
            }
            if (Object.keys(out).length) styles[row.key] = out;
          } catch (e) { /* 坏行忽略，绝不影响整页 */ }
        }
        return putCache(ckey, json({ styles }, 200, [], age), env, url);
      } catch (e) {
        return json({ styles: {} });
      }
    }

    if (route === '/ai-status' && method === 'GET') {
      try {
        const cfg = await readAIConfig(env);
        // 只回「是否已配置」，绝不回密钥本身
        return json({ configured: !!cfg.ai_key, base: cfg.ai_base || '', model: cfg.ai_model || '' });
      } catch (e) {
        return json({ configured: false });
      }
    }

    if (route === '/content/versions' && method === 'GET') {
      // 历史文案不对外公开，仅管理模式可查
      if (!(await checkAdmin(env, request))) return json({ error: 'unauthorized' }, 401);
      try {
        const loc = localeOf(request);
        await env.DB.prepare(VERSIONS_SCHEMA).run();
        const r = await env.DB.prepare(
          'SELECT id, version, note, created_at, content_json FROM content_versions ' +
          'WHERE page=? AND locale=? ORDER BY version DESC LIMIT 40'
        ).bind(PAGE, loc).all();
        const versions = (r.results || []).map(row => {
          let content = {};
          try { content = JSON.parse(row.content_json) || {}; } catch { content = {}; }
          return {
            id: row.id, version: row.version, note: row.note,
            created_at: row.created_at, keys: Object.keys(content).length, content
          };
        });
        return json({ page: PAGE, locale: loc, versions });
      } catch (e) {
        return json({ error: 'list failed', detail: String(e && e.message || e).slice(0, 160) }, 500);
      }
    }

    if (route === '/content/draft' && method === 'GET') {
      // 草稿内容不对外公开，仅管理模式可查
      if (!(await checkAdmin(env, request))) return json({ error: 'unauthorized' }, 401);
      try {
        const draft = await readDraft(env, localeOf(request));
        return json({ hasDraft: !!draft, draft, locale: localeOf(request) });
      } catch (e) {
        return json({ error: 'draft read failed', detail: String(e && e.message || e).slice(0, 160) }, 500);
      }
    }

    // —— 公开写接口：询盘提交（必须放在 checkAdmin 门禁之前）——
    if (route === '/inquiries' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      if (body && String(body._hp || '')) return json({ ok: true }); // 蜜罐命中：假装成功
      const name = String((body && body.name) || '').trim().slice(0, 120);
      const contact = String((body && body.contact) || '').trim().slice(0, 160);
      const message = String((body && body.message) || '').trim().slice(0, 2000);
      const product = String((body && body.product) || '').trim().slice(0, 200);
      if (!name || !contact || !message)
        return json({ error: 'missing fields' }, 400);
      const ip = (request.headers.get('CF-Connecting-IP') || '').slice(0, 64);
      try {
        await ensureInquiries(env);
        // 同 IP 每小时 ≤ 5 条：足够正常买家，挡脚本轰炸
        const recent = await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM inquiries WHERE ip=? AND created_at > datetime('now','-1 hour')"
        ).bind(ip).first();
        if (recent && Number(recent.n) >= 5) return json({ error: 'too many' }, 429);
        await env.DB.prepare(
          'INSERT INTO inquiries (name, contact, message, product, ip) VALUES (?, ?, ?, ?, ?)'
        ).bind(name, contact, message, product, ip).run();
        return json({ ok: true });
      } catch (e) {
        return json({ error: 'submit failed', detail: String(e && e.message || e).slice(0, 120) }, 500);
      }
    }

    // —— 只读：管理模式查看询盘列表（在 checkAdmin 门禁之前单独判权）——
    if (route === '/inquiries' && method === 'GET') {
      if (!(await checkAdmin(env, request))) return json({ error: 'unauthorized' }, 401);
      try {
        await ensureInquiries(env);
        const r = await env.DB.prepare(
          'SELECT id, name, contact, message, product, status, admin_note, created_at FROM inquiries ORDER BY id DESC LIMIT 200'
        ).all();
        return json({ inquiries: r.results || [] });
      } catch (e) {
        return json({ inquiries: [], detail: String(e && e.message || e).slice(0, 120) });
      }
    }

    /* ============================ 商城（客户侧，会话鉴权，不走 X-Admin-Key） ============================ */
    if (route.indexOf('/shop/') === 0 || route === '/shop') {
      try { await ensureShop(env); } catch (e) {
        return json({ error: 'shop tables unavailable', detail: String(e && e.message || e).slice(0, 120) }, 500);
      }
      const cust = await currentCustomer(env, request);

      // 注册：邮箱唯一；已注册直接 409（不泄露「该邮箱有没有号」之外的信息）
      if (route === '/shop/register' && method === 'POST') {
        let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        const email = cleanEmail(body && body.email);
        const pass = String((body && body.password) || '');
        let name = String((body && body.name) || '').trim().slice(0, 120);
        if (!email) return json({ error: 'valid email required' }, 400);
        if (pass.length < 8 || pass.length > 200) return json({ error: 'password 8-200 chars' }, 400);
        if (!name) name = ((email && email.split('@')[0]) || '客户').slice(0, 120);
        const exist = await env.DB.prepare('SELECT id FROM customers WHERE email=?').bind(email).first();
        if (exist) return json({ error: 'email already registered' }, 409);
        try {
          const salt = saltHex();
          const hash = await hashPassword(pass, salt);
          const company = String((body && body.company) || '').trim().slice(0, 160);
          const country = String((body && body.country) || '').trim().slice(0, 60);
          const phone = String((body && body.phone) || '').trim().slice(0, 60);
          const ins = await env.DB.prepare(
            'INSERT INTO customers (email, pass_hash, pass_salt, name, company, country, phone) ' +
            'VALUES (?, ?, ?, ?, ?, ?, ?)'
          ).bind(email, hash, salt, name, company, country, phone).run();
          const cid = ins.meta && ins.meta.last_row_id;
          const token = cid ? await createSession(env, cid) : '';
          return json({ ok: true, customer: { id: cid, email, name, company, country, phone,
                                              tier: 'retail' } },
                      201, token ? [sessionCookie(token, SESSION_DAYS)] : []);
        } catch (e) {
          return json({ error: 'register failed', detail: String(e && e.message || e).slice(0, 160) }, 500);
        }
      }

      // 登录：限速 + 恒定时间比较；成功轮换会话
      if (route === '/shop/login' && method === 'POST') {
        let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        const email = cleanEmail(body && body.email);
        const pass = String((body && body.password) || '').slice(0, 200);
        const ip = (request.headers.get('CF-Connecting-IP') || '').slice(0, 64);
        if (!email || !pass) return json({ error: 'email and password required' }, 400);
        if (loginThrottle(ip, email)) return json({ error: 'too many attempts, wait 15 min' }, 429);
        const row = await env.DB.prepare(
          'SELECT id, email, name, company, country, phone, pass_hash, pass_salt, ' +
          "COALESCE(tier,'retail') AS tier, COALESCE(active,1) AS active " +
          'FROM customers WHERE email=?'
        ).bind(email).first();
        if (!row) { loginFailRecord(ip, email); return json({ error: 'invalid credentials' }, 401); }
        const hash = await hashPassword(pass, row.pass_salt || '');
        if (!constEqual(hash, row.pass_hash)) { loginFailRecord(ip, email); return json({ error: 'invalid credentials' }, 401); }
        // 停用账户：密码对了也不发会话（提示语不区分「没这个号」，只说明停用）
        if (Number(row.active) === 0) return json({ error: 'account disabled, contact us' }, 403);
        loginFails.delete(ip + '|' + email);
        const token = await createSession(env, row.id);
        return json({ ok: true, customer: { id: row.id, email: row.email, name: row.name,
                       company: row.company, country: row.country, phone: row.phone,
                       tier: String(row.tier || 'retail') } },
                    200, [sessionCookie(token, SESSION_DAYS)]);
      }

      if (route === '/shop/logout' && method === 'POST') {
        const token = parseCookies(request)[CUST_COOKIE] || '';
        if (/^[0-9a-f]{64}$/.test(token)) {
          try { await env.DB.prepare('DELETE FROM cust_sessions WHERE token=?').bind(token).run(); } catch (e) {}
        }
        return json({ ok: true }, 200, [sessionCookie('', 0)]);
      }

      // 当前客户（前端启动时探测登录态）；未登录 200 + null，不 401（避免噪音）
      if (route === '/shop/me' && method === 'GET') {
        if (!cust) return json({ customer: null });
        // tier 必须回：前端要据此显示「批发价」标识，并按档位决定是否重拉商品换价。
        return json({ customer: { id: cust.id, email: cust.email, name: cust.name,
                       company: cust.company, country: cust.country, phone: cust.phone,
                       tier: String(cust.tier || 'retail') } });
      }

      // 收款方式配置（公开只读：结账页要展示万里汇汇款账号 + PayPal 是否可用）。
      // 只回展示字段，绝不回 paypal_secret/client_id。
      if (route === '/shop/payment-config' && method === 'GET') {
        const wire = { enabled: false };
        try {
          const cfgMap = {};
          try {
            const cr = await env.DB.prepare(
              "SELECT key, value FROM settings WHERE key IN ('shop_wire_config','paypal_client_id','paypal_secret','display_fx')").all();
            for (const r0 of (cr.results || [])) cfgMap[r0.key] = r0.value;
          } catch (e) {}
          const raw = cfgMap.shop_wire_config || '';
          if (raw) {
            const w = JSON.parse(raw);
            wire.enabled = !!w.enabled;
            wire.account_name = String(w.account_name || '').slice(0, 160);
            wire.bank_name = String(w.bank_name || '').slice(0, 160);
            wire.account_no = String(w.account_no || '').slice(0, 80);
            wire.note = String(w.note || '').slice(0, 1000);
          }
        } catch (e) {}
        let paypal = false, ppCid = '';
        try {
          ppCid = cfgMap.paypal_client_id || '';
          paypal = !!(ppCid && cfgMap.paypal_secret);
        } catch (e) {}
        // client-id 可公开（PayPal SDK 本来就写在页面 URL 上）；secret 绝不外传
        // 波F：多币种「仅展示」换算表。USD 永远是结算权威，这里只给前台显示用；
        // 未配置时返回空对象，前端只显示 USD。at = 汇率取值日期（过期提示）。
        let fx = {};
        try {
          const rawFx = cfgMap.display_fx || '';
          if (rawFx) fx = JSON.parse(rawFx);
        } catch (e) { fx = {}; }
        return putCache(ckey, json({ wire, paypalEnabled: paypal, paypalClientId: paypal ? ppCid : '',
                      currency: 'USD', fx }, 200, [], age), env, url);
      }

      // 下单（需登录）。pay_method 只记录意向，paypal 真实扣款走 capture。
      if (route === '/shop/orders' && method === 'POST') {
        if (!cust) return json({ error: 'login required' }, 401);
        let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        const res = await createOrder(env, cust.id, body, cust.tier);
        if (res.error) return json({ error: res.error }, res.status || 400);
        const order = res.order;
        const mail = await notifyOrder(env, order, cust.email, true);
        return json({ ok: true, order: orderRow(order), mail });
      }

      // 我的订单列表（只回自己的）
      if (route === '/shop/orders' && method === 'GET') {
        if (!cust) return json({ error: 'login required' }, 401);
        const r = await env.DB.prepare(
          'SELECT * FROM orders WHERE customer_id=? ORDER BY id DESC LIMIT 100'
        ).bind(cust.id).all();
        return json({ orders: (r.results || []).map(orderRow) });
      }

      // 本人撤单：只有没付钱的单能撤
      if (route === '/shop/orders/cancel' && method === 'POST') {
        if (!cust) return json({ error: 'login required' }, 401);
        let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        const num = String((body && body.num) || '').slice(0, 40);
        const o = await env.DB.prepare('SELECT * FROM orders WHERE num=?').bind(num).first();
        if (!o || o.customer_id !== cust.id) return json({ error: 'not found' }, 404);
        if (['pending_payment', 'awaiting_confirmation'].indexOf(o.status) < 0)
          return json({ error: 'cannot cancel a ' + o.status + ' order' }, 409);
        await env.DB.prepare("UPDATE orders SET status='cancelled', updated_at=datetime('now') WHERE num=?")
          .bind(num).run();
        await logOrderEvent(env, num, o.status, 'cancelled', 'customer cancelled', 'customer');
        return json({ ok: true });
      }

      // 汇款回执：客户提交流水号/截图说明 → 状态转「待确认到账」
      if (route === '/shop/orders/receipt' && method === 'POST') {
        if (!cust) return json({ error: 'login required' }, 401);
        let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        const num = String((body && body.num) || '').slice(0, 40);
        const receipt = String((body && body.receipt) || '').trim().slice(0, 500);
        if (!receipt) return json({ error: 'receipt required' }, 400);
        const o = await env.DB.prepare('SELECT * FROM orders WHERE num=?').bind(num).first();
        if (!o || o.customer_id !== cust.id) return json({ error: 'not found' }, 404);
        if (o.status !== 'pending_payment') return json({ error: 'order is ' + o.status }, 409);
        await env.DB.prepare(
          "UPDATE orders SET status='awaiting_confirmation', receipt=?, updated_at=datetime('now') WHERE num=?"
        ).bind(receipt, num).run();
        await logOrderEvent(env, num, o.status, 'awaiting_confirmation', 'customer uploaded receipt', 'customer');
        const adminEmail = await readSetting(env, 'shop_notify_email');
        if (adminEmail) await sendMailSafe(env, adminEmail, '[汇款回执] ' + num, escHtml(receipt));
        return json({ ok: true });
      }

      /* PayPal：服务端创单+请款。client 只拿到 checkout URL / 订单号，密钥永不出服务端。 */
      if (route === '/shop/paypal/create' && method === 'POST') {
        if (!cust) return json({ error: 'login required' }, 401);
        let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        const num = String((body && body.num) || '').slice(0, 40);
        const o = await env.DB.prepare('SELECT * FROM orders WHERE num=?').bind(num).first();
        if (!o || o.customer_id !== cust.id) return json({ error: 'not found' }, 404);
        if (o.status !== 'pending_payment') return json({ error: 'order is ' + o.status }, 409);
        const token = await paypalAccessToken(env);
        if (!token) return json({ error: 'paypal not configured' }, 503);
        const origin = new URL(request.url).origin;
        const resp = await fetch((await paypalBase(env)) + '/v2/checkout/orders', {
          method: 'POST',
          headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            intent: 'CAPTURE',
            purchase_units: [{ reference_id: o.num,
              amount: { currency_code: 'USD', value: money(o.total_cents) } }],
            application_context: {
              brand_name: 'LUNMONT', user_action: 'PAY_NOW',
              return_url: origin + '/?pp=capture&num=' + encodeURIComponent(o.num),
              cancel_url: origin + '/?pp=cancel'
            }
          })
        });
        const j = await resp.json().catch(() => ({}));
        if (!resp.ok) return json({ error: 'paypal create failed', detail: JSON.stringify(j).slice(0, 300) }, 502);
        const appr = (j.links || []).find(l => l.rel === 'payer-action' || l.rel === 'approve');
        // 有托管收银台（paypal_orders 列）则记录 pp_order_id
        try { await env.DB.prepare('SELECT paypal_order_id FROM orders LIMIT 1').first();
          await env.DB.prepare("UPDATE orders SET paypal_order_id=?, updated_at=datetime('now') WHERE num=?")
            .bind(j.id, o.num).run();
        } catch (e) {
          // 老库没这列：补列（一次性，ALTER 常量默认值合法）
          try { await env.DB.prepare('ALTER TABLE orders ADD COLUMN paypal_order_id TEXT DEFAULT ""').run();
            await env.DB.prepare('UPDATE orders SET paypal_order_id=? WHERE num=?').bind(j.id, o.num).run();
          } catch (e2) {}
        }
        return json({ ok: true, paypalOrderId: j.id, approveUrl: appr ? appr.href : '' });
      }

      if (route === '/shop/paypal/capture' && method === 'POST') {
        if (!cust) return json({ error: 'login required' }, 401);
        let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        const num = String((body && body.num) || '').slice(0, 40);
        const o = await env.DB.prepare('SELECT * FROM orders WHERE num=?').bind(num).first();
        if (!o || o.customer_id !== cust.id) return json({ error: 'not found' }, 404);
        if (o.status === 'paid') return json({ ok: true, order: orderRow(o) }); // 幂等
        if (o.status !== 'pending_payment') return json({ error: 'order is ' + o.status }, 409);
        const token = await paypalAccessToken(env);
        if (!token) return json({ error: 'paypal not configured' }, 503);
        let ppId = String((body && body.paypalOrderId) || '').slice(0, 64);
        if (!ppId) { try { ppId = String(o.paypal_order_id || ''); } catch (e) {} }
        if (!ppId) return json({ error: 'paypalOrderId required' }, 400);
        const resp = await fetch((await paypalBase(env)) + '/v2/checkout/orders/' +
          encodeURIComponent(ppId) + '/capture', {
          method: 'POST',
          headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' }
        });
        const j = await resp.json().catch(() => ({}));
        const cap = j && j.status_code === 'COMPLETED' || (j && j.status === 'COMPLETED');
        if (!resp.ok || !cap) {
          return json({ error: 'capture not completed', detail: JSON.stringify(j).slice(0, 300) }, 502);
        }
        // 金额核对：PayPal 回的 capture 金额必须等于订单金额（防改单）
        const amt = (((j.purchase_units || [])[0] || {}).payments || {})
          .captures || [];
        const got = Number((amt[0] || {}).amount && amt[0].amount.value);
        if (!(got > 0) || Math.abs(got * 100 - Number(o.total_cents)) > 1) {
          await env.DB.prepare("UPDATE orders SET status='awaiting_confirmation', pay_ref=?, updated_at=datetime('now') WHERE num=?")
            .bind(ppId, num).run();
          await logOrderEvent(env, num, o.status, 'awaiting_confirmation', 'paypal amount mismatch held', 'paypal');
          return json({ error: 'amount mismatch — held for manual check', detail: got + ' vs ' + money(o.total_cents) }, 409);
        }
        await env.DB.prepare(
          "UPDATE orders SET status='paid', pay_method='paypal', pay_ref=?, updated_at=datetime('now') WHERE num=?"
        ).bind(ppId, num).run();
        await logOrderEvent(env, num, o.status, 'paid', 'paypal captured ' + ppId, 'paypal');
        const fresh = await env.DB.prepare('SELECT * FROM orders WHERE num=?').bind(num).first();
        await notifyOrder(env, fresh, cust.email, false);
        return json({ ok: true, order: orderRow(fresh) });
      }

      return json({ error: 'not found' }, 404);
    }

    /* ============================ 商城（管理侧，X-Admin-Key 门禁） ============================ */
    if (route.indexOf('/shop-admin/') === 0) {
      if (!(await checkAdmin(env, request))) return json({ error: 'unauthorized' }, 401);
      try { await ensureShop(env); } catch (e) {
        return json({ error: 'shop tables unavailable', detail: String(e && e.message || e).slice(0, 120) }, 500);
      }

      // 汇款收款账号配置（万里汇 B2B 账号信息，仅展示用）
      if (route === '/shop-admin/wire-config' && method === 'POST') {
        let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        const w = {
          enabled: !!(body && body.enabled),
          account_name: String((body && body.account_name) || '').trim().slice(0, 160),
          bank_name: String((body && body.bank_name) || '').trim().slice(0, 160),
          account_no: String((body && body.account_no) || '').trim().slice(0, 80),
          note: String((body && body.note) || '').trim().slice(0, 1000)
        };
        await env.DB.prepare(
          "INSERT INTO settings (key, value) VALUES ('shop_wire_config', ?) " +
          "ON CONFLICT(key) DO UPDATE SET value=excluded.value"
        ).bind(JSON.stringify(w)).run();
        await auditLog(env, 'wire-config', w.enabled ? 'on' : 'off', (w.bank_name + ' ' + w.account_no).trim().slice(0, 100));
        return json({ ok: true });
      }

      // PayPal / 通知邮箱配置
      if (route === '/shop-admin/settings' && method === 'POST') {
        let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        const stmts = [];
        const changed = [];
        const set = (k, v) => { stmts.push(env.DB.prepare(
          "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
        ).bind(k, String(v || '').trim().slice(0, 300))); changed.push(k); };
        if (body && Object.prototype.hasOwnProperty.call(body, 'paypal_client_id')) set('paypal_client_id', body.paypal_client_id);
        if (body && Object.prototype.hasOwnProperty.call(body, 'paypal_secret')) set('paypal_secret', body.paypal_secret);
        if (body && Object.prototype.hasOwnProperty.call(body, 'paypal_env')) {
          set('paypal_env', body.paypal_env === 'live' ? 'live' : 'sandbox');
        }
        if (body && Object.prototype.hasOwnProperty.call(body, 'shop_notify_email')) set('shop_notify_email', body.shop_notify_email);
        if (body && Object.prototype.hasOwnProperty.call(body, 'shop_from_email')) set('shop_from_email', body.shop_from_email);
        // P0-5 埋点/验证配置（非敏感，GET 原样回显方便核对）
        if (body && Object.prototype.hasOwnProperty.call(body, 'ga4_id')) set('ga4_id', body.ga4_id);
        if (body && Object.prototype.hasOwnProperty.call(body, 'gsc_verify')) set('gsc_verify', body.gsc_verify);
        // 波B-3 邮件模板（tpl_new / tpl_update / tpl_ship，非敏感，回显供编辑）
        for (const tk of ['tpl_new', 'tpl_update', 'tpl_ship']) {
          if (body && Object.prototype.hasOwnProperty.call(body, tk)) {
            stmts.push(env.DB.prepare(
              "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
            ).bind(tk, String(body[tk] || '').slice(0, 2000)));
            changed.push(tk);
          }
        }
        if (stmts.length) {
          await env.DB.batch(stmts);
          // detail 只记改了哪些键，绝不落值（paypal_secret 等敏感）
          await auditLog(env, 'settings', changed.join(','), stmts.length + ' keys');
        }
        // 只回布尔状态，绝不把密钥回传前端
        const has = async k => !!(await readSetting(env, k));
        return json({ ok: true, paypal_client_id: await has('paypal_client_id'),
                      paypal_secret: await has('paypal_secret'),
                      paypal_env: (await readSetting(env, 'paypal_env')) === 'live' ? 'live' : 'sandbox',
                      shop_notify_email: await has('shop_notify_email'),
                      shop_from_email: await has('shop_from_email'),
                      ga4_id: String(await readSetting(env, 'ga4_id') || ''),
                      gsc_verify: String(await readSetting(env, 'gsc_verify') || ''),
                      tpl_new: String(await readSetting(env, 'tpl_new') || ''),
                      tpl_update: String(await readSetting(env, 'tpl_update') || ''),
                      tpl_ship: String(await readSetting(env, 'tpl_ship') || '') });
      }
      if (route === '/shop-admin/settings' && method === 'GET') {
        const has = async k => !!(await readSetting(env, k));
        return json({ paypal_client_id: await has('paypal_client_id'),
                      paypal_secret: await has('paypal_secret'),
                      paypal_env: (await readSetting(env, 'paypal_env')) === 'live' ? 'live' : 'sandbox',
                      shop_notify_email: await has('shop_notify_email'),
                      shop_from_email: await has('shop_from_email'),
                      ga4_id: String(await readSetting(env, 'ga4_id') || ''),
                      gsc_verify: String(await readSetting(env, 'gsc_verify') || ''),
                      tpl_new: String(await readSetting(env, 'tpl_new') || ''),
                      tpl_update: String(await readSetting(env, 'tpl_update') || ''),
                      tpl_ship: String(await readSetting(env, 'tpl_ship') || '') });
      }

      // 订单列表（管理视角，带客户信息；status / q 过滤）
      if (route === '/shop-admin/orders' && method === 'GET') {
        const status = String((url.searchParams.get('status') || '')).slice(0, 30);
        const q = String((url.searchParams.get('q') || '')).trim().slice(0, 80);
        let sql = 'SELECT o.*, c.email AS cust_email, c.name AS cust_name, c.company AS cust_company ' +
                  'FROM orders o LEFT JOIN customers c ON c.id = o.customer_id WHERE 1=1';
        const binds = [];
        if (status && ORDER_STATUSES.indexOf(status) >= 0) { sql += ' AND o.status=?'; binds.push(status); }
        if (q) { sql += ' AND (o.num LIKE ? OR c.email LIKE ? OR c.name LIKE ?)'; binds.push('%' + q + '%', '%' + q + '%', '%' + q + '%'); }
        sql += ' ORDER BY o.id DESC LIMIT 200';
        const r = await env.DB.prepare(sql).bind(...binds).all();
        const out = (r.results || []).map(o => Object.assign(orderRow(o), {
          customer: { id: o.customer_id, email: o.cust_email || '', name: o.cust_name || '', company: o.cust_company || '' }
        }));
        return json({ orders: out });
      }

      // 经营仪表盘（P0-4）：近 N 天订单聚合，Top SKU 在 JS 侧展开 items_json。
      // 纯读，D1 内几条 GROUP BY，开销小。
      if (route === '/shop-admin/stats' && method === 'GET') {
        const days = Math.max(7, Math.min(parseInt(url.searchParams.get('days') || '90', 10) || 90, 365));
        const since = "datetime('now','-" + days + " day')";
        const PAID_STAT = "('paid','processing','shipped','delivered')";
        const daily = await env.DB.prepare(
          'SELECT date(created_at) AS d, COUNT(*) AS orders, ' +
          "SUM(CASE WHEN status IN " + PAID_STAT + " THEN total_cents ELSE 0 END) AS paid_cents, " +
          "SUM(CASE WHEN status='pending_payment' OR status='awaiting_confirmation' THEN 1 ELSE 0 END) AS open_cnt " +
          'FROM orders WHERE created_at >= ' + since + ' GROUP BY d ORDER BY d'
        ).all();
        const totals = await env.DB.prepare(
          'SELECT COUNT(*) AS orders, ' +
          "COALESCE(SUM(CASE WHEN status IN " + PAID_STAT + " THEN total_cents ELSE 0 END),0) AS paid_cents, " +
          "SUM(CASE WHEN status IN " + PAID_STAT + " THEN 1 ELSE 0 END) AS paid_orders, " +
          "SUM(CASE WHEN status='pending_payment' THEN 1 ELSE 0 END) AS pending_orders, " +
          "SUM(CASE WHEN status='cancelled' OR status='refunded' THEN 1 ELSE 0 END) AS lost_orders " +
          'FROM orders WHERE created_at >= ' + since
        ).first();
        const byStatus = await env.DB.prepare(
          'SELECT status, COUNT(*) AS n FROM orders WHERE created_at >= ' + since + ' GROUP BY status'
        ).all();
        const byCountry = await env.DB.prepare(
          "SELECT CASE WHEN ship_country='' THEN 'Unknown' ELSE ship_country END AS country, " +
          'COUNT(*) AS n, COALESCE(SUM(total_cents),0) AS cents FROM orders WHERE created_at >= ' + since +
          ' GROUP BY country ORDER BY cents DESC LIMIT 10'
        ).all();
        const byPay = await env.DB.prepare(
          "SELECT CASE WHEN pay_method='' THEN 'none' ELSE pay_method END AS m, COUNT(*) AS n " +
          'FROM orders WHERE created_at >= ' + since + ' GROUP BY m'
        ).all();
        const newCust = await env.DB.prepare(
          'SELECT COUNT(*) AS n FROM customers WHERE created_at >= ' + since
        ).first();
        const inqCnt = await env.DB.prepare(
          'SELECT COUNT(*) AS n FROM inquiries WHERE created_at >= ' + since
        ).first().catch(function () { return { n: 0 }; });
        // Top SKU：拉近 N 天订单的 items_json（封顶 1000 单）在 JS 聚合
        const recent = await env.DB.prepare(
          'SELECT items_json FROM orders WHERE created_at >= ' + since +
          ' AND status IN ' + PAID_STAT + ' ORDER BY id DESC LIMIT 1000'
        ).all();
        const skuMap = {};
        for (const row of (recent.results || [])) {
          let its = [];
          try { its = JSON.parse(row.items_json) || []; } catch (e) {}
          for (const it of its) {
            const key = String(it.sku || it.name || '?').slice(0, 80);
            const rec = skuMap[key] || (skuMap[key] = { sku: key, name: String(it.name || key).slice(0, 120), qty: 0, cents: 0 });
            rec.qty += Number(it.qty || 1);
            rec.cents += Math.round(Number(it.price_cents != null ? it.price_cents : (Number(it.price || 0) * 100)) * Number(it.qty || 1));
          }
        }
        const topSku = Object.keys(skuMap).map(k => skuMap[k])
          .sort((a, b) => b.qty - a.qty).slice(0, 10)
          .map(s => ({ sku: s.sku, name: s.name, qty: s.qty, revenue: money(s.cents) }));
        const t = totals || {};
        return json({
          days: days,
          kpi: {
            orders: t.orders || 0, paid_orders: t.paid_orders || 0,
            paid_revenue: money(t.paid_cents || 0),
            aov: t.paid_orders ? money(Math.round((t.paid_cents || 0) / t.paid_orders)) : '0.00',
            pending: t.pending_orders || 0, lost: t.lost_orders || 0,
            new_customers: (newCust && newCust.n) || 0,
            inquiries: (inqCnt && inqCnt.n) || 0
          },
          daily: (daily.results || []).map(r => ({ d: r.d, orders: r.orders, paid: money(r.paid_cents || 0), open: r.open_cnt || 0 })),
          by_status: (byStatus.results || []).map(r => ({ status: r.status, n: r.n })),
          by_country: (byCountry.results || []).map(r => ({ country: r.country, orders: r.n, revenue: money(r.cents) })),
          by_pay: (byPay.results || []).map(r => ({ method: r.m, n: r.n })),
          top_sku: topSku
        });
      }

      // 访客看板（2027-01-01）：page_views 聚合，口径与 /shop-admin/stats 一致。
      // UV=distinct visitor；来源排除「(站内)」自环。纯读 GROUP BY，开销小。
      if (route === '/shop-admin/visitors' && method === 'GET') {
        const days = Math.max(7, Math.min(parseInt(url.searchParams.get('days') || '30', 10) || 30, 180));
        try { await ensureVisits(env); } catch (e) { /* 建表失败下面查询会兜错 */ }
        const since = "date('now','-" + (days - 1) + " day')";
        const today = new Date().toISOString().slice(0, 10);
        const daily = await env.DB.prepare(
          'SELECT day, COUNT(*) AS pv, COUNT(DISTINCT visitor) AS uv FROM page_views ' +
          'WHERE day >= ' + since + ' GROUP BY day ORDER BY day'
        ).all();
        const todayRow = await env.DB.prepare(
          'SELECT COUNT(*) AS pv, COUNT(DISTINCT visitor) AS uv FROM page_views WHERE day=?'
        ).bind(today).first();
        const totRow = await env.DB.prepare(
          'SELECT COUNT(*) AS pv, COUNT(DISTINCT visitor) AS uv FROM page_views WHERE day >= ' + since
        ).first();
        const topPages = await env.DB.prepare(
          'SELECT path, COUNT(*) AS pv, COUNT(DISTINCT visitor) AS uv FROM page_views ' +
          'WHERE day >= ' + since + ' GROUP BY path ORDER BY pv DESC LIMIT 15'
        ).all();
        const refs = await env.DB.prepare(
          "SELECT CASE WHEN ref_host='' THEN '(直接访问)' ELSE ref_host END AS src, " +
          'COUNT(*) AS pv, COUNT(DISTINCT visitor) AS uv FROM page_views ' +
          'WHERE day >= ' + since + " AND ref_host <> '(站内)' " +
          'GROUP BY src ORDER BY pv DESC LIMIT 12'
        ).all();
        const countries = await env.DB.prepare(
          "SELECT CASE WHEN country='' THEN 'Unknown' ELSE country END AS c, " +
          'COUNT(DISTINCT visitor) AS uv, COUNT(*) AS pv FROM page_views WHERE day >= ' + since +
          ' GROUP BY c ORDER BY uv DESC LIMIT 12'
        ).all();
        const devices = await env.DB.prepare(
          'SELECT device, COUNT(*) AS pv, COUNT(DISTINCT visitor) AS uv FROM page_views ' +
          'WHERE day >= ' + since + ' GROUP BY device'
        ).all();
        let ga4 = '';
        try { ga4 = String(await readSetting(env, 'ga4_id') || '').trim(); } catch (e) { ga4 = ''; }
        const dsum = (daily.results || []);
        return json({
          ok: true, days: days, today: { pv: (todayRow && todayRow.pv) || 0, uv: (todayRow && todayRow.uv) || 0 },
          totals: { pv: (totRow && totRow.pv) || 0, uv: (totRow && totRow.uv) || 0 },
          daily: dsum.map(r => ({ d: r.day, pv: r.pv, uv: r.uv })),
          top_pages: (topPages.results || []).map(r => ({ path: r.path, pv: r.pv, uv: r.uv })),
          referrers: (refs.results || []).map(r => ({ src: r.src, pv: r.pv, uv: r.uv })),
          countries: (countries.results || []).map(r => ({ country: r.c, uv: r.uv, pv: r.pv })),
          devices: (devices.results || []).map(r => ({ device: r.device, pv: r.pv, uv: r.uv })),
          ga4_id: ga4,
          ga4Configured: !!ga4
        });
      }

      // 管理驾驶舱（2026-12-06 波A）：看板布局 + KPI 目标值，存 settings.admin_dash。
      // 结构 { layout:[{id,w,hidden}], goals:{revenue,orders,inquiry} }；前端注册制渲染，
      // worker 只做持久化与结构校验（白名单字段，防注入任意 JSON）。
      if (route === '/shop-admin/dash' && method === 'GET') {
        let dash = {};
        try { dash = JSON.parse(await readSetting(env, 'admin_dash') || '{}') || {}; } catch (e) { dash = {}; }
        return json({ ok: true, dash: dash });
      }
      if (route === '/shop-admin/dash' && method === 'POST') {
        let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        const out = { v: 1 };
        if (Array.isArray(body.layout)) {
          out.layout = body.layout.slice(0, 40).map(x => ({
            id: String((x && x.id) || '').slice(0, 40).replace(/[^a-z0-9_-]/gi, ''),
            w: [4, 6, 8, 12].indexOf(Number(x && x.w)) >= 0 ? Number(x.w) : 6,
            hidden: !!(x && x.hidden)
          })).filter(x => x.id);
        }
        if (body.goals && typeof body.goals === 'object') {
          const n = v => { const f = Number(v); return Number.isFinite(f) && f >= 0 && f < 1e9 ? Math.round(f * 100) / 100 : 0; };
          out.goals = { revenue: n(body.goals.revenue), orders: n(body.goals.orders), inquiry: n(body.goals.inquiry) };
        }
        await env.DB.prepare(
          "INSERT INTO settings (key, value) VALUES ('admin_dash', ?) " +
          "ON CONFLICT(key) DO UPDATE SET value=excluded.value"
        ).bind(JSON.stringify(out)).run();
        return json({ ok: true });
      }

      // 待办聚合（波A）：开店一眼看有什么要处理；各计数带跳转锚点由前端映射。
      if (route === '/shop-admin/todo' && method === 'GET') {
        let orders = null, inq = null;
        try {
          const o = await env.DB.prepare(
            "SELECT status, COUNT(*) AS n FROM orders GROUP BY status"
          ).all();
          orders = {};
          for (const r of (o.results || [])) orders[r.status] = r.n;
        } catch (e) { orders = {}; }
        try {
          const s = await env.DB.prepare(
            "SELECT COALESCE(status,'new') AS st, COUNT(*) AS n FROM inquiries GROUP BY st"
          ).all();
          inq = {};
          for (const r of (s.results || [])) inq[r.st] = r.n;
        } catch (e) { inq = {}; }
        let prod = { total: 0, unpriced: 0, seoMissing: 0 };
        try {
          // 波D-1：售罄/低库存（低库存口径 = stock 在 1..10）
          try {
            const st = await env.DB.prepare(
              "SELECT SUM(CASE WHEN stock=0 THEN 1 ELSE 0 END) AS so, " +
              "SUM(CASE WHEN stock>0 AND stock<=10 THEN 1 ELSE 0 END) AS low FROM product_ops"
            ).first();
            prod.soldOut = (st && st.so) || 0;
            prod.lowStock = (st && st.low) || 0;
          } catch (e) { prod.soldOut = 0; prod.lowStock = 0; }
          const p = await env.DB.prepare(
            "SELECT COUNT(*) AS n, SUM(CASE WHEN price IS NULL OR price<=0 THEN 1 ELSE 0 END) AS unp FROM products"
          ).first();
          prod.total = (p && p.n) || 0;
          prod.unpriced = (p && p.unp) || 0;
          const seoN = await env.DB.prepare('SELECT COUNT(DISTINCT sku) AS n FROM product_seo').first();
          const skuN = await env.DB.prepare('SELECT COUNT(DISTINCT sku) AS n FROM products WHERE sku IS NOT NULL AND sku<>\'\'').first();
          prod.seoMissing = Math.max(0, ((skuN && skuN.n) || 0) - ((seoN && seoN.n) || 0));
        } catch (e) { /* 表缺/空库时保持 0 */ }
        let ga4On = false;
        try { ga4On = !!(await readSetting(env, 'ga4_id')); } catch (e) {}
        return json({
          ok: true,
          orders: {
            pending_payment: orders.pending_payment || 0,
            awaiting_confirmation: orders.awaiting_confirmation || 0,
            paid: orders.paid || 0, processing: orders.processing || 0,
            shipped: orders.shipped || 0
          },
          inquiries: { new: inq.new || 0, replied: inq.replied || 0, archived: inq.archived || 0 },
          products: prod,
          analytics: { ga4: ga4On }
        });
      }

      // 推进订单状态（paid 必须由管理端确认到账后手动标记）
      if (route === '/shop-admin/orders/status' && method === 'POST') {
        let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        const num = String((body && body.num) || '').slice(0, 40);
        const status = String((body && body.status) || '');
        if (ORDER_STATUSES.indexOf(status) < 0) return json({ error: 'bad status' }, 400);
        const o = await env.DB.prepare('SELECT * FROM orders WHERE num=?').bind(num).first();
        if (!o) return json({ error: 'not found' }, 404);
        if (o.status === status) return json({ ok: true, unchanged: true });
        if (o.status === 'cancelled' || o.status === 'refunded')
          return json({ error: 'terminal order cannot be moved to ' + status }, 409);
        await env.DB.prepare("UPDATE orders SET status=?, updated_at=datetime('now') WHERE num=?")
          .bind(status, num).run();
        const fresh = await env.DB.prepare('SELECT * FROM orders WHERE num=?').bind(num).first();
        await logOrderEvent(env, num, o.status, status, String((body && body.note) || '').slice(0, 300), 'admin');
        if (['paid', 'shipped', 'cancelled', 'refunded'].indexOf(status) >= 0) await notifyOrder(env, fresh, '', false);
        await auditLog(env, 'order.status', num, o.status + ' → ' + status);
        return json({ ok: true, order: orderRow(fresh) });
      }

      // 波B-1：发货（填承运商+单号 → shipped + 自动邮件带 17track 链接）
      if (route === '/shop-admin/orders/ship' && method === 'POST') {
        let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        const num = String((body && body.num) || '').slice(0, 40);
        const carrier = String((body && body.carrier) || '').trim().slice(0, 60);
        const tracking = String((body && body.tracking) || '').trim().slice(0, 80);
        if (!tracking) return json({ error: 'tracking required' }, 400);
        const o = await env.DB.prepare('SELECT * FROM orders WHERE num=?').bind(num).first();
        if (!o) return json({ error: 'not found' }, 404);
        if (['pending_payment', 'cancelled', 'refunded'].indexOf(o.status) >= 0)
          return json({ error: 'cannot ship order in status ' + o.status }, 409);
        await env.DB.prepare(
          "UPDATE orders SET status='shipped', ship_carrier=?, ship_tracking=?, " +
          "shipped_at=datetime('now'), updated_at=datetime('now') WHERE num=?")
          .bind(carrier, tracking, num).run();
        const fresh = await env.DB.prepare('SELECT * FROM orders WHERE num=?').bind(num).first();
        await logOrderEvent(env, num, o.status, 'shipped', (carrier ? carrier + ' ' : '') + tracking, 'admin');
        await notifyOrder(env, fresh, '', false);
        await auditLog(env, 'order.ship', num, (carrier || '-') + ' ' + tracking);
        return json({ ok: true, order: orderRow(fresh) });
      }

      // 波B-2：订单事件时间线
      if (route === '/shop-admin/order-events' && method === 'GET') {
        const num = String((url.searchParams.get('num') || '')).slice(0, 40);
        if (!num) return json({ error: 'num required' }, 400);
        const r = await env.DB.prepare(
          'SELECT from_status, to_status, note, actor, created_at FROM order_events WHERE num=? ORDER BY id'
        ).bind(num).all();
        return json({ events: r.results || [] });
      }

      // 汇款单标记已收款（人工核对到账后一键 paid）
      if (route === '/shop-admin/orders/confirm-paid' && method === 'POST') {
        let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        const num = String((body && body.num) || '').slice(0, 40);
        const payRef = String((body && body.pay_ref) || '').trim().slice(0, 200);
        const o = await env.DB.prepare('SELECT * FROM orders WHERE num=?').bind(num).first();
        if (!o) return json({ error: 'not found' }, 404);
        if (['paid', 'shipped', 'delivered'].indexOf(o.status) >= 0) return json({ ok: true, unchanged: true });
        await env.DB.prepare(
          "UPDATE orders SET status='paid', pay_method=CASE WHEN pay_method='' THEN 'wire' ELSE pay_method END, " +
          "pay_ref=?, updated_at=datetime('now') WHERE num=?").bind(payRef, num).run();
        await logOrderEvent(env, num, o.status, 'paid', 'wire confirmed: ' + payRef, 'admin');
        const fresh = await env.DB.prepare('SELECT * FROM orders WHERE num=?').bind(num).first();
        await notifyOrder(env, fresh, '', false);
        await auditLog(env, 'order.confirm-paid', num, 'ref: ' + payRef);
        return json({ ok: true, order: orderRow(fresh) });
      }

      // 客户列表（注册时长、订单数、累计金额、当前档位、是否停用 + 波C-1 RFM 分层/标签）
      if (route === '/shop-admin/customers' && method === 'GET') {
        const r = await env.DB.prepare(
          'SELECT c.id, c.email, c.name, c.company, c.country, c.phone, c.created_at, ' +
          "COALESCE(c.tier,'retail') AS tier, COALESCE(c.active,1) AS active, " +
          "COALESCE(c.admin_note,'') AS admin_note, COALESCE(c.tags,'') AS tags, " +
          'COUNT(o.id) AS order_count, COALESCE(SUM(CASE WHEN o.status IN ' +
          "('paid','processing','shipped','delivered') THEN o.total_cents ELSE 0 END),0) AS paid_cents, " +
          "MAX(CASE WHEN o.status IN ('paid','processing','shipped','delivered') THEN o.created_at END) AS last_paid_at " +
          'FROM customers c LEFT JOIN orders o ON o.customer_id = c.id ' +
          'GROUP BY c.id ORDER BY c.id DESC LIMIT 500'
        ).all();
        const nowMs = Date.now();
        const seg = (c) => {
          const days = c.last_paid_at
            ? (nowMs - Date.parse(c.last_paid_at.replace(' ', 'T') + 'Z')) / 86400000 : 1e9;
          if (!c.order_count || !c.last_paid_at) return 'lead';          // 注册未买
          if (days <= 30 && c.paid_cents >= 50000) return 'whale';       // 30 天内 + 累计 $500+
          if (days <= 45) return 'active';
          if (days > 120) return 'sleeping';
          return 'occasional';
        };
        return json({ customers: (r.results || []).map(c => Object.assign({}, c,
          { paid: money(c.paid_cents), segment: seg(c) })) });
      }

      // 波C-2：客户专属价 列表/批量保存/删除
      if (route === '/shop-admin/customer-prices' && method === 'GET') {
        const id = Number(url.searchParams.get('id'));
        if (!Number.isInteger(id) || id <= 0) return json({ error: 'invalid id' }, 400);
        const r = await env.DB.prepare(
          'SELECT sku, price, updated_at FROM customer_prices WHERE customer_id=? ORDER BY sku'
        ).bind(id).all();
        return json({ prices: r.results || [] });
      }
      if (route === '/shop-admin/customer-prices' && method === 'POST') {
        let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        const id = Number(body && body.id);
        if (!Number.isInteger(id) || id <= 0) return json({ error: 'invalid id' }, 400);
        const cur = await env.DB.prepare('SELECT id FROM customers WHERE id=?').bind(id).first();
        if (!cur) return json({ error: 'not found' }, 404);
        const stmts = [];
        for (const it of (Array.isArray(body.items) ? body.items : []).slice(0, 500)) {
          const sku = String((it && it.sku) || '').trim().slice(0, 80);
          if (!sku) continue;
          const price = Number(it && it.price);
          if (!(price > 0) || price > 1e6) {   // price<=0 = 删除该 SKU 专属价
            stmts.push(env.DB.prepare('DELETE FROM customer_prices WHERE customer_id=? AND sku=?').bind(id, sku));
            continue;
          }
          stmts.push(env.DB.prepare(
            'INSERT INTO customer_prices (customer_id, sku, price, updated_at) VALUES (?,?,?,datetime(\'now\')) ' +
            'ON CONFLICT(customer_id, sku) DO UPDATE SET price=excluded.price, updated_at=datetime(\'now\')'
          ).bind(id, sku, Math.round(price * 100) / 100));
        }
        if (stmts.length)         await env.DB.batch(stmts);
        await auditLog(env, 'customer-prices', 'cust#' + id, stmts.length + ' rows');
        return json({ ok: true, saved: stmts.length });
      }

      // 波C-3：客户详情（复购分析：间隔/主力品类/最近订单）
      if (route === '/shop-admin/customer-detail' && method === 'GET') {
        const id = Number(url.searchParams.get('id'));
        if (!Number.isInteger(id) || id <= 0) return json({ error: 'invalid id' }, 400);
        const c = await env.DB.prepare(
          "SELECT id, email, name, company, country, phone, created_at, COALESCE(tier,'retail') AS tier, " +
          "COALESCE(tags,'') AS tags, COALESCE(admin_note,'') AS admin_note FROM customers WHERE id=?"
        ).bind(id).first();
        if (!c) return json({ error: 'not found' }, 404);
        const ords = await env.DB.prepare(
          "SELECT num, status, total_cents, items_json, created_at FROM orders WHERE customer_id=? ORDER BY id DESC LIMIT 50"
        ).bind(id).all();
        const list = ords.results || [];
        const dates = list.map(o2 => o2.created_at).sort();
        let avgGap = 0;
        if (dates.length >= 2) {
          let sum = 0;
          for (let i = 1; i < dates.length; i++) {
            sum += (Date.parse(dates[i].replace(' ', 'T') + 'Z') - Date.parse(dates[i - 1].replace(' ', 'T') + 'Z')) / 86400000;
          }
          avgGap = Math.round(sum / (dates.length - 1));
        }
        const catMap = {};
        for (const o2 of list) {
          let its = []; try { its = JSON.parse(o2.items_json) || []; } catch (e) {}
          for (const it of its) {
            const key = String(it.category || (it.name || '').slice(0, 24) || 'other');
            catMap[key] = (catMap[key] || 0) + Number(it.qty || 1);
          }
        }
        return json({
          customer: c,
          stats: {
            orders: list.length,
            paid_cents: list.reduce((a, o2) => a + (['paid', 'processing', 'shipped', 'delivered'].indexOf(o2.status) >= 0 ? o2.total_cents : 0), 0),
            avg_gap_days: avgGap,
            top_categories: Object.keys(catMap).sort((a, b) => catMap[b] - catMap[a]).slice(0, 5).map(k => ({ cat: k, qty: catMap[k] }))
          },
          recent_orders: list.slice(0, 10).map(o2 => ({
            num: o2.num, status: o2.status, total: money(o2.total_cents), created_at: o2.created_at
          }))
        });
      }

      // 波D-1：商品运营（MOQ/库存/定时上下架）读写。sku 大小写不敏感，存小写。
      if (route === '/shop-admin/product-ops' && method === 'GET') {
        const r = await env.DB.prepare(
          'SELECT sku, moq, stock, hide_at, show_at, updated_at FROM product_ops ORDER BY sku LIMIT 2000'
        ).all().catch(() => ({ results: [] }));
        return json({ ops: r.results || [] });
      }
      if (route === '/shop-admin/product-ops' && method === 'POST') {
        let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        const items = Array.isArray(body && body.items) ? body.items.slice(0, 500) : [];
        if (!items.length) return json({ error: 'items[] required' }, 400);
        const DT = /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}(:\d{2})?)?$/;
        const stmts = [];
        for (const it of items) {
          const sku = String((it && it.sku) || '').trim().toLowerCase().slice(0, 80);
          if (!sku) continue;
          let moq = Math.floor(Number(it && it.moq)); if (!(moq >= 0) || moq > 999999) moq = 0;
          let stock = Math.floor(Number(it && it.stock));
          if (stock !== 0 && !(stock > 0)) stock = -1; // 非正非零一律 = 不管库存
          if (stock > 999999) stock = 999999;
          let hide = String((it && it.hide_at) || '').trim().slice(0, 19);
          let show = String((it && it.show_at) || '').trim().slice(0, 19);
          if (hide && !DT.test(hide)) hide = '';
          if (show && !DT.test(show)) show = '';
          if (hide.length === 16) hide += ':00';
          if (show.length === 16) show += ':00';
          if (!moq && stock === -1 && !hide && !show) { // 全默认 = 删除该行，回到无约束
            stmts.push(env.DB.prepare('DELETE FROM product_ops WHERE sku=?').bind(sku));
            continue;
          }
          stmts.push(env.DB.prepare(
            'INSERT INTO product_ops (sku, moq, stock, hide_at, show_at, updated_at) ' +
            'VALUES (?,?,?,?,?,datetime(\'now\')) ' +
            'ON CONFLICT(sku) DO UPDATE SET moq=excluded.moq, stock=excluded.stock, ' +
            'hide_at=excluded.hide_at, show_at=excluded.show_at, updated_at=datetime(\'now\')'
          ).bind(sku, moq, stock, hide, show));
        }
        if (!stmts.length) return json({ error: 'no valid sku' }, 400);
        await env.DB.batch(stmts);
        await auditLog(env, 'product-ops', String((body.sku || body.items && body.items[0] && body.items[0].sku) || '').slice(0, 80), stmts.length + ' rows');
        return json({ ok: true, saved: stmts.length });
      }

      // 波D-3：多图画廊读写（gh_img 公网 URL 才行，拒绝 data:/javascript:）
      if (route === '/shop-admin/gallery' && method === 'GET') {
        const sku = String(url.searchParams.get('sku') || '').trim().toLowerCase().slice(0, 80);
        if (!sku) return json({ error: 'sku required' }, 400);
        const r = await env.DB.prepare(
          'SELECT url, sort FROM product_gallery WHERE sku=? ORDER BY sort, created_at'
        ).bind(sku).all().catch(() => ({ results: [] }));
        return json({ gallery: r.results || [] });
      }
      if (route === '/shop-admin/gallery' && method === 'POST') {
        let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        const sku = String((body && body.sku) || '').trim().toLowerCase().slice(0, 80);
        if (!sku) return json({ error: 'sku required' }, 400);
        const urls = (Array.isArray(body && body.urls) ? body.urls : [])
          .map(u => String(u || '').trim()).filter(u => /^https:\/\//i.test(u) && u.length < 500).slice(0, 12);
        if (body.remove) { // 整表替换语义：先删后插，urls=[] = 清空
          await env.DB.prepare('DELETE FROM product_gallery WHERE sku=?').bind(sku).run();
        }
        const stmts = urls.map((u, i) => env.DB.prepare(
          'INSERT OR IGNORE INTO product_gallery (sku, url, sort) VALUES (?,?,?)'
        ).bind(sku, u, i));
        if (stmts.length) await env.DB.batch(stmts);
        await auditLog(env, 'gallery', sku, (body.remove ? 'replace ' : 'append ') + urls.length + ' imgs');
        return json({ ok: true, count: urls.length });
      }

      // 波E：博客 CMS 管理端 CRUD
      if (route === '/shop-admin/posts' && method === 'GET') {
        await ensurePosts(env);
        const r = await env.DB.prepare(
          'SELECT id, slug, title, published, updated_at, LENGTH(body_html) AS len FROM posts ORDER BY updated_at DESC LIMIT 200'
        ).all().catch(() => ({ results: [] }));
        return json({ posts: r.results || [] });
      }
      if (route === '/shop-admin/post' && method === 'GET') {
        await ensurePosts(env);
        const id = Number(url.searchParams.get('id'));
        const r = await env.DB.prepare('SELECT * FROM posts WHERE id=?').bind(id).first();
        return r ? json({ post: r }) : json({ error: 'not found' }, 404);
      }
      if (route === '/shop-admin/post/save' && method === 'POST') {
        let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        await ensurePosts(env);
        let slug = slugify(body.slug) || slugify(body.title);
        const title = String(body.title || '').trim().slice(0, 160);
        if (!title) return json({ error: 'title required' }, 400);
        if (!slug) return json({ error: 'slug required (or give a title with latin words)' }, 400);
        const meta = String(body.meta_desc || '').trim().slice(0, 200);
        const cover = String(body.cover || '').trim();
        const safeCover = (/^https?:\/\//i.test(cover) || cover.startsWith('/')) ? cover.slice(0, 500) : '';
        const tags = Array.from(new Set(String(body.tags || '').split(/[,，]/).map(t => slugify(t)).filter(Boolean))).slice(0, 8).join(',');
        const html = sanitizePostHtml(body.body_html);
        const pub = body.published ? 1 : 0;
        const id = Number(body.id) || 0;
        if (id > 0) {
          const cur = await env.DB.prepare('SELECT id, slug FROM posts WHERE id=?').bind(id).first();
          if (!cur) return json({ error: 'not found' }, 404);
          // 改 slug 时防撞：目标 slug 被别的文章占了就报错
          if (slug !== cur.slug) {
            const dup = await env.DB.prepare('SELECT id FROM posts WHERE slug=? AND id<>?').bind(slug, id).first();
            if (dup) return json({ error: 'slug already used by post #' + dup.id }, 409);
          }
          await env.DB.prepare(
            'UPDATE posts SET slug=?, title=?, meta_desc=?, body_html=?, cover=?, tags=?, published=?, updated_at=datetime(\'now\') WHERE id=?'
          ).bind(slug, title, meta, html, safeCover, tags, pub, id).run();
        } else {
          const dup = await env.DB.prepare('SELECT id FROM posts WHERE slug=?').bind(slug).first();
          if (dup) return json({ error: 'slug already used by post #' + dup.id }, 409);
          const ins = await env.DB.prepare(
            'INSERT INTO posts (slug, title, meta_desc, body_html, cover, tags, published) VALUES (?,?,?,?,?,?,?)'
          ).bind(slug, title, meta, html, safeCover, tags, pub).run();
          await auditLog(env, 'post.create', slug, title.slice(0, 80) + (pub ? ' [发布]' : ' [草稿]'));
          return json({ ok: true, id: ins.meta && ins.meta.last_row_id, slug }, 201);
        }
        await auditLog(env, 'post.update', slug, title.slice(0, 80) + (pub ? ' [发布]' : ' [草稿]'));
        return json({ ok: true, id, slug });
      }
      if (route === '/shop-admin/post/delete' && method === 'POST') {
        let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        const id = Number(body && body.id);
        if (!Number.isInteger(id) || id <= 0) return json({ error: 'invalid id' }, 400);
        const cur = await env.DB.prepare('SELECT slug FROM posts WHERE id=?').bind(id).first();
        await env.DB.prepare('DELETE FROM posts WHERE id=?').bind(id).run();
        await auditLog(env, 'post.delete', (cur && cur.slug) || ('#' + id), 'removed');
        return json({ ok: true });
      }

      // 波E：站点巡检结果存取（工作台巡检器 POST，驾驶舱部件 GET）
      if (route === '/shop-admin/sitecheck' && method === 'POST') {
        let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        const ok = body && body.ok ? 1 : 0;
        const problems = Array.isArray(body && body.problems)
          ? body.problems.map(p => String(p).slice(0, 200)).slice(0, 30) : [];
        const stats = (body && body.stats && typeof body.stats === 'object') ? body.stats : {};
        const rec = { ok, problems, stats, at: String(body.at || '').slice(0, 32) };
        await env.DB.prepare(
          "INSERT INTO settings (key, value) VALUES ('site_check_last', ?) " +
          "ON CONFLICT(key) DO UPDATE SET value=excluded.value"
        ).bind(JSON.stringify(rec).slice(0, 20000)).run();
        return json({ ok: true });
      }
      if (route === '/shop-admin/sitecheck' && method === 'GET') {
        const r = await env.DB.prepare("SELECT value FROM settings WHERE key='site_check_last'").first();
        let rec = null; try { rec = r ? JSON.parse(r.value) : null; } catch (e) { rec = null; }
        return json({ ok: true, check: rec });
      }

      // 波F：后台操作审计流水（驾驶舱审计部件消费）
      if (route === '/shop-admin/audit' && method === 'GET') {
        const n = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '30', 10) || 30, 1), 100);
        const r = await env.DB.prepare(
          'SELECT id, action, target, detail, created_at FROM admin_audit ORDER BY id DESC LIMIT ?'
        ).bind(n).all().catch(() => ({ results: [] }));
        return json({ ok: true, audit: r.results || [] });
      }

      // 后台开号（批发老客户用）：管理员直接建账户并指定档位，不走公开注册。
      // 密码只收不明文回显；tier 只认白名单值。
      if (route === '/shop-admin/customers/create' && method === 'POST') {
        let body;
        try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        const email = cleanEmail(body && body.email);
        const pass = String((body && body.password) || '');
        let name = String((body && body.name) || '').trim().slice(0, 120);
        const tier = TIERS.indexOf(String((body && body.tier) || '')) >= 0
          ? String(body.tier) : 'retail';
        if (!email) return json({ error: 'valid email required' }, 400);
        if (pass.length < 8 || pass.length > 200) return json({ error: 'password 8-200 chars' }, 400);
        if (!name) name = ((email && email.split('@')[0]) || '客户').slice(0, 120);
        const exist = await env.DB.prepare('SELECT id FROM customers WHERE email=?').bind(email).first();
        if (exist) return json({ error: 'email already registered' }, 409);
        try {
          const salt = saltHex();
          const hash = await hashPassword(pass, salt);
          const company = String((body && body.company) || '').trim().slice(0, 160);
          const country = String((body && body.country) || '').trim().slice(0, 60);
          const phone = String((body && body.phone) || '').trim().slice(0, 60);
          const note = String((body && body.note) || '').trim().slice(0, 500);
          const ins = await env.DB.prepare(
            'INSERT INTO customers (email, pass_hash, pass_salt, name, company, country, phone, tier, admin_note) ' +
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
          ).bind(email, hash, salt, name, company, country, phone, tier, note).run();
          await auditLog(env, 'customer.create', email, 'tier=' + tier);
          // 绝不回显密码/哈希
          return json({ ok: true, customer: { id: ins.meta && ins.meta.last_row_id,
                        email, name, company, country, phone, tier } }, 201);
        } catch (e) {
          return json({ error: 'create failed', detail: String(e && e.message || e).slice(0, 160) }, 500);
        }
      }

      // 后台改客户：档位 / 启停 / 备注 / 重置密码。都不回显密码。
      if (route === '/shop-admin/customers/update' && method === 'POST') {
        let body;
        try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
        const id = Number(body && body.id);
        if (!Number.isInteger(id) || id <= 0) return json({ error: 'invalid id' }, 400);
        const cur = await env.DB.prepare('SELECT id FROM customers WHERE id=?').bind(id).first();
        if (!cur) return json({ error: 'not found' }, 404);
        const sets = [], vals = [];
        if (body.tier !== undefined) {
          const t = String(body.tier);
          if (TIERS.indexOf(t) < 0) return json({ error: 'invalid tier' }, 400);
          sets.push('tier=?'); vals.push(t);
        }
        if (body.active !== undefined) {
          sets.push('active=?'); vals.push(Number(body.active) ? 1 : 0);
        }
        if (body.admin_note !== undefined) {
          sets.push('admin_note=?'); vals.push(String(body.admin_note || '').trim().slice(0, 500));
        }
        // 波C-1：手动标签（逗号分隔，去重去空，单个≤24字，最多10个）
        if (body.tags !== undefined) {
          const arr = Array.from(new Set(String(body.tags || '').split(/[,，;；]/)
            .map(s => s.trim().slice(0, 24)).filter(Boolean)).values()).slice(0, 10);
          sets.push('tags=?'); vals.push(arr.join(','));
        }
        if (body.password !== undefined && String(body.password) !== '') {
          const p = String(body.password);
          if (p.length < 8 || p.length > 200) return json({ error: 'password 8-200 chars' }, 400);
          const salt = saltHex();
          sets.push('pass_hash=?', 'pass_salt=?');
          vals.push(await hashPassword(p, salt), salt);
        }
        if (!sets.length) return json({ error: 'nothing to update' }, 400);
        try {
          await env.DB.prepare('UPDATE customers SET ' + sets.join(', ') + ' WHERE id=?')
            .bind(...vals, id).run();
          await auditLog(env, 'customer.update', 'cust#' + id, sets.map(s => s.split('=')[0]).join(','));
          // 停用必须立刻踢掉在线会话，否则对方手里的 Cookie 还能继续下单
          if (body.active !== undefined && !Number(body.active)) {
            try { await env.DB.prepare('DELETE FROM cust_sessions WHERE customer_id=?').bind(id).run(); }
            catch (e) { /* 会话表异常不影响停用本身 */ }
          }
          const fresh = await env.DB.prepare(
            "SELECT id, email, name, tier, COALESCE(active,1) AS active, COALESCE(admin_note,'') AS admin_note " +
            'FROM customers WHERE id=?').bind(id).first();
          return json({ ok: true, customer: fresh });
        } catch (e) {
          return json({ error: 'update failed', detail: String(e && e.message || e).slice(0, 160) }, 500);
        }
      }

      return json({ error: 'not found' }, 404);
    }

    if (method === 'POST' || method === 'DELETE') {
      if (!(await checkAdmin(env, request))) return json({ error: 'unauthorized' }, 401);
    }

    /* ---- 区块布局：GET 公开（访客首页就要应用），POST 已过上方 admin 门禁 ---- */
    if (route === '/layout' && method === 'GET') {
      try {
        const layout = await readLayout(env);
        return putCache(ckey, json({ layout: layout || null, builtin: BUILTIN_BLOCKS, locked: LOCKED_BLOCKS }, 200, [], age), env, url);
      } catch (e) {
        return json({ layout: null, builtin: BUILTIN_BLOCKS, locked: LOCKED_BLOCKS });
      }
    }
    if (route === '/layout' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      const clean = cleanLayout(body && body.layout);
      if (!clean) return json({ error: 'invalid layout' }, 400);
      try {
        await env.DB.prepare(SETTINGS_SCHEMA).run();
        await env.DB.prepare(
          "INSERT INTO settings (key, value) VALUES ('layout_json', ?) " +
          'ON CONFLICT(key) DO UPDATE SET value=excluded.value'
        ).bind(JSON.stringify(clean)).run();
        await bumpVer(env, 'ui');
        return json({ ok: true, order: clean.order.length, custom: Object.keys(clean.custom).length });
      } catch (e) {
        return json({ error: 'layout save failed', detail: String(e && e.message || e).slice(0, 160) }, 500);
      }
    }
    if (route === '/layout' && method === 'DELETE') {
      try {
        await env.DB.prepare("DELETE FROM settings WHERE key='layout_json'").run();
        await bumpVer(env, 'ui');
        return json({ ok: true, reset: true });
      } catch (e) {
        return json({ error: 'layout reset failed', detail: String(e && e.message || e).slice(0, 160) }, 500);
      }
    }

    /* ---- 四维分类维护（工作站⑬）：整值改名 / 迁移，单列 UPDATE 绝不全列覆盖 ----
       dims: category | styles | size | family。sku: 行 ukey 不随 category 变，天然安全；
       nm: 行改 category 会重算 ukey，撞键（409 UNIQUE）该行如实报错跳过，绝不硬写。 */
    if (route === '/products/facets' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      const dim = String(body && body.dim || '');
      const DIM_COL = { category: 'category', styles: 'styles', size: 'size_type', family: 'family' };
      if (!DIM_COL[dim]) return json({ error: 'dim must be category|styles|size|family' }, 400);
      const from = String(body.from || '').trim().slice(0, 60);
      const to = String(body.to || '').trim().slice(0, 60);
      const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : null;
      if (!from && !ids) return json({ error: 'from or ids required' }, 400);
      const col = DIM_COL[dim];
      try {
        await ensureProducts(env);
        const all = await env.DB.prepare('SELECT id, name, sku, ukey, ' + col + ' AS v FROM products').all();
        let targets;
        if (ids && ids.length) {
          const want = new Set(ids);
          targets = (all.results || []).filter((r) => want.has(r.id));
        } else {
          targets = (all.results || []).filter((r) => {
            if (dim === 'styles') return String(r.v || '').split(',').map(s => s.trim()).indexOf(from) >= 0;
            return String(r.v || '').trim() === from;
          });
        }
        if (!targets.length) return json({ error: 'no matching products' }, 404);
        if (body.dryRun) {
          return json({ ok: true, dryRun: true, dim, from, to, count: targets.length,
                        sample: targets.slice(0, 8).map(r => r.sku || r.name) });
        }
        if (dim !== 'category' && !to) return json({ error: 'to required for this dim' }, 400);
        let updated = 0; const errors = [];
        for (const r of targets) {
          let nv;
          if (dim === 'styles') {
            const arr = String(r.v || '').split(',').map(s => s.trim()).filter(Boolean);
            const set = new Set(to ? arr.map(s => s === from ? to : s).concat([to]) : arr.filter(s => s !== from));
            set.delete(''); nv = Array.from(set).join(',').slice(0, 180);
          } else {
            nv = to;
            if (dim === 'category' && !nv) { errors.push({ id: r.id, reason: '品类不能为空' }); continue; }
          }
          try {
            if (dim === 'category') {
              // nm: 键行 category 参与 ukey，重算后可能撞键 → UNIQUE 报错跳过该行
              const newKey = productKey({ name: r.name, category: nv, sku: r.sku });
              if (r.ukey && r.ukey.indexOf('sku:') === 0) {
                await env.DB.prepare("UPDATE products SET category=?, updated_at=datetime('now') WHERE id=?")
                  .bind(nv, r.id).run();
              } else {
                await env.DB.prepare("UPDATE products SET category=?, ukey=?, updated_at=datetime('now') WHERE id=?")
                  .bind(nv, newKey, r.id).run();
              }
            } else {
              await env.DB.prepare('UPDATE products SET ' + col + "=?, updated_at=datetime('now') WHERE id=?")
                .bind(nv, r.id).run();
            }
            updated++;
          } catch (e) {
            const m = String(e && e.message || e);
            errors.push({ id: r.id, sku: r.sku, reason: m.indexOf('UNIQUE') >= 0 ? '去重键冲突' : m.slice(0, 60) });
          }
        }
        await bumpVer(env, 'products');
        return json({ ok: !errors.length, dim, from, to, updated,
                      errors: errors.slice(0, 20),
                      message: '已更新 ' + updated + ' 行' + (errors.length ? '，失败 ' + errors.length + ' 行' : '') });
      } catch (e) {
        return json({ error: 'facets failed', detail: String(e && e.message || e).slice(0, 160) }, 500);
      }
    }

    if (route === '/styles' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      const clean = cleanStyles(body && body.styles);
      if (!clean) return json({ error: 'invalid styles' }, 400);
      try {
        await ensureStyles(env);
        const keys = Object.keys(clean);
        // 一条 batch 提交（DELETE + 全部 INSERT），避免逐条往返把 2 个字段拖到 13s
        const stmts = [env.DB.prepare('DELETE FROM content_styles')];
        for (const k of keys) {
          stmts.push(env.DB.prepare(
            "INSERT INTO content_styles (key, css_json, updated_at) VALUES (?, ?, datetime('now'))"
          ).bind(k, JSON.stringify(clean[k])));
        }
        await env.DB.batch(stmts);
        await bumpVer(env, 'ui');
        return json({ ok: true, keys: keys.length });
      } catch (e) {
        return json({ error: 'styles save failed', detail: String(e && e.message || e).slice(0, 200) }, 500);
      }
    }

    if (route === '/styles' && method === 'DELETE') {
      try {
        await ensureStyles(env);
        await env.DB.prepare('DELETE FROM content_styles').run();
        await bumpVer(env, 'ui');
        return json({ ok: true });
      } catch (e) {
        return json({ error: 'styles reset failed', detail: String(e && e.message || e).slice(0, 200) }, 500);
      }
    }

    if (route === '/content/draft' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      const clean = cleanContentInput(body && body.content);
      if (!clean) return json({ error: 'valid content object required' }, 400);
      try {
        const loc = localeOf(request);
        await env.DB.prepare(DRAFT_SCHEMA).run();
        await env.DB.prepare(
          `INSERT INTO content_drafts (page, locale, content_json, note, updated_at)
           VALUES (?, ?, ?, ?, datetime('now'))
           ON CONFLICT(page, locale) DO UPDATE SET
             content_json=excluded.content_json, note=excluded.note,
             updated_at=excluded.updated_at`
        ).bind(PAGE, loc, JSON.stringify(clean),
               String((body && body.note) || '').slice(0, 120) || '存为草稿').run();
        // 注意：这里绝不调用 writeContentMap / saveVersion，草稿不影响访客看到的内容
        return json({ ok: true, hasDraft: true, locale: loc, keys: Object.keys(clean).length });
      } catch (e) {
        return json({ error: 'draft save failed', detail: String(e && e.message || e).slice(0, 200) }, 500);
      }
    }

    if (route === '/content/draft' && method === 'DELETE') {
      try {
        const loc = localeOf(request);
        await env.DB.prepare(DRAFT_SCHEMA).run();
        await env.DB.prepare('DELETE FROM content_drafts WHERE page=? AND locale=?')
          .bind(PAGE, loc).run();
        return json({ ok: true, locale: loc });
      } catch (e) {
        return json({ error: 'draft discard failed', detail: String(e && e.message || e).slice(0, 200) }, 500);
      }
    }

    if (route === '/content/publish' && method === 'POST') {
      let body = {};
      try { body = await request.json(); } catch { body = {}; }
      try {
        const loc = localeOf(request);
        const draft = await readDraft(env, loc);
        if (!draft) return json({ error: 'no draft' }, 404);
        const clean = cleanContentInput(draft.content);
        if (!clean) return json({ error: 'bad draft content' }, 500);
        const before = await readContentMap(env, loc);
        await writeContentMap(env, clean, loc);
        const after = Object.assign({}, before, clean);
        const changed = !sameContent(before, after);
        const version = changed
          ? await saveVersion(env, after,
              String((body && body.note) || draft.note || '').slice(0, 120) || '发布草稿', loc)
          : null;
        await env.DB.prepare('DELETE FROM content_drafts WHERE page=? AND locale=?')
          .bind(PAGE, loc).run();
        const autoSync = await autoSyncTranslations(env, loc, before, after);
        await bumpVer(env, 'ui');
        return json({ ok: true, locale: loc, published: Object.keys(clean).length,
                      version, unchanged: !changed, autoSync });
      } catch (e) {
        return json({ error: 'publish failed', detail: String(e && e.message || e).slice(0, 200) }, 500);
      }
    }

    if (route === '/content/rollback' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      const v = Number(body && body.version);
      if (!Number.isInteger(v) || v <= 0) return json({ error: 'version required' }, 400);
      try {
        const loc = localeOf(request);
        await env.DB.prepare(VERSIONS_SCHEMA).run();
        const row = await env.DB.prepare(
          'SELECT content_json FROM content_versions WHERE page=? AND locale=? AND version=?'
        ).bind(PAGE, loc, v).first();
        if (!row) return json({ error: 'version not found' }, 404);
        let old = {};
        try { old = JSON.parse(row.content_json) || {}; } catch { return json({ error: 'bad snapshot' }, 500); }
        const keys = Object.keys(old);
        if (!keys.length || keys.length > 160) return json({ error: 'bad snapshot keys' }, 500);
        for (const k of keys) {
          if (!/^[a-z0-9_]{1,40}$/.test(k) || typeof old[k] !== 'string')
            return json({ error: 'bad snapshot value: ' + k }, 500);
        }
        const clean = {};
        for (const k of keys) clean[k] = old[k].slice(0, MAX_CONTENT_VALUE);
        const before = await readContentMap(env, loc);
        await writeContentMap(env, clean, loc);
        const changed = !sameContent(before, clean);
        const newV = changed
          ? await saveVersion(env, clean, '回滚到 v' + v, loc)
          : null;
        await bumpVer(env, 'ui');
        return json({ ok: true, locale: loc, restoredFrom: v, version: newV, unchanged: !changed });
      } catch (e) {
        return json({ error: 'rollback failed', detail: String(e && e.message || e).slice(0, 200) }, 500);
      }
    }

    if (route === '/ai-config' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      const aiKey = String((body && body.aiKey) || '').trim();
      const base = String((body && body.aiBase) || 'https://api.deepseek.com')
        .trim().replace(/\/+$/, '');
      const model = String((body && body.aiModel) || 'deepseek-chat').trim();
      if (!aiKey) return json({ error: 'aiKey required' }, 400);
      if (!/^https:\/\/[^\s]{1,180}$/.test(base)) return json({ error: 'bad aiBase' }, 400);
      if (!/^[\w.\-:]{1,80}$/.test(model)) return json({ error: 'bad aiModel' }, 400);
      try {
        await env.DB.prepare(SETTINGS_SCHEMA).run();
        const sql = `INSERT INTO settings (key, value) VALUES (?, ?), (?, ?), (?, ?)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
        await env.DB.prepare(sql)
          .bind('ai_key', aiKey, 'ai_base', base, 'ai_model', model).run();
        return json({ ok: true, base, model });
      } catch (e) {
        return json({ error: 'config failed', detail: String(e && e.message || e).slice(0, 160) }, 500);
      }
    }

    if (route === '/ai-edit' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      const raw = Array.isArray(body && body.marks) ? body.marks.slice(0, 30) : [];
      const globalHint = String((body && body.hint) || '').slice(0, 500);
      const marks = [];
      for (const m of raw) {
        const key = String((m && m.key) || '');
        if (!/^[a-z0-9_]{1,40}$/.test(key)) continue;
        const text = String((m && m.text) || '').slice(0, 1200);
        marks.push({
          key,
          label: String((m && m.label) || key).slice(0, 60),
          text,
          maxLen: aiLimit(key, text),
          hint: String((m && m.hint) || '').slice(0, 500)
        });
      }
      if (!marks.length) return json({ error: 'no valid marks' }, 400);
      if (!globalHint && marks.every(m => !m.hint))
        return json({ error: 'hint required' }, 400);
      let cfg;
      try { cfg = await readAIConfig(env); } catch (e) { cfg = {}; }
      if (!cfg.ai_key)
        return json({ error: 'AI 未配置，请先运行 tools/_site_ai_setup.py', code: 'AI_NOT_CONFIGURED' }, 503);
      const payload = {
        model: cfg.ai_model || 'deepseek-chat',
        messages: [
          { role: 'system', content: AI_SYS_PROMPT },
          { role: 'user', content: JSON.stringify({ page: PAGE, locale: localeOf(request), globalHint, fields: marks }) }
        ],
        temperature: 0.7,
        max_tokens: 2400
      };
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 45000);
      let resp, rawTxt = '';
      try {
        resp = await fetch((cfg.ai_base || 'https://api.deepseek.com') + '/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.ai_key },
          body: JSON.stringify(payload),
          signal: ctrl.signal
        });
        rawTxt = await resp.text();
      } catch (e) {
        clearTimeout(timer);
        return json({ error: 'AI 请求失败', detail: String(e && e.message || e).slice(0, 160) }, 502);
      }
      clearTimeout(timer);
      if (!resp.ok)
        return json({ error: 'AI 接口 HTTP ' + resp.status, detail: rawTxt.slice(0, 200) }, 502);
      let out;
      try { out = JSON.parse(rawTxt); } catch { return json({ error: 'AI 返回非 JSON' }, 502); }
      const content = out && out.choices && out.choices[0] && out.choices[0].message
        ? out.choices[0].message.content : '';
      const parsed = parseAIJson(content);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        return json({ error: 'AI 结果无法解析', raw: String(content).slice(0, 300) }, 502);
      const rejects = [];
      const candidates = normalizeCandidates(parsed, marks, rejects);
      if (!candidates.length)
        return json({ error: 'AI 结果未通过校验', rejected: rejects.slice(0, 6),
                      raw: String(content).slice(0, 300) }, 502);
      // edits 保留为首候选，兼容旧调用；前端一律用 candidates，点「采用」才进预览
      return json({ ok: true, candidates, edits: candidates[0].edits, rejected: rejects.slice(0, 6) });
    }

    if (route === '/content' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      const c = body && body.content;
      if (!c || typeof c !== 'object' || Array.isArray(c))
        return json({ error: 'content object required' }, 400);
      const keys = Object.keys(c);
      if (!keys.length || keys.length > 160) return json({ error: 'bad key count' }, 400);
      for (const k of keys) {
        if (!/^[a-z0-9_]{1,40}$/.test(k)) return json({ error: 'invalid key: ' + k }, 400);
        if (typeof c[k] !== 'string') return json({ error: 'invalid value: ' + k }, 400);
      }
      try {
        const loc = localeOf(request);
        const clean = {};
        for (const k of keys) clean[k] = c[k].slice(0, MAX_CONTENT_VALUE);
        const before = await readContentMap(env, loc);
        await writeContentMap(env, clean, loc);
        // 保存前是整个 live 快照，保存后是 before 叠加本次字段；内容没变就不涨版本
        const after = Object.assign({}, before, clean);
        const changed = !sameContent(before, after);
        const version = changed
          ? await saveVersion(env, after, String((body && body.note) || '').slice(0, 120) || '保存文案', loc)
          : null;
        const autoSync = await autoSyncTranslations(env, loc, before, after);
        await bumpVer(env, 'ui');
        return json({ ok: true, locale: loc, saved: keys.length, version, unchanged: !changed, autoSync });
      } catch (e) {
        return json({ error: 'save failed', detail: String(e && e.message || e).slice(0, 200) }, 500);
      }
    }

    if (route === '/products' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      const item = cleanProduct(body);
      if (item.error) return json({ error: item.error }, item.status || 400);
      try {
        await ensureProducts(env);
        const r = await upsertProduct(env, item);
        await bumpVer(env, 'products');
        return json({ ok: true, id: r.id, action: r.action, adopted: !!r.adopted, ukey: item.ukey });
      } catch (e) {
        return json({ error: 'save failed', detail: String(e && e.message || e).slice(0, 160) }, 500);
      }
    }

    // 批量发布：一次最多 200 条，整体幂等。重复发布（含改名/换图）只会更新原行，
    // 同一批里出现两次同 ukey 也只留最后一条。返回三态计数便于对账。
    if (route === '/products/batch' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      const items = Array.isArray(body && body.items) ? body.items : null;
      if (!items) return json({ error: 'items array required' }, 400);
      if (!items.length) return json({ error: 'items empty' }, 400);
      if (items.length > 200) return json({ error: 'too many items (max 200)' }, 413);
      const clean = [];
      const errors = [];
      items.forEach((raw, i) => {
        const it = cleanProduct(raw);
        if (it.error) errors.push({ index: i, error: it.error });
        else clean.push(it);
      });
      if (!clean.length) return json({ error: 'no valid items', errors }, 400);
      try {
        await ensureProducts(env);
        // 批内去重：同 ukey 后者覆盖前者，避免同一批里自己撞自己
        const map = new Map();
        for (const it of clean) map.set(it.ukey, it);
        const r = await upsertMany(env, [...map.values()]);
        await bumpVer(env, 'products');
        return json({
          ok: true, total: items.length, valid: map.size,
          created: r.created, updated: r.updated, unchanged: r.unchanged, adopted: r.adopted,
          errors
        });
      } catch (e) {
        return json({ error: 'batch failed', detail: String(e && e.message || e).slice(0, 160) }, 500);
      }
    }

    // 历史重复体检/清理：默认 dryRun 只报告不删；要真删必须显式传 dryRun:false。
    // keep 默认 newest（保留最后一次发布的内容），'oldest' 则保留最早那条。
    if (route === '/products/dedupe' && method === 'POST') {
      let body = {};
      try { body = await request.json(); } catch { /* 允许空 body */ }
      const dryRun = !body || body.dryRun !== false;
      const keepOldest = String((body && body.keep) || 'newest') === 'oldest';
      try {
        await ensureProducts(env);
        const groups = await dupeReport(env);
        const wouldRemove = groups.reduce((s, g) => s + Math.max(0, (Number(g.n) || 0) - 1), 0);
        if (dryRun) {
          return json({ ok: true, dryRun: true, groups: groups.length, wouldRemove,
                        sample: groups.slice(0, 10) });
        }
        if (groups.length) {
          await env.DB.batch(groups.map(g => env.DB.prepare('DELETE FROM products WHERE ukey=? AND id<>?')
            .bind(g.ukey, keepOldest ? g.first_id : g.last_id)));
        }
        let indexed = true;
        try { await env.DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_products_ukey ON products(ukey)').run(); }
        catch (e) { indexed = false; }
        const after = await dupeReport(env);
        await bumpVer(env, 'products');
        return json({ ok: true, dryRun: false, removed: wouldRemove,
                      groupsAfter: after.length, indexed });
      } catch (e) {
        return json({ error: 'dedupe failed', detail: String(e && e.message || e).slice(0, 160) }, 500);
      }
    }

    // 迁移修复口（admin）：逐条执行补列并回报真实错误 + 当前列清单。
    // 为什么单独开一个：迁移里的 try/catch 会把 D1 的具体报错吞掉，只看到「列不存在」
    // 这种二次症状，根本判不出是 ADD COLUMN 不被支持还是默认值非法。
    if (route === '/products/migrate' && method === 'POST') {
      const out = { ddl: [], columns: [], flagCleared: false };
      try {
        await env.DB.prepare(SCHEMA).run();
      } catch (e) { out.schemaError = String(e && e.message || e).slice(0, 160); }
      for (const ddl of PRODUCTS_DDL) {
        try {
          await env.DB.prepare(ddl).run();
          out.ddl.push({ ddl, ok: true });
        } catch (e) {
          out.ddl.push({ ddl, ok: false, error: String(e && e.message || e).slice(0, 160) });
        }
      }
      try {
        const c = await env.DB.prepare('PRAGMA table_info(products)').all();
        out.columns = (c.results || []).map(x => x.name);
      } catch (e) { out.columnsError = String(e && e.message || e).slice(0, 160); }
      try {
        await env.DB.prepare("DELETE FROM settings WHERE key LIKE 'products_v%'").run();
        out.flagCleared = true;
      } catch (e) {}
      productsReady = false;   // 下次请求重新走迁移（补列+回填 ukey）
      // 顺手把回填也跑完，省得还要靠一次真实发布来触发
      try { await ensureProducts(env); out.migrated = true; }
      catch (e) { out.migrateError = String(e && e.message || e).slice(0, 160); }
      try {
        const s = await env.DB.prepare(
          "SELECT COUNT(*) AS rows, COUNT(DISTINCT ukey) AS keys FROM products"
        ).first();
        out.stats = s;
        out.dupes = (await dupeReport(env)).length;
      } catch (e) {}
      return json(out);
    }

    if (route === '/inquiries' && method === 'DELETE') {
      const id = Number(url.searchParams.get('id'));
      if (!Number.isInteger(id) || id <= 0) return json({ error: 'invalid id' }, 400);
      try {
        await ensureInquiries(env);
        await env.DB.prepare('DELETE FROM inquiries WHERE id = ?').bind(id).run();
        return json({ ok: true });
      } catch (e) {
        return json({ error: 'delete failed' }, 500);
      }
    }

    // 2026-12-06 询盘管理增强（P0-2，已过上方 admin 门禁）：
    // 状态流转 new→replied→archived（中文界面标签，值为英文枚举）+ 内部备注。
    // 只许改这两列；备注截 500 字符。列缺失（迁移失败）时如实 500，绝不静默。
    if (route === '/inquiries/update' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      const id = Number(body && body.id);
      if (!Number.isInteger(id) || id <= 0) return json({ error: 'invalid id' }, 400);
      const INQ_STATUSES = ['new', 'replied', 'archived'];
      const sets = [], vals = [];
      if (body.status !== undefined) {
        const st = String(body.status);
        if (INQ_STATUSES.indexOf(st) < 0) return json({ error: 'bad status' }, 400);
        sets.push('status=?'); vals.push(st);
      }
      if (body.admin_note !== undefined) {
        sets.push('admin_note=?'); vals.push(String(body.admin_note).trim().slice(0, 500));
      }
      if (!sets.length) return json({ error: 'nothing to update' }, 400);
      try {
        await ensureInquiries(env);
        await env.DB.prepare('UPDATE inquiries SET ' + sets.join(', ') + ' WHERE id=?')
          .bind(...vals, id).run();
        const row = await env.DB.prepare(
          'SELECT id, name, contact, message, product, status, admin_note, created_at FROM inquiries WHERE id=?'
        ).bind(id).first();
        if (!row) return json({ error: 'not found' }, 404);
        return json({ ok: true, inquiry: row });
      } catch (e) {
        return json({ error: 'update failed', detail: String(e && e.message || e).slice(0, 120) }, 500);
      }
    }

    // —— 产品字段修改：改名称/分类。sku 键的行 ukey 不变；名称键的行重算 ukey，
    // 撞唯一索引时报 duplicate，前端提示改名会并入另一款。
    if (route === '/products/update' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      const id = Number(body && body.id);
      const name = String((body && body.name) || '').trim().slice(0, 200);
      const category = String((body && body.category) || '').trim().slice(0, 60);
      if (!Number.isInteger(id) || id <= 0 || !name) return json({ error: 'invalid fields' }, 400);
      try {
        await ensureProducts(env);
        const cur = await env.DB.prepare('SELECT id, name, sku, ukey FROM products WHERE id=?')
          .bind(id).first();
        if (!cur) return json({ error: 'not found' }, 404);
        const newKey = productKey({ name, category, sku: cur.sku });
        if (cur.ukey && cur.ukey.indexOf('sku:') === 0) {
          await env.DB.prepare("UPDATE products SET name=?, category=?, updated_at=datetime('now') WHERE id=?")
            .bind(name, category, id).run();
        } else {
          await env.DB.prepare("UPDATE products SET name=?, category=?, ukey=?, updated_at=datetime('now') WHERE id=?")
            .bind(name, category, newKey, id).run();
        }
        await bumpVer(env, 'products');
        return json({ ok: true, action: 'updated' });
      } catch (e) {
        const msg = String(e && e.message || e);
        if (msg.indexOf('UNIQUE') >= 0) return json({ error: 'duplicate' }, 409);
        return json({ error: 'update failed', detail: msg.slice(0, 120) }, 500);
      }
    }

    // —— 首图：访客可读（公开），管理模式可换（存 settings，不挤占文案字段长度）
    if (route === '/hero' && method === 'GET') {
      try {
        const r = await env.DB.prepare("SELECT value FROM settings WHERE key='hero_img'").first();
        return putCache(ckey, json({ image: (r && r.value) || '' }, 200, [], age), env, url);
      } catch (e) { return json({ image: '' }); }
    }
    if (route === '/hero' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      const image = String((body && body.image) || '');
      if (!/^data:image\/(jpeg|png|webp);base64,/.test(image) || image.length > MAX_IMAGE)
        return json({ error: 'invalid image' }, 400);
      try {
        await env.DB.prepare(
          "INSERT INTO settings (key, value) VALUES ('hero_img', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
        ).bind(image).run();
        await bumpVer(env, 'ui');
        return json({ ok: true });
      } catch (e) {
        return json({ error: 'save failed', detail: String(e && e.message || e).slice(0, 120) }, 500);
      }
    }

    // —— K5 拍立得：访客可读，管理模式可改（存 settings.snaps，JSON 数组 ≤12 张）
    if (route === '/snaps' && method === 'GET') {
      try {
        const r = await env.DB.prepare("SELECT value FROM settings WHERE key='snaps'").first();
        let snaps = [];
        if (r && r.value) { try { snaps = JSON.parse(r.value); } catch (e) { snaps = []; } }
        return putCache(ckey, json({ snaps: Array.isArray(snaps) ? snaps.slice(0, 12) : [] }, 200, [], age), env, url);
      } catch (e) { return json({ snaps: [] }, 200, [], -1); }
    }
    if (route === '/snaps' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      const list = Array.isArray(body && body.snaps) ? body.snaps.slice(0, 12) : null;
      if (!list) return json({ error: 'invalid snaps' }, 400);
      for (const s of list) {
        const img = String((s && s.img) || '');
        if (!/^data:image\/(jpeg|png|webp);base64,/.test(img) || img.length > MAX_IMAGE)
          return json({ error: 'invalid image' }, 400);
        s.cap = String((s && s.cap) || '').slice(0, 60);
      }
      const snapsJson = JSON.stringify(list);
      if (snapsJson.length > 1024 * 1024) return json({ error: 'snaps total too large (max 1MB)' }, 400);
      try {
        await env.DB.prepare(
          "INSERT INTO settings (key, value) VALUES ('snaps', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
        ).bind(snapsJson).run();
        await bumpVer(env, 'ui');
        return json({ ok: true, count: list.length });
      } catch (e) {
        return json({ error: 'save failed', detail: String(e && e.message || e).slice(0, 120) }, 500);
      }
    }

    // —— 2026-12-24 拍立得坐标布局：GET 公开（访客首页要应用摆法），POST 已过全局 admin 门禁 ——
    // 存 settings.snaps_layout：{ v:1, live_random:bool, cards:[{x,y,w,h,rot,z}...] }（百分比坐标）
    if (route === '/snaps-layout' && method === 'GET') {
      try {
        const r = await env.DB.prepare("SELECT value FROM settings WHERE key='snaps_layout'").first();
        let layout = null;
        if (r && r.value) { try { layout = JSON.parse(r.value); } catch (e) { layout = null; } }
        return putCache(ckey, json({ layout }, 200, [], age), env, url);
      } catch (e) { return json({ layout: null }, 200, [], -1); }
    }
    if (route === '/snaps-layout' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      const cards = Array.isArray(body && body.cards) ? body.cards.slice(0, 12) : null;
      if (!cards) return json({ error: 'cards array required' }, 400);
      const num = (v, lo, hi, dft) => {
        const n = Number(v);
        return (isFinite(n) && n >= lo && n <= hi) ? Math.round(n * 10) / 10 : dft;
      };
      const clean = cards.map(c => ({
        x: num(c && c.x, -5, 105, 0), y: num(c && c.y, -5, 105, 0),
        w: num(c && c.w, 5, 105, 40), h: num(c && c.h, 5, 105, 44),
        rot: num(c && c.rot, -15, 15, 0), z: Math.max(1, Math.min(20, Math.round(Number(c && c.z) || 1))),
      }));
      const payload = { v: 1, live_random: !!(body && body.live_random), cards: clean };
      const sc = Number(body && body.scale);
      if (isFinite(sc) && sc >= 40 && sc <= 200) payload.scale = Math.round(sc);
      try {
        await env.DB.prepare(
          "INSERT INTO settings (key, value) VALUES ('snaps_layout', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
        ).bind(JSON.stringify(payload)).run();
        await bumpVer(env, 'ui');
        return json({ ok: true, count: clean.length });
      } catch (e) {
        return json({ error: 'save failed', detail: String(e && e.message || e).slice(0, 120) }, 500);
      }
    }

    // 按 id 批量改价（零售价 / 批发价）。**只动价格，绝不碰 name/category/image/ukey**：
    // 走 /products/batch 会把 ukey 重算、还可能把整行字段用 0 覆盖掉，改价绝不能借道那条路。
    // items: [{ id, price?, price_wholesale? }]，两个字段至少给一个，缺省=不改。
    if (route === '/products/prices' && method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
      const items = Array.isArray(body && body.items) ? body.items : null;
      if (!items) return json({ error: 'items array required' }, 400);
      if (!items.length) return json({ error: 'items empty' }, 400);
      if (items.length > 500) return json({ error: 'too many items (max 500)' }, 413);
      // 价格归一化口径与 cleanProduct 完全一致：非法/负数=0，两位小数，封顶防手滑
      const norm = (v) => {
        const n = Number(v);
        return (isFinite(n) && n > 0) ? Math.min(Math.round(n * 100) / 100, 1000000) : 0;
      };
      const clean = [];
      const errors = [];
      items.forEach((raw, i) => {
        const id = Number(raw && raw.id);
        if (!Number.isInteger(id) || id <= 0) { errors.push({ index: i, error: 'invalid id' }); return; }
        const hasP = raw.price !== undefined;
        const hasW = raw.price_wholesale !== undefined;
        if (!hasP && !hasW) { errors.push({ index: i, error: 'no price field' }); return; }
        clean.push({ id, hasP, hasW, price: norm(raw.price), whole: norm(raw.price_wholesale) });
      });
      if (!clean.length) return json({ error: 'no valid items', errors }, 400);
      try {
        await ensureProducts(env);
        const ids = clean.map(c => c.id);
        const found = await env.DB.prepare(
          'SELECT id FROM products WHERE id IN (' + ids.map(() => '?').join(',') + ')'
        ).bind(...ids).all();
        const alive = new Set((found.results || []).map(p => p.id));
        const stmts = [];
        for (const c of clean) {
          if (!alive.has(c.id)) { errors.push({ id: c.id, error: 'not found' }); continue; }
          if (c.hasP && c.hasW) {
            stmts.push(env.DB.prepare(
              "UPDATE products SET price=?, price_wholesale=?, updated_at=datetime('now') WHERE id=?"
            ).bind(c.price, c.whole, c.id));
          } else if (c.hasP) {
            stmts.push(env.DB.prepare(
              "UPDATE products SET price=?, updated_at=datetime('now') WHERE id=?"
            ).bind(c.price, c.id));
          } else {
            stmts.push(env.DB.prepare(
              "UPDATE products SET price_wholesale=?, updated_at=datetime('now') WHERE id=?"
            ).bind(c.whole, c.id));
          }
        }
        if (stmts.length) await env.DB.batch(stmts);
        await auditLog(env, 'products/prices', clean.map(c => c.id).slice(0, 20).join(','), stmts.length + ' rows');
        return json({ ok: true, total: items.length, updated: stmts.length, errors });
      } catch (e) {
        return json({ error: 'price update failed', detail: String(e && e.message || e).slice(0, 160) }, 500);
      }
    }

    if (route === '/products' && method === 'DELETE') {
      const id = Number(url.searchParams.get('id'));
      if (!Number.isInteger(id) || id <= 0) return json({ error: 'invalid id' }, 400);
      try {
        await env.DB.prepare('DELETE FROM products WHERE id = ?').bind(id).run();
        await bumpVer(env, 'products');
        return json({ ok: true });
      } catch (e) {
        return json({ error: 'delete failed' }, 500);
      }
    }

    return json({ error: 'not found' }, 404);
  }
};
