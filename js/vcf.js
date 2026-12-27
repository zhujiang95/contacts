/* ===== 通讯录 · vCard 3.0 导入/导出（Web/NAS 端兜底，无原生桥时用） =====
 * window.CTV.toVCF(list) → vCard 文本（CRLF 行尾；字段 FN/N/TEL;TYPE=CELL/ORG/TITLE/NOTE/BDAY）
 * window.CTV.parse(text) → [{ name, phone, phone2, org, title, note, birthday }]
 *   - CRLF / LF / CR 行尾都能解析；行首空格/制表符按 vCard 规范折叠行展开
 *   - 一个文件多张卡；缺字段容错（缺姓名回退 N → 首个 TEL → 跳过整卡）
 *   - 文本字段转义（\ ; , 换行），解析端一一还原
 */
window.CTV = window.CTV || {};

(function () {
  'use strict';

  function isBday(s) {
    return /^\d{4}-\d{2}-\d{2}$/.test(s) || /^\d{2}-\d{2}$/.test(s);
  }

  // vCard 文本值转义：反斜杠、分号、逗号、换行
  function escText(s) {
    return String(s == null ? '' : s)
      .replace(/\\/g, '\\\\')
      .replace(/;/g, '\\;')
      .replace(/,/g, '\\,')
      .replace(/\r?\n/g, '\\n');
  }
  // 还原转义（单趟正则，避免二次处理反斜杠）
  function unescText(s) {
    return String(s == null ? '' : s).replace(/\\([nN,;\\])/g, function (m, c) {
      return (c === 'n' || c === 'N') ? '\n' : c;
    });
  }

  /* ---------- 导出 ---------- */
  function toVCF(list) {
    var out = [];
    (Array.isArray(list) ? list : []).forEach(function (c) {
      if (!c || !c.name) return; // 姓名必填，缺姓名不导出
      out.push('BEGIN:VCARD');
      out.push('VERSION:3.0');
      out.push('FN:' + escText(c.name));
      out.push('N:' + escText(c.name) + ';;;;');
      if (c.phone) out.push('TEL;TYPE=CELL:' + String(c.phone).trim());
      if (c.phone2) out.push('TEL;TYPE=CELL:' + String(c.phone2).trim());
      if (c.org) out.push('ORG:' + escText(c.org));
      if (c.title) out.push('TITLE:' + escText(c.title));
      if (c.note) out.push('NOTE:' + escText(c.note));
      if (isBday(c.birthday)) out.push('BDAY:' + c.birthday);
      out.push('END:VCARD');
    });
    return out.length ? out.join('\r\n') + '\r\n' : '';
  }

  /* ---------- 导入 ---------- */
  // ORG 是结构化值（公司;部门）：先在转义层切段再还原，取第一段（公司名）
  function orgFirst(v) {
    var head = String(v == null ? '' : v).replace(/\\;/g, '\u0000').split(';')[0];
    return unescText(head.replace(/\u0000/g, '\\;')).trim();
  }

  // 整卡收尾：缺 FN 回退 N 各段 → 首个 TEL；三者全缺视为空卡跳过
  function finishCard(c) {
    var fn = unescText(c.fn || '').trim();
    var nName = '';
    if (c.n != null) {
      var comps = String(c.n).split(';');
      for (var i = 0; i < comps.length && !nName; i++) nName = unescText(comps[i]).trim();
    }
    var tel0 = (c.tels[0] || '').trim();
    if (!fn && !nName && !tel0 && !(c.org || '').trim() && !(c.note || '').trim()) return null;
    var name = fn || nName || tel0 || '未命名';
    return {
      name: name.slice(0, 40),
      phone: tel0.slice(0, 32),
      phone2: (c.tels[1] || '').trim().slice(0, 32),
      org: orgFirst(c.org).slice(0, 40),
      title: unescText(c.title || '').trim().slice(0, 30),
      note: unescText(c.note || '').trim().slice(0, 120),
      birthday: isBday((c.bday || '').trim()) ? c.bday.trim() : ''
    };
  }

  function parse(text) {
    var out = [];
    if (!text) return out;
    // 统一行尾（CRLF/LF/CR）→ 按行展开折叠行（行首 SP/TAB 续上一行）
    var lines = String(text).replace(/\r\n?/g, '\n').split('\n');
    var rows = [];
    lines.forEach(function (ln) {
      var ch = ln.charAt(0);
      if ((ch === ' ' || ch === '\t') && rows.length) rows[rows.length - 1] += ln.slice(1);
      else rows.push(ln);
    });
    var cur = null;
    rows.forEach(function (raw) {
      var line = raw.replace(/\s+$/, ''); // 容错行尾多余空白
      if (!line) return;
      var up = line.toUpperCase();
      if (up === 'BEGIN:VCARD') { cur = { tels: [] }; return; }
      if (up === 'END:VCARD') {
        if (cur) {
          var card = finishCard(cur);
          if (card) out.push(card);
        }
        cur = null;
        return;
      }
      if (!cur) return;
      var ci = line.indexOf(':');
      if (ci < 0) return;
      var prop = line.slice(0, ci).split(';')[0].trim().toUpperCase();
      var val = line.slice(ci + 1);
      if (prop === 'FN') cur.fn = val;
      else if (prop === 'N') cur.n = val;
      else if (prop === 'TEL') cur.tels.push(val.trim());
      else if (prop === 'ORG') cur.org = val;
      else if (prop === 'TITLE') cur.title = val;
      else if (prop === 'NOTE') cur.note = val;
      else if (prop === 'BDAY') cur.bday = val;
    });
    return out;
  }

  window.CTV.toVCF = toVCF;
  window.CTV.parse = parse;
})();
