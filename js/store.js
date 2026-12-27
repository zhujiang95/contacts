/* ===== 通讯录 contacts · 数据存储层 =====
 * localStorage 即时写兜底；宿主模式（window.XJ 存在，../../js/sync.js 提供 XJSync）
 * 按 seq 分区协议同步：contacts.list 单分区（KEY ct_contacts_v1 / meta ct_meta_v1）；
 * 独立运行（直接打开模块页）为纯 localStorage，无服务器配置。
 * 数据模型：
 *   contact = { id, name(必填≤40), phone(≤32), phone2(≤32),
 *               relation:'家人'|'亲戚'|'朋友'|'同事'|'其他'（默认'其他'）,
 *               org(单位≤40), title(职务≤30),
 *               birthday('YYYY-MM-DD' 或 'MM-DD'，可空), note(≤120),
 *               deviceId, ts, del:0, delTs:0,
 *               importedFrom('' | 'device'：从手机导入标记),
 *               exportedTo(0|1：已导出到手机的本地标记，不参与合并冲突) }
 * 删除：逻辑删除（del/delTs 墓碑），多端合并「删除胜出」防复活（见 mergeRecords）。
 * exportedTo：本机导出状态，合并时取 max（0/1 即「或」），同 id 其余字段仍按上述规则。
 */
window.CT = window.CT || {};
window.CT.version = '1.0.0';

