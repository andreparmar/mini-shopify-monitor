// cli.py helper: turn any A&F category page link into its category id (the deal hunter's
// unit). Runs on your Mac (product/category PAGES are bot-challenged from the server).
//   node dist/anf/category.js https://www.abercrombie.com/shop/us/mens-jeans-bottoms
// Prints one JSON line: {"id":"…","name":"…","products":N} or {"error":"…"}.

import { AnfClient } from "./http";

export function categoryFromPage(html: string): { id: string; name: string; products: number | null } | null {
  const id = /category\(\{\\?"categoryId\\?":\\?"(\d+)\\?"/.exec(html)?.[1];
  if (!id) return null;
  const title = /<title[^>]*>([^<]+)</i.exec(html)?.[1]?.split("|")[0].replace(/&amp;/g, "&").replace(/&#x27;|&#39;/g, "'").trim();
  const name = title || new RegExp(`"categoryId": ?"${id}"[^{}]*?"name": ?"([^"]+)"`).exec(html)?.[1] || `category ${id}`;
  const total = /"productTotalCount": ?(\d+)/.exec(html)?.[1];
  return { id, name, products: total ? Number(total) : null };
}

async function main(): Promise<void> {
  const raw = (process.argv[2] ?? "").trim();
  let url: URL;
  try {
    url = new URL(raw.startsWith("http") ? raw : `https://www.abercrombie.com${raw.startsWith("/") ? "" : "/shop/us/"}${raw}`);
  } catch {
    return void console.log(JSON.stringify({ error: "that isn't a link" }));
  }
  if (!/(^|\.)abercrombie\.com$/.test(url.hostname)) return void console.log(JSON.stringify({ error: "not an abercrombie.com link" }));
  try {
    const page = await new AnfClient().getPage(url.toString());
    const c = categoryFromPage(page.html);
    console.log(JSON.stringify(c ?? { error: "no product list on that page (pick a category page, not a product)" }));
  } catch (err) {
    console.log(JSON.stringify({ error: (err as Error).message.split("\n")[0] }));
  }
}

if (require.main === module) void main();
