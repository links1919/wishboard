export const SUPPLY_NET = /(^|_)(V(CC|DD)\w*|AVDD|DVDD|VIN|VBUS|VBAT|VSYS|VREG|VDDIO|\dV\d?|\dV\dA?)(_|$)/i;

// 电源网络的推断。没有 meta.layout.powerPaths 时，lint（WL-PWR-002）和 trace-width 用同一套规则，
// 保证“按 trace-width 生成的声明”正好覆盖 lint 要求声明的网络。

/** 没有 powerPaths 时电流的来源说明（lint 证据和 trace-width 输出共用同一措辞）。 */
export const WHOLE_BOARD_SHORT = 'meta.current_mA，按整板电流推断';
export const WHOLE_BOARD_NOTE = '按整板电流推断：没有声明 meta.layout.powerPaths，把 meta.current_mA 当作所有电源网络和地网络的持续电流。'
  + '这是保守算法，小电流支路也会按干线要求；在 meta.layout.powerPaths 中写明每条主干的起止焊盘和电流后，结论才区分主干和支路';

/** 锂电保护 IC 与双 MOSFET 的型号特征（只用于识别，不保证覆盖所有型号）。 */
export const PROT_IC = /DW01|DW06|FS312|FS326|XB\d{4}|HY21\d\d|S-82\d\d|BQ29\d|CW1\d{3}|R5421|AP91\d\d|ML52\d\d/i;
export const DUAL_FET = /8205|8814|8810|9926|DMN3404|DMN2041/i;

/** 找出锂电保护回路：保护 IC、双 MOSFET、电池连接器、B− 网络、MOSFET 公共漏极网络。 */
export function protectionCircuit(ctx) {
  const ics = ctx.partList.filter((p) => p.kind === 'ic' && PROT_IC.test(p.ic));
  const fets = ctx.partList.filter((p) => (p.kind === 'transistor' || p.kind === 'ic') && DUAL_FET.test(p.ic));
  const out = [];
  for (const ic of ics) {
    for (const fet of fets) {
      const icNets = new Set(ctx.pinNets(ic));
      const common = ctx.pinNets(fet).filter((n) => icNets.has(n) && !ctx.isGround(n));
      const conn = ctx.partList.find((p) => p.kind === 'connector' && ctx.pinNets(p).some((n) => common.includes(n)));
      if (!conn) continue;
      const bNeg = common.find((n) => ctx.pinNets(conn).includes(n));
      const drain = [...new Set(ctx.pinNets(fet))].filter((n) => ctx.partsOnNet(n).every((p) => p === fet));
      out.push({ ic, fet, conn, bNeg, drain });
    }
  }
  return out;
}

/**
 * powers 之外、按网络名或电路推断出的电源网络（承载电池电流的网络）。
 * 返回 Map：网络名 → 推断依据。
 */
export function inferredPowerNets(ctx) {
  const out = new Map();
  const skip = (n) => !n || ctx.isGround(n) || ctx.powerUp.has(n) || out.has(n);
  for (const p of ctx.partList) {
    for (const n of ctx.pinNets(p)) if (/BAT/i.test(n) && !skip(n)) out.set(n, '按网络名推断（电池网络）');
  }
  for (const pc of protectionCircuit(ctx)) {
    if (!skip(pc.bNeg)) out.set(pc.bNeg, '按电路推断（B−）');
    for (const d of pc.drain) if (!skip(d)) out.set(d, `按电路推断（${pc.fet.id} 公共漏极）`);
  }
  return out;
}