(function () {
  'use strict';

  var SEC = 'contacts.list';
  var KEY = 'ct_contacts_v1';
  var KEY_META = 'ct_meta_v1';
  var KEY_DEV = 'xj_device';

  var RELATIONS = ['家人', '亲戚', '朋友', '同事', '其他'];

  function emptyMeta() { return { ver: '', ts: 0, dirty: false }; }

  function loadJSON(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      if (raw != null) return JSON.parse(raw);
    } catch (e) { /* 忽略损坏数据 */ }
    return fallback;
  }
  function saveJSON(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); }
    catch (e) { if (store.onQuota) store.onQuota(); }
  }

  function genVer() {
    var n = new Date();
    function p(x) { x = String(x); return x.length < 2 ? '0' + x : x; }
    return 'v' + n.getFullYear() + p(n.getMonth() + 1) + p(n.getDate()) +
      p(n.getHours()) + p(n.getMinutes()) + p(n.getSeconds()) +
      Math.random().toString(36).slice(2, 6);
  }
  function newId(p) {
    return (p || 'c') + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
  }
  function deviceId() {
    try {
      var v = localStorage.getItem(KEY_DEV);
      if (!v) { v = 'dev-' + Math.random().toString(36).slice(2, 8); localStorage.setItem(KEY_DEV, v); }
      return v;
    } catch (e) { return 'dev-unknown'; }
  }

  /* ---------- 规范化（防御云端/备份脏数据，缺省字段兼容旧数据） ---------- */
  function isBirthday(s) {
    return /^\d{4}-\d{2}-\d{2}$/.test(s) || /^\d{2}-\d{2}$/.test(s);
  }
  function normContact(c) {
    c = c || {};
    return {
      id: String(c.id || ''),
      name: String(c.name == null ? '' : c.name).trim().slice(0, 40),
      phone: String(c.phone == null ? '' : c.phone).trim().slice(0, 32),
      phone2: String(c.phone2 == null ? '' : c.phone2).trim().slice(0, 32),
      relation: RELATIONS.indexOf(c.relation) >= 0 ? c.relation : '其他',
      org: String(c.org == null ? '' : c.org).trim().slice(0, 40),
      title: String(c.title == null ? '' : c.title).trim().slice(0, 30),
      birthday: isBirthday(c.birthday) ? c.birthday : '',
      note: String(c.note == null ? '' : c.note).trim().slice(0, 120),
      importedFrom: c.importedFrom === 'device' ? 'device' : '',
      exportedTo: c.exportedTo ? 1 : 0,
      deviceId: String(c.deviceId || ''),
      ts: +c.ts || 0,
      del: c.del ? 1 : 0,
      delTs: +c.delTs || 0
    };
  }
  function validContact(r) { return !!(r && r.id && r.name); }

  /* ---------- 主体 ---------- */
  var store = {
    contacts: [],
    meta: emptyMeta(),
    RELATIONS: RELATIONS,
    onChange: null, // 远端数据更新后的回调（app.js 指向重渲染）
    onQuota: null,
    genVer: genVer, newId: newId, deviceId: deviceId,
    normContact: normContact
  };
  window.CT.store = store;

  function persist() {
    saveJSON(KEY, store.contacts);
    saveJSON(KEY_META, store.meta);
  }

  function adopt(arr, ts, ver) {
    store.contacts = (Array.isArray(arr) ? arr : []).map(normContact).filter(validContact);
    store.meta = { ver: ver || genVer(), ts: ts || 0, dirty: false };
    persist();
    if (store.onChange) store.onChange();
  }

  store.load = function () {
    var raw = loadJSON(KEY, []);
    store.contacts = (Array.isArray(raw) ? raw : []).map(normContact).filter(validContact);
    var m = loadJSON(KEY_META, null);
    store.meta = (m && typeof m.ts === 'number') ? m : emptyMeta();
    if (store.meta.dirty === undefined) store.meta.dirty = false;
    // 存量数据补版本号：只生成本地版本号，不标脏（空数据不上传，避免新设备清掉其他端数据）
    if (!store.meta.ver) {
      store.meta = { ver: genVer(), ts: Date.now(), dirty: store.contacts.length > 0 };
      persist();
    }
  };

  // 数据版本刷新 + 标脏；数据与 meta 一并落盘（所有写操作都经此持久化）
  function bump() {
    store.meta = { ver: genVer(), ts: Date.now(), dirty: true };
    persist();
    if (window.XJSync) window.XJSync.markDirty(SEC);
  }

  /* ---------- 联系人 CRUD ---------- */
  store.contact = function (id) {
    for (var i = 0; i < store.contacts.length; i++) {
      if (store.contacts[i].id === id) return store.contacts[i];
    }
    return null;
  };
  store.contactAdd = function (patch) {
    var c = normContact(Object.assign({}, patch || {}, {
      id: newId('c'), deviceId: deviceId(), ts: Date.now()
    }));
    if (!c.name) return null; // 姓名必填
    store.contacts.push(c);
    bump();
    return c.id;
  };
  store.contactUpdate = function (id, patch) {
    var it = store.contact(id);
    if (!it) return;
    var merged = normContact(Object.assign({}, it, patch || {}, { ts: Date.now() }));
    store.contacts[store.contacts.indexOf(it)] = merged;
    bump();
  };
  // 删除 = 墓碑软删：保留记录参与多端「删除胜出」合并，展示层过滤 del=1
  store.contactRemove = function (id) {
    var it = store.contact(id);
    if (!it) return;
    it.del = 1;
    it.delTs = Date.now();
    it.ts = Date.now();
    bump();
  };

  /* ---------- 查询 ---------- */
  function live() { return store.contacts.filter(function (c) { return !c.del; }); }
  store.live = live;
  // 列表：{kw, relation} 过滤；kw 匹配 姓名/电话/电话2/单位/备注（拼音不做）；
  // 按姓名 localeCompare 排序（中文环境按拼音序，回退按 Unicode 序）
  store.list = function (opts) {
    opts = opts || {};
    var kw = String(opts.kw || '').trim().toLowerCase();
    var rel = opts.relation || '';
    var out = live().filter(function (c) {
      if (rel && c.relation !== rel) return false;
      if (kw) {
        var hay = (c.name + ' ' + c.phone + ' ' + c.phone2 + ' ' + c.org + ' ' + c.note).toLowerCase();
        if (hay.indexOf(kw) < 0) return false;
      }
      return true;
    });
    return out.sort(function (a, b) { return a.name.localeCompare(b.name, 'zh-Hans-CN'); });
  };
  store.count = function () { return live().length; };
  // 号码去重判断（从手机导入时用）：去掉空格/横线后相同视为同号（主号与次号都查）
  store.phoneExists = function (phone) {
    var p = String(phone || '').replace(/[\s\-—]/g, '');
    if (!p) return false;
    return live().some(function (c) {
      return c.phone.replace(/[\s\-—]/g, '') === p || c.phone2.replace(/[\s\-—]/g, '') === p;
    });
  };
  // 标记已导出到手机（本地状态；批量标记一次 bump 保持一次脏标记一次推送）
  store.markExported = function (ids) {
    var set = {};
    (Array.isArray(ids) ? ids : []).forEach(function (id) { if (id) set[id] = 1; });
    var hit = false;
    store.contacts.forEach(function (c) {
      if (!c.del && set[c.id] && !c.exportedTo) { c.exportedTo = 1; hit = true; }
    });
    if (hit) bump();
  };
  // 待导出到手机（exportedTo != 1 的活联系人）
  store.pendingExport = function () {
    return live().filter(function (c) { return !c.exportedTo; });
  };

  /* ---------- 合并（删除胜出的 mergeRecords） ----------
   * 同 id：一方已逻辑删除 → 删除侧胜出（防旧端复活）；都删 → delTs 新者胜出；
   * 都活 → 本地优先（unionById 语义）；远端新增追加末尾。
   * exportedTo 为本机导出标记，胜出记录一律与另一侧取 max（0/1 即「或」）。
   */
  function mergeRecords(localArr, remoteArr) {
    var L = (Array.isArray(localArr) ? localArr : []).map(normContact).filter(validContact);
    var R = (Array.isArray(remoteArr) ? remoteArr : []).map(normContact).filter(validContact);
    var map = {}, out = [];
    L.forEach(function (x) { map[x.id] = x; out.push(x); });
    R.forEach(function (r) {
      var cur = map[r.id];
      if (!cur) { map[r.id] = r; out.push(r); return; }
      var l = cur, win;
      if (l.del && r.del) win = (r.delTs > l.delTs) ? r : l;   // 都删 → delTs 新者
      else if (l.del || r.del) win = l.del ? l : r;            // 删除胜出
      else win = l;                                            // 活记录本地优先
      win = Object.assign({}, win);
      win.exportedTo = (l.exportedTo || r.exportedTo) ? 1 : 0; // 导出标记取 max
      out[out.indexOf(cur)] = win;
      map[r.id] = win;
    });
    return out;
  }
  store.mergeRecords = mergeRecords;

  /* ---------- 备份 / 导入 ---------- */
  store.exportJSON = function () {
    return JSON.stringify({
      app: window.XJ ? window.XJ.APP : 'mini-family',
      type: 'contacts',
      version: window.CT.version,
      exportedAt: new Date().toISOString(),
      sections: { contacts: store.contacts }
    }, null, 2);
  };
  store.importJSON = function (text) {
    var obj = JSON.parse(text);
    var sec = obj && obj.sections && typeof obj.sections === 'object' ? obj.sections : obj;
    var arr = sec && Array.isArray(sec.contacts) ? sec.contacts : (Array.isArray(obj) ? obj : null);
    if (!arr || !arr.length) throw new Error('文件中没有通讯录数据');
    store.contacts = mergeRecords(store.contacts, arr);
    bump();
    return true;
  };
  store.clearAll = function () {
    store.contacts = [];
    bump();
  };

  /* ---------- 与小家庭服务器同步（seq 分区协议） ----------
   * 独立运行（无 ../../js/sync.js）时本段不生效，纯 localStorage。
   * 冲突合并用 mergeRecords（见上）；isEmpty 供首次接入判断本地存量。
   */
  if (window.XJSync) {
    window.XJSync.register(SEC, {
      read: function () { return { ver: store.meta.ver, ts: store.meta.ts, data: store.contacts }; },
      write: function (data, ts, ver) { adopt(data, ts, ver); },
      isDirty: function () { return store.meta.dirty === true; },
      setDirty: function (v) { store.meta.dirty = !!v; saveJSON(KEY_META, store.meta); },
      isEmpty: function (d) { return !Array.isArray(d) || d.length === 0; },
      merge: function (remote) { return mergeRecords(store.contacts, remote); }
    });
  }

  store.load();
})();
