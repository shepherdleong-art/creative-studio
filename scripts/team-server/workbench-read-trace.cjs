/* eslint-disable @typescript-eslint/no-require-imports -- Node preloads this fixture synchronously. */
// Preloaded only by the isolated browser test. Trace actual admissions and
// SQLite calls for requests carrying a fixture marker.
require('./no-external-network.cjs');
const { AsyncLocalStorage } = require('node:async_hooks');
const fs = require('node:fs');
const http = require('node:http');
const Database = require('better-sqlite3');

const traceFile = process.env.TEAM_WORKBENCH_READ_TRACE;
const requests = new AsyncLocalStorage();
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, ...args) {
  if (event !== 'request') return emit.call(this, event, ...args);
  const [request, response] = args;
  const id = request.headers['x-workbench-fixture-read'];
  const failDashboard = request.url === '/' && request.headers['x-workbench-fixture-failure'] === 'dashboard';
  if (!id && !failDashboard) return emit.call(this, event, ...args);
  const trace = { id, events: [], failDashboard };
  if (id) {
    const end = response.end;
    response.end = function (...args) {
      this.end = end;
      fs.appendFileSync(traceFile, JSON.stringify(trace) + '\n');
      return end.apply(this, args);
    };
  }
  return requests.run(trace, () => emit.call(this, event, ...args));
};

const readTurnKey = Symbol.for('creative-studio.team-read-turns');
const turns = globalThis[readTurnKey] ??= { waiting: [], scheduled: false };
turns.waiting.push = function (...entries) {
  const trace = requests.getStore();
  if (trace) {
    for (const entry of entries) {
      const finish = entry.finish;
      entry.finish = (admitted) => {
        if (admitted) trace.events.push('admitted');
        finish(admitted);
      };
    }
  }
  return Array.prototype.push.apply(this, entries);
};

const prepare = Database.prototype.prepare;
Database.prototype.prepare = function (sql) {
  const trace = requests.getStore();
  if (trace) {
    const stack = new Error().stack;
    const name = /\b(readEmployeeDashboard|readConsoleOverview|readProjectsList|readImageModels)\b/.exec(stack)?.[1];
    if (trace.failDashboard && name === 'readEmployeeDashboard') throw new Error('Fixture: dashboard SQLite read failed');
    if (name && !trace.events.includes(name)) trace.events.push(name);
  }
  return prepare.call(this, sql);
};
