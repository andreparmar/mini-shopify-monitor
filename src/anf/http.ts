import { Impit } from "impit";
import { isChallengePage } from "./parse";

// A&F sits behind Fastly Bot Management. Node's built-in fetch (and curl) present a
// non-browser TLS/HTTP2 fingerprint and get the "Client Challenge" interstitial.
// impit impersonates Chrome's fingerprint and default headers, so requests look like a
// normal browser navigation. We deliberately add no headers of our own (not even the
// User-Agent): a header set that disagrees with the TLS fingerprint is itself a bot tell.

export class AnfBlockedError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterSec: number | null = null) {
    super(message);
  }
}

export interface AnfPage {
  html: string;
  status: number;
  // CDN cache diagnostics: A&F product pages may be cached at the edge for up to an hour
  // (edge-control: max-age=3600), so the stock we read can be this many seconds old.
  ageSec: number | null;
  xCache: string | null;
}

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, Math.round((at - Date.now()) / 1000));
}

interface StoredCookie {
  value: string;
  expiresAt: number | null;
}

// Minimal single-site cookie jar: keeps whatever the site sets (session + any Fastly
// clearance cookie) so consecutive polls look like one continuous browser session.
class CookieJar {
  private cookies = new Map<string, StoredCookie>();

  setCookie(header: string): void {
    const [pair, ...attrs] = header.split(";");
    const eq = pair.indexOf("=");
    if (eq <= 0) return;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();

    let expiresAt: number | null = null;
    for (const attr of attrs) {
      const [k, v = ""] = attr.split("=").map((s) => s.trim());
      const key = k.toLowerCase();
      // A&F responses also relay third-party cookies (e.g. Domain=richrelevance.com) —
      // a browser would never send those back to abercrombie.com, so neither do we.
      if (key === "domain" && !/(^|\.)abercrombie\.com$/i.test(v.replace(/^\./, ""))) return;
      if (key === "max-age") expiresAt = Date.now() + Number(v) * 1000;
      else if (key === "expires" && expiresAt === null) {
        const t = Date.parse(v);
        if (!Number.isNaN(t)) expiresAt = t;
      }
    }

    if (expiresAt !== null && expiresAt <= Date.now()) this.cookies.delete(name);
    else this.cookies.set(name, { value, expiresAt });
  }

  getCookieString(): string {
    const now = Date.now();
    const parts: string[] = [];
    for (const [name, c] of this.cookies) {
      if (c.expiresAt !== null && c.expiresAt <= now) {
        this.cookies.delete(name);
        continue;
      }
      parts.push(`${name}=${c.value}`);
    }
    return parts.join("; ");
  }

  clear(): void {
    this.cookies.clear();
  }

  export(): ExportedCookie[] {
    this.getCookieString(); // drops expired ones
    return [...this.cookies].map(([name, c]) => [name, c.value, c.expiresAt]);
  }

  import(list: ExportedCookie[]): void {
    for (const [name, value, expiresAt] of list) {
      if (expiresAt === null || expiresAt > Date.now()) this.cookies.set(name, { value, expiresAt });
    }
  }
}

// [name, value, expiresAt ms | null] — a signed-in session carried from one machine to another.
export type ExportedCookie = [string, string, number | null];

export class AnfClient {
  private jar = new CookieJar();
  private impit: Impit;

  constructor() {
    this.impit = this.build();
  }

  private build(): Impit {
    return new Impit({
      browser: "chrome",
      timeout: 20_000,
      followRedirects: true,
      cookieJar: {
        setCookie: (cookie: string) => this.jar.setCookie(cookie),
        getCookieString: () => this.jar.getCookieString(),
      },
    });
  }

  // Drop the session (cookies + connection pool) — used after a block, so a burned
  // session doesn't keep poisoning every following request.
  reset(): void {
    this.jar.clear();
    this.impit = this.build();
  }

  exportCookies(): ExportedCookie[] {
    return this.jar.export();
  }

  importCookies(list: ExportedCookie[]): void {
    this.jar.import(list);
  }

  async getPage(url: string): Promise<AnfPage> {
    // No custom headers: impit sends Chrome's own header set in Chrome's order.
    const res = await this.impit.fetch(url);
    const html = await res.text();
    const retryAfter = parseRetryAfter(res.headers.get("retry-after"));
    if (isChallengePage(html)) {
      throw new AnfBlockedError(`bot challenge served for ${url}`, res.status, retryAfter);
    }
    if (!res.ok) {
      throw new AnfBlockedError(`HTTP ${res.status} for ${url}`, res.status, retryAfter);
    }
    const age = res.headers.get("age");
    return {
      html,
      status: res.status,
      ageSec: age !== null && Number.isFinite(Number(age)) ? Number(age) : null,
      xCache: res.headers.get("x-cache"),
    };
  }

  // XHR-style GraphQL POST to A&F's product BFF, shaped like the site's own calls
  // (same-origin CORS fetch, x-operation-name, x-mfe-dre page context). Call after
  // getPage() on the referer PDP so the session cookies the page set ride along.
  async postGraphql(
    path: string,
    body: { operationName: string; variables: unknown; query: string },
    refererPdpUrl: string,
    dreExtra: Record<string, string>
  ): Promise<any> {
    const ref = new URL(refererPdpUrl);
    const dre = {
      brand: "anf",
      storeId: "10051",
      langId: "-1",
      country: "US",
      ...Object.fromEntries(ref.searchParams),
      app: "dre20",
      ...dreExtra,
    };
    return this.postJson(path, body, refererPdpUrl, body.operationName, {
      storeid: "undefined", // the site literally sends this
      "x-mfe-dre": encodeURIComponent(JSON.stringify(dre)),
      langid: "-1",
    });
  }

  // Same-origin JSON POST (the site's fetch() shape). `body` may be a single GraphQL
  // operation or a batched array — whatever the site itself sends for that call.
  async postJson(
    path: string,
    body: unknown,
    referer: string,
    operationName: string,
    extraHeaders: Record<string, string> = {}
  ): Promise<any> {
    const origin = new URL(referer).origin;
    const res = await this.impit.fetch(`${origin}${path}`, {
      method: "POST",
      headers: {
        "x-operation-name": operationName,
        ...extraHeaders,
        accept: "*/*",
        "content-type": "application/json",
        Origin: origin,
        "Sec-Fetch-Site": "same-origin",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Dest": "empty",
        Referer: referer,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    const retryAfter = parseRetryAfter(res.headers.get("retry-after"));
    if (isChallengePage(text)) {
      throw new AnfBlockedError(`bot challenge served for ${operationName}`, res.status, retryAfter);
    }
    if (!res.ok) {
      throw new AnfBlockedError(`HTTP ${res.status} for ${operationName}: ${text.slice(0, 200)}`, res.status, retryAfter);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new AnfBlockedError(`non-JSON reply for ${operationName}: ${text.slice(0, 200)}`, res.status, retryAfter);
    }
  }

  async getHtml(url: string): Promise<string> {
    return (await this.getPage(url)).html;
  }
}
