#!/usr/bin/env node
'use strict';
/**
 * sim_breathing.js — behavioural transient simulation of the 555 breathing-LED
 * stage, used to choose component values (not a SPICE replacement).
 *
 *   VSYS ─ RA ─ DIS ─ RB ─ TH/TR ─ CT ─ GND          (LMC555 astable)
 *   OUT ─ RI ─ X ─ CI ─ GND                          (RC integrator)
 *   X ─ RBASE ─ B(Q1 NPN), E ─ GND, C ─ LED ─ RLED ─ VSYS
 *
 * Models: comparator thresholds VDD/3, 2VDD/3; 555 output = VDD through ROH
 * (high) or 0 through ROL (low); NPN: Ib = Is/beta*(exp(Vbe/Vt)-1),
 * Ic = min(beta*Ib, Ic_sat) where Ic_sat solves VDD - Vled(I) - I*RLED = VCEsat;
 * LED: Shockley fit Vf(I) = n*Vt*ln(I/Is)+I*Rs, red AlGaInP ~2.0 V @ 10 mA.
 *
 * Usage: node sim_breathing.js [--json]
 */
const VT = 0.02585;

function ledVf(i, p) { // forward voltage at current i (A)
  if (i <= 0) return 0;
  return p.n * VT * Math.log(i / p.Is + 1) + i * p.Rs;
}

/** Largest LED current the collector loop can carry with Vce = VCEsat. */
function icSat(vdd, c) {
  let lo = 0, hi = 0.1;
  for (let k = 0; k < 60; k += 1) {
    const m = (lo + hi) / 2;
    if (vdd - ledVf(m, c.led) - m * c.RLED - c.VCEsat > 0) lo = m; else hi = m;
  }
  return lo;
}

/** Solve base current for node voltage vx: (vx - vbe)/RB = Is/beta*(e^(vbe/Vt)-1). */
function baseCurrent(vx, c) {
  if (vx <= 0) return 0;
  let lo = 0, hi = vx;
  for (let k = 0; k < 60; k += 1) {
    const vbe = (lo + hi) / 2;
    const iR = (vx - vbe) / c.RBASE;
    const iD = c.IsQ / c.beta * (Math.exp(vbe / VT) - 1);
    if (iD > iR) hi = vbe; else lo = vbe;
  }
  const vbe = (lo + hi) / 2;
  return Math.max(0, (vx - vbe) / c.RBASE);
}

function simulate(c, vdd, tEnd) {
  const dt = 1e-3;
  let vct = vdd / 3, vx = 0, out = 1; // start of a high phase
  const isat = icSat(vdd, c);
  const samples = [];
  let lastRise = null; const periods = [];
  for (let t = 0; t < tEnd; t += dt) {
    // 555 core
    if (out && vct >= 2 * vdd / 3) out = 0;
    else if (!out && vct <= vdd / 3) { out = 1; if (lastRise !== null) periods.push(t - lastRise); lastRise = t; }
    const ict = out ? (vdd - vct) / (c.RA + c.RB) : -vct / c.RB; // discharge through RB into DIS
    vct += ict / c.CT * dt;
    // output stage driving integrator
    const vout = out ? vdd : 0;
    const rOut = out ? c.ROH : c.ROL;
    const ib = baseCurrent(vx, c);
    const iin = (vout - vx) / (c.RI + rOut);
    vx += (iin - ib) / c.CI * dt;
    const ic = Math.min(c.beta * ib, isat);
    if (t > tEnd - 3 * c.periodGuess) samples.push({ t, vx, ib, ic, out });
  }
  const ics = samples.map((s) => s.ic);
  const imax = Math.max(...ics);
  const dark = samples.filter((s) => s.ic < 0.05e-3).length / samples.length;
  const nearMax = samples.filter((s) => s.ic > 0.9 * imax).length / samples.length;
  const vxs = samples.map((s) => s.vx);
  const T = periods.length ? periods[periods.length - 1] : null;
  // perceived brightness (CIE L* ~ cube root of luminance) as a crude
  // smoothness metric: largest L* step per 10 ms
  let maxStep = 0;
  for (let k = 10; k < samples.length; k += 10) {
    const a = Math.cbrt(samples[k - 10].ic / imax), b = Math.cbrt(samples[k].ic / imax);
    maxStep = Math.max(maxStep, Math.abs(b - a));
  }
  return {
    vdd,
    period_s: T && +T.toFixed(2),
    ledPeak_mA: +(imax * 1e3).toFixed(2),
    ledAvg_mA: +(ics.reduce((a, b) => a + b, 0) / ics.length * 1e3).toFixed(2),
    icSat_mA: +(isat * 1e3).toFixed(2),
    vxMin: +Math.min(...vxs).toFixed(2),
    vxMax: +Math.max(...vxs).toFixed(2),
    darkFrac: +dark.toFixed(2),
    nearPeakFrac: +nearMax.toFixed(2),
    maxLstarStepPer10ms: +maxStep.toFixed(3),
    ibPeak_uA: +(Math.max(...samples.map((s) => s.ib)) * 1e6).toFixed(1)
  };
}

const base = {
  RA: 10e3, RB: 220e3, CT: 10e-6,      // astable: T = 0.693*(RA+2RB)*CT ~ 3.1 s
  ROH: 300, ROL: 100,                    // LMC555 output resistance (approx.)
  IsQ: 2e-14, beta: 200, VCEsat: 0.1,    // S8050-class NPN (J3Y hFE 200-350)
  RLED: 150,
  led: { n: 1.9, Is: 1e-18, Rs: 8 },     // red AlGaInP 0805, ~2.0 V @ 10 mA
  periodGuess: 3.2
};

