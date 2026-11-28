// Measures how fresh A&F product pages are for this client, and whether `cacheBust`
// gets fresher copies. Makes 4 requests, ~5s apart.
//
//   npm run anf-cachecheck              (uses the first A&F watch in config.json)
//   npm run anf-cachecheck -- <pdpUrl>

import { loadConfig } from "../config";
import { AnfClient, type AnfPage } from "./http";
import { parsePdp, skuMatches, withGridPosition } from "./parse";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const watch = loadConfig().anf?.watches[0];
  const url = process.argv[2] ?? watch?.pdpUrl;
  if (!url) {
    console.error("No URL given and no A&F watch in config.json");
    process.exit(1);
  }

  const client = new AnfClient();
  const probes: Array<{ label: string; url: string }> = [
    { label: "plain #1   ", url },
    { label: "plain #2   ", url },
    { label: "variant #1 ", url: withGridPosition(url, 7) },
    { label: "variant #2 ", url: withGridPosition(url, 23) },
  ];

  const results: Array<{ label: string; page: AnfPage }> = [];
  for (const [i, p] of probes.entries()) {
    if (i > 0) await sleep(4000 + Math.random() * 2000);
    try {
      const page = await client.getPage(p.url);
      const stock = watch
        ? parsePdp(page.html)
            .skus.filter((s) => skuMatches(s, watch.productId, watch.sizes, watch.lengths))
            .map((s) => `${s.label}: ${s.available ? s.inventory : "sold out"}`)
            .join(", ")
        : "";
      console.log(`  ${p.label} HTTP ${page.status}  age ${page.ageSec ?? "—"}s  x-cache ${page.xCache ?? "—"}  ${stock}`);
      results.push({ label: p.label, page });
    } catch (err) {
      console.log(`  ${p.label} FAILED: ${(err as Error).message}`);
    }
  }

  const age = (label: string) => results.find((r) => r.label.startsWith(label))?.page.ageSec ?? null;
  const plain = Math.max(age("plain #1") ?? 0, age("plain #2") ?? 0);
  const variants = [age("variant #1"), age("variant #2")].filter((a): a is number => a !== null);

  console.log();
  if (results.length < probes.length) {
    console.log("  Verdict: some requests failed — rerun later before deciding.");
  } else if (plain <= 60) {
    console.log(`  Verdict: plain page is already fresh (age ≤ ${plain}s) — keep cacheBust off.`);
  } else if (variants.length && Math.max(...variants) < plain / 2) {
    console.log(`  Verdict: plain page was ${plain}s old but variants were fresher (${variants.join("s, ")}s) — set "cacheBust": true.`);
  } else {
    console.log(`  Verdict: variants were just as stale (${variants.join("s, ")}s) — cacheBust won't help; keep it off.`);
  }
}

main().catch((err) => {
  console.error("cachecheck failed:", (err as Error).message);
  process.exit(1);
});
