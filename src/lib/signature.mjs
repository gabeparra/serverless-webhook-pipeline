import { createHmac, timingSafeEqual } from "node:crypto";

const SCHEME = "sha256=";

/**
 * Checks `X-Webhook-Signature: sha256=<hex>` against HMAC-SHA256 of `<timestamp>.<rawBody>`.
 *
 * `secrets` is a list so a source can have a current and a previous secret while it rotates.
 * The freshness check runs last on purpose: only a caller who already holds a valid signature
 * is told that the timestamp is the problem.
 */
export function verifySignature({
  secrets,
  timestamp,
  signature,
  rawBody,
  nowSeconds,
  toleranceSeconds,
}) {
  if (!secrets || secrets.length === 0) return rejected("unknown_source");
  if (typeof timestamp !== "string" || !/^\d{1,12}$/.test(timestamp)) {
    return rejected("malformed_timestamp");
  }
  if (typeof signature !== "string" || !signature.startsWith(SCHEME)) {
    return rejected("malformed_signature");
  }

  const provided = Buffer.from(signature.slice(SCHEME.length), "hex");
  const signedPayload = `${timestamp}.${rawBody}`;
  const matches = secrets.some((secret) => {
    const expected = createHmac("sha256", secret).update(signedPayload).digest();
    // timingSafeEqual throws on unequal lengths, and the digest length is public anyway.
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  });
  if (!matches) return rejected("signature_mismatch");

  if (Math.abs(nowSeconds - Number(timestamp)) > toleranceSeconds) {
    return rejected("stale_timestamp");
  }
  return { ok: true };
}

function rejected(reason) {
  return { ok: false, reason };
}