const sweep1 = [
  { name: 'A  RI=33k CI=22u RB=33k', RI: 33e3, CI: 22e-6, RBASE: 33e3 },
  { name: 'B  RI=47k CI=22u RB=47k', RI: 47e3, CI: 22e-6, RBASE: 47e3 },
  { name: 'C  RI=33k CI=22u RB=100k', RI: 33e3, CI: 22e-6, RBASE: 100e3 },
  { name: 'D  RI=47k CI=22u RB=100k', RI: 47e3, CI: 22e-6, RBASE: 100e3 },
  { name: 'E  RI=22k CI=22u RB=47k', RI: 22e3, CI: 22e-6, RBASE: 47e3 },
  { name: 'F  RI=33k CI=22u RB=47k', RI: 33e3, CI: 22e-6, RBASE: 47e3 },
  { name: 'G  RI=10k CI=47u RB=47k', RI: 10e3, CI: 47e-6, RBASE: 47e3 }
];
// sweep 2: slower rhythm (astable RB raised), integrator scaled with the period
const sweep2 = [
  { name: 'A   RBt=220k RI=33k RB=33k', RB: 220e3, RI: 33e3, CI: 22e-6, RBASE: 33e3, periodGuess: 3.2 },
  { name: 'H   RBt=270k RI=39k RB=39k', RB: 270e3, RI: 39e3, CI: 22e-6, RBASE: 39e3, periodGuess: 3.9 },
  { name: 'H2  RBt=270k RI=33k RB=33k', RB: 270e3, RI: 33e3, CI: 22e-6, RBASE: 33e3, periodGuess: 3.9 },
  { name: 'I   RBt=330k RI=47k RB=47k', RB: 330e3, RI: 47e3, CI: 22e-6, RBASE: 47e3, periodGuess: 4.7 },
  { name: 'I2  RBt=330k RI=33k RB=33k', RB: 330e3, RI: 33e3, CI: 22e-6, RBASE: 33e3, periodGuess: 4.7 },
  // chosen candidate: RA raised to 47k (one fewer BOM value, 79 uA instead of 370 uA DIS current)
  { name: 'I3  RA=47k RBt=330k RI=47k RB=47k', RA: 47e3, RB: 330e3, RI: 47e3, CI: 22e-6, RBASE: 47e3, periodGuess: 5.0 }
];

/** Ramp timing over the last full cycle: 10->90 % rise, 90->10 % fall, dark (<0.05 mA). */
function rampTimes(c, vdd) {
  const dt = 1e-3;
  let vct = vdd / 3, vx = 0, out = 1;
  const isat = icSat(vdd, c);
  const tr = [];
  for (let t = 0; t < 30; t += dt) {
    if (out && vct >= 2 * vdd / 3) out = 0;
    else if (!out && vct <= vdd / 3) out = 1;
    vct += (out ? (vdd - vct) / (c.RA + c.RB) : -vct / c.RB) / c.CT * dt;
    const ib = baseCurrent(vx, c);
    vx += (((out ? vdd : 0) - vx) / (c.RI + (out ? c.ROH : c.ROL)) - ib) / c.CI * dt;
    if (t > 30 - 2 * c.periodGuess) tr.push([t, Math.min(c.beta * ib, isat)]);
  }
  const peak = Math.max(...tr.map((p) => p[1]));
  const cross = (lvl, rising) => {
    const hits = [];
    for (let k = 1; k < tr.length; k += 1) {
      const a = tr[k - 1][1], b = tr[k][1];
      if (rising ? (a < lvl && b >= lvl) : (a > lvl && b <= lvl)) hits.push(tr[k][0]);
    }
    return hits;
  };
  const r10 = cross(0.1 * peak, true), r90 = cross(0.9 * peak, true);
  const f90 = cross(0.9 * peak, false), f10 = cross(0.1 * peak, false);
  const rise = r90.length && r10.length ? r90[r90.length - 1] - r10.filter((x) => x < r90[r90.length - 1]).pop() : null;
  const fall = f10.length && f90.length ? f10[f10.length - 1] - f90.filter((x) => x < f10[f10.length - 1]).pop() : null;
  const darkT = tr.filter((p) => p[1] < 0.05e-3).length * dt / 2;
  return { rise_s: rise && +rise.toFixed(2), fall_s: fall && +fall.toFixed(2), dark_s_per_cycle: +darkT.toFixed(2) };
}

const rows = [];
const which = process.argv.includes('--sweep2') ? sweep2 : sweep1;
for (const v of which) {
  for (const beta of [100, 200, 350]) {
    for (const vdd of [3.3, 3.7, 4.2]) {
      const c = Object.assign({}, base, v, { beta });
      const r = Object.assign({ variant: v.name, beta }, simulate(c, vdd, 30));
      if (which === sweep2) Object.assign(r, rampTimes(c, vdd));
      rows.push(r);
    }
  }
}

if (process.argv.includes('--json')) {
  process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
} else {
  const cols = ['variant', 'beta', 'vdd', 'period_s', 'ledPeak_mA', 'ledAvg_mA', 'icSat_mA', 'vxMin', 'vxMax', 'darkFrac', 'nearPeakFrac', 'maxLstarStepPer10ms']
    .concat(which === sweep2 ? ['rise_s', 'fall_s', 'dark_s_per_cycle'] : []);
  console.log(cols.join('\t'));
  for (const r of rows) console.log(cols.map((k) => r[k]).join('\t'));
}
