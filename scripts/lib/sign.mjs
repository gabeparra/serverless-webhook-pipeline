import { createHmac } from "node:crypto";

/** The sender's side of the signature scheme: HMAC-SHA256 over `<timestamp>.<rawBody>`. */
export function signedHeaders(secret, rawBody, timestampSeconds = Math.floor(Date.now() / 1000)) {
  const timestamp = String(timestampSeconds);
  const digest = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return {
    "content-type": "application/json",
    "x-webhook-timestamp": timestamp,
    "x-webhook-signature": `sha256=${digest}`,
  };
}
