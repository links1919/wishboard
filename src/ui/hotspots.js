import { parentPort, workerData } from 'node:worker_threads';
import { findHotspots } from '../route/hotspots.js';

// 看板只展示位置和标题，不逐个试改并重测整板。
const { design, geometry } = workerData;
parentPort.postMessage(findHotspots(design, geometry, { verifyBends: false }).all);
