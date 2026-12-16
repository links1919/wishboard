// 一个进程跑完一组候选。父进程可在布线器内部的任意一步硬中止。
import fs from 'node:fs';
import { routeDesign } from '../route/router.js';
import { buildContext } from '../lint/context.js';
import { netGraph,findPad } from '../lint/netgraph.js';

function run({design,geometry,lines}) {
  const nets = [...new Set(lines.map(l => l.net))];
  if (!nets.length) return {vias:0,length:0,lines:[]};
  const result = routeDesign(design,geometry,{nets,stitch:false,fanout:false,optimize:false,diagnose:false,
    params:{maxNegotiate:0,maxRipup:0,maxOptRounds:0,maxViaElimPasses:0,maxExpansions:15000}});
  const ctx = buildContext({design:result.design,geometry});
  const {stats} = result.report;
  for (const l of lines) {
    const status = result.report.nets.find(n => n.net===l.net)?.status;
    l.ok = ['already','routed'].includes(status) || !!netGraph(ctx,l.net).shortest(findPad(ctx,l.pad),[findPad(ctx,l.target)]);
  }
  return {vias:stats.route_vias,length:stats.length_mil,lines};
}
process.stdout.write(JSON.stringify(JSON.parse(fs.readFileSync(0,'utf8')).map(run)));
