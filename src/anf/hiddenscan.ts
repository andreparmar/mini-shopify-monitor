// Scans A&F men's departments for HIDDEN colorways — sold-out colors A&F removes from the
// site (and from search) but that still exist in the product family, like Home Alone.
//
//   npm run anf-hidden                 scan (resumes automatically if stopped)
//   npm run anf-hidden -- --fresh      start over
//   npm run anf-hidden -- --limit 20   only check the first 20 families (quick test)
//   npm run anf-hidden -- --depts mens-graphic-tees-tops,mens-hoodies-and-sweatshirts-tops --name sweats-graphics
//                                       just those categories (reuses families the full scan already checked)
//
// Run it from your Mac, not the server: it uses a different IP than the live monitor, so a
// scan can never put the monitor at risk. Paced ~3-5s per request; stops on any 429/403.
// Output: data/anf-hidden-mens.txt (readable) + .json (progress / full data).

import fs from "fs";
import path from "path";
import { AnfBlockedError, AnfClient } from "./http";
import { ANF_ORIGIN, parseCategoryMeta, parsePdp } from "./parse";

const ALL_MENS = [
  "mens-tops--1", "mens-bottoms--1", "mens-coats-and-jackets", "mens-sweatshirts-and-sweatpants",
  "mens-activewear", "mens-accessories", "mens-shoes", "mens-swim", "mens-sleep", "mens-underwear",
  "mens-suits", "mens-clearance",
];
const ROWS = 90;
const BFF = "/api/bff/product?storeId=10051&catalogId=10901&langId=-1&brand=anf&store=a-us&country=US&urlRoot=/shop/us&currency=USD";
const DRE = { module: "pdp", view: "pdp", target: "product-mfe", mode: "page" };
const FAMILY_QUERY = `query CollectionSpecific($collectionId: String!, $productId: String!, $categoryId: String, $faceout: String) {
  collection(collectionId: $collectionId, productId: $productId, faceout: $faceout, categoryId: $categoryId) {
    collectionApiSuccess
    collection { products { productId } skus { productId inventory } }
  }
}`;

interface Family { collectionId: string; productId: string; name: string; pdpUrl: string; dept: string }
interface HiddenColorway {
  name: string; color: string; productId: string; collectionId: string; itemNo: string;
  pdpUrl: string; imageUrl: string; price: string; onlineUnits: number;
  sizes: Array<{ label: string; shortSku: string; inventory: number }>;
  familyName: string; dept: string;
}
interface Progress {
  startedAt: string; deptsDone: string[]; families: Record<string, Family>;
  checked: Record<string, number>; // collectionId -> hidden count
  hidden: HiddenColorway[];
}

const argv = process.argv.slice(2);
const argVal = (flag: string) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
const DEPARTMENTS = argVal("--depts")?.split(",").map((d) => d.trim()).filter(Boolean) ?? ALL_MENS;
const NAME = (argVal("--name") ?? "mens").replace(/[^a-z0-9-]/gi, "");
const OUT_JSON = path.join(process.cwd(), "data", `anf-hidden-${NAME}.json`);
const OUT_TXT = path.join(process.cwd(), "data", `anf-hidden-${NAME}.txt`);
const FULL_JSON = path.join(process.cwd(), "data", "anf-hidden-mens.json"); // reuse cache for targeted scans
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pace = () => sleep(3000 + Math.random() * 2000); // ~3-5 s, never a fixed rhythm

// Retry network blips (connection reset, timeout) with growing pauses. A real block
// (429/403/challenge = AnfBlockedError) is never retried — the scan stops immediately.
async function withRetry<T>(what: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof AnfBlockedError || attempt >= 3) throw err;
      const wait = 15_000 * attempt;
      console.log(`  network hiccup on ${what} (${(err as Error).message.split("\n")[0].slice(0, 80)}) — retrying in ${wait / 1000}s`);
      await sleep(wait);
    }
  }
}

function load(fresh: boolean): Progress {
  if (!fresh && fs.existsSync(OUT_JSON)) return JSON.parse(fs.readFileSync(OUT_JSON, "utf-8"));
  return { startedAt: new Date().toISOString(), deptsDone: [], families: {}, checked: {}, hidden: [] };
}

function save(p: Progress): void {
  fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
  fs.writeFileSync(OUT_JSON, JSON.stringify(p, null, 1));
  const rows = [...p.hidden].sort((a, b) => b.onlineUnits - a.onlineUnits || a.name.localeCompare(b.name));
  const lines = [
    `A&F ${NAME} — hidden colorways (sold out / removed from the site) · categories: ${DEPARTMENTS.join(", ")}`,
    `${rows.length} found across ${Object.keys(p.checked).length} product families checked (scan started ${p.startedAt})`,
    "",
  ];
  for (const h of rows) {
    const stock = h.onlineUnits > 0 ? `${h.onlineUnits} units online (!)` : "sold out online";
    lines.push(`• ${h.name} — ${h.color}   ${h.price}   [${stock}]`);
    lines.push(`    family: ${h.familyName} · ${h.dept} · item #${h.itemNo}`);
    lines.push(`    sizes: ${h.sizes.map((s) => `${s.label.replace(" X ", " ")}${s.inventory > 0 ? `=${s.inventory}` : ""}`).join(", ")}`);
    lines.push(`    watch it: ${h.pdpUrl}`);
    lines.push("");
  }
  fs.writeFileSync(OUT_TXT, lines.join("\n"));
}

