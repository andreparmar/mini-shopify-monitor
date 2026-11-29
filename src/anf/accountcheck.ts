// Live check of auto-cart against your real A&F account.
//
//   npm run anf-account                       sign in (ANF_EMAIL / ANF_PASSWORD), list your bag (changes nothing)
//   npm run anf-account -- roundtrip          + add 1 cheap in-stock control item, confirm it's in the
//                                               bag, then remove exactly that line again
//   npm run anf-account -- export             sign in HERE and print the session for the server
//                                               (cli.py stores it as ANF_SESSION — never shown on screen)
//   npm run anf-account -- session            use ONLY the saved session (ANF_SESSION, no password):
//                                               confirm it's signed in, list the bag (changes nothing)
//   npm run anf-account -- session-roundtrip  same, + the add/remove control-item test
//   (roundtrip modes take an optional other size of the control tee: … roundtrip 665161706)
//
// Prints one JSON line last ({"kind":"ok"|"error",...}) for cli.py.

import { AnfAccount, decodeSession, readAccountCredentials, readAccountSession } from "./account";
import { loadDotEnv } from "./discordtest";
import { CONTROL_PDP_URL, CONTROL_SKU } from "./storecheck";

async function roundtrip(account: AnfAccount, before: Set<string>, sku: string): Promise<Record<string, unknown>> {
  console.error(`  Adding 1 × control item (Classic Essential Tee, SKU ${sku})…`);
  const [outcome] = await account.addToBag([sku], CONTROL_PDP_URL, 1);
  if (outcome.status === "failed") throw new Error(`add failed: ${outcome.reason}`);
  if (outcome.status === "already") {
    console.error("  ✓ Control item was already in your bag — dedupe works; leaving your bag untouched");
    return { roundtrip: "already-in-bag" };
  }
  const after = await account.bag();
  const added = after.filter((l) => l.shortSku === sku && !before.has(l.orderItemId));
  if (added.length === 0) throw new Error("A&F said added, but the item isn't in the bag");
  console.error(`  ✓ Added — it's in your bag now (open the site on your phone to see it)`);

  const again = await account.addToBag([sku], CONTROL_PDP_URL, 1);
  console.error(`  ✓ Second add → "${again[0].status}" (must be "already": restocks never stack duplicates)`);

  for (const l of added) await account.removeLine(l.orderItemId);
  const final = await account.bag();
  if (final.some((l) => added.some((a) => a.orderItemId === l.orderItemId))) {
    throw new Error("couldn't remove the control item — remove it from your bag by hand");
  }
  console.error("  ✓ Removed it again — your bag is back to how it was");
  return { roundtrip: "added-and-removed", secondAdd: again[0].status };
}

async function main() {
  loadDotEnv();
  const mode = process.argv[2] ?? "";
  const sessionMode = mode.startsWith("session");

  let account: AnfAccount;
  const t0 = Date.now();
  if (sessionMode) {
    const raw = readAccountSession();
    if (!raw) throw new Error("ANF_SESSION not found in env or .env — make one with: npm run anf-account -- export");
    const saved = decodeSession(raw);
    account = new AnfAccount(null, saved); // no password: proves the session alone works
    console.error(`  Using the saved session (account ${saved.userId}, saved ${new Date(saved.savedAt).toISOString()})`);
    if (!(await account.isSignedIn())) throw new Error("A&F says the saved session is signed out");
    console.error(`  ✓ A&F confirms the saved session is signed in (${Date.now() - t0}ms) — no sign-in call was made`);
  } else {
    const creds = readAccountCredentials();
    if (!creds) throw new Error("ANF_EMAIL / ANF_PASSWORD not found in env or .env — set them in cli.py → A&F watches → A&F account");
    account = new AnfAccount(creds);
    await account.ensureSignedIn();
    console.error(`  ✓ Signed in as account ${account.userId} (${Date.now() - t0}ms) — A&F confirms the session is signed in`);
  }

  if (mode === "export") {
    console.log(JSON.stringify({ kind: "ok", userId: account.userId, session: account.exportSession() }));
    return;
  }

  const bag = await account.bag();
  console.error(`  ✓ Your bag: ${bag.length ? "" : "empty"}`);
  for (const l of bag) console.error(`      • ${l.name} — ${l.size}, ${l.color} ×${l.quantity}`);

  if (mode === "roundtrip" || mode === "session-roundtrip") {
    const res = await roundtrip(account, new Set(bag.map((l) => l.orderItemId)), process.argv[3] || CONTROL_SKU);
    console.log(JSON.stringify({ kind: "ok", ...res }));
    return;
  }
  console.log(JSON.stringify({ kind: "ok", userId: account.userId, bagLines: bag.length }));
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`  ✗ ${(err as Error).message}`);
    console.log(JSON.stringify({ kind: "error", error: (err as Error).message }));
    process.exit(1);
  });
}
