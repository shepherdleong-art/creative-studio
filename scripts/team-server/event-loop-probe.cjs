/* eslint-disable @typescript-eslint/no-require-imports -- 仅供隔离生产进程通过 NODE_OPTIONS 预载。 */
'use strict';

const { monitorEventLoopDelay } = require('node:perf_hooks');

if (process.send) {
  const monitor = monitorEventLoopDelay({ resolution: 10 });
  process.on('message', ({ eventLoop }) => {
    if (eventLoop === 'start') {
      monitor.reset();
      monitor.enable();
      process.send({ eventLoop });
    } else if (eventLoop === 'stop') {
      monitor.disable();
      process.send({ eventLoop, result: {
        samples: monitor.count,
        maxMs: monitor.max / 1e6,
        p95Ms: monitor.percentile(95) / 1e6,
      } });
    }
  });
}
