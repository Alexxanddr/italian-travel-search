import { AppError } from "./domain.ts";

export async function discardBody(response: Response) {
  await response.body?.cancel().catch(() => undefined);
}

export function checkTimeout(error: unknown): void {
  if (error instanceof Error && error.name === "TimeoutError") {
    throw new AppError("UPSTREAM_TIMEOUT", "Provider request timed out", 504);
  }
}

export async function responseBytes(response: Response, label: string, maximumBytes = 5_000_000): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (reader === undefined) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  const tooLarge = new AppError("RESPONSE_TOO_LARGE", "Provider response exceeds the size limit", 502);
  let bytes = 0;
  try {
    if (Number(response.headers.get("content-length")) > maximumBytes) throw tooLarge;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maximumBytes) throw tooLarge;
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (error === tooLarge) throw tooLarge;
    checkTimeout(error);
    throw new AppError("PROVIDER_UNAVAILABLE", label + " response interrupted", 503);
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, bytes);
}

export async function responseText(response: Response, label: string, maximumBytes?: number): Promise<string> {
  return (await responseBytes(response, label, maximumBytes)).toString("utf8");
}

export async function responseJson(response: Response, label: string, maximumBytes?: number): Promise<unknown> {
  const text = await responseText(response, label, maximumBytes);
  try { return JSON.parse(text); }
  catch { throw new AppError("INCOMPATIBLE_RESPONSE", `Invalid ${label} response`, 502); }
}

export function requestSignal(signal: AbortSignal | undefined | null, timeoutMs: number): AbortSignal {
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}
