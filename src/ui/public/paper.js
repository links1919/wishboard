'use strict';
// 首页缩略图和原理图共用。已知颜色由 app.css 映射，其余按 sRGB 相对亮度处理。
function colorSheet(paper) {
  const ink = new Set(['#999','#e4e4e4','#8b1a1a','#1d4f91','#9a6a6a','#444']);
  const labels = new Set(['#888','#0b3d91','#0f4c5c','#111','#333','#8b1a1a']);
  const marks = new Set(['#16a34a','#ea580c','#dc2626']);
  const rgb = hex => {
    const digits = hex.slice(1);
    return (digits.length <= 4 ? [...digits].map(c => c+c) : digits.match(/../g)).map(c => parseInt(c,16));
  };
  const light = channels => {
    const [r,g,b] = channels.map(n => n/255).map(c => c <= .04045 ? c/12.92 : ((c+.055)/1.055)**2.4);
    return .2126*r + .7152*g + .0722*b;
  };
  const background = rgb(getComputedStyle(document.documentElement).getPropertyValue('--sheet').trim());
  const minimum = (light(background)+.05)*4.5-.05;
  const cache = new Map();
  function adjust(hex, fill) {
    const [r,g,b,a=255] = rgb(hex), base = [r,g,b];
    const visible = base.map((n,i) => (n*a + background[i]*(255-a))/255);
    if (fill) return light(visible) > .18 ? 'rgb(' + visible.map(n => Math.round(n*.22)).join(' ') + ')' : hex;
    if (light(visible) >= minimum) return hex;
    // 三通道等比例向白色靠近，色相不变。用取整后的实际颜色判断对比度。
    let lo = 0, hi = 1;
    const mix = t => base.map(n => Math.round(n+(255-n)*t));
    for (let i=0; i<10; i++) {
      const mid = (lo+hi)/2;
      if (light(mix(mid)) < minimum) lo = mid; else hi = mid;
    }
    return 'rgb(' + mix(hi).join(' ') + ')';
  }
  for (const node of paper.querySelectorAll('[stroke],[fill]')) {
    for (const attr of ['stroke','fill']) {
      const raw = node.getAttribute(attr);
      if (!raw?.startsWith('#')) continue;
      const hex = raw.toLowerCase(), fill = attr === 'fill' && node.localName !== 'text';
      const key = (fill ? 'shape' : attr) + hex;
      if (!cache.has(key)) {
        const known = marks.has(hex) || (attr === 'stroke' ? ink.has(hex) : fill
          ? ['#fff','#1d4f91','#8b1a1a'].includes(hex) : labels.has(hex));
        cache.set(key, known ? hex : /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/.test(hex) ? adjust(hex,fill) : 'none');
      }
      if (cache.get(key) !== raw) node.setAttribute(attr,cache.get(key));
    }
  }
}