async function main() {
  const fresh = argv.includes("--fresh");
  const limit = argVal("--limit") ? Number(argVal("--limit")) : Infinity;
  const p = load(fresh);
  // A targeted scan reuses families the full men's scan already checked — no repeat requests.
  const cache: Progress | null = NAME !== "mens" && fs.existsSync(FULL_JSON) ? JSON.parse(fs.readFileSync(FULL_JSON, "utf-8")) : null;
  const client = new AnfClient();

  try {
    // 1) Families from men's departments (de-duplicated by product family).
    for (const dept of DEPARTMENTS) {
      if (p.deptsDone.includes(dept)) continue;
      const base = `${ANF_ORIGIN}/shop/us/${dept}`;
      const first = parseCategoryMeta(await withRetry(dept, () => client.getHtml(base)));
      const pages = Math.max(1, first.totalPages);
      const seenFirstIds = new Set(first.products.map((x) => x.productId));
      let added = 0;
      const addAll = (list: typeof first.products) => {
        for (const pr of list) {
          if (!pr.collectionId || p.families[pr.collectionId]) continue;
          p.families[pr.collectionId] = { collectionId: pr.collectionId, productId: pr.productId, name: pr.name, pdpUrl: pr.pdpUrl, dept };
          added++;
        }
      };
      addAll(first.products);
      for (let page = 2; page <= pages; page++) {
        await pace();
        const meta = parseCategoryMeta(await client.getHtml(`${base}?rows=${ROWS}&start=${(page - 1) * ROWS}`));
        if (meta.products.length && meta.products.every((x) => seenFirstIds.has(x.productId))) {
          console.log(`  ${dept}: paging not supported by this URL form — using page 1 only`);
          break;
        }
        addAll(meta.products);
      }
      p.deptsDone.push(dept);
      save(p);
      console.log(`[categories] ${dept}: ${first.totalCount} products, ${pages} page(s), +${added} new families (total ${Object.keys(p.families).length})`);
      await pace();
    }

    // 2) Each family: backend query → hidden colorway ids → page read only if any are hidden.
    let reused = 0;
    for (const f of Object.values(p.families)) {
      if (p.checked[f.collectionId] !== undefined || !cache || cache.checked[f.collectionId] === undefined) continue;
      p.checked[f.collectionId] = cache.checked[f.collectionId];
      p.hidden.push(...cache.hidden.filter((h) => h.collectionId === f.collectionId).map((h) => ({ ...h, dept: f.dept })));
      reused++;
    }
    if (reused) {
      console.log(`[families] reused ${reused} already-checked families from the full men's scan`);
      save(p);
    }
    const todo = Object.values(p.families).filter((f) => p.checked[f.collectionId] === undefined).slice(0, limit);
    console.log(`[families] ${todo.length} to check (${Object.keys(p.checked).length} already done) — ~${Math.round((todo.length * 4.5) / 60)} min+`);
    let n = 0;
    for (const f of todo) {
      n++;
      const json = await withRetry(f.name, () =>
        client.postGraphql(
          BFF,
          { operationName: "CollectionSpecific", variables: { collectionId: f.collectionId, productId: f.productId, faceout: "model" }, query: FAMILY_QUERY },
          f.pdpUrl, DRE
        )
      );
      const col = json?.data?.collection?.collection;
      if (!col) {
        console.log(`  [${n}/${todo.length}] ${f.name}: no data (${json?.errors?.[0]?.message ?? "empty"}) — skipped`);
        p.checked[f.collectionId] = 0;
        save(p);
        await pace();
        continue;
      }
      const visible = new Set((col.products ?? []).map((x: any) => String(x.productId)));
      const hiddenIds = [...new Set((col.skus ?? []).map((s: any) => String(s.productId)))].filter((id) => !visible.has(id as string)) as string[];

      if (hiddenIds.length) {
        await pace();
        const page = parsePdp(await withRetry(f.name, () => client.getHtml(f.pdpUrl)));
        for (const id of hiddenIds) {
          const cw = page.colorways.find((c) => c.productId === id);
          const skus = page.skus.filter((s) => s.productId === id);
          if (!cw || skus.length === 0) continue;
          p.hidden.push({
            name: cw.name, color: cw.color, productId: id, collectionId: f.collectionId,
            itemNo: cw.kicId.replace(/^KIC_/, ""), pdpUrl: cw.pdpUrl, imageUrl: cw.imageUrl,
            price: skus[0].price, onlineUnits: skus.reduce((a, s) => a + s.inventory, 0),
            sizes: skus.map((s) => ({ label: s.label, shortSku: s.shortSku, inventory: s.inventory })),
            familyName: f.name, dept: f.dept,
          });
        }
        console.log(`  [${n}/${todo.length}] ${f.name}: ${hiddenIds.length} hidden → ${hiddenIds.map((id) => page.colorways.find((c) => c.productId === id)?.name ?? id).join(", ")}`);
      } else if (n % 25 === 0) {
        console.log(`  [${n}/${todo.length}] … ${p.hidden.length} hidden colorways so far`);
      }
      p.checked[f.collectionId] = hiddenIds.length;
      save(p);
      await pace();
    }
    console.log(`\nDone: ${p.hidden.length} hidden colorways in ${Object.keys(p.checked).length} families.\nOpen: ${OUT_TXT}`);
  } catch (err) {
    save(p);
    if (err instanceof AnfBlockedError) {
      console.error(`\nSTOPPED SAFELY — A&F answered ${err.status} (${err.message}). Progress saved; wait a while, then rerun to resume.`);
    } else {
      console.error(`\nStopped: ${(err as Error).message}. Progress saved — rerun to resume.`);
    }
    process.exit(1);
  }
}

main();
