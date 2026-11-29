// Resolve free-form input into watchable A&F colorways. Used by cli.py.
//
//   ts-node src/anf/lookup.ts "<query>"
//
// <query> may be a keyword/title ("home alone crew"), a product URL, a category URL
// (lists its products), or an identifier: shortSku, productId, store/web item # or KIC.
// Progress goes to stderr; stdout is a single JSON document.

import { AnfClient } from "./http";
import { ANF_ORIGIN, parseCategoryPage, parsePdp, parseSearchPage } from "./parse";
import type { AnfCollection, AnfColorway, AnfSearchProduct } from "./types";

const MAX_PDPS = 5;

interface Candidate {
  score: number;
  name: string;
  color: string;
  productId: string;
  pdpUrl: string;
  collectionId: string;
  hidden: boolean;
  price: string;
  sizes: string[];
  lengths: string[];
  skus: Array<{ shortSku: string; size: string; length: string | null; inventory: number; available: boolean }>;
}

type Output =
  | { kind: "colorways"; query: string; candidates: Candidate[] }
  | { kind: "products"; query: string; products: AnfSearchProduct[] }
  | { kind: "error"; query: string; error: string };

const log = (msg: string) => process.stderr.write(`  ${msg}\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function normalizeId(s: string): string {
  return s.toLowerCase().replace(/^kic_/, "").replace(/[^a-z0-9]/g, "");
}

function scoreColorway(c: AnfColorway, col: AnfCollection, query: string): number {
  const q = query.trim().toLowerCase();
  const qid = normalizeId(q);
  const ids = [c.productId, c.kicId, c.storeItemNumber ?? "", c.webItemNumber ?? ""].map(normalizeId);
  const skuIds = col.skus.filter((s) => s.productId === c.productId).map((s) => s.shortSku);
  if (qid && (ids.some((id) => id && (id === qid || id.endsWith(qid))) || skuIds.includes(qid))) return 100;

  const tokens = q.split(/\s+/).filter(Boolean);
  const name = `${c.name} ${c.color}`.toLowerCase();
  const hits = tokens.filter((t) => name.includes(t)).length;
  return tokens.length ? Math.round((hits / tokens.length) * 60) : 0;
}

function toCandidate(c: AnfColorway, col: AnfCollection, score: number): Candidate {
  const skus = col.skus.filter((s) => s.productId === c.productId);
  return {
    score,
    name: c.name,
    color: c.color,
    productId: c.productId,
    pdpUrl: c.pdpUrl,
    collectionId: col.collectionId,
    hidden: c.hidden,
    price: skus[0]?.price ?? "",
    sizes: col.sizes.filter((size) => skus.some((s) => s.size === size)),
    lengths: col.lengths.filter((len) => skus.some((s) => s.length === len)),
    skus: skus.map((s) => ({
      shortSku: s.shortSku,
      size: s.size,
      length: s.length,
      inventory: s.inventory,
      available: s.available,
    })),
  };
}

async function lookup(query: string): Promise<Output> {
  const client = new AnfClient();
  const q = query.trim();
  const isUrl = /^https?:\/\//.test(q) || q.startsWith("/shop/");
  const url = isUrl ? (q.startsWith("/") ? `${ANF_ORIGIN}${q}` : q) : null;

  if (url && !url.includes("/p/")) {
    log(`Reading category ${url}`);
    return { kind: "products", query: q, products: parseCategoryPage(await client.getHtml(url)) };
  }

  let pdpUrls: string[];
  if (url) {
    pdpUrls = [url];
  } else {
    const searchUrl = `${ANF_ORIGIN}/shop/us/search?searchTerm=${encodeURIComponent(q)}`;
    log(`Searching A&F for "${q}"`);
    const results = parseSearchPage(await client.getHtml(searchUrl));
    const seen = new Set<string>();
    pdpUrls = [];
    for (const r of results) {
      if (seen.has(r.collectionId)) continue;
      seen.add(r.collectionId);
      pdpUrls.push(r.pdpUrl);
      if (pdpUrls.length >= MAX_PDPS) break;
    }
    if (pdpUrls.length === 0) {
      const numeric = /^[\d\s/-]+$/.test(q);
      return {
        kind: "error",
        query: q,
        error: numeric
          ? "A&F's search doesn't index SKU/item numbers. Search by the product name, or paste the product URL."
          : "No search results. Try a shorter product name, or paste the product URL.",
      };
    }
  }

  const candidates: Candidate[] = [];
  for (const [i, pdp] of pdpUrls.entries()) {
    if (i > 0) await sleep(1500 + Math.random() * 1500);
    log(`Reading product page ${i + 1}/${pdpUrls.length}`);
    try {
      const col = parsePdp(await client.getHtml(pdp));
      for (const c of col.colorways) candidates.push(toCandidate(c, col, url ? 100 : scoreColorway(c, col, q)));
    } catch (err) {
      log(`skipped ${pdp}: ${(err as Error).message}`);
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  // A search result page carries its whole collection; for a keyword query, drop the
  // unrelated colorways (score 0) whenever something actually matched.
  const relevant = candidates.some((c) => c.score > 0) ? candidates.filter((c) => c.score > 0) : candidates;
  return { kind: "colorways", query: q, candidates: relevant };
}

const query = process.argv.slice(2).join(" ");
if (!query.trim()) {
  process.stderr.write("usage: lookup.ts <keyword | url | sku | productId>\n");
  process.exit(2);
}

lookup(query)
  .then((out) => process.stdout.write(JSON.stringify(out) + "\n"))
  .catch((err) => {
    process.stdout.write(JSON.stringify({ kind: "error", query, error: (err as Error).message }) + "\n");
    process.exit(1);
  });
