// 规格测试用的构造器：一份能通过检查的最小规格，测试里按需改动。
// 这个文件也会被 node --test 当作测试文件执行（没有测试用例，执行无副作用）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
export const BLOCKS_FIXTURE = path.join(TEST_DIR, 'fixtures', 'blocks');

export function baseSpec(over = {}) {
  return {
    version: 1,
    wish: '做一块 USB 供电的呼吸灯',
    product: { name: '呼吸灯', summary: 'USB 供电的 LED 呼吸灯' },
    functions: [
      { id: 'osc', kind: 'oscillator', desc: '慢速振荡', metrics: [{ key: 'period', label: '呼吸周期', min: 3, max: 6, unit: 's' }] }
    ],
    power: {
      input: { type: 'usb-c', v_min: 4.75, v_max: 5.25, current_mA: 500 },
      battery: null,
      rails: [{ name: 'VBUS', v_min: 4.75, v_max: 5.25, source: 'input', via: 'direct' }]
    },
    interfaces: [{ id: 'usb', type: 'usb-c', purpose: '供电', user_facing: true }],
    mechanical: { layers: 2, max_width_mm: 40, mounting: { type: 'grounded', screw: 'M2' } },
    cost: { target_cny: 10, quantity: 10 },
    constraints: [],
    assumptions: [],
    questions: [],
    ...over
  };
}

/** 建一个已初始化的工作目录，写入 spec.json（可选）。 */
export async function workWith(spec, { wish } = {}) {
  const { initWork } = await import('../src/pipeline/state.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-spec-'));
  const work = path.join(dir, 'work');
  initWork(work, { wish: wish || (spec && spec.wish) || '做一块 USB 供电的呼吸灯' });
  if (spec) fs.writeFileSync(path.join(work, 'spec.json'), JSON.stringify(spec, null, 2));
  return work;
}

export const readSpecFile = (work) => JSON.parse(fs.readFileSync(path.join(work, 'spec.json'), 'utf8'));
