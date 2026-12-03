import assert from "node:assert/strict";
import { test } from "node:test";
import { parseShipmentEvent, projectRecord } from "../../src/lib/projector.mjs";
import { awsError, capturingLogger, fakeClient } from "./fakes.mjs";

const NOW = new Date("2026-12-03T12:00:00.000Z");
const DETAIL = {
  eventId: "evt-1",
  source: "acme",
  shipmentId: "TRK-1",
  type: "shipment.delivered",
  occurredAt: "2026-12-03T11:00:00.000Z",
  receivedAt: "2026-12-03T11:00:05.000Z",
  correlationId: "corr-0001",
};
// The shape EventBridge delivers to an SQS target.
const envelope = (detail = DETAIL) =>
  JSON.stringify({
    version: "0",
    id: "6f1d7f6e-0000-4000-8000-000000000000",
    "detail-type": detail?.type,
    source: "webhook-pipeline.ingest",
    time: "2026-12-03T11:00:05Z",
    detail,
  });

test("reads the shipment event out of an EventBridge envelope", () => {
  assert.deepEqual(parseShipmentEvent(envelope(), NOW), {
    eventId: "evt-1",
    shipmentId: "TRK-1",
    type: "shipment.delivered",
    occurredAt: "2026-12-03T11:00:00.000Z",
    source: "acme",
    correlationId: "corr-0001",
  });
});

test("falls back to the EventBridge event id when the detail has no correlation id", () => {
  const { correlationId: _dropped, ...detail } = DETAIL;
  assert.equal(
    parseShipmentEvent(envelope(detail), NOW).correlationId,
    "6f1d7f6e-0000-4000-8000-000000000000",
  );
});

test("throws on anything that is not a shipment event", () => {
  assert.throws(() => parseShipmentEvent("not json", NOW), /not JSON/);
  assert.throws(() => parseShipmentEvent("null", NOW), /not a shipment event/);
  assert.throws(() => parseShipmentEvent('{"detail":"text"}', NOW), /not a shipment event/);
  assert.throws(
    () => parseShipmentEvent(envelope({ ...DETAIL, type: "shipment.lost" }), NOW),
    /type must be one of/,
  );
  assert.throws(
    () => parseShipmentEvent(envelope({ ...DETAIL, source: "Not Valid" }), NOW),
    /source is missing or malformed/,
  );
});

test("projectRecord applies the event and logs the outcome with the correlation id", async () => {
  const doc = fakeClient();
  const { log, entries } = capturingLogger();

  await projectRecord(
    { doc, tableName: "table", log, now: () => NOW },
    { messageId: "m1", body: envelope() },
  );

  assert.equal(doc.calls[0].name, "UpdateCommand");
  assert.equal(doc.calls[0].input.Key.PK, "SHIPMENT#acme#TRK-1");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].message, "state updated");
  assert.equal(entries[0].correlationId, "corr-0001");
  assert.equal(entries[0].applied, true);
});

test("projectRecord logs an older or repeated event as ignored and does not throw", async () => {
  const doc = fakeClient(() => {
    throw awsError("ConditionalCheckFailedException");
  });
  const { log, entries } = capturingLogger();

  await projectRecord(
    { doc, tableName: "table", log, now: () => NOW },
    { messageId: "m1", body: envelope() },
  );

  assert.equal(entries[0].message, "event ignored, state is already newer");
  assert.equal(entries[0].applied, false);
});

test("projectRecord throws on a DynamoDB failure so the record is reported as failed", async () => {
  const doc = fakeClient(() => {
    throw awsError("ValidationException");
  });
  const { log } = capturingLogger();
  await assert.rejects(
    projectRecord(
      { doc, tableName: "table", log, now: () => NOW },
      { messageId: "m1", body: envelope() },
    ),
    { name: "ValidationException" },
  );
});
