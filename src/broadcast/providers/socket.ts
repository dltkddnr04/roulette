/** A Cloudflare socket returned by a successful fetch upgrade. */
export type WorkerSocket = WebSocket & { accept(): void };
export type SocketUpgrade = (url: string, signal: AbortSignal) => Promise<WorkerSocket>;

/** Open a native browser socket after the caller has checked the destination. */
export const browserSocket: SocketUpgrade = (url, signal) => {
  const target = new URL(url);
  if (target.protocol !== 'wss:' || target.username || target.password || target.port || target.hash || signal.aborted)
    return Promise.reject(new Error('Invalid socket URL'));
  return new Promise((resolve, reject) => {
    // The test build may point sockets at its local provider fixture.
    const fixture = process.env.MBR_TEST_WS;
    const destination =
      fixture && /^ws:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/[^?#]*$/.test(fixture)
        ? `${fixture}?url=${encodeURIComponent(url)}`
        : url;
    const socket = new WebSocket(destination) as WorkerSocket;
    socket.accept = () => {};
    const deadline = setTimeout(() => fail(), 15_000);
    const cleanup = () => {
      clearTimeout(deadline);
      socket.removeEventListener('open', open);
      socket.removeEventListener('error', fail);
      socket.removeEventListener('close', fail);
      signal.removeEventListener('abort', fail);
    };
    const fail = () => {
      cleanup();
      closeSocket(socket);
      reject(new Error('Socket connection failed'));
    };
    const open = () => {
      cleanup();
      resolve(socket);
    };
    socket.addEventListener('open', open);
    socket.addEventListener('error', fail);
    socket.addEventListener('close', fail);
    signal.addEventListener('abort', fail, { once: true });
    if (signal.aborted) fail();
  });
};

export function listenSocket(
  socket: WorkerSocket,
  message: (event: MessageEvent) => void,
  disconnected: () => void
): () => void {
  socket.addEventListener('message', message);
  socket.addEventListener('error', disconnected);
  socket.addEventListener('close', disconnected);
  return () => {
    socket.removeEventListener('message', message);
    socket.removeEventListener('error', disconnected);
    socket.removeEventListener('close', disconnected);
  };
}

export function closeSocket(socket: WorkerSocket): void {
  try {
    socket.close(1000);
  } catch {
    // Closing an unaccepted or already closed socket can throw.
  }
}
