import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { handleWebhook } from "../../src/lib/ingest.mjs";
import { awsError, capturingLogger, fakeClient } from "./fakes.mjs";

const NOW = new Date("2026-12-03T12:00:00.000Z");
const NOW_SECONDS = NOW.getTime() / 1000;
const SECRET = "unit-test-secret";
const PAYLOAD = {
  eventId: "evt-1",
  shipmentId: "TRK-1",
  type: "shipment.in_transit",
  occurredAt: "2026-12-03T11:00:00Z",
};

function request({ body = JSON.stringify(PAYLOAD), source = "acme", secret = SECRET, at } = {}) {
  const timestamp = String(at ?? NOW_SECONDS);
  const digest = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return {
    source,
    rawBody: body,
    correlationId: "corr-0001",
    headers: { "x-webhook-timestamp": timestamp, "x-webhook-signature": `sha256=${digest}` },
  };
}

function setup({ respondDoc, respondBus } = {}) {
  const doc = fakeClient(respondDoc);
  const eventBridge = fakeClient(respondBus ?? (() => ({ FailedEntryCount: 0, Entries: [{}] })));
  const { log, entries } = capturingLogger();
  const deps = {
    doc,
    eventBridge,
    log,
    now: () => NOW,
    getSecrets: async () => new Map([["acme", [SECRET]]]),
    config: { tableName: "table", busName: "bus", replayWindowSeconds: 300 },
  };
  return { deps, doc, eventBridge, entries };
}

const namesOf = (client) => client.calls.map((call) => call.name);

test("a new event is stored, published and marked published, in that order", async () => {
  const { deps, doc, eventBridge } = setup();
  const response = await handleWebhook(deps, request());

  assert.deepEqual(response, {
    status: 202,
    body: { status: "accepted", eventId: "evt-1", correlationId: "corr-0001" },
  });
  assert.deepEqual(namesOf(doc), ["PutCommand", "UpdateCommand"]);
  assert.deepEqual(namesOf(eventBridge), ["PutEventsCommand"]);
  assert.deepEqual(JSON.parse(eventBridge.calls[0].input.Entries[0].Detail), {
    eventId: "evt-1",
    shipmentId: "TRK-1",
    type: "shipment.in_transit",
    occurredAt: "2026-12-03T11:00:00.000Z",
    source: "acme",
    receivedAt: "2026-12-03T12:00:00.000Z",
    correlationId: "corr-0001",
  });
});

test("a bad signature is refused before anything is parsed, stored or published", async () => {
  const { deps, doc, eventBridge, entries } = setup();
  const response = await handleWebhook(deps, request({ secret: "wrong-secret" }));

  assert.deepEqual(response, { status: 401, body: { error: "invalid_signature" } });
  assert.equal(doc.calls.length + eventBridge.calls.length, 0);
  assert.equal(entries[0].reason, "signature_mismatch");
});

test("an unknown source gets the same answer as a bad signature", async () => {
  const { deps, entries } = setup();
  for (const source of ["initech", "constructor", "not a source", undefined]) {
    const response = await handleWebhook(deps, { ...request(), source });
    assert.deepEqual(response, { status: 401, body: { error: "invalid_signature" } });
  }
  assert.deepEqual(new Set(entries.map((entry) => entry.reason)), new Set(["unknown_source"]));
});

test("a validly signed request outside the replay window is refused as stale", async () => {
  const { deps, doc } = setup();
  const response = await handleWebhook(deps, request({ at: NOW_SECONDS - 301 }));
  assert.deepEqual(response, { status: 401, body: { error: "stale_timestamp" } });
  assert.equal(doc.calls.length, 0);
});

test("a signed body that is not JSON is a 400", async () => {
  const { deps, doc } = setup();
  const response = await handleWebhook(deps, request({ body: "{not json" }));
  assert.deepEqual(response, { status: 400, body: { error: "invalid_json" } });
  assert.equal(doc.calls.length, 0);
});

test("a signed payload that fails validation is a 400 that lists the problems", async () => {
  const { deps, doc } = setup();
  const body = JSON.stringify({ ...PAYLOAD, type: "shipment.lost" });
  const response = await handleWebhook(deps, request({ body }));
  assert.equal(response.status, 400);
  assert.equal(response.body.error, "invalid_payload");
  assert.match(response.body.details[0], /^type must be one of/);
  assert.equal(doc.calls.length, 0);
});

const duplicateOf = (stored) => (call) => {
  if (call.name === "PutCommand") throw awsError("ConditionalCheckFailedException");
  if (call.name === "GetCommand") return { Item: { PK: "pk", SK: "sk", ...stored } };
  return {};
};
const STORED = {
  ...PAYLOAD,
  occurredAt: "2026-12-03T11:00:00.000Z",
  source: "acme",
  receivedAt: "2026-12-03T11:59:00.000Z",
  correlationId: "corr-first",
};

test("a duplicate of a published event is acknowledged and not published again", async () => {
  const stored = { ...STORED, publishedAt: "2026-12-03T11:59:01.000Z" };
  const { deps, doc, eventBridge } = setup({ respondDoc: duplicateOf(stored) });

  const response = await handleWebhook(deps, request());

  assert.deepEqual(response, { status: 200, body: { status: "duplicate", eventId: "evt-1" } });
  assert.deepEqual(namesOf(doc), ["PutCommand", "GetCommand"]);
  assert.equal(eventBridge.calls.length, 0);
});

test("a redelivery of a stored but unpublished event publishes the stored copy", async () => {
  const { deps, doc, eventBridge } = setup({ respondDoc: duplicateOf(STORED) });

  const response = await handleWebhook(deps, request());

  assert.deepEqual(response, { status: 200, body: { status: "duplicate", eventId: "evt-1" } });
  assert.deepEqual(namesOf(doc), ["PutCommand", "GetCommand", "UpdateCommand"]);
  assert.deepEqual(JSON.parse(eventBridge.calls[0].input.Entries[0].Detail), STORED);
});

test("a failed publish propagates and leaves the event unmarked, so a retry can publish it", async () => {
  const { deps, doc } = setup({
    respondBus: () => ({
      FailedEntryCount: 1,
      Entries: [{ ErrorCode: "InternalFailure", ErrorMessage: "try again" }],
    }),
  });

  await assert.rejects(handleWebhook(deps, request()), /InternalFailure/);
  assert.deepEqual(namesOf(doc), ["PutCommand"]);
});
