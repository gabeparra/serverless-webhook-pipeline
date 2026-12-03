import assert from "node:assert/strict";
import { test } from "node:test";
import { EVENT_SOURCE, publishEvent } from "../../src/lib/publisher.mjs";
import { fakeClient } from "./fakes.mjs";

const event = {
  eventId: "evt-1",
  source: "acme",
  shipmentId: "TRK-1",
  type: "shipment.exception",
  occurredAt: "2026-12-03T10:00:00.000Z",
  correlationId: "corr-0001",
};

test("publishes one entry whose detail-type is the event type", async () => {
  const eventBridge = fakeClient(() => ({ FailedEntryCount: 0, Entries: [{ EventId: "1" }] }));
  await publishEvent(eventBridge, "bus", { ...event, publishedAt: "ignored" });

  const [entry] = eventBridge.calls[0].input.Entries;
  assert.equal(eventBridge.calls[0].name, "PutEventsCommand");
  assert.equal(entry.EventBusName, "bus");
  assert.equal(entry.Source, EVENT_SOURCE);
  assert.equal(entry.DetailType, "shipment.exception");
  assert.deepEqual(JSON.parse(entry.Detail), event);
});

test("throws when PutEvents reports a failed entry in an otherwise successful response", async () => {
  const eventBridge = fakeClient(() => ({
    FailedEntryCount: 1,
    Entries: [{ ErrorCode: "ThrottlingException", ErrorMessage: "Rate exceeded" }],
  }));
  await assert.rejects(
    publishEvent(eventBridge, "bus", event),
    /ThrottlingException: Rate exceeded/,
  );
});
