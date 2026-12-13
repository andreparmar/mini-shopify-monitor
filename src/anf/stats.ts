// Twice-daily (configurable) Discord snapshot of how the A&F monitor is doing:
// check outcomes since the last snapshot, alerts sent, current stock, last good check.
// Counters are in memory, so a redeploy starts a fresh window (the snapshot says so).

export type CheckKind = "online" | "in-store";

export interface ReportConfig {
  times: string[]; // "HH:MM", 24h, in `timezone`
  timezone: string; // IANA, e.g. "America/New_York"
  discord: string[]; // webhook labels → env DISCORD_WEBHOOK_<LABEL>
}

interface Window {
  since: number;
  ok: Record<CheckKind, number>;
  blocked: Record<CheckKind, number>;
  failed: Record<CheckKind, number>;
  viaApi: number;
  viaPage: number;
  alerts: Record<string, number>; // RESTOCK / IN STOCK / IN STORE
  health: number;
}

const fresh = (): Window => ({
  since: Date.now(),
  ok: { online: 0, "in-store": 0 },
  blocked: { online: 0, "in-store": 0 },
  failed: { online: 0, "in-store": 0 },
  viaApi: 0,
  viaPage: 0,
  alerts: {},
  health: 0,
});

export const startedAt = Date.now();
let win: Window = fresh();
const lastOk: Record<CheckKind, number | null> = { online: null, "in-store": null };

export const stats = {
  checkOk(kind: CheckKind) {
    win.ok[kind]++;
    lastOk[kind] = Date.now();
  },
  checkFailed(kind: CheckKind, blocked: boolean) {
    (blocked ? win.blocked : win.failed)[kind]++;
  },
  onlineSource(viaApi: boolean) {
    viaApi ? win.viaApi++ : win.viaPage++;
  },
  alert(kind: string) {
    win.alerts[kind] = (win.alerts[kind] ?? 0) + 1;
  },
  healthPush() {
    win.health++;
  },
  snapshot() {
    return { window: win, lastOk: { ...lastOk }, startedAt };
  },
  reset() {
    win = fresh();
  },
};

// ── Scheduling ───────────────────────────────────────────────────────────────

// Wall-clock date + HH:MM in an IANA timezone (handles daylight saving via Intl).
export function zonedClock(date: Date, timeZone: string): { day: string; hhmm: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(date).map((p) => [p.type, p.value])
  );
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hhmm: `${parts.hour}:${parts.minute}` };
}

// Returns the slot key ("2026-11-29 09:00") when `date` falls on a report time that hasn't
// been sent yet, else null. Checked once a minute, so each slot fires exactly once.
export function dueSlot(date: Date, cfg: ReportConfig, sent: Set<string>): string | null {
  const { day, hhmm } = zonedClock(date, cfg.timezone);
  if (!cfg.times.includes(hhmm)) return null;
  const key = `${day} ${hhmm}`;
  return sent.has(key) ? null : key;
}

// ── Formatting ───────────────────────────────────────────────────────────────

export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

export interface WatchStockLine {
  name: string;
  lines: string[]; // e.g. "L Regular — online sold out · stores 0"
}

export function buildSnapshotEmbed(
  snap: ReturnType<typeof stats.snapshot>,
  watches: WatchStockLine[],
  pace: { online: string; store: string | null },
  now = Date.now(),
  accountLine?: string // auto-cart session status; omitted when auto-cart is off
): Record<string, unknown> {
  const w = snap.window;
  const blocked = w.blocked.online + w.blocked["in-store"];
  const failed = w.failed.online + w.failed["in-store"];
  const staleOnline = snap.lastOk.online === null || now - snap.lastOk.online > 15 * 60_000;

  const status = staleOnline
    ? { text: "🔴 Online checks aren't succeeding right now", color: 0xe74c3c }
    : blocked + failed > 0
      ? { text: `🟡 Running, with ${blocked} blocked / ${failed} failed checks since the last snapshot`, color: 0xf1c40f }
      : { text: "🟢 Healthy — every check succeeded", color: 0x2ecc71 };

  const alertKinds = ["RESTOCK", "IN STOCK", "IN STORE", "NEW LISTING", "STOCK CHANGE", "DEAL"];
  const alertText = alertKinds.map((k) => `${w.alerts[k] ?? 0} ${k.toLowerCase()}`).join(" · ");

  const fields = [
    {
      name: "Online checks",
      value: `${w.ok.online} ok (${w.viaApi} fast API · ${w.viaPage} page)\n${w.blocked.online} blocked · ${w.failed.online} failed`,
      inline: true,
    },
    {
      name: "In-store checks",
      value: pace.store ? `${w.ok["in-store"]} ok\n${w.blocked["in-store"]} blocked · ${w.failed["in-store"]} failed` : "not watching stores",
      inline: true,
    },
    { name: "Alerts sent", value: `${alertText}\n${w.health} health warning(s)`, inline: false },
    ...(accountLine ? [{ name: "Auto-cart", value: accountLine.slice(0, 1000), inline: false }] : []),
    ...watches.map((ws) => ({ name: ws.name, value: ws.lines.join("\n").slice(0, 1000) || "no data yet", inline: false })),
    {
      name: "Last good check",
      value:
        `online ${snap.lastOk.online ? ago(now - snap.lastOk.online) + " ago" : "never"}` +
        (pace.store ? ` · in-store ${snap.lastOk["in-store"] ? ago(now - snap.lastOk["in-store"]) + " ago" : "never"}` : ""),
      inline: false,
    },
  ];

  return {
    embeds: [
      {
        title: "A&F monitor — snapshot",
        description: status.text,
        color: status.color,
        fields,
        footer: {
          text: `Window: last ${ago(now - w.since)} · up ${ago(now - snap.startedAt)} · pace online ${pace.online}${pace.store ? ` / in-store ${pace.store}` : ""}`,
        },
        timestamp: new Date(now).toISOString(),
      },
    ],
  };
}
