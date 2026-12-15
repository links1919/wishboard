// 紧凑的 JSON 排版：对象逐行缩进，只含数字、字符串、布尔或短数组的数组尽量写在一行里。
// 用在功能块、design.json、floorplan.json 这类人要读、要 diff 的文件上（坐标数组逐行展开会长出几千行）。
// 输出仍是标准 JSON，JSON.parse 结果与 JSON.stringify 完全相同。

const WIDTH = 120;

/** 解析 JSON 文本；Windows PowerShell 5.1 写的 UTF-8 文件带 BOM，开头的 BOM 一律忽略。 */
export const parseJson = (text) => JSON.parse(String(text).replace(/^\uFEFF/, ''));

const isScalar = (v) => v === null || typeof v !== 'object';

function inline(v) {
  if (isScalar(v)) return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(inline).join(', ')}]`;
  const keys = Object.keys(v).filter((k) => v[k] !== undefined);
  if (!keys.length) return '{}';
  return `{ ${keys.map((k) => `${JSON.stringify(k)}: ${inline(v[k])}`).join(', ')} }`;
}

/** 值能否写成一行：标量；元素都是标量或一层标量数组的数组；只含标量和标量数组的小对象。 */
function flat(v, depth = 0) {
  if (isScalar(v)) return true;
  if (depth > 2) return false;
  if (Array.isArray(v)) return v.every((x) => isScalar(x) || (Array.isArray(x) && flat(x, depth + 1)));
  return Object.values(v).every((x) => x === undefined || isScalar(x) || (Array.isArray(x) && x.every(isScalar)));
}

function fmt(v, indent) {
  if (v === undefined) return undefined;
  if (isScalar(v)) return JSON.stringify(v);
  if (typeof v.toJSON === 'function') return fmt(v.toJSON(), indent);
  const pad = '  '.repeat(indent + 1);
  const end = '  '.repeat(indent);
  if (flat(v)) {
    const one = inline(v);
    if (one.length + indent * 2 <= WIDTH) return one;
  }
  if (Array.isArray(v)) {
    if (!v.length) return '[]';
    return `[\n${v.map((x) => pad + (fmt(x, indent + 1) ?? 'null')).join(',\n')}\n${end}]`;
  }
  const keys = Object.keys(v).filter((k) => v[k] !== undefined);
  if (!keys.length) return '{}';
  return `{\n${keys.map((k) => `${pad}${JSON.stringify(k)}: ${fmt(v[k], indent + 1)}`).join(',\n')}\n${end}}`;
}

/** 排版成文本（末尾带换行）。 */
export function formatJson(value) {
  return `${fmt(value, 0)}\n`;
}
