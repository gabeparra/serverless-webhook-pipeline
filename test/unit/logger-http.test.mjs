import assert from "node:assert/strict";
import { test } from "node:test";
import { correlationIdOf, json, lowerCaseHeaders, rawBodyOf } from "../../src/lib/http.mjs";
import { createLogger } from "../../src/lib/logger.mjs";

test("the logger writes one JSON line carrying its context and the call's fields", () => {
  const lines = [];
  const log = createLogger({ function: "ingest" }, (line) => lines.push(line));

  log.with({ correlationId: "corr-0001" }).warn("webhook rejected", { reason: "stale" });

  assert.equal(lines.length, 1);
  assert.ok(lines[0].endsWith("\n"));
  assert.equal(lines[0].trimEnd().includes("\n"), false);
  const { time, ...entry } = JSON.parse(lines[0]);
  assert.ok(!Number.isNaN(Date.parse(time)));
  assert.deepEqual(entry, {
    level: "warn",
    message: "webhook rejected",
    function: "ingest",
    correlationId: "corr-0001",
    reason: "stale",
  });
});

test("json builds an API Gateway proxy response", () => {
  assert.deepEqual(json(202, { status: "accepted" }), {
    statusCode: 202,
    headers: { "content-type": "application/json" },
    body: '{"status":"accepted"}',
  });
});

test("lowerCaseHeaders tolerates a request without headers", () => {
  assert.deepEqual(lowerCaseHeaders({ "X-Webhook-Timestamp": "1" }), {
    "x-webhook-timestamp": "1",
  });
  assert.deepEqual(lowerCaseHeaders(null), {});
});

test("rawBodyOf returns the bytes that were signed, decoding base64 when API Gateway used it", () => {
  assert.equal(rawBodyOf({ body: '{"a":1}', isBase64Encoded: false }), '{"a":1}');
  assert.equal(
    rawBodyOf({ body: Buffer.from('{"a":1}').toString("base64"), isBase64Encoded: true }),
    '{"a":1}',
  );
  assert.equal(rawBodyOf({ body: null }), "");
});

test("correlationIdOf keeps a well-formed caller id and replaces anything else", () => {
  assert.equal(
    correlationIdOf({ "x-correlation-id": "order-sync-0001" }, "req-1"),
    "order-sync-0001",
  );
  assert.equal(correlationIdOf({ "x-correlation-id": "short" }, "req-1"), "req-1");
  assert.equal(
    correlationIdOf({ "x-correlation-id": 'bad"\nvalue-with-newline' }, "req-1"),
    "req-1",
  );
  assert.equal(correlationIdOf({}, "req-1"), "req-1");
});
