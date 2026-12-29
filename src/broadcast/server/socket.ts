/** A Cloudflare socket returned by a successful fetch upgrade. */
export type WorkerSocket = WebSocket & { accept(): void };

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

/** The caller must validate the destination before calling this function. */
export async function upgradeSocket(url: string, signal: AbortSignal): Promise<WorkerSocket> {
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
  let response: Response;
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
  const socket = (response as Response & { webSocket?: WorkerSocket }).webSocket;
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
