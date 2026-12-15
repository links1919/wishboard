import { listen } from './server.js';

// 只在启动握手时保留 IPC，之后不依赖父进程或终端。
process.once('message', async ctx => {
  try {
    const { info } = await listen(ctx);
    process.send(info);
  } catch (e) { process.send({ error: e.message }); }
  finally { process.disconnect(); }
});
