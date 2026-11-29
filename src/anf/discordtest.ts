// Sends a sample A&F embed to a saved Discord webhook — no request to A&F.
//
//   npm run anf-discord-test -- <LABEL>      (uses DISCORD_WEBHOOK_<LABEL> from env or .env)

import fs from "fs";
import path from "path";
import { buildAnfDiscordPayload, discordWebhookFor, postDiscord } from "../notifier";
import { parsePdp } from "./parse";

// Local runs don't load .env automatically (Fly injects secrets as env vars itself).
export function loadDotEnv(file = path.join(process.cwd(), ".env")): void {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf-8").split("\n")) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

async function main() {
  loadDotEnv();
  const label = (process.argv[2] ?? "").toUpperCase();
  const hook = label ? discordWebhookFor(label) : undefined;
  if (!hook) {
    console.error(`usage: npm run anf-discord-test -- <LABEL>   (DISCORD_WEBHOOK_${label || "<LABEL>"} not found in env or .env)`);
    process.exit(2);
  }

  // Recorded Home Alone page, pretending L Regular restocked with units at two stores.
  const col = parsePdp(fs.readFileSync(path.join(__dirname, "..", "..", "test", "fixtures", "anf-pdp-nyc-taxi.html"), "utf-8"));
  const colorway = col.colorways.find((c) => c.productId === "63900086")!;
  const all = col.skus
    .filter((s) => s.productId === colorway.productId)
    .map((s) => (s.size === "L" && s.length === "Regular" ? { ...s, inventory: 280, available: true } : s));
  const lReg = all.find((s) => s.size === "L" && s.length === "Regular")!;
  const xlReg = all.find((s) => s.size === "XL" && s.length === "Regular")!;
  const stores = [
    { storeNumber: "10974", name: "Brandon Exchange", city: "Brandon", state: "FL", distanceMiles: 23.6, stock: [{ shortSku: lReg.shortSku, quantity: 6, status: "Available", asOf: "" }] },
    { storeNumber: "11419", name: "The Mall At Millenia", city: "Orlando", state: "FL", distanceMiles: 47.7, stock: [{ shortSku: xlReg.shortSku, quantity: 2, status: "Available", asOf: "" }] },
  ];

  const cfgPath = path.join(process.cwd(), "config.json");
  const anf = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf-8")).anf ?? {} : {};
  const payload = buildAnfDiscordPayload(
    colorway, [lReg, xlReg], "RESTOCK", stores,
    { username: anf.discordUsername, avatarUrl: anf.discordAvatarUrl, allSkus: all },
    new Date(), "[TEST] "
  );
  await postDiscord(hook, payload);
  console.log(`✓ Sample embed sent to DISCORD_WEBHOOK_${label}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Discord test failed:", (err as Error).message);
    process.exit(1);
  });
}
