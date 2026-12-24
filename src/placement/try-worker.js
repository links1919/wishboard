// 一个进程试布一个候选，结果用 JSON 交回。参数：板目录 候选.json
import { tryOne } from './modules.js';

let result;
try { result = tryOne(...process.argv.slice(2)); } catch (e) { result = {errors:[e.message]}; }
process.stdout.write(JSON.stringify(result));
