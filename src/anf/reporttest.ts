// Sends a sample A&F monitor snapshot to the report webhook(s) — sample numbers, no A&F request.
//   npm run anf-report-test
import { loadConfig } from "../config";
import { discordWebhookFor, postDiscord } from "../notifier";
import { loadDotEnv } from "./discordtest";
import { buildSnapshotEmbed } from "./stats";

async function main() {
  loadDotEnv();
  const anf = loadConfig().anf;
  if (!anf?.report) throw new Error("no anf.report in config.json");
  const now = Date.now();
  const embed = buildSnapshotEmbed(
    {
      startedAt: now - 26 * 3_600_000,
      lastOk: { online: now - 38_000, "in-store": now - 95_000 },
      window: {
        since: now - 12 * 3_600_000, ok: { online: 642, "in-store": 231 }, blocked: { online: 0, "in-store": 0 },
        failed: { online: 1, "in-store": 0 }, viaApi: 618, viaPage: 24, alerts: { RESTOCK: 0, "IN STORE": 0 }, health: 0,
      },
    },
    anf.watches.map((w) => ({ name: w.name, lines: (w.sizeLabels ?? w.sizes).map((l) => `${l} — online sold out${w.stores ? " · stores 0" : ""}`) })),
    { online: anf.intervalRangeSeconds ? anf.intervalRangeSeconds.join("–") + "s" : `~${anf.intervalSeconds}s`, store: anf.storeIntervalRangeSeconds ? anf.storeIntervalRangeSeconds.join("–") + "s" : null },
    now
  ) as any;
  embed.embeds[0].title = "[TEST] " + embed.embeds[0].title;
  const payload = { username: anf.discordUsername || "Abercrombie & Fitch", ...(anf.discordAvatarUrl ? { avatar_url: anf.discordAvatarUrl } : {}), ...embed };
  for (const label of anf.report.discord) {
    const hook = discordWebhookFor(label);
    if (!hook) { console.error(`DISCORD_WEBHOOK_${label} not found in env/.env`); continue; }
    await postDiscord(hook, payload);
    console.log(`✓ sample snapshot sent to DISCORD_WEBHOOK_${label}`);
  }
}

main().catch((err) => { console.error("report test failed:", (err as Error).message); process.exit(1); });
