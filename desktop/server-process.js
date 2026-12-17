// Runs the dashboard server in its own process inside the desktop app, so slow work there never freezes the window.
'use strict';

const server = require('../server.js');

const FIRST_PORT = Number(process.env.RD_PORT) || 4546; // 4545 is left for the browser version
const post = (msg) => process.parentPort.postMessage(msg);

// The page's saved preferences belong to its address, so the same port is used whenever it is free.
async function listen() {
  for (let i = 0; i < 20; i++) {
    try { return await server.start(FIRST_PORT + i); }
    catch (e) { if (e.code !== 'EADDRINUSE' && e.code !== 'EACCES') throw e; }
  }
  throw new Error(`No free port between ${FIRST_PORT} and ${FIRST_PORT + 19}.`);
}

listen().then(
  (port) => post({ type: 'ready', port }),
  (e) => post({ type: 'failed', error: e.message })
);

process.parentPort.on('message', ({ data }) => {
  if (data?.type === 'activity') post({ type: 'activity', id: data.id, activity: server.activity() });
  if (data?.type === 'shutdown') {
    try { server.shutdown(); } catch (e) { console.error(e); }
    post({ type: 'stopped' });
    setTimeout(() => process.exit(0), 100);
  }
});

// One failed background task must not take the whole dashboard down.
process.on('uncaughtException', (e) => console.error('Unexpected error:', e));
process.on('unhandledRejection', (e) => console.error('Unexpected error:', e));
