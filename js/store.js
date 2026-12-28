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
 * 角色 = relation（内置固定枚举，与列表「关系筛选」同一套数据源；无独立角色管理页）。
 * 按角色备份（contacts-backup-v1）：
 *   - 备份前必选角色（备份角色圈定 scope.role.id，恢复时严格按角色 id 过滤，不碰其他角色）；
 *   - 备份文件新增可选字段 schemaVer / appVersion / backup{...}（旧版代码只读
 *     sections.contacts，遇到未知字段忽略即可，不会报错）；
 *   - 本机辅助键（不影响既有数据键）：ct_role_backup_v1 上次按角色备份时间，
 *     ct_rollback_v1 恢复前回滚快照（只保留最近一次）。
 */
window.CT = window.CT || {};
window.CT.version = '1.1.0';

(function () {
  'use strict';

  var SEC = 'contacts.list';
  var KEY = 'ct_contacts_v1';
  var KEY_META = 'ct_meta_v1';
  var KEY_DEV = 'xj_device';
  var KEY_RB = 'ct_role_backup_v1';    // 上次按角色备份记录（仅本机 UI 展示用）
  var KEY_ROLLBACK = 'ct_rollback_v1'; // 恢复前回滚快照（仅本机，重复恢复覆盖写，不累积）
  var SCHEMA_VER = 'contacts-backup-v1'; // 备份数据结构版本
  var ALL_ROLE = '__all__';              // 「全部角色」哨兵 id（不与内置角色名冲突）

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
  // 号码归一化（仅用于比较/去重，存储保留用户原始输入）：去空格/横线/括号，去 +86/86 前缀
  function normPhoneKey(s) {
    var p = String(s || '').replace(/[\s\-\u2014\u2013()（）]/g, '');
    if (/^(?:\+?86)1\d{10}$/.test(p)) p = p.replace(/^\+?86/, '');
    return p;
  }
  function tsText(ts) {
    var n = new Date(ts);
    function p(x) { x = String(x); return x.length < 2 ? '0' + x : x; }
    return n.getFullYear() + '-' + p(n.getMonth() + 1) + '-' + p(n.getDate()) + ' ' +
      p(n.getHours()) + ':' + p(n.getMinutes()) + ':' + p(n.getSeconds());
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
    normContact: normContact, normPhoneKey: normPhoneKey,
    ALL_ROLE: ALL_ROLE, SCHEMA_VER: SCHEMA_VER, ROLLBACK_KEY: KEY_ROLLBACK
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

  /* ---------- 备份 / 导入（旧整本接口，保留兼容） ---------- */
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

  /* ---------- 按角色备份（contacts-backup-v1） ----------
   * 角色即 relation 枚举，与列表「关系筛选」同一套数据源；roleId 空或 ALL_ROLE = 全部角色
   * （保持旧整本语义：含删除墓碑）。单角色备份只含该角色的活联系人（严格按角色 id 圈定）。
   * 文件结构（backup/schemaVer/appVersion 为新增可选字段，旧代码忽略未知字段不报错）：
   *   { app, type:'contacts', schemaVer:'contacts-backup-v1',
   *     version:'1.1.0', appVersion:'1.1.0', exportedAt:'ISO',
   *     backup:{ schemaVer, scope:'role'|'all',
   *              role:{id:'家人',name:'家人'},        // 角色id+名称快照；all 时 {id:'__all__',name:'全部角色'}
   *              backupAt:1766.., backupAtText:'2026-12-27 12:00:00',
   *              deviceId:'dev-xx', appVersion:'1.1.0', count:12 },
   *     sections:{ contacts:[...] } }
   */
  function readBackupLog() {
    var m = loadJSON(KEY_RB, null);
    return (m && typeof m === 'object' && !Array.isArray(m)) ? m : {};
  }
  store.backupRole = function (roleId) {
    if (!RELATIONS.length) throw new Error('当前没有任何角色，请先新增角色');
    var isAll = !roleId || roleId === ALL_ROLE;
    if (!isAll && RELATIONS.indexOf(roleId) < 0) throw new Error('角色不存在：' + roleId);
    var list = isAll
      ? store.contacts.slice()
      : live().filter(function (c) { return c.relation === roleId; });
    var now = Date.now();
    var meta = {
      schemaVer: SCHEMA_VER,
      scope: isAll ? 'all' : 'role',
      role: isAll ? { id: ALL_ROLE, name: '全部角色' } : { id: roleId, name: roleId },
      backupAt: now,
      backupAtText: tsText(now),
      deviceId: deviceId(),
      appVersion: window.CT.version,
      count: list.filter(function (c) { return !c.del; }).length
    };
    var json = JSON.stringify({
      app: window.XJ ? window.XJ.APP : 'mini-family',
      type: 'contacts',
      schemaVer: SCHEMA_VER,
      version: window.CT.version,
      appVersion: window.CT.version,
      exportedAt: new Date(now).toISOString(),
      backup: meta,
      sections: { contacts: list }
    }, null, 2);
    // 记录上次按角色备份时间（仅本机展示；重复备份刷新同一键，不产生重复数据）
    var log = readBackupLog();
    log[meta.role.id] = { ts: now, text: meta.backupAtText, roleName: meta.role.name, count: meta.count, deviceId: meta.deviceId };
    saveJSON(KEY_RB, log);
    return { name: meta.role.name, scope: meta.scope, count: meta.count, json: json };
  };
  store.backupLog = readBackupLog;
  store.lastBackupAny = function () {
    var log = readBackupLog(), best = null;
    Object.keys(log).forEach(function (k) { if (!best || log[k].ts > best.ts) best = log[k]; });
    return best;
  };

  /* ---------- 备份解析（兼容旧版无角色整本备份） ---------- */
  store.parseBackup = function (text) {
    var obj = JSON.parse(text);
    var sec = obj && obj.sections && typeof obj.sections === 'object' ? obj.sections : obj;
    var arr = sec && Array.isArray(sec.contacts) ? sec.contacts : (Array.isArray(obj) ? obj : null);
    var b = obj && obj.backup && typeof obj.backup === 'object' ? obj.backup : null;
    // 结构化备份（含 backup 块）允许空列表（如刚清空的角色）；无结构的旧文件才要求非空
    if (!arr || (!arr.length && !b)) throw new Error('文件中没有通讯录数据');
    var at = b ? (+b.backupAt || 0) : (Date.parse(obj && obj.exportedAt) || 0);
    var liveN = arr.filter(function (c) { return c && !c.del; }).length;
    return {
      legacy: !b, // 旧版整本备份（无 backup 块、无角色字段）
      schemaVer: (b && b.schemaVer) || (obj && obj.schemaVer) || '',
      scope: b ? (b.scope === 'role' ? 'role' : 'all') : 'all',
      roleId: b && b.role ? String(b.role.id || '') : '',
      roleName: b && b.role ? String(b.role.name || '') : '',
      backupAt: at,
      backupAtText: b && b.backupAtText ? String(b.backupAtText) : (at ? tsText(at) : ''),
      count: b ? (+b.count || 0) : liveN,
      deviceId: b ? String(b.deviceId || '') : '',
      appVersion: (b && b.appVersion) || (obj && obj.appVersion) || (obj && obj.version) || '',
      raw: arr
    };
  };

  /* ---------- 恢复辅助 ---------- */
  // 联系人的号码集合（原始输入，最多两槽）
  function phonesOf(c) {
    var a = normPhoneKey(c.phone), b = normPhoneKey(c.phone2), out = [];
    if (a) out.push(c.phone);
    if (b && b !== a) out.push(c.phone2);
    return out;
  }
  // 两记录是否有共同归一化号码（无号码时靠 姓名+姓名 恒等，由调用方限定 name 相同）
  function samePhones(a, b) {
    var pa = phonesOf(a).map(normPhoneKey), pb = phonesOf(b).map(normPhoneKey);
    return pa.some(function (x) { return x && pb.indexOf(x) >= 0; });
  }
  // 号码集合按归一化去重合并，保留用户原始输入；存储固定两槽，超出的丢弃
  function unionPhones(a, b) {
    var seen = {}, out = [];
    phonesOf(a).concat(phonesOf(b)).forEach(function (p) {
      var k = normPhoneKey(p);
      if (!k || seen[k]) return;
      seen[k] = 1; out.push(p);
    });
    return { phone: out[0] || '', phone2: out[1] || '' };
  }
  // 较新者胜出；无时间戳（ts=0）视为最旧，双方都无 → 前者（调用方保证前者为本地/先到）
  function pickNewer(a, b) { return (b.ts || 0) > (a.ts || 0) ? b : a; }
  // 融合：字段取胜者，号码并集（归一化去重），exportedTo 取 max
  function fuseRecords(win, lose) {
    var f = Object.assign({}, win);
    var ph = unionPhones(win, lose);
    f.phone = ph.phone; f.phone2 = ph.phone2;
    f.exportedTo = (win.exportedTo || lose.exportedTo) ? 1 : 0;
    return normContact(f);
  }
  // 回滚快照：只保留最近一次（ct_rollback_v1），重复恢复覆盖写入，不累积
  function saveRollback(note) {
    saveJSON(KEY_ROLLBACK, {
      at: Date.now(), atText: tsText(Date.now()), note: note || '',
      ver: store.meta.ver,
      contacts: store.contacts // 全量含墓碑，回滚 = 原样还原
    });
  }
  store.rollbackInfo = function () {
    var r = loadJSON(KEY_ROLLBACK, null);
    return (r && Array.isArray(r.contacts)) ? r : null;
  };
  // 一键回滚到最近一次恢复前的数据
  store.rollbackRestore = function () {
    var r = store.rollbackInfo();
    if (!r) return false;
    store.contacts = r.contacts.map(normContact).filter(validContact);
    store.meta = { ver: r.ver || genVer(), ts: Date.now(), dirty: true };
    try { localStorage.removeItem(KEY_ROLLBACK); } catch (e) { /* 忽略 */ }
    bump();
    return true;
  };

  /* ---------- 恢复执行 ----------
   * parsed = store.parseBackup() 结果；opts = { mode:'merge'|'cover', targetRole }
   * targetRole：'' 或 ALL_ROLE = 全部恢复（按备份原角色）；具体角色名 = 恢复进该角色
   * （备份记录 relation 一律改写为目标角色）。
   * 冲突规则：
   *   重复 = 同 id 或 姓名+归一化号码 相同（仅在目标角色范围内匹配）；
   *   合并模式：较新一方胜（本地无时间戳以本地为准），号码集合归一化去重并集，
   *             本地已删除（墓碑，含同 id 或 姓名+号码 命中）不复活；
   *   覆盖模式：目标角色内以备份重建，范围外活联系人打墓碑移除（其他角色不受影响）；
   *   同 id 但已迁到其他角色的记录：跳过（不跨角色改写、不重复建同 id）。
   * 返回 { mode, target, added, updated, skipped, removed }。
   */
  store.restoreBackup = function (parsed, opts) {
    if (!parsed || !Array.isArray(parsed.raw) || !parsed.raw.length) throw new Error('备份内容为空');
    var mode = opts && opts.mode === 'cover' ? 'cover' : 'merge';
    var R = opts ? String(opts.targetRole || '') : '';
    if (R !== '' && R !== ALL_ROLE && RELATIONS.indexOf(R) < 0) throw new Error('目标角色无效：' + R);
    var isAll = R === '' || R === ALL_ROLE;
    var res = { mode: mode, target: isAll ? '' : R, added: 0, updated: 0, skipped: 0, removed: 0 };

    // 备份记录：规范化 → 严格按备份角色圈定（防文件被改）→ 目标角色改写 → 集内去重（幂等）
    var raw = parsed.raw.map(normContact).filter(validContact);
    if (parsed.scope === 'role' && parsed.roleId) {
      raw = raw.filter(function (c) { return c.relation === parsed.roleId; });
    }
    if (!isAll) raw.forEach(function (c) { c.relation = R; });

    var set = [], seenId = {}, seenPair = [];
    raw.forEach(function (c) {
      if (c.del) return; // 恢复不引入墓碑；本地已删由下方命中墓碑判定
      var ex = seenId[c.id] || null;
      if (!ex) {
        for (var i = 0; i < seenPair.length; i++) {
          if (seenPair[i].name === c.name && samePhones(seenPair[i], c)) { ex = seenPair[i]; break; }
        }
      }
      if (ex) {
        var w = pickNewer(ex, c);
        var f = fuseRecords(w, c === w ? ex : c);
        set[set.indexOf(ex)] = f;
        seenPair[seenPair.indexOf(ex)] = f;
        delete seenId[ex.id];
        seenId[f.id] = f;
      } else {
        set.push(c); seenId[c.id] = c; seenPair.push(c);
      }
    });
    if (!set.length) throw new Error('备份中没有可恢复的活联系人');

    // 执行前自动留回滚数据（localStorage 键 ct_rollback_v1，可一键撤销）
    saveRollback((mode === 'cover' ? '覆盖' : '合并') + '恢复前快照 · 目标「' + (isAll ? '全部角色' : R) + '」');

    // 本地索引：目标范围（含墓碑，用于「不复活」判定）/ 其他角色（同 id 只跳过）
    var liveInT = {}, tombInT = {}, otherById = {}, tArr = [];
    store.contacts.forEach(function (c) {
      if (isAll || c.relation === R) { tArr.push(c); if (c.del) tombInT[c.id] = c; else liveInT[c.id] = c; }
      else otherById[c.id] = c;
    });
    function findLocal(b) {
      if (otherById[b.id]) return { kind: 'other', rec: otherById[b.id] };
      if (liveInT[b.id]) return { kind: 'live', rec: liveInT[b.id] };
      if (tombInT[b.id]) return { kind: 'tomb', rec: tombInT[b.id] };
      for (var i = 0; i < tArr.length; i++) {
        var t = tArr[i];
        if (t.name === b.name && samePhones(t, b)) return { kind: t.del ? 'tomb' : 'live', rec: t };
      }
      return null;
    }

    var backupIds = {};
    set.forEach(function (b) {
      backupIds[b.id] = 1;
      var m = findLocal(b);
      if (!m) { // 新增：保留备份字段与时间戳（无时间戳补当前，便于后续合并判新旧）
        var c = normContact(Object.assign({}, b, { ts: b.ts || Date.now(), del: 0, delTs: 0 }));
        store.contacts.push(c);
        res.added++;
        return;
      }
      if (m.kind === 'other') { res.skipped++; return; } // 同 id 已在其他角色：不动其他角色，也不重复建
      if (m.kind === 'tomb' && mode !== 'cover') { res.skipped++; return; } // 合并不复活；覆盖按备份重建
      var idx = store.contacts.indexOf(m.rec);
      if (mode === 'cover') { // 覆盖：以备份为准重建该记录
        var cc = normContact(Object.assign({}, b, { ts: Date.now(), del: 0, delTs: 0 }));
        store.contacts[idx] = cc;
        res.updated++;
      } else { // 合并：较新方字段胜出 + 号码并集；本地较新时保留本地角色归属
        var win = pickNewer(m.rec, b);
        var f = fuseRecords(win, win === m.rec ? b : m.rec);
        if (win === m.rec) f.relation = m.rec.relation;
        f.del = 0; f.delTs = 0;
        store.contacts[idx] = f;
        res.updated++;
      }
    });

    // 覆盖模式收尾：目标范围内不在备份中的活联系人打墓碑移除（其余角色绝不触碰）
    if (mode === 'cover') {
      var now = Date.now();
      store.contacts.forEach(function (c, i) {
        if (c.del) return;
        if ((isAll || c.relation === R) && !backupIds[c.id]) {
          store.contacts[i] = normContact(Object.assign({}, c, { del: 1, delTs: now, ts: now }));
          res.removed++;
        }
      });
    }
    bump();
    return res;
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
