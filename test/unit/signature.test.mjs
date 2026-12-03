import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { verifySignature } from "../../src/lib/signature.mjs";

// Known answer computed outside this code base:
//   printf '%s' '1796270400.<BODY>' | openssl dgst -sha256 -hmac 'unit-test-secret'
const SECRET = "unit-test-secret";
const TIMESTAMP = "1796270400";
const BODY =
  '{"eventId":"evt-1","shipmentId":"TRK-1","type":"shipment.created","occurredAt":"2026-12-03T04:00:00Z"}';
const SIGNATURE = "sha256=995efdc27c63048b3a6a2ccd43dd509ea4ca20af1be3f9fc3f9108db5066183e";

const verify = (overrides = {}) =>
  verifySignature({
    secrets: [SECRET],
    timestamp: TIMESTAMP,
    signature: SIGNATURE,
    rawBody: BODY,
    nowSeconds: Number(TIMESTAMP) + 10,
    toleranceSeconds: 300,
    ...overrides,
  });

const sign = (secret, timestamp, body) =>
  `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;

test("accepts a signature that matches the openssl known answer", () => {
  assert.deepEqual(verify(), { ok: true });
});

test("rejects a body that differs by one character", () => {
  assert.deepEqual(verify({ rawBody: BODY.replace("TRK-1", "TRK-2") }), {
    ok: false,
    reason: "signature_mismatch",
  });
});

test("rejects a signature made with another secret", () => {
  assert.equal(
    verify({ signature: sign("other-secret", TIMESTAMP, BODY) }).reason,
    "signature_mismatch",
  );
});

test("rejects a valid signature presented with a different timestamp", () => {
  // The timestamp is part of what is signed, so a captured request cannot be re-dated.
  assert.equal(verify({ timestamp: String(Number(TIMESTAMP) + 5) }).reason, "signature_mismatch");
});

test("rejects a missing signature or one without the sha256= scheme", () => {
  assert.equal(verify({ signature: undefined }).reason, "malformed_signature");
  assert.equal(
    verify({ signature: SIGNATURE.slice("sha256=".length) }).reason,
    "malformed_signature",
  );
});

test("rejects a truncated or non-hex signature without throwing", () => {
  assert.equal(verify({ signature: SIGNATURE.slice(0, -2) }).reason, "signature_mismatch");
  assert.equal(verify({ signature: "sha256=not-hex-at-all" }).reason, "signature_mismatch");
  assert.equal(verify({ signature: "sha256=" }).reason, "signature_mismatch");
});

test("rejects a missing or non-numeric timestamp", () => {
  assert.equal(verify({ timestamp: undefined }).reason, "malformed_timestamp");
  assert.equal(verify({ timestamp: "2026-12-03T04:00:00Z" }).reason, "malformed_timestamp");
  assert.equal(verify({ timestamp: "-5" }).reason, "malformed_timestamp");
});

test("accepts a timestamp at the edge of the replay window and rejects one past it", () => {
  assert.deepEqual(verify({ nowSeconds: Number(TIMESTAMP) + 300 }), { ok: true });
  assert.deepEqual(verify({ nowSeconds: Number(TIMESTAMP) + 301 }), {
    ok: false,
    reason: "stale_timestamp",
  });
});

test("rejects a timestamp too far in the future", () => {
  assert.equal(verify({ nowSeconds: Number(TIMESTAMP) - 301 }).reason, "stale_timestamp");
});

test("reports a bad signature before a stale timestamp", () => {
  const result = verify({ signature: sign("other-secret", TIMESTAMP, BODY), nowSeconds: 9e9 });
  assert.equal(result.reason, "signature_mismatch");
});

test("accepts the previous secret while a source is rotating", () => {
  assert.deepEqual(verify({ secrets: ["new-secret", SECRET] }), { ok: true });
});

test("rejects every request for a source without secrets", () => {
  assert.equal(verify({ secrets: undefined }).reason, "unknown_source");
  assert.equal(verify({ secrets: [] }).reason, "unknown_source");
});
