// Discord signs every interaction it sends us (Ed25519 over timestamp + raw body, with the
// application's public "verify_key"). Anything that doesn't verify is refused — the
// interactions URL is public, so this is what makes a click provably from Discord.

import crypto from "crypto";

const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex"); // DER header for a raw Ed25519 key

export function publicKeyFromHex(hex: string): crypto.KeyObject {
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(hex, "hex")]), format: "der", type: "spki" });
}

export function verifyDiscordRequest(key: crypto.KeyObject, signatureHex: string | undefined, timestamp: string | undefined, rawBody: Buffer): boolean {
  if (!signatureHex || !timestamp || !/^[0-9a-f]{128}$/i.test(signatureHex)) return false;
  // Replays: Discord's timestamp is seconds; anything older than 5 minutes is refused.
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false;
  try {
    return crypto.verify(null, Buffer.concat([Buffer.from(timestamp), rawBody]), key, Buffer.from(signatureHex, "hex"));
  } catch {
    return false;
  }
}
