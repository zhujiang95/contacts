/* ===== 通讯录 · 界面与交互 =====
 * 视图：通讯录（分组列表 + 搜索 + 关系筛选）/ 我的（同步状态 · 手机双向同步 · 备份恢复）
 * 手机双向同步（APK 内，原生桥约定）：
 *   AndroidBridge.contactsRead() → JSON 字符串 [{name, phone}]；未授权返回 'need-permission'
 *   AndroidBridge.contactInsert(name, phone) → 'ok' / 'err-empty' / 'err:...' / 'need-permission'
 *   need-permission → toast 提示授权，1.5s 后自动重试一次
 * Web / NAS 端无原生桥 → vCard 3.0 导入导出兜底（js/vcf.js 的 window.CTV）。
 */
(function () {
  'use strict';

  var S = window.CT.store;
  var V = window.CTV || null;
  var VERSION = window.CT.version;
  var hosted = !!window.XJ;
  function hasBridge() { return typeof window.AndroidBridge !== 'undefined' && !!window.AndroidBridge; }

  /* ---------- 小工具 ---------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  var toastTimer = null;
  function toast(msg) {
    var el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 2200);
  }
  var modalCb = null;
  function confirmDo(title, msg, danger, cb) {
    $('modalTitle').textContent = title;
    $('modalMsg').textContent = msg;
    $('modalOk').className = danger ? 'danger' : 'primary';
    modalCb = cb;
    $('modalMask').classList.add('show');
  }
  function closeModal() { $('modalMask').classList.remove('show'); modalCb = null; }
  function openSheet(html) {
    $('sheetBody').innerHTML = html;
    $('sheetMask').classList.add('show');
    $('sheetBody').scrollTop = 0;
  }
  function closeSheet() { $('sheetMask').classList.remove('show'); }
  function pad2(x) { x = String(x); return x.length < 2 ? '0' + x : x; }
  function todayYmd() {
    var n = new Date();
    return n.getFullYear() + pad2(n.getMonth() + 1) + pad2(n.getDate());
  }
  function isBday(s) { return /^\d{4}-\d{2}-\d{2}$/.test(s) || /^\d{2}-\d{2}$/.test(s); }
  function normPhone(s) { return String(s || '').replace(/[\s\-—]/g, ''); }
  function syncText() {
    if (!window.XJSync) return '独立运行（未接入小家庭）';
    return window.XJSync.state.on ? '已连接数据中心' : '本地模式（NAS 不可达时自动降级）';
  }
  function downloadText(text, name, mime) {
    var blob = new Blob([text], { type: mime });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 3000);
  }
  function copyText(txt) {
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = txt;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { /* 忽略 */ }
      document.body.removeChild(ta);
      toast(ok ? '已复制：' + txt : '复制失败，请长按号码手动复制');
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(function () { toast('已复制：' + txt); }, fallback);
    } else fallback();
  }

  /* ---------- 头像取色 / 关系徽标 ---------- */
  var AV_COLORS = ['#C68A3D', '#B65C4E', '#3DAF8B', '#8A6CF0', '#5B8DEF', '#D97BA6', '#5FA0B0', '#C4885B'];
  function hashColor(s) {
    var h = 0;
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return AV_COLORS[h % AV_COLORS.length];
  }
  var REL_CLS = { '家人': 'rb-family', '亲戚': 'rb-rel', '朋友': 'rb-friend', '同事': 'rb-work', '其他': 'rb-other' };

  /* ---------- 全局状态 ---------- */
  var state = {
    tab: 'list',
    search: '', searchOpen: false,
    relation: '',
    editId: null, formRel: '其他',
    devMode: null, // null | 'import' | 'export'（手机联系人选择弹层）
    devList: [],
    devSel: {}
  };

  /* ---------- 顶部栏 ---------- */
  function renderHeader() {
    var n = S.count();
    $('hdrSub').textContent = n ? '共 ' + n + ' 位联系人' : '家人亲友同事号码，一处收藏';
    $('btnHome').style.display = hosted ? '' : 'none';
    $('searchRow').style.display = state.searchOpen ? '' : 'none';
    $('fabCol').style.display = state.tab === 'list' ? '' : 'none';
    $('dataVer').textContent = '通讯录 v' + VERSION + ' · 分区 contacts.list';
  }

  /* ---------- 列表视图 ---------- */
  function relChips() {
    var opts = [['', '全部']].concat(S.RELATIONS.map(function (r) { return [r, r]; }));
    return opts.map(function (p) {
      return '<button data-relchip="' + p[0] + '" class="' + (state.relation === p[0] ? 'on' : '') + '">' + p[1] + '</button>';
    }).join('');
  }
  // 按 name localeCompare 排序后以首字符分组（拉丁字母大写；中文用首字；符号归 #）
  function groupList(list) {
    var sorted = list.slice().sort(function (a, b) {
      return a.name.localeCompare(b.name, 'zh-Hans-CN');
    });
    var groups = [];
    var curKey = null, curItems = null;
    sorted.forEach(function (c) {
      var ch = (c.name.charAt(0) || '#').toUpperCase();
      // 拉丁字母（已大写）与中文首字作组头；数字/符号归 #
      var key = (/[A-Z]/.test(ch) || /[\u4e00-\u9fa5]/.test(ch)) ? ch : '#';
      if (key !== curKey) { groups.push({ key: key, items: [] }); curKey = key; curItems = groups[groups.length - 1].items; }
      curItems.push(c);
    });
    return groups;
  }
  function cardHTML(c) {
    var av = c.name.charAt(c.name.length - 1) || '?';
    return '<div class="item-card" data-id="' + c.id + '">' +
      '<div class="it-top">' +
      '<span class="avatar" style="background:' + hashColor(c.name) + '">' + esc(av) + '</span>' +
      '<div class="it-main"><div class="it-name">' + esc(c.name) + '</div>' +
      '<div class="it-sub">' + esc(c.phone || c.phone2 || '未填号码') + '</div></div>' +
      '<span class="rb ' + (REL_CLS[c.relation] || 'rb-other') + '">' + esc(c.relation) + '</span>' +
      '</div></div>';
  }
  function renderList() {
    var wrap = $('listWrap');
    var list = S.list({ kw: state.search, relation: state.relation });
    var html = '<div class="filter-chips" id="relChipsBar">' + relChips() + '</div>';
    if (!list.length) {
      html += '<div class="empty-tip"><div class="empty-art">📇</div>' +
        (S.count() ? '没有符合条件的联系人' : '还没有联系人<br>点右下角「＋ 联系人」添加，或在「我的」页从手机导入') + '</div>';
    } else {
      groupList(list).forEach(function (g) {
        html += '<div class="grp-h">' + esc(g.key) + '</div>' + g.items.map(cardHTML).join('');
      });
    }
    wrap.innerHTML = html;
  }

  /* ---------- 详情弹层 ---------- */
  function kvRow(k, v, mono) {
    if (!v) return '';
    return '<div class="kv"><span class="k">' + k + '</span><span class="v' + (mono ? ' mono' : '') + '">' + esc(v) + '</span></div>';
  }
  function openDetail(id) {
    var c = S.contact(id);
    if (!c || c.del) return;
    var av = c.name.charAt(c.name.length - 1) || '?';
    var tel = normPhone(c.phone || c.phone2);
    var tags = '';
    if (c.importedFrom === 'device') tags += '<span class="it-tag acc">来自手机导入</span>';
    if (c.exportedTo) tags += '<span class="it-tag mid">已导出到手机</span>';
    var html =
      '<div class="d-head"><span class="avatar" style="background:' + hashColor(c.name) + '">' + esc(av) + '</span>' +
      '<div><div class="d-name">' + esc(c.name) + '</div>' +
      '<div class="d-sub" style="margin-top:4px"><span class="rb ' + (REL_CLS[c.relation] || 'rb-other') + '">' + esc(c.relation) + '</span></div></div></div>' +
      '<div class="d-sec"><div class="d-sec-t">联系方式</div>' +
      kvRow('电话', c.phone, true) + kvRow('备用电话', c.phone2, true) + '</div>' +
      '<div class="d-sec"><div class="d-sec-t">信息</div>' +
      kvRow('单位', c.org) + kvRow('职务', c.title) + kvRow('生日', c.birthday) + kvRow('备注', c.note) +
      (tags ? '<div class="it-extra">' + tags + '</div>' : '') + '</div>' +
      '<div class="d-ops">' +
      (tel
        ? '<a class="btn primary" href="tel:' + esc(tel) + '">📞 拨号</a>' +
          '<button class="btn" data-act="copy" data-num="' + esc(tel) + '">复制号码</button>'
        : '<span class="btn" style="opacity:.5;cursor:default">未填号码</span>') +
      '<button class="btn" data-act="edit" data-id="' + c.id + '">编辑</button>' +
      '<button class="btn danger" data-act="del" data-id="' + c.id + '">删除</button>' +
      '</div>';
    openSheet(html);
  }

  /* ---------- 新增/编辑表单弹层 ---------- */
  function openForm(id) {
    state.editId = id || null;
    var c = id ? S.contact(id) : null;
    state.formRel = c ? c.relation : '其他';
    var relBtns = S.RELATIONS.map(function (r) {
      return '<button data-rel="' + r + '" class="' + (state.formRel === r ? 'on' : '') + '">' + r + '</button>';
    }).join('');
    var html =
      '<div class="f-row"><label class="f-label" for="fName">姓名（必填，40 字内）</label>' +
      '<input id="fName" maxlength="40" value="' + esc(c ? c.name : '') + '" placeholder="联系人姓名"></div>' +
      '<div class="f-grid">' +
      '<div class="f-row"><label class="f-label" for="fPhone">电话（32 字内）</label>' +
      '<input id="fPhone" type="tel" inputmode="tel" maxlength="32" value="' + esc(c ? c.phone : '') + '" placeholder="手机 / 电话"></div>' +
      '<div class="f-row"><label class="f-label" for="fPhone2">备用电话</label>' +
      '<input id="fPhone2" type="tel" inputmode="tel" maxlength="32" value="' + esc(c ? c.phone2 : '') + '" placeholder="选填"></div>' +
      '</div>' +
      '<div class="f-row"><label class="f-label">关系</label><div class="rel-pick" id="relPick">' + relBtns + '</div></div>' +
      '<div class="f-grid">' +
      '<div class="f-row"><label class="f-label" for="fBday">生日</label>' +
      '<input id="fBday" maxlength="10" value="' + esc(c ? c.birthday : '') + '" placeholder="08-21 或 1990-08-21"></div>' +
      '<div class="f-row"><label class="f-label" for="fTitle">职务（30 字内）</label>' +
      '<input id="fTitle" maxlength="30" value="' + esc(c ? c.title : '') + '" placeholder="选填"></div>' +
      '</div>' +
      '<div class="f-row"><label class="f-label" for="fOrg">单位（40 字内）</label>' +
      '<input id="fOrg" maxlength="40" value="' + esc(c ? c.org : '') + '" placeholder="选填"></div>' +
      '<div class="f-row"><label class="f-label" for="fNote">备注（120 字内）</label>' +
      '<textarea id="fNote" maxlength="120" placeholder="选填">' + esc(c ? c.note : '') + '</textarea></div>' +
      '<div class="sheet-actions">' +
      (c
        ? '<button class="btn danger" data-act="del" data-id="' + c.id + '">删除</button>'
        : '<button class="btn" data-act="close">取消</button>') +
      '<button class="btn primary" data-act="save">保存</button></div>';
    openSheet(html);
  }
  function saveForm() {
    var name = $('fName').value.trim();
    if (!name) { toast('请填写姓名'); return; }
    var bday = $('fBday').value.trim();
    if (bday && !isBday(bday)) { toast('生日格式应为 08-21 或 1990-08-21'); return; }
    var patch = {
      name: name,
      phone: $('fPhone').value.trim(),
      phone2: $('fPhone2').value.trim(),
      relation: state.formRel,
      birthday: bday,
      org: $('fOrg').value.trim(),
      title: $('fTitle').value.trim(),
      note: $('fNote').value.trim()
    };
    if (state.editId) {
      S.contactUpdate(state.editId, patch);
      toast('已保存');
    } else {
      if (!S.contactAdd(patch)) { toast('保存失败，请重试'); return; }
      toast('已添加「' + name + '」');
    }
    closeSheet();
    refresh();
  }

  /* ---------- 原生桥（APK 双向同步核心） ----------
   * need-permission：原生层已弹权限申请 → toast 提示，1.5s 后自动重试一次。
   * 返回值统一字符串；调用方按约定分支处理。
   */
  function bridgeCall(method, args) {
    return new Promise(function (resolve, reject) {
      if (!hasBridge()) { reject(new Error('nobridge')); return; }
      var retries = 1;
      function attempt() {
        var res;
        try { res = window.AndroidBridge[method].apply(window.AndroidBridge, args || []); }
        catch (e) { reject(e); return; }
        if (res === 'need-permission' && retries > 0) {
          retries--;
          toast('请在弹窗中允许通讯录权限后重试');
          setTimeout(attempt, 1500);
          return;
        }
        resolve(String(res == null ? '' : res));
      }
      attempt();
    });
  }

  /* ---------- 从手机导入 ---------- */
  function startDeviceImport() {
    if (!hasBridge()) { toast('网页环境无手机桥，请用「导入 vCard」'); return; }
    toast('正在读取手机通讯录…');
    bridgeCall('contactsRead', []).then(function (res) {
      if (res === 'need-permission') { toast('未授权通讯录权限，无法读取'); return; }
      if (res.indexOf('err:') === 0) { toast('读取失败：' + res.slice(4)); return; }
      var arr;
      try { arr = JSON.parse(res); } catch (e) { arr = null; }
      if (!Array.isArray(arr)) { toast('读取失败：数据格式不对'); return; }
      state.devMode = 'import';
      state.devSel = {};
      state.devList = arr.filter(function (x) { return x && (x.name || x.phone); }).map(function (x) {
        var phone = String(x.phone == null ? '' : x.phone).trim();
        var name = String(x.name == null ? '' : x.name).trim().slice(0, 40) || phone || '未命名';
        return { name: name, phone: phone, has: !!phone && S.phoneExists(phone) };
      });
      if (!state.devList.length) { toast('手机通讯录为空'); return; }
      openDeviceSheet();
    }).catch(function () { toast('当前环境不支持手机通讯录同步'); });
  }

  /* ---------- 导出到手机 ---------- */
  function startDeviceExport() {
    if (!hasBridge()) { toast('网页环境无手机桥，请用「导出 vCard」'); return; }
    var pend = S.pendingExport().filter(function (c) { return c.phone || c.phone2; });
    if (!pend.length) { toast('没有待导出的联系人（无号码的无法写入手机）'); return; }
    state.devMode = 'export';
    state.devSel = {};
    state.devList = pend.map(function (c) {
      return { id: c.id, name: c.name, phone: c.phone || c.phone2, has: false };
    });
    openDeviceSheet();
  }

  /* ---------- 手机联系人选择弹层（导入/导出共用） ---------- */
  function devRowHTML(x, i) {
    var av = x.name.charAt(x.name.length - 1) || '?';
    var sel = !!state.devSel[i];
    return '<div class="dev-row' + (sel ? ' sel' : '') + (x.has ? ' has' : '') + '" data-devrow="' + i + '">' +
      '<span class="avatar" style="background:' + hashColor(x.name) + '">' + esc(av) + '</span>' +
      '<div class="d-main"><div class="d-name">' + esc(x.name) + '</div>' +
      '<div class="d-sub">' + esc(x.phone || '无号码') + '</div></div>' +
      (x.has ? '<span class="dev-done">已导入</span>' : '') +
      '<span class="dev-check">' + (sel ? '✓' : '') + '</span></div>';
  }
  function openDeviceSheet() {
    var isImp = state.devMode === 'import';
    var html =
      '<div class="dev-tip">' + (isImp
        ? '勾选要导入的联系人（与已有联系人号码相同的标「已导入」，不可重复导入）'
        : '勾选要写入手机系统通讯录的联系人；写入成功后标记「已导出」，不会重复导出') + '</div>' +
      '<div class="dev-bar"><button data-act="devall">全选</button><span class="dev-cnt" id="devCnt"></span></div>' +
      state.devList.map(devRowHTML).join('') +
      '<div class="sheet-actions"><button class="btn" data-act="close">取消</button>' +
      '<button class="btn primary" data-act="devgo" id="devGo">' + (isImp ? '导入所选' : '导出所选') + '</button></div>';
    openSheet(html);
    updateDevCnt();
  }
  function updateDevCnt() {
    var n = 0;
    Object.keys(state.devSel).forEach(function (k) { if (state.devSel[k]) n++; });
    var el = $('devCnt');
    if (el) el.textContent = '已选 ' + n + ' / 共 ' + state.devList.length;
  }
  function devToggleRow(rowEl, idx) {
    var x = state.devList[idx];
    if (!x) return;
    if (state.devMode === 'import' && x.has) { toast('该号码已在通讯录中'); return; }
    if (state.devSel[idx]) delete state.devSel[idx];
    else state.devSel[idx] = 1;
    rowEl.classList.toggle('sel', !!state.devSel[idx]);
    var chk = rowEl.querySelector('.dev-check');
    if (chk) chk.textContent = state.devSel[idx] ? '✓' : '';
    updateDevCnt();
  }
  function devSelectAll() {
    state.devList.forEach(function (x, i) {
      if (state.devMode === 'import' && x.has) return;
      state.devSel[i] = 1;
    });
    openDeviceSheet();
  }

  function runImport() {
    var n = 0;
    state.devList.forEach(function (x, i) {
      if (!state.devSel[i] || x.has) return;
      // 号码本就存在于手机：同时标记 exportedTo=1，避免之后「导出到手机」重复写入
      if (S.contactAdd({ name: x.name, phone: x.phone, relation: '其他', importedFrom: 'device', exportedTo: 1 })) n++;
    });
    if (!n) { toast('请先勾选要导入的联系人'); return; }
    closeSheet();
    toast('已导入 ' + n + ' 位联系人（关系默认「其他」）');
    refresh();
  }

  function runExport() {
    var ids = [];
    state.devList.forEach(function (x, i) { if (state.devSel[i]) ids.push(x.id); });
    if (!ids.length) { toast('请先勾选要导出的联系人'); return; }
    var okN = 0, failN = 0, aborted = false;
    var goBtn = $('devGo');
    if (goBtn) { goBtn.textContent = '导出中…'; goBtn.disabled = true; }
    var chain = Promise.resolve();
    ids.forEach(function (id) {
      chain = chain.then(function () {
        if (aborted) return; // 权限中断：剩余跳过
        var c = S.contact(id);
        if (!c || c.del) { failN++; return; }
        return bridgeCall('contactInsert', [c.name, c.phone || c.phone2 || '']).then(function (res) {
          if (res === 'ok') { okN++; S.markExported([id]); }
          else if (res === 'need-permission') aborted = true;
          else failN++;
        }, function () { failN++; });
      });
    });
    chain.then(function () {
      closeSheet();
      if (aborted && !okN && !failN) toast('未授权通讯录权限，导出中止');
      else if (aborted) toast('权限中断：成功 ' + okN + ' 失败 ' + failN + '，其余已跳过');
      else if (failN) toast('导出到手机：成功 ' + okN + ' 失败 ' + failN);
      else toast('已导出 ' + okN + ' 位联系人到手机');
      refresh();
    });
  }

  /* ---------- vCard / JSON 备份 ---------- */
  function exportVCF() {
    if (!V) { toast('vCard 组件未加载'); return; }
    var list = S.list({});
    if (!list.length) { toast('还没有联系人可导出'); return; }
    downloadText(V.toVCF(list), 'contacts_' + todayYmd() + '.vcf', 'text/vcard;charset=utf-8');
    toast('已导出 ' + list.length + ' 位联系人（.vcf）');
  }
  function exportBackup() {
    var name = 'contacts_' + todayYmd() + '_v' + VERSION + '.json';
    var json = S.exportJSON();
    if (window.AndroidBridge && window.AndroidBridge.saveBackup) {
      try {
        window.AndroidBridge.saveBackup(json, name);
        toast('已保存到 bak 目录：' + name);
        return;
      } catch (e) { /* 回退浏览器下载 */ }
    }
    downloadText(json, name, 'application/json');
    toast('已下载备份文件');
  }

  /* ---------- 我的视图 ---------- */
  function renderMe() {
    var wrap = $('meWrap');
    var total = S.count();
    var pend = S.pendingExport().length;
    var exported = S.live().filter(function (c) { return c.exportedTo; }).length;
    var family = S.list({ relation: '家人' }).length;
    var html =
      '<div class="stat-line">' +
      '<div class="stat-box all"><b>' + total + '</b><span>联系人</span></div>' +
      '<div class="stat-box mid"><b>' + pend + '</b><span>待导出手机</span></div>' +
      '<div class="stat-box ok"><b>' + exported + '</b><span>已导出手机</span></div>' +
      '<div class="stat-box all"><b>' + family + '</b><span>家人</span></div>' +
      '</div>' +
      '<div class="me-card"><div class="me-title">同步状态</div>' +
      '<div class="me-row"><span class="m-ic">☁️</span><span class="m-name">数据中心</span><span class="m-sub">' + esc(syncText()) + '</span></div>' +
      '<div class="me-row"><span class="m-ic">📱</span><span class="m-name">本机设备 ID</span><span class="m-sub">' + esc(S.deviceId()) + '</span></div>' +
      '<div class="me-row"><span class="m-ic">🔢</span><span class="m-name">数据版本</span><span class="m-sub">' + esc(S.meta.ver) + '</span></div>' +
      '</div>' +
      '<div class="me-card"><div class="me-title">手机通讯录（双向同步 · APK 内可用）</div>' +
      '<button class="me-row" data-me="devimport"><span class="m-ic">⬇️</span><span class="m-name">从手机导入</span><span class="m-sub">读取系统通讯录，多选导入</span><span class="m-arrow">›</span></button>' +
      '<button class="me-row" data-me="devexport"><span class="m-ic">⬆️</span><span class="m-name">导出到手机</span><span class="m-sub">待导出 ' + pend + ' 位</span><span class="m-arrow">›</span></button>' +
      '<div class="me-note">需在小家庭 APK 内使用；首次使用会弹出通讯录权限申请，允许后自动重试。网页 / NAS 端请用下方 vCard 导入导出。</div>' +
      '</div>' +
      '<div class="me-card"><div class="me-title">备份与恢复</div>' +
      '<button class="me-row" data-me="vcfexp"><span class="m-ic">📇</span><span class="m-name">导出 vCard</span><span class="m-sub">通用 .vcf，可导入其他手机 / 应用</span><span class="m-arrow">›</span></button>' +
      '<button class="me-row" data-me="vcfimp"><span class="m-ic">📥</span><span class="m-name">导入 vCard</span><span class="m-sub">选择 .vcf 文件解析导入</span><span class="m-arrow">›</span></button>' +
      '<button class="me-row" data-me="jsonexp"><span class="m-ic">💾</span><span class="m-name">导出 JSON 备份</span><span class="m-sub">全量数据含删除墓碑</span><span class="m-arrow">›</span></button>' +
      '<button class="me-row" data-me="jsonimp"><span class="m-ic">📂</span><span class="m-name">导入恢复</span><span class="m-sub">按 ID 合并，删除胜出</span><span class="m-arrow">›</span></button>' +
      '<button class="me-row" data-me="clear"><span class="m-ic">🗑️</span><span class="m-name">清空数据</span><span class="m-sub">不可恢复，建议先备份</span><span class="m-arrow">›</span></button>' +
      '</div>' +
      '<div class="me-card"><div class="me-about">通讯录 v' + VERSION + ' · 与手机系统通讯录双向同步<br>' +
      'APK：一键读写系统通讯录　网页：vCard 导入导出<br>' +
      '删除为逻辑删除，多端合并删除胜出，防误删「复活」</div></div>';
    wrap.innerHTML = html;
  }

  /* ---------- 视图切换 / 总刷新 ---------- */
  function switchTab(tab) {
    state.tab = tab;
    ['list', 'me'].forEach(function (t) {
      $('tab-' + t).classList.toggle('on', t === tab);
      $('view-' + t).classList.toggle('active', t === tab);
    });
    refresh();
  }
  function refresh() {
    renderHeader();
    if (state.tab === 'list') renderList();
    else renderMe();
  }

  /* ---------- 事件绑定 ---------- */
  $('tab-list').addEventListener('click', function () { switchTab('list'); });
  $('tab-me').addEventListener('click', function () { switchTab('me'); });
  $('btnSearch').addEventListener('click', function () {
    state.searchOpen = !state.searchOpen;
    if (!state.searchOpen) { state.search = ''; $('searchInput').value = ''; }
    renderHeader();
    if (state.tab === 'list') renderList();
  });
  $('searchInput').addEventListener('input', function () {
    state.search = this.value.trim();
    if (state.tab === 'list') renderList();
  });
  $('btnTheme').addEventListener('click', function () {
    if (window.XJ) window.XJ.setTheme(window.XJ.getTheme() === 'dark' ? 'light' : 'dark');
  });
  $('btnHome').addEventListener('click', function () { location.href = '../../index.html'; });
  $('fab').addEventListener('click', function () { openForm(null); });

  $('listWrap').addEventListener('click', function (e) {
    var t = e.target;
    var chip = t.closest('[data-relchip]');
    if (chip) { state.relation = chip.getAttribute('data-relchip') || ''; refresh(); return; }
    var card = t.closest('.item-card');
    if (card && card.getAttribute('data-id')) openDetail(card.getAttribute('data-id'));
  });

  $('meWrap').addEventListener('click', function (e) {
    var b = e.target.closest('[data-me]');
    if (!b) return;
    var a = b.getAttribute('data-me');
    if (a === 'devimport') startDeviceImport();
    else if (a === 'devexport') startDeviceExport();
    else if (a === 'vcfexp') exportVCF();
    else if (a === 'vcfimp') $('vcfInput').click();
    else if (a === 'jsonexp') exportBackup();
    else if (a === 'jsonimp') $('importInput').click();
    else if (a === 'clear') {
      confirmDo('清空通讯录', '将清空本机全部联系人并同步删除到其他设备，此操作不可恢复。建议先导出备份。', true, function () {
        S.clearAll();
        toast('已清空');
        refresh();
      });
    }
  });

  // 弹层内统一事件委托：关系 chips / 表单按钮 / 手机联系人多选
  $('sheetBody').addEventListener('click', function (e) {
    var t = e.target;
    var rel = t.closest('[data-rel]');
    if (rel) {
      state.formRel = rel.getAttribute('data-rel') || '其他';
      var chips = rel.parentNode.querySelectorAll('button');
      for (var i = 0; i < chips.length; i++) chips[i].classList.toggle('on', chips[i] === rel);
      return;
    }
    var row = t.closest('[data-devrow]');
    if (row) { devToggleRow(row, parseInt(row.getAttribute('data-devrow'), 10) || 0); return; }
    var act = t.closest('[data-act]');
    if (!act) return;
    var a = act.getAttribute('data-act');
    var id = act.getAttribute('data-id') || '';
    if (a === 'close') closeSheet();
    else if (a === 'save') saveForm();
    else if (a === 'devall') devSelectAll();
    else if (a === 'devgo') { if (state.devMode === 'import') runImport(); else runExport(); }
    else if (a === 'copy') copyText(act.getAttribute('data-num') || '');
    else if (a === 'edit') openForm(id);
    else if (a === 'del') {
      var c = S.contact(id);
      confirmDo('删除联系人', '删除「' + (c ? c.name : '') + '」？多端同步后其他设备也会删除。', true, function () {
        S.contactRemove(id);
        closeSheet();
        toast('已删除');
        refresh();
      });
    }
  });

  $('sheetMask').addEventListener('click', function (e) {
    if (e.target === this) closeSheet();
  });
  $('modalCancel').addEventListener('click', closeModal);
  $('modalOk').addEventListener('click', function () {
    closeModal();
    if (modalCb) modalCb();
  });

  // vCard 导入（Web/NAS 端兜底）
  $('vcfInput').addEventListener('change', function () {
    var file = this.files[0];
    this.value = '';
    if (!file) return;
    if (!V) { toast('vCard 组件未加载'); return; }
    var rd = new FileReader();
    rd.onload = function () {
      var cards;
      try { cards = V.parse(String(rd.result)); }
      catch (e) { toast('解析失败：文件内容不对'); return; }
      if (!cards.length) { toast('未在文件中解析到联系人'); return; }
      var n = 0;
      cards.forEach(function (c) {
        if (S.contactAdd({
          name: c.name, phone: c.phone, phone2: c.phone2, relation: '其他',
          org: c.org, title: c.title, birthday: c.birthday, note: c.note
        })) n++;
      });
      toast('已导入 ' + n + ' 位联系人（关系默认「其他」，可编辑补充）');
      refresh();
    };
    rd.readAsText(file, 'utf-8');
  });

  // JSON 备份恢复
  $('importInput').addEventListener('change', function () {
    var file = this.files[0];
    this.value = '';
    if (!file) return;
    var rd = new FileReader();
    rd.onload = function () {
      try {
        S.importJSON(String(rd.result));
        toast('导入完成（按 ID 合并，删除胜出）');
        refresh();
      } catch (e) {
        toast('导入失败：' + (e && e.message || '文件格式不对'));
      }
    };
    rd.readAsText(file, 'utf-8');
  });

  /* ---------- 启动 ---------- */
  S.onChange = refresh; // 远端数据落地后重渲染
  if (window.XJSync) window.XJSync.onChange = function () { refresh(); };
  $('btnHome').style.display = hosted ? '' : 'none';
  refresh();
})();
