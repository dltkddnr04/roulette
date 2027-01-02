const { loadTypeScriptModule: load } = require('./load-typescript.cjs');
const { connectDirect } = load('src/broadcast/directConnect.ts');
const { twitchRpc } = load('src/broadcast/server/twitchStream.ts');
const { toonationRpc } = load('src/broadcast/server/toonation.ts');

// Simulate a successful browser connection using the test's fetch fixture.
function closeSocket(socket) {
  try {
    socket.close(1000);
  } catch {}
}
/** The caller must validate the destination before calling this function. */
async function upgradeSocket(url, signal) {
  const target = new URL(url);
  if (target.protocol !== 'wss:' || target.username || target.password || target.port || target.hash) {
    throw new Error('Invalid socket URL');
  }
  target.protocol = 'https:';
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  const timer = setTimeout(abort, 15_000);
  let response;
  try {
    response = await fetch(target.toString(), {
      headers: { Upgrade: 'websocket' },
      redirect: 'manual',
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
  const socket = response.webSocket;
  if (response.status !== 101 || !socket) {
    if (socket) closeSocket(socket);
    throw new Error('Socket upgrade failed');
  }
  if (signal.aborted || controller.signal.aborted) {
    closeSocket(socket);
    throw new Error('Socket upgrade cancelled');
  }
  return socket;
}

function connectTwitch(options) {
  connectDirect('twitch', options, (action, data) => twitchRpc(options, action, data), upgradeSocket);
}
function connectToonation(options) {
  return connectDirect('toonation', options, (action, data) => toonationRpc(options, action, data), upgradeSocket);
}
module.exports = { connectTwitch, connectToonation, upgradeSocket };
