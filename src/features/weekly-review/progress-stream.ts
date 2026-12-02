const mediaType = "application/x-ndjson";

export class ProgressError extends Error {}

export function wantsProgress(request: Request) {
  return request.headers.get("accept")?.includes(mediaType) === true;
}

export function createProgressResponse<P, R>(work: (notify: (progress: P) => void) => Promise<R>) {
  const encoder = new TextEncoder();
  let closed = false;
  return new Response(new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (frame: object) => {
        if (!closed) controller.enqueue(encoder.encode(JSON.stringify(frame) + "\n"));
      };
      try {
        const result = await work(progress => send({ type: "progress", progress }));
        send({ type: "result", result });
      } catch (error) {
        send({ type: "error", error: error instanceof ProgressError ? error.message : "Não foi possível concluir a operação." });
      } finally {
        if (!closed) controller.close();
      }
    },
    cancel() { closed = true; },
  }), { headers: { "Content-Type": mediaType + "; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" } });
}

export async function readProgressResponse<P, R>(response: Response, notify: (progress: P) => void): Promise<R> {
  if (!response.headers.get("content-type")?.includes(mediaType)) {
    const payload = await response.json().catch(() => null);
    if (!response.ok || payload === null) throw new Error(typeof payload?.error === "string" ? payload.error : "Não foi possível obter o resultado.");
    return payload;
  }
  if (!response.ok || !response.body) throw new Error("A conexão foi interrompida.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split("\n");
      buffer = done ? "" : lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        const frame = JSON.parse(line);
        if (frame?.type === "progress") notify(frame.progress);
        else if (frame?.type === "result") return frame.result;
        else throw new Error(typeof frame?.error === "string" ? frame.error : "O servidor enviou um resultado inválido.");
      }
      if (done) throw new Error("A conexão terminou antes de confirmar o resultado.");
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
