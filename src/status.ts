import { loadConfig } from "./config";
import { resolveCartLinksConfig } from "./cartLinks";
import type { Target } from "./types";

function describeTarget(target: Target): string {
  if (target.type === "all") return "All products";
  if (target.type === "handle") return `Handle: ${target.value}`;
  if (target.type === "variant_id") return `Variant ID: ${target.value}`;
  if (target.type === "keywords") {
    const inc = target.include.length ? target.include.join(", ") : "—";
    const exc = target.exclude.length ? target.exclude.join(", ") : "—";
    return `Keywords  include: [${inc}]  exclude: [${exc}]`;
  }
  return JSON.stringify(target);
}

function describeCartLinks(store: Parameters<typeof resolveCartLinksConfig>[1], hasOverride: boolean, resolved: ReturnType<typeof resolveCartLinksConfig>): string {
  const source = hasOverride ? "override" : "global";
  const labels: Record<string, string> = { off: "Off", cart: "Cart", checkout: "Cart & Checkout" };
  return `${labels[resolved.mode] ?? resolved.mode}  (qty ${resolved.quantity}, ${source})`;
}

function main() {
  const config = loadConfig();

  console.log(`\n── Monitor Status — ${config.stores.length} store(s) ──\n`);

  const globalCartLinks = config.cartLinks ?? { mode: "off", quantity: 1 };
  console.log(`  Global cart links: ${globalCartLinks.mode}  (qty ${globalCartLinks.quantity})\n`);

  for (const store of config.stores) {
    const resolved = resolveCartLinksConfig(config, store);
    console.log(`  Store:      ${store.name}`);
    console.log(`  URL:        ${store.url}`);
    console.log(`  Interval:   ${store.intervalSeconds}s`);
    console.log(`  Cart links: ${describeCartLinks(store, Boolean(store.cartLinks), resolved)}`);
    console.log(`  New drops:  ${(store.notifyNewProducts ?? true) ? "On" : "Off"}`);
    console.log(`  Targets:`);
    for (const target of store.targets) {
      console.log(`    • ${describeTarget(target)}`);
    }
    console.log();
  }

  const anf = config.anf;
  if (anf && anf.watches.length > 0) {
    const pace = (r: [number, number] | undefined, base: number) => (r ? `${r[0]}–${r[1]}s` : `~${base}s`);
    console.log(
      `  Abercrombie & Fitch — online every ${pace(anf.intervalRangeSeconds, anf.intervalSeconds)}, in-store every ${pace(anf.storeIntervalRangeSeconds, anf.storeIntervalSeconds ?? 120)}`
    );
    for (const w of anf.watches) {
      const sizes = w.sizeLabels?.length
        ? w.sizeLabels.join(", ")
        : `${w.sizes.length ? w.sizes.join("/") : "all sizes"}${w.lengths.length ? ` × ${w.lengths.join("/")}` : ""}`;
      console.log(`    • ${w.name}  [${sizes}]  (product ${w.productId})`);
      if (w.discord?.length) console.log(`        Discord: ${w.discord.map((d) => `DISCORD_WEBHOOK_${d}`).join(", ")}`);
      if (w.stores) {
        const names = w.stores.storeNumbers.map((n) => w.stores!.storeNames?.[n] ?? `#${n}`);
        console.log(`        in-store: ${names.length ? names.join(", ") : `all stores within ${w.stores.radiusMiles} mi`} (center: ANF_STORE_LOCATION)`);
      }
    }
    console.log();
  }
}

main();
