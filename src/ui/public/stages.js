'use strict';
let selectedStep, currentStep, stepStamp, fetchingStep = false, onlyPending = false;
let modulePlan, finalReport;
function markFinal() {
  svg.querySelector('.finalMarks')?.remove();
  if (!finalReport || page.place || comparing) return;
  const group = vector('g',{class:'finalMarks','pointer-events':'none'});
  for (const {no,at} of [...finalReport.issues,...(finalReport.advice||[])]) {
    if (at) group.append(badge(no,'#bb232f',...xy(...at),13/svg.getScreenCTM().a));
  }
  svg.append(group);
}
function showFinal(gate,report) {
  const heading = element('h3','终审报告 · '+report.version);
  gate.append(heading,element('strong',report.conclusion));
  for (const s of report.steps) gate.append(element('div',[s.name,s.status,s.detail].join(' · ')));
  if (report.out) gate.append(element('code',report.out));
  for (const i of [...report.issues,...(report.advice||[])]) {
    const row = button(i.line,()=>{
      if (!i.at) return fit();
      focusSelection([...i.at,...i.at]);
    });
    row.className = 'finalIssue';
    if (i.rule==='WL-RTE-001') row.style.color='#c00';
    gate.append(row);
  }
  if (report.issues.length) heading.append(button('复制给 AI',async ()=>{
    try {
      await navigator.clipboard.writeText([report.conclusion,...report.issues.map(i=>i.line)].join('\n'));
      notice('已复制终审未通过项');
    } catch { notice('复制失败，请允许访问剪贴板'); }
  }));
}
function paintModules(layer) {
  if (!modulePlan) return;
  for (const {x1,y1,x2,y2,ref} of [...modulePlan.boxes,...modulePlan.overlaps]) {
    const [x,y] = xy(x1,y2);
    layer.append(vector('rect',{x,y,width:x2-x1,height:y2-y1,stroke:ref?'#086c85':'#db1628',
      'stroke-width':4,'stroke-dasharray':ref?'14 8':'none',fill:ref?'none':'#ed2016','fill-opacity':.45}));
    if (ref) layer.append(vector('text',{x:x+6,y:y+28,fill:'#086c85',stroke:'white',
      'stroke-width':5,'paint-order':'stroke','font-size':26,'font-weight':700},ref));
  }
}
function stageAction(data) { return enqueue(() => showStage(data)); }
async function showStage({poll,n,action,changes,open} = {}) {
  if (poll && fetchingStep) return;
  if (poll && selectedStep !== currentStep) n = selectedStep;
  fetchingStep = true;
  let data;
  try { data = await api('stages',{n,stamp:poll ? stepStamp : undefined,action,changes,open}); }
  finally { fetchingStep = false; }
  if (data.legacy || data.unchanged) return;
  if (data.url) return location.assign(data.url + '#' + n);
  const {p,check,stamp,waiting,review} = data;
  n = check.n;
  currentStep = p.当前;
  selectedStep = n;
  modulePlan = check.plan;
  finalReport = check.report;
  markFinal();
  if (page.place) paintRatsnest();
  stepStamp = stamp;
  document.body.classList.add('staged');
  const bar = $('five'), gate = $('gate'), circuit = $('circuit');
  bar.hidden = gate.hidden = false;
  bar.replaceChildren(element('b',`画板五步 ${p.当前}/5`));
  p.步骤.forEach((s,i) => {
    const tab = button(`${i+1}  ${s.名称}`,() => stageAction({n:i+1,open:true}));
    tab.append(element('small',s.状态));
    tab.setAttribute('aria-pressed',n === i+1);
    tab.disabled = s.状态 === '跳过';
    bar.append(tab);
  });
  const title = element('h2',`过关检查 · ${check.name}`);
  const retry = button('刷新',() => stageAction({n}));
  title.append(retry);
  gate.replaceChildren(title);
  if (n === 2 && !p.已有PCB) gate.append(element('p','先摆主件和接口，给周围的小件留出位置。'));
  if (waiting) gate.append(review ? button('进入布线视图 →',() => stageAction({n,open:true})) : element('p','等待 AI 运行 route review start，生成复查版本。'));
  if (finalReport) showFinal(gate,finalReport);
  else for (const item of check.items) {
    if (item.advice) {
      const hint=element('div','建议 · '+item.label+' '+item.detail);
      hint.style.color=item.label==='WL-RTE-001'?'#c00':'#865400';
      gate.append(hint);
      continue;
    }
    const line = element('div',(item.ok ? '✓ ' : '○ ') + item.label);
    line.className = item.ok ? 'met' : 'unmet';
    if (!item.ok) line.append(element('small',item.detail),element('code',item.command));
    gate.append(line);
  }
  if (check.trunks?.length) {
    const list = element('details');
    list.open = true;
    list.append(element('summary',`干线 · ${check.trunks.filter(t => t.connected).length}/${check.trunks.length} 已通`));
    for (const {net,connected,locked} of check.trunks) {
      const row = element('div',net+' · '+(connected?'已通':'未通')+(locked?' · 已锁 ':' '));
      row.className = connected?'met':'unmet';
      row.append(button(locked?'解锁':'锁定',() => stageAction({n,action:locked?'unlock':'lock',changes:net})));
      list.append(row);
    }
    gate.append(list);
  }
  const active = p.当前 === n && p.步骤[n-1].状态 === '进行中';
  const next = button(!active ? p.步骤[n-1].状态 : n === 3 ? '摆放确认，开始布线' : n === 5 ? '这一步过关，完成检查' : '这一步过关，进入下一步', async () => {
    next.disabled = true;
    await stageAction({n,action:'pass'});
    if (next.isConnected) next.disabled = false;
  });
  next.id = 'passStep'; next.disabled = !check.ok || !active;
  gate.append(next);
  circuit.hidden = n !== 1;
  document.body.classList.toggle('reading',n === 1);
  if (n === 1) renderCircuit(data);
}
function optionsFor(items,value) {
  const select = element('select');
  for (const item of items) select.append(new Option(item,item));
  select.value = value;
  return select;
}
function renderCircuit({size,entries,groups,roles,defaults}) {
  const view = $('circuit'), pending = Object.entries(entries).filter(([,e]) => e.状态 === '待确认');
  const choices = element('details'), list = element('div');
  function unit(ids,items,why) {
    const row = element('div'), select = optionsFor(items,items[0]);
    row.title = why;
    row.append(element('b',ids.join('、')),select,button('确定归属',() => stageAction({n:1,action:'group',changes:{[ids[0]]:select.value}})));
    list.append(row);
  }
  for (const g of groups.分组) for (const u of g.小组) {
    const m = u.成员[0];
    if (m.状态 === '待定') unit(u.成员.map(x => x.位号),[...m.候选,'独立'],m.理由);
  }
  for (const m of groups.没分组) unit([m.位号],['独立','不计'],m.理由);
  choices.open = view.querySelector('details')?.open || false;
  choices.append(element('summary',`器件归属 · ${groups.主件.length} 个主件，${list.childElementCount} 组待处理`),list);
  for (const g of groups.分组) {
    const members = g.小组.flatMap(u => u.成员.filter(m => m.状态 === '确定').map(m => m.位号));
    choices.append(element('p',`${g.主件}：${members.join('、') || '无确定成员'}`));
  }
  const filter = button(`仅待确认 (${pending.length})`,() => { onlyPending = !onlyPending; stageAction({n:1}); });
  filter.setAttribute('aria-pressed',onlyPending);
  const head = element('div'); head.className = 'row';
  head.append(element('h2','电路要点'),filter);
  const table = element('table'), labels = table.createTHead().insertRow();
  for (const label of ['网络','角色','线宽 / mil','状态 · 来源','理由','操作']) labels.append(element('th',label));
  const rows = table.createTBody();
  const items = onlyPending ? pending : [...pending,...Object.entries(entries).filter(([,e]) => e.状态 === '确定')];
  for (const [name,e] of items) {
    const row = rows.insertRow(), role = optionsFor(roles,e.角色), width = element('input');
    width.type = 'number'; width.min = '0.001'; width.step = 'any';
    role.onchange = () => {
      width.disabled = !defaults[role.value];
      width.value = role.value === e.角色 ? e.线宽 ?? '' : defaults[role.value] ?? '';
    };
    role.onchange();
    row.insertCell().textContent = name;
    row.insertCell().append(role); row.insertCell().append(width);
    const status = row.insertCell(); status.append(e.状态+' · ',element('b',e.来源));
    if (e.来源 === 'AI') row.className = 'aiRole';
    if (e.状态 === '待确认') status.className = 'unmet';
    row.insertCell().textContent = e.理由;
    const edit = v => stageAction({n:1,action:'net',changes:{[name]:v}});
    row.insertCell().append(button('确认',() => edit({角色:role.value,线宽:width.disabled ? undefined : Number(width.value),
      理由:role.value === e.角色 ? e.理由 : `作者改为${role.value}`})),button('否掉',() => edit('普通')));
  }
  view.replaceChildren(head,choices,table);
  if (size) {
    const box = element('fieldset'), fields = {};
    box.append(element('legend','板子尺寸 · mm'));
    for (const [key,label] of Object.entries({width:'宽',height:'高',radius:'圆角'})) {
      const input = fields[key] = element('input');
      input.type='number'; input.step='any'; input.value=size[key];
      box.append(label,input);
    }
    const holes=element('textarea');
    holes.value=JSON.stringify(size.holes); holes.rows=3; holes.style.width='100%';
    box.append(element('div','安装孔 · 无孔填 []，示例 [{"at":[5,5],"drill":3.2,"pad":4,"r":4}]'),holes,
      button('保存尺寸',()=>{
        const changes=Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,v.valueAsNumber]));
        try { changes.holes=JSON.parse(holes.value); } catch { return notice('安装孔 JSON 格式有误'); }
        stageAction({n:1,action:'size',changes});
      }));
    view.prepend(box);
  }
  if (!items.length) view.append(element('p','没有符合条件的网络。'));
}
