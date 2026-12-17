import { log } from "./log.ts";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    url: string,
  ) {
    super(`HTTP ${status} on ${url}: ${body.slice(0, 200)}`);
  }
}

/** GitHub refused the request for its rate limit: retrying before `resetAt` is pointless. */
export class RateLimitError extends HttpError {
  constructor(
    status: number,
    body: string,
    url: string,
    /** When requests are allowed again, if the server said. */
    readonly resetAt: Date | null,
  ) {
    super(status, body, url);
  }
}

/** A rate limit refusal (primary or secondary), with when it ends if the server said. */
function rateLimit(res: Response, body: string, url: string): RateLimitError | null {
  if (res.status !== 403 && res.status !== 429) return null;
  const limited = res.headers.get("x-ratelimit-remaining") === "0" || res.headers.has("retry-after") || /rate limit/i.test(body);
  if (!limited) return null;
  const reset = Number(res.headers.get("x-ratelimit-reset"));
  const retryAfter = Number(res.headers.get("retry-after"));
  const resetAt = reset > 0 ? new Date(reset * 1000) : retryAfter > 0 ? new Date(Date.now() + retryAfter * 1000) : null;
  return new RateLimitError(res.status, body, url, resetAt);
}

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);

/** fetch returning parsed JSON, retrying network errors and 5xx/429 up to 3 attempts. */
export async function fetchJson<T>(url: string, init: RequestInit, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
      const text = await res.text();
      if (!res.ok) throw rateLimit(res, text, url) ?? new HttpError(res.status, text, url);
      return (text ? JSON.parse(text) : null) as T;
    } catch (err) {
      const retryable = !(err instanceof HttpError) || (RETRYABLE.has(err.status) && !(err instanceof RateLimitError));
      if (!retryable || attempt >= attempts) throw err;
      log.warn("request failed, retrying", { url, attempt, err });
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  }
}
