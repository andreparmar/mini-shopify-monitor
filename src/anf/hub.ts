// Live objects the monitor loops own, shared with the Discord bot: the signed-in A&F account
// (ONE per session — two copies of one session would step on each other's cookies), the deal
// hunter's memory, and the restock loop's latest data. Read-only for the bot except the
// account's addToBag.

import { AnfAccount, decodeSession, readAccountCredentials, readAccountSession } from "./account";
import type { AnfCollection } from "./types";

let account: AnfAccount | null = null;
let accountWhyNot = "no A&F sign-in on the server";

export function registerAccount(a: AnfAccount | null, whyNot?: string): void {
  if (a) account = a;
  if (whyNot) accountWhyNot = whyNot;
}

// The shared account, created on first use if the monitor didn't make one (auto-cart off).
export function sharedAccount(): { account: AnfAccount | null; whyNot: string } {
  if (account) return { account, whyNot: "" };
  const creds = readAccountCredentials();
  const raw = readAccountSession();
  let saved;
  try {
    saved = raw ? decodeSession(raw) : undefined;
  } catch (err) {
    return { account: null, whyNot: `the saved A&F session is unreadable (${(err as Error).message})` };
  }
  if (!creds && !saved) return { account: null, whyNot: accountWhyNot };
  account = new AnfAccount(creds, saved);
  return { account, whyNot: "" };
}

// The deal hunter's in-memory state (see deals.ts DealsState) — for /deals best and /status.
let dealsState: (() => any) | null = null;
export function registerDealsState(get: () => any): void {
  dealsState = get;
}
export function getDealsState(): any | null {
  return dealsState ? dealsState() : null;
}

// Latest restock-loop collection per watched product page.
export const latestWatchData = new Map<string, { col: AnfCollection; at: number }>();

// Last moment each loop finished a check, for /status.
export const lastCheck: Record<string, number> = {};
