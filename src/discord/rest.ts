// Discord REST, as the bot (DISCORD_BOT_TOKEN — env / Fly secrets only, never config.json).
// Waits out 429s (per Discord's retry_after), retries network blips and 5xx, and gives up
// at once on any other 4xx with Discord's own error text.

const API = "https://discord.com/api/v10";
const TIMEOUT_MS = 15_000;

export class DiscordApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: number) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function botToken(env = process.env): string | null {
  const t = env.DISCORD_BOT_TOKEN?.trim();
  return t ? t : null;
}

// The bot's user id = its application id, and it is the token's first segment (base64).
export function appIdFromToken(token: string): string | null {
  try {
    const id = Buffer.from(token.split(".")[0], "base64").toString("utf8");
    return /^\d{15,25}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

export interface DiscordRequest {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  body?: unknown;
  form?: FormData; // multipart (file uploads)
  auth?: boolean; // send the bot token (default true; webhook/interaction-token routes don't need it)
  query?: Record<string, string>;
}

export async function discord<T = any>(path: string, req: DiscordRequest = {}): Promise<T> {
  const token = botToken();
  const auth = req.auth ?? true;
  if (auth && !token) throw new DiscordApiError("DISCORD_BOT_TOKEN is not set", 0);
  const qs = req.query ? `?${new URLSearchParams(req.query)}` : "";
  const url = `${path.startsWith("http") ? path : API + path}${qs}`;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        method: req.method ?? (req.body !== undefined || req.form ? "POST" : "GET"),
        headers: {
          ...(auth ? { Authorization: `Bot ${token}` } : {}),
          ...(req.body !== undefined ? { "Content-Type": "application/json" } : {}),
          "User-Agent": "DiscordBot (https://github.com, 1.0)",
        },
        body: req.form ?? (req.body !== undefined ? JSON.stringify(req.body) : undefined),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      lastErr = err;
      await sleep(1000 * (attempt + 1));
      continue;
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text().catch(() => "");
    let json: any = undefined;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      // not JSON
    }
    if (res.ok) return json as T;
    if (res.status === 429) {
      const wait = Number(json?.retry_after ?? res.headers.get("retry-after") ?? 1) || 1;
      lastErr = new DiscordApiError("Discord rate limit (429)", 429);
      await sleep(Math.min(30_000, Math.ceil(wait * 1000) + 200));
      continue;
    }
    if (res.status >= 500) {
      lastErr = new DiscordApiError(`Discord returned ${res.status}`, res.status);
      await sleep(1000 * (attempt + 1));
      continue;
    }
    const detail = json?.message ? `${json.message}${json.errors ? ` ${JSON.stringify(json.errors).slice(0, 300)}` : ""}` : text.slice(0, 300);
    throw new DiscordApiError(`Discord ${req.method ?? "GET"} ${path.replace(/\/[\w-]{60,}/g, "/…")} → ${res.status}: ${detail}`, res.status, json?.code);
  }
  throw lastErr ?? new DiscordApiError("Discord request failed", 0);
}
