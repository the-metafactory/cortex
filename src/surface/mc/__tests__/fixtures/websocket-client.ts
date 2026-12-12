const WAIT_MS = 2_000;

export async function waitUntil(done: () => boolean, description: string): Promise<void> {
  const deadline = performance.now() + WAIT_MS;
  while (!done()) {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
    await Bun.sleep(5);
  }
}

export function connectWebSocket(url: string | URL, headers?: Record<string, string>) {
  const Socket = WebSocket as unknown as new (url: string | URL, options: { headers?: Record<string, string> }) => WebSocket;
  const ws = new Socket(url, { headers });
  const frames: string[] = [];
  ws.addEventListener("message", (event: MessageEvent<unknown>) => frames.push(String(event.data)));
  return {
    ws,
    frames,
    async opened(): Promise<boolean> {
      await waitUntil(() => ws.readyState !== WebSocket.CONNECTING, "WebSocket upgrade");
      return ws.readyState === WebSocket.OPEN;
    },
    async close(): Promise<void> {
      ws.close();
      await waitUntil(() => ws.readyState === WebSocket.CLOSED, "WebSocket close");
    },
    waitForFrames(count: number): Promise<void> {
      return waitUntil(() => frames.length >= count, `${count} WebSocket frames`);
    },
  };
}
