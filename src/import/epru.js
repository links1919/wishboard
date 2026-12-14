// 嘉立创EDA专业版 .epru 记录流解析。
//
// 格式（出处：官方 easyeda-eprj3 skill 的 docs/format-reference.md 说明文档，以用户文件的实际内容为准）：
//   - 每行一条记录：`{头}||{内容}|`，头是 JSON（type、ticket、id），内容是 JSON，行尾一个 `|`；
//   - 不能按所有 `||` 切分——字符串里可能出现 `||`。头的 JSON 到第一个顶层 `||` 为止，剩下的去掉行尾 `|` 就是内容；
//   - `DOCHEAD` 开始一个新文档（docType：FOOTPRINT、SYMBOL、DEVICE、SCH、SCH_PAGE、PCB、BOARD、CONFIG、BLOB …）；
//   - 墓碑：内容为空（行尾 `|||`）的记录表示删除。同一文档里同一 (type, id) 出现多次时，以最后一条为准，最后一条是墓碑就视为已删除。
// 不做任何写入，输出确定。

/** 在字符串里找头部 JSON 的结尾（第一个处于 JSON 字符串之外、紧跟在 `}` 之后的 `||`）。 */
export function splitHead(line) {
  let depth = 0;
  let inStr = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (inStr) {
      if (c === '\\') i += 1;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{' || c === '[') depth += 1;
    else if (c === '}' || c === ']') {
      depth -= 1;
      if (depth === 0) {
        if (line.startsWith('||', i + 1)) return [line.slice(0, i + 1), line.slice(i + 3)];
        return null;
      }
    }
  }
  return null;
}

/**
 * 解析整个记录流。
 * @param {string} text
 * @returns {{docs: Array<{lineIndex: number, index: number, docType: string, uuid: string, head: object, records: Map<string, object>, order: string[], stats: object}>, errors: string[]}}
 *   records：key = `${type}\u0001${id}`，值 = { lineIndex, type, id, ticket, body }（body 为 null 表示墓碑）；order 是首次出现的顺序（保证输出确定）。
 *   stats：{ lines, tombstones（最终是墓碑的记录数）, superseded（被同 id 后来者覆盖的次数）, byType（有效记录数）, tombByType }
 */
export function parseEpru(text) {
  const docs = [];
  const errors = [];
  let cur = null;
  const lines = text.split(/\r?\n/);
  let lineNo = 0;
  for (const raw of lines) {
    lineNo += 1;
    if (!raw.trim()) continue;
    const parts = splitHead(raw);
    if (!parts) { errors.push(`第 ${lineNo} 行不是 {头}||{内容}| 格式`); continue; }
    let head;
    try { head = JSON.parse(parts[0]); } catch { errors.push(`第 ${lineNo} 行头部不是合法 JSON`); continue; }
    let bodyText = parts[1];
    if (bodyText.endsWith('|')) bodyText = bodyText.slice(0, -1);
    if (head.type === 'DOCHEAD') {
      let hb = {};
      try { hb = JSON.parse(bodyText); } catch { errors.push(`第 ${lineNo} 行 DOCHEAD 内容不是合法 JSON`); }
      cur = { lineIndex: lineNo - 1, index: docs.length, docType: String(hb.docType || ''), uuid: String(hb.uuid || ''), head: hb, records: new Map(), order: [], stats: { lines: 0, tombstones: 0, superseded: 0, byType: {}, tombByType: {} } };
      docs.push(cur);
      continue;
    }
    if (!cur) { errors.push(`第 ${lineNo} 行出现在第一个 DOCHEAD 之前`); continue; }
    cur.stats.lines += 1;
    const id = head.id === undefined ? '' : String(head.id);
    const key = `${head.type}\u0001${id}`;
    let body = null;
    if (bodyText.trim() !== '') {
      try { body = JSON.parse(bodyText); } catch { errors.push(`第 ${lineNo} 行 ${head.type} 内容不是合法 JSON`); continue; }
    }
    if (cur.records.has(key)) cur.stats.superseded += 1; else cur.order.push(key);
    cur.records.set(key, { lineIndex: lineNo - 1, type: head.type, id, ticket: head.ticket ?? null, body });
  }
  for (const d of docs) {
    for (const key of d.order) {
      const r = d.records.get(key);
      if (r.body === null) { d.stats.tombstones += 1; d.stats.tombByType[r.type] = (d.stats.tombByType[r.type] || 0) + 1; } else d.stats.byType[r.type] = (d.stats.byType[r.type] || 0) + 1;
    }
  }
  return { docs, errors };
}

/** 文档里某类型的有效（非墓碑）记录，按首次出现的顺序。返回 [{id, body, ticket}]。 */
export function liveRecords(doc, type) {
  const out = [];
  for (const key of doc.order) {
    const r = doc.records.get(key);
    if (r.type === type && r.body !== null) out.push(r);
  }
  return out;
}

/** 文档里某个 id 的有效记录；没有或是墓碑返回 null。 */
export function liveRecord(doc, type, id) {
  const r = doc.records.get(`${type}\u0001${id}`);
  return r && r.body !== null ? r : null;
}
