// wish verify 布局关卡：must 级规则“无法判断”时，告诉模型在 design.json 的 meta.layout 里补什么声明能让它变成可判断。
// 只用 lint 已经读取的字段（格式见 skills/wishboard-layout/references/eprj3-mapping.md 第 4 节）。
// 缺的是坐标、焊盘、钻孔或走线这类数据时，如实说明“不能靠 meta.layout 声明解决”，并给出该补的数据。
import { NORMAL_EDGE } from '../geom/index.js';
import { EDGE_CN } from '../lint/common.js';

const EDGE_OF_CN = Object.fromEntries(Object.entries(EDGE_CN).map(([k, v]) => [v, k]));
const FACING_OF_EDGE = Object.fromEntries(Object.entries(NORMAL_EDGE).map(([f, e]) => [e, f]));
const refOf = (line) => (/^([A-Za-z]+[0-9]+[A-Za-z0-9]*)/.exec(line) || [])[1] || null;

/** 每条：匹配“无法判断”证据的正则 → 修改建议。 */
const HINTS = [
  {
    re: /（对外[^）]*）.*插口朝向(?:无法确定|未知)/,
    fix(line) {
      const ref = refOf(line) || 'J1';
      const edgeCn = (/距(上|下|左|右)板边/.exec(line) || [])[1];
      const edge = edgeCn ? EDGE_OF_CN[edgeCn] : null;
      const facing = edge ? FACING_OF_EDGE[edge] : null;
      const decl = edge
        ? `{"ref":"${ref}","role":"user-facing","edge":"${edge}","facing":"${facing}"}`
        : `{"ref":"${ref}","role":"user-facing","edge":"top|bottom|left|right","facing":"+X|-X|+Y|-Y"}`;
      return `在 design.json 的 meta.layout.connectors 里为 ${ref} 加一条声明：${decl}`
        + `（facing 是插口开口方向，取 +X/-X/+Y/-Y，从上面插拔写 +Z${edge ? `；${ref} 贴${edgeCn}板边，开口朝外就是 ${facing}` : ''}，对照规格书确认）；`
        + `如果它是板内连接器，改写 "role":"internal"，并写 facing 和线缆来向 cableFrom`;
    }
  },
  {
    re: /（对内[^）]*）.*(?:插口朝向未知|没有声明线缆来向 cableFrom)/,
    fix(line) {
      const ref = refOf(line) || 'J1';
      return `在 meta.layout.connectors 里补全 ${ref} 的声明：{"ref":"${ref}","role":"internal","facing":"+X|-X|+Y|-Y","cableFrom":"+X|-X|+Y|-Y"}（插口开口方向和线缆从哪边来，对照规格书和装配确认）`;
    }
  },
  {
    re: /没有电流数据/,
    fix: () => '在 meta.layout.powerPaths 里写明每条电源主干和持续电流，例如 {"net":"VBUS","from":"J1.A9","to":"U1.4","current_mA":310}；'
      + '只知道整板电流时可以写 meta.current_mA（全部电源网络按这个电流算）'
  },
  {
    re: /没有声明 meta\.layout\.powerPaths/,
    fix: () => '在 meta.layout.powerPaths 里声明主干：{"net":"VBUS","from":"J1.A9","to":"U1.4","current_mA":310}（from、to 写“位号.焊盘号”）'
  },
  {
    re: /起点或终点焊盘在 geometry 中找不到/,
    fix: () => '检查 meta.layout.powerPaths 里 from、to 的写法：“位号.焊盘号”，焊盘号要与 geometry.json 一致（例如 J1.A9、U1.4）'
  },
  {
    re: /没有连通|没有走线/,
    fix: () => '不能靠 meta.layout 声明解决：pcb.tracks 里这段还没有走线。先完成第 7 步 route，或把客户端布好的走线导出到 design.json'
  },
  {
    re: /没有钻孔信息/,
    fix: () => '不能靠 meta.layout 声明解决：geometry.json 没有钻孔数据（官方 --geometry 对库器件不输出 hole）。'
      + 'meta.layout.throughHole 只能声明“是通孔”，不能补孔径；需要带钻孔信息的 geometry，或改用能导出钻孔的封装'
  },
  {
    re: /没有坐标|缺少焊盘|封装数据|缺少外框/,
    fix: () => '不能靠 meta.layout 声明解决：缺坐标或封装数据。确认 design.json 的 pcb.place 有这个器件，并用 compose 或官方 build.js --geometry 重新导出 geometry.json'
  },
  {
    re: /板子太小/,
    fix: () => '板子放不下四角安装孔的禁布圆：放大板框；或者实际用的螺钉更小时，在 meta.layout.mounting 里声明 {"screw":"M2","washer":false}（孔心到板边至少 3 mm 不变）'
  }
];

/**
 * must 级“无法判断”的修改建议。
 * @param {{id: string, evidence?: string[], fix?: string}} r  lint 的一条结果
 * @returns {{evidence: string[], fix: string}}
 */
export function mustUnknownHint(r) {
  const ev = [];
  const fixes = [];
  for (const line of r.evidence || []) {
    const h = HINTS.find((x) => x.re.test(line));
    if (!h) continue;
    ev.push(line);
    const f = h.fix(line);
    if (!fixes.includes(f)) fixes.push(f);
  }
  return {
    evidence: ev.length ? ev : (r.evidence || []).slice(0, 2),
    fix: fixes.length ? fixes.join('；另外，') : `${r.fix || '按规则说明补全数据'}（这条规则没有能让它变成可判断的 meta.layout 字段，需要补的是 design.json 或 geometry.json 的数据）`
  };
}
