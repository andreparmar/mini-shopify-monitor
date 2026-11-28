// Live check of auto-cart against your real A&F account (ANF_EMAIL / ANF_PASSWORD from env or .env).
//
//   npm run anf-account                 sign in, confirm signed in, list your bag (changes nothing)
//   npm run anf-account -- roundtrip    + add 1 of a cheap in-stock control item, confirm it's in
//                                         the bag, then remove exactly that line again
//
// Prints one JSON line last ({"kind":"ok"|"error",...}) for cli.py.

import { AnfAccount, readAccountCredentials } from "./account";
import { loadDotEnv } from "./discordtest";
import { CONTROL_PDP_URL, CONTROL_SKU } from "./storecheck";

async function main() {
  loadDotEnv();
  const creds = readAccountCredentials();
  if (!creds) throw new Error("ANF_EMAIL / ANF_PASSWORD not found in env or .env — set them in cli.py → A&F watches → A&F account");

  const account = new AnfAccount(creds);
  const t0 = Date.now();
  await account.ensureSignedIn();
  console.error(`  ✓ Signed in as account ${account.userId} (${Date.now() - t0}ms) — A&F confirms the session is signed in`);

  const bag = await account.bag();
  console.error(`  ✓ Your bag: ${bag.length ? "" : "empty"}`);
  for (const l of bag) console.error(`      • ${l.name} — ${l.size}, ${l.color} ×${l.quantity}`);

  if (process.argv[2] !== "roundtrip") {
    console.log(JSON.stringify({ kind: "ok", userId: account.userId, bagLines: bag.length }));
    return;
  }

  console.error(`  Adding 1 × control item (Classic Essential Tee, SKU ${CONTROL_SKU})…`);
  const before = new Set(bag.map((l) => l.orderItemId));
  const [outcome] = await account.addToBag([CONTROL_SKU], CONTROL_PDP_URL, 1);
  if (outcome.status === "failed") throw new Error(`add failed: ${outcome.reason}`);
  if (outcome.status === "already") {
    console.error("  ✓ Control item was already in your bag — dedupe works; leaving your bag untouched");
    console.log(JSON.stringify({ kind: "ok", roundtrip: "already-in-bag" }));
    return;
  }
  const after = await account.bag();
  const added = after.filter((l) => l.shortSku === CONTROL_SKU && !before.has(l.orderItemId));
  if (added.length === 0) throw new Error("A&F said added, but the item isn't in the bag");
  console.error(`  ✓ Added — it's in your bag now (open the site on your phone to see it)`);

  const again = await account.addToBag([CONTROL_SKU], CONTROL_PDP_URL, 1);
  console.error(`  ✓ Second add → "${again[0].status}" (must be "already": restocks never stack duplicates)`);

  for (const l of added) await account.removeLine(l.orderItemId);
  const final = await account.bag();
  const left = final.filter((l) => added.some((a) => a.orderItemId === l.orderItemId));
  if (left.length) throw new Error("couldn't remove the control item — remove it from your bag by hand");
  console.error("  ✓ Removed it again — your bag is back to how it was");
  console.log(JSON.stringify({ kind: "ok", roundtrip: "added-and-removed", secondAdd: again[0].status }));
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`  ✗ ${(err as Error).message}`);
    console.log(JSON.stringify({ kind: "error", error: (err as Error).message }));
    process.exit(1);
  });
}
