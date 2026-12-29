// The last few hundred log lines, in memory, for /logs in Discord (Fly's own log buffer is
// short and needs flyctl). Nothing secret is logged anywhere in the monitor.

const MAX = 600;
const lines: Array<{ t: number; level: "log" | "warn" | "error"; text: string }> = [];
let installed = false;

export function installLogBuffer(): void {
  if (installed) return;
  installed = true;
  for (const level of ["log", "warn", "error"] as const) {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      orig(...args);
      try {
        const text = args.map((a) => (a instanceof Error ? `${a.message}` : typeof a === "string" ? a : JSON.stringify(a))).join(" ");
        lines.push({ t: Date.now(), level, text: text.slice(0, 500) });
        if (lines.length > MAX) lines.splice(0, lines.length - MAX);
      } catch {
        // never let logging break anything
      }
    };
  }
}

export function recentLogs(filter: RegExp | null, limit: number): Array<{ t: number; level: string; text: string }> {
  const hit = filter ? lines.filter((l) => filter.test(l.text)) : lines;
  return hit.slice(-limit);
}
