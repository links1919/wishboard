'use strict';
let selectedStep, currentStep, stepStamp, fetchingStep = false, onlyPending = false;
let modulePlan, finalReport, circuitKey;
const gateOpen = new Map();
function confirmationPreview(box) {
  const existing = box.querySelector('svg');
  if (comparing || selectedStep < 2 || !sketch) return existing?.remove();
  if (existing) return;
  const preview=sketch.board.cloneNode(true); // 确认卡里总是正式板
  preview.setAttribute('viewBox',[0,0,page.width+2*page.margin,page.height+2*page.margin].join(' '));
  preview.querySelector('#errHatch')?.remove();
  preview.setAttribute('aria-label', box.dataset.name+'整板图');
  box.querySelector('b').after(preview);
}
function foldChecks(gate, passed, advice) {
  for (const [rows, label, type] of [[passed, '项通过', 'met'], [advice, '条建议', 'advice']]) {
    if (!rows.length) continue;
    const details = element('details');
    details.className = type;
    details.append(element('summary', (type === 'met' ? '✓ ' : '') + rows.length + ' ' + label), ...rows);
    gate.append(details);
  }
}
function suggestionClass(rule) {
  return rule==='WL-RTE-001'?'unmet':'advice';
}
function markFinal() {
  if (sketch) return;
  svg.querySelector('.finalMarks')?.remove();
  if (!finalReport || page.place || comparing) return;
  const group = vector('g',{class:'finalMarks','pointer-events':'none'});
  for (const item of [...finalReport.issues,...(finalReport.advice||[])]) {
    if (!item.at) continue;
    const warn = finalReport.advice?.includes(item) && suggestionClass(item.rule)==='advice';
    group.append(badge(item.no,warn?'var(--warn)':'var(--fault)',...xy(...item.at),13/svg.getScreenCTM().a));
  }
  svg.append(group);
}
function suggestion(rule,text,content) {
  const details=element('details');
  const point=text.split(' · ').at(-1).replace(/^(must|should|nice|advisory|建议|必须)[，, ]*/i,'').split(/[。；，：]/)[0];
  const plain={'WL-RTE-001':'请核对供电线宽，避免走线过细','WL-MECH-001':'请检查接口是否方便插拔',
    '模块占地重叠':'两个模块靠得太近，小件可能放不下','模块边界':'模块预留空间可能超出板框'};
  const label=plain[rule] || (point.length>38 ? point.slice(0,37)+'…' : point);
  details.append(element('summary','建议 · '+label),content || element('div',rule+' · '+text));
  details.className=suggestionClass(rule);
  return details;
}
function showFinal(gate,report,hasCard) {
  const heading = element('h3','终审报告 · '+report.version);
  gate.append(heading);
  if (!hasCard) gate.append(element('strong',report.conclusion));
  const passed = [], advice = [];
  for (const s of report.steps) {
    const row = element('div',[s.name,s.status,s.detail].join(' · '));
    if (s.status === '通过') passed.push(row);
    else gate.append(row);
  }
  if (report.out && !downloadButton().length) gate.append(element('p','导出工程：'+report.out.split(/[\\/]/).pop()));
  for (const i of [...report.issues,...(report.advice||[])]) {
    const row = button(i.line,()=>{
      if (!i.at) return fit();
      focusSelection([...i.at,...i.at]);
    });
    row.className = 'finalIssue';
    if (report.advice?.includes(i)) advice.push(suggestion(i.rule,i.line,row));
    else gate.append(row);
  }
  foldChecks(gate, passed, advice);
  if (report.issues.length) heading.append(button('复制给 AI',async ()=>{
    try {
      await navigator.clipboard.writeText([report.conclusion,...report.issues.map(i=>i.line)].join('\n'));
      notice('已复制终审未通过项');
    } catch { notice('复制失败，请允许访问剪贴板'); }
  }));
}
function paintModules(layer) {
  // 小件都摆好后以实际位置为准，不再画预留框。
  if (!modulePlan || !page.missing?.length) return;
  for (const {x1,y1,x2,y2,ref} of [...modulePlan.boxes,...modulePlan.overlaps]) {
    const [x,y] = xy(x1,y2);
    layer.append(vector('rect',{x,y,width:x2-x1,height:y2-y1,stroke:ref?'#086c85':'#db1628',
      'stroke-width':4,'stroke-dasharray':ref?'14 8':'none',fill:ref?'none':'#ed2016','fill-opacity':.45}));
    if (ref) layer.append(vector('text',{x:x+6,y:y+28,fill:'#086c85',stroke:'white',
      'stroke-width':5,'paint-order':'stroke','font-size':26,'font-weight':700},ref));
  }
}
// 原理图改动已带到板子，这个标签页里的摆放和布线都是旧的。
function showStale() {
  if ($('stale')) return new Promise(()=>{});
  const box=element('dialog');
  box.id='stale';
  box.append(element('h2','原理图已改，请重新打开'),element('p','这块板已经换成改过原理图的新内容，这个页面还是旧的，不能再操作。原来的文件都留着。'),
    button('回到我的板子',async()=>{ location.assign((await api('home',{})).url); }));
  box.lastChild.className='primary';
  box.oncancel=e=>e.preventDefault();
  document.body.append(box);
  box.showModal();
  return new Promise(()=>{});
}
// 拿到工程以后要在嘉立创EDA 里做的事。嘉立创检查没做的，要用户自己查。
function afterDelivery(unchecked) {
  const list = element('ol');
  list.className = 'after';
  list.append(...['文件 → 导入 → 嘉立创EDA(专业版)','打开 PCB，按 Shift+B 重建铺铜',
    '设计 → 检查DRC，要 0 错误、没有飞线'+(unchecked ? '（必做）' : ''),'下单 → PCB下单'].map(s => element('li',s)));
  return list;
}
const downloadButton = () => page.status?.exportable && finalReport?.out ? [button('下载 .epro2',e => downloadBoard(e.target))] : [];
function stageAction(data) { return enqueue(() => showStage(data)); }
async function showStage({poll,n,action,changes,open} = {}) {
  if (poll && fetchingStep) return;
  if (poll && selectedStep !== currentStep) n = selectedStep;
  fetchingStep = true;
  let data;
  try { data = await api('stages',{n,stamp:poll ? stepStamp : undefined,action,changes,open}); }
  finally { fetchingStep = false; }
  if (data.stale) return showStale();
  if (data.legacy || data.unchanged) return;
  if (data.check && data.check.n===data.p.当前 && connection?.connected && !comparing && !open &&
      (data.waiting && data.review || !page.place && !data.p.已有PCB && [2,3].includes(data.check.n)))
    return showStage({n:data.check.n,open:true});
  if (data.url) return location.assign(data.url + '#' + n);
  const {p,check,stamp,waiting,review} = data;
  if (poll && $('circuit').contains(document.activeElement) && document.activeElement.matches('input,select,textarea')) return;
  const scroll = $('checksPage').scrollTop;
  for (const detail of $('gate').querySelectorAll('details')) {
    if (detail.open !== (detail.dataset.initial === 'true')) gateOpen.set(detail.dataset.key, detail.open);
  }
  $('decision').replaceChildren();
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
  bar.replaceChildren();
  if (data.schematic) {
    const tab=button('原理图',()=>enqueue(async()=>location.assign((await api('schematic',{})).url)));
    stepLabel(tab,data.schematic);
    tab.className = data.schematic === '已确认' ? 'linked' : 'unlinked';
    bar.append(tab);
  }
  p.步骤.forEach((s,i) => {
    const tab = button(`${i+1}  ${s.名称}`,() => stageAction({n:i+1,open:true}));
    stepLabel(tab,s.状态);
    if (s.状态 === '进行中') tab.setAttribute('aria-current','step');
    tab.setAttribute('aria-pressed',n === i+1);
    tab.disabled = s.状态 === '跳过';
    bar.append(tab);
  });
  const title = element('h2',`过关检查 · ${check.name}`);
  title.append(button('复制给 AI',async()=>{
    try {
      await navigator.clipboard.writeText(check.items.map(i=>[i.label,i.detail,i.command].filter(Boolean).join(' · ')).join('\n'));
      notice('检查和命令已复制');
    } catch { notice('请允许访问剪贴板'); }
  }));
  const retry = button('刷新',() => stageAction({n}));
  title.append(retry);
  gate.replaceChildren(title);
  if (n === 2 && !p.已有PCB) gate.append(element('p','先摆主件和接口，给周围的小件留出位置。'));
  if (waiting) gate.append(review ? button('进入布线视图 →',() => stageAction({n,open:true})) : element('p','等待 AI 生成布线图。'));
  const passed = [];
  const hasCard = p.当前 === n && p.步骤[n-1].状态 === '进行中' && !(waiting && review);
  const failed = finalReport?.issues.length || check.items.filter(i => !i.ok && !i.advice).length;
  gate.dataset.failed = check.ok ? '' : failed || '未通过';
  gate.dataset.empty = String(!!finalReport?.unchecked); // 没查过的不打勾
  if (finalReport) showFinal(gate,finalReport,hasCard);
  else for (const item of check.items.filter(i=>!i.advice)) {
    const line = element('div',(item.ok ? '✓ ' : '○ ') + item.label.replace('drc-lite 错误为 0','间距和连接检查没有错误').replace('已有复查版本','已有布线图'));
    line.className = item.ok ? 'met' : 'unmet';
    if (!item.ok) line.append(element('small',item.detail.replace('请运行 wish nets suggest','请让 AI 分析网络用途').replace('缺少复查版本','还没有布线图')));
    if (item.ok) passed.push(line);
    else gate.append(line);
  }
  if (!finalReport) foldChecks(gate, passed, check.items.filter(i=>i.advice).map(i=>suggestion(i.label,i.detail)));
  if (check.trunks?.length) {
    const list = element('details');
    list.className = 'trunks';
    list.open = check.trunks.some(t => !t.connected);
    list.append(element('summary',`干线 · ${check.trunks.filter(t => t.connected).length}/${check.trunks.length} 已通`));
    for (const {net,connected,locked} of check.trunks) {
      const row = element('div'), name = element('span',net);
      name.title = net;
      row.className = connected?'met':'unmet';
      row.append(name,connected?'已通':'没通');
      row.append(button(locked?'解锁':'锁定',() => stageAction({n,action:locked?'unlock':'lock',changes:net})));
      list.append(row);
    }
    gate.append(list);
  }
  const go = n===5?'确认交付':'确认，继续';
  const next = button(go, async () => {
    next.disabled = true;
    next.dataset.sending = 'true';
    next.textContent = n===5?'正在确认交付…':'正在确认…';
    await stageAction({n,action:'pass'});
    if (!next.isConnected) return;
    delete next.dataset.sending;
    next.textContent = go;
    paintTip();
  });
  next.id='passStep';
  next.disabled=!check.ok || !!connection?.busy;
  next.dataset.blocked=String(!check.ok);
  if (hasCard) {
    const box=element('section');
    box.className='confirmation';
    const summary=['','已梳理器件分组和关键网络','已摆好主件和接口','小件已就位','小件和布线已完成','终审通过，可以交付'];
    const note=['','核对器件归属和供电线宽','看看接口朝向和模块间距','看看小件离主件是否够近','重点看供电走线和小件位置','看看走线和供电，核对终审结果'];
    const pins=check.items.find(i=>i.label==='换过引脚');
    const pending = failed ? '还有 '+failed+' 项没过' : '还有检查项未通过';
    const conclusion = finalReport?.conclusion || (check.ok ? summary[n] : pending);
    box.append(element('b',conclusion.replace(/(\d+) 条建议/g,'$1\u00a0条建议')));
    const tip=element('p');
    tip.id='stepTip';
    tip.dataset.ok=String(check.ok);
    box.append(tip);
    box.dataset.name = check.name;
    const hints=finalReport?.advice?.length ?? check.items.filter(i=>i.advice).length;
    const description = element('p');
    description.id = 'stepNote';
    description.dataset.hints = hints ? ' · '+hints+'\u00a0条建议' : '';
    description.dataset.normal = (check.ok ? note[n] : '未通过的原因见下方检查')+(pins ? ' · 换过 '+parseInt(pins.detail)+' 个引脚，程序要按新的对照表写' : '');
    if (finalReport?.unchecked) {
      description.dataset.normal = '原因见下方。工程可以先拿走，下单前在嘉立创EDA 里自己查一遍';
      box.append(description,afterDelivery(true),...downloadButton());
    } else box.append(description,...(finalReport?.ok ? downloadButton() : []));
    box.append(next,button('我要改',async()=>{
      const changes=await question('这一步要怎么改？',{send:'发给 AI'},true);
      if (changes) { await stageAction({n,action:'revise',changes}); notice('已发送修改要求'); }
    }));
    box.lastChild.id='reviseStep';
    $('decision').append(box);
    proposalNote();
    juryNote();
  }
  if (n===5 && p.步骤[4].状态==='已过关' && finalReport?.ok) {
    const box=element('section');
    box.className='confirmation';
    box.append(element('b',finalReport.unchecked ? '已交付，嘉立创正式检查没做' : '已交付'),...downloadButton(),element('p','接下来在嘉立创EDA 专业版里：'),afterDelivery(finalReport.unchecked));
    $('decision').append(box);
  }
  if (p.步骤[n-1].状态==='已过关') title.after(button('退回这一步',()=>stageAction({n,action:'back'})));
  circuit.hidden = n !== 1;
  document.body.classList.toggle('reading',n === 1);
  for (const detail of gate.querySelectorAll('details')) {
    const key = n + ':' + detail.className + (detail.parentNode === gate ? '' : ':' + detail.firstChild.textContent);
    detail.dataset.key = key;
    if (gateOpen.has(key)) detail.open = gateOpen.get(key);
    detail.dataset.initial = String(detail.open);
  }
  if (n === 1) {
    // 进度或检查变化时沿用原表单，保留尚未保存的尺寸、孔位和线宽。
    const key = JSON.stringify([onlyPending,data.size,data.entries,data.groups,data.stack,data.netOrder]);
    if (key !== circuitKey || action) {
      const top = circuit.scrollTop;
      renderCircuit(data);
      circuit.scrollTop = top;
      circuitKey = key;
    }
  }
  updateTabs();
  if (!$('checksPage').hidden) $('checksPage').scrollTop = scroll;
  paintTip();
}
function optionsFor(items,value) {
  const select = element('select');
  for (const item of items) select.append(new Option(item,item));
  select.value = value;
  return select;
}
const tidy=v=>+Number(v).toFixed(2);
// 层数和两层内层的用途。只交出改过的项；用户保存才生效。
function layerFields(size,entries,netOrder) {
  const box = element('div'), count = optionsFor([2,4],size.layers || 2), rows = element('div');
  const of = role => netOrder.filter(n => entries[n]?.角色 === role);
  const ground = of('地'), power = of('电源');
  const inner = size.inner || {15:{net:ground[0] ?? null,tracks:false},16:{net:power[0] ?? null,tracks:false}};
  const reads = [15,16].map(id => {
    const row = element('div'), {net,tracks} = inner[id], tracksBox = element('input'), label = element('label');
    const select = element('select');
    select.append(new Option('不铺',''));
    for (const [title,nets] of [['地',ground],['电源',power]]) for (const n of nets) select.append(new Option(n+'（'+title+'）',n));
    if (net && ![...ground,...power].includes(net)) select.append(new Option(net,net));
    select.value = net || '';
    tracksBox.type = 'checkbox'; tracksBox.checked = tracks;
    label.append(tracksBox,'允许自动走线');
    row.className = 'innerLayer';
    select.setAttribute('aria-label','内层'+(id-14)+' 整层铺的网络');
    row.append(element('b','内层'+(id-14)),'整层铺',select,label);
    rows.append(row);
    return () => [id,{net:select.value || null,tracks:tracksBox.checked}];
  });
  const value = () => Object.fromEntries(reads.map(r => r()));
  const initial = JSON.stringify(value());
  const line = element('div'), pick = element('label');
  line.className = 'innerLayer';
  pick.append('层数',count);
  line.append(pick,element('small','简单板子用 2 层；4 层更贵，内层默认一层地、一层电源。只用通孔，不算阻抗。'));
  box.append(line,rows);
  count.onchange = () => { rows.hidden = count.value !== '4'; };
  count.onchange();
  box.read = () => {
    const layers = Number(count.value), changed = layers !== (size.layers || 2);
    return { ...(changed && {layers}), ...(layers === 4 && (changed || JSON.stringify(value()) !== initial) && {inner:value()}) };
  };
  return box;
}
const stackText = stack => stack.length+' 层（'+stack.filter(s => s.net !== undefined).map(s => s.name+' '+(s.net ? '铺 '+s.net : '不铺铜')+(s.tracks ? '，可走线' : '')).join('；')+'）';
function renderCircuit({size,entries,groups,roles,defaults,stack,netOrder}) {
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
  choices.className = 'choices';
  choices.open = view.querySelector('.choices')?.open || false;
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
  const manual=element('details');
  manual.className='manual';
  manual.open=view.querySelector('.manual')?.open || false;
  manual.append(element('summary','自己改（一般不用）'),choices,head,table);
  const overview=element('div');
  overview.className='overview';
  function tagRow(label, values) {
    const row = element('div'), tags = element('div');
    tags.append(...values.map(value => element('span',value)));
    row.append(element('b',label),tags);
    overview.append(row);
  }
  const alone=[], grouped=groups.分组.map(g=>({
    main:g.主件, ids:g.小组.flatMap(u=>u.成员.filter(m=>m.状态==='确定').map(m=>m.位号))
  }));
  for (const {main,ids} of grouped.sort((a,b)=>b.ids.length-a.ids.length)) {
    if (!ids.length) { alone.push(main); continue; }
    tagRow(main,ids);
  }
  for (const u of groups.独立小组 || []) alone.push(...u.成员);
  if (alone.length) tagRow('单独摆的',alone);
  const waiting=list.childElementCount, wide=Object.entries(entries).filter(([,e])=>e.状态==='确定' && e.线宽 && /电源|地/.test(e.角色));
  tagRow('供电线宽',wide.length ? wide.map(([name,e])=>name+' '+e.线宽+' mil') : ['还没定']);
  view.replaceChildren(element('h2','AI 整理的结果，你来审批'),
    element('p',waiting ? '还有 '+waiting+' 组器件没定归属，AI 会来定，你不用填。' : '哪个小件跟着哪个主件摆，看看合不合理。'),
    overview,
    ...(size ? [element('p','板子 '+tidy(size.width)+' × '+tidy(size.height)+' mm，'+size.holes.length+' 个安装孔'+(stack ? '，'+stackText(stack) : ''))]
      : stack ? [element('p','导入的 PCB 是 '+stackText(stack)+'。层数在这里只能看，不能改。')] : []),manual);
  if (size) {
    const box = element('fieldset'), fields = {};
    box.append(element('legend','板子尺寸 · mm'));
    for (const [key,label] of Object.entries({width:'宽',height:'高',radius:'圆角'})) {
      const input = fields[key] = element('input');
      input.type='number'; input.step='any'; input.value=input.defaultValue=tidy(size[key]);
      box.append(label,input);
    }
    const holes=element('div'), touched=new Set();
    const hole=h=>{
      const row=element('div'), cells=[h.at[0],h.at[1],h.drill].map(v=>{
        const input=element('input');
        input.type='number'; input.step='any'; input.value=input.defaultValue=tidy(v);
        return input;
      });
      row.className='hole';
      // 没动过的数保留原始精度，动过的才换成新值。
      row.read=()=>{
        const [x,y,drill]=cells.map((c,i)=>c.value===c.defaultValue ? [h.at[0],h.at[1],h.drill][i] : c.valueAsNumber);
        return drill===h.drill ? {...h,at:[x,y]} : {...(h.ref && {ref:h.ref}),at:[x,y],drill,pad:drill+(h.pad-h.drill),r:h.r+(drill-h.drill)/2};
      };
      row.append(element('b',h.ref||'新孔'),'距左',cells[0],'距下',cells[1],'孔径',cells[2],button('删除',()=>{touched.add('holes'); row.remove();}));
      return row;
    };
    holes.append(...size.holes.map(hole));
    const stackFields = layerFields(size,entries,netOrder);
    box.append(stackFields,element('div','安装孔 · mm'),holes,
      button('＋ 加一个孔',()=>{touched.add('holes'); holes.append(hole({at:[5,5],drill:3.2,pad:4,r:4}));}),
      button('保存尺寸和层数',()=>{
        const changes=Object.fromEntries(Object.entries(fields).filter(([,v])=>v.value!==v.defaultValue).map(([k,v])=>[k,v.valueAsNumber]));
        if (touched.size || [...holes.querySelectorAll('input')].some(i=>i.value!==i.defaultValue)) changes.holes=[...holes.children].map(r=>r.read());
        Object.assign(changes,stackFields.read());
        if (!Object.keys(changes).length) return notice('尺寸和层数没有改动');
        stageAction({n:1,action:'size',changes});
      }));
    box.lastElementChild.id = 'saveSize';
    manual.append(box);
  }
  if (!items.length) manual.append(element('p','没有符合条件的网络。'));
}
