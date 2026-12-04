import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { applyEvent, orderKey, statusOf } from "../../src/lib/shipment-state.mjs";
import { awsError, fakeClient } from "./fakes.mjs";

const event = (overrides = {}) => ({
  eventId: "evt-1",
  source: "acme",
  shipmentId: "TRK-1",
  type: "shipment.in_transit",
  occurredAt: "2026-12-03T10:00:00.000Z",
  correlationId: "corr-0001",
  ...overrides,
});

test("statusOf drops the shipment prefix", () => {
  assert.equal(statusOf("shipment.picked_up"), "picked_up");
});

test("a later timestamp outranks an earlier one whatever the status", () => {
  const delivered = event({ type: "shipment.delivered", occurredAt: "2026-12-03T10:00:00.000Z" });
  const inTransit = event({ type: "shipment.in_transit", occurredAt: "2026-12-03T10:00:00.001Z" });
  assert.ok(orderKey(delivered) < orderKey(inTransit));
});

test("at the same timestamp the later lifecycle status outranks the earlier one", () => {
  const pickedUp = event({ eventId: "evt-z", type: "shipment.picked_up" });
  const inTransit = event({ eventId: "evt-a", type: "shipment.in_transit" });
  assert.ok(orderKey(pickedUp) < orderKey(inTransit));
});

test("at the same timestamp and status the event id decides", () => {
  assert.ok(orderKey(event({ eventId: "evt-a" })) < orderKey(event({ eventId: "evt-b" })));
});

test("applyEvent sends one conditional update that also maintains the status index keys", async () => {
  const doc = fakeClient();
  const result = await applyEvent(doc, "table", event({ location: "Orlando, FL" }));

  assert.deepEqual(result, { applied: true });
  assert.equal(doc.calls.length, 1);
  const { name, input } = doc.calls[0];
  assert.equal(name, "UpdateCommand");
  assert.deepEqual(input.Key, { PK: "SHIPMENT#acme#TRK-1", SK: "STATE" });
  assert.equal(input.ConditionExpression, "attribute_not_exists(PK) OR orderKey < :orderKey");
  assert.equal(input.ExpressionAttributeValues[":orderKey"], "2026-12-03T10:00:00.000Z#3#evt-1");
  assert.equal(input.ExpressionAttributeValues[":indexPk"], "STATUS#in_transit");
  assert.equal(input.ExpressionAttributeValues[":indexSk"], "2026-12-03T10:00:00.000Z#acme#TRK-1");
  assert.match(input.UpdateExpression, /#location = :location/);
});

test("applyEvent removes the location when the newest event has none", async () => {
  const doc = fakeClient();
  await applyEvent(doc, "table", event());
  const { input } = doc.calls[0];
  assert.match(input.UpdateExpression, / REMOVE #location$/);
  assert.equal(":location" in input.ExpressionAttributeValues, false);
});

test("applyEvent treats a failed condition as 'not newer', not as an error", async () => {
  const doc = fakeClient(() => {
    throw awsError("ConditionalCheckFailedException");
  });
  assert.deepEqual(await applyEvent(doc, "table", event()), { applied: false });
});

test("applyEvent lets every other DynamoDB error through so the message is retried", async () => {
  const doc = fakeClient(() => {
    throw awsError("ProvisionedThroughputExceededException");
  });
  await assert.rejects(applyEvent(doc, "table", event()), {
    name: "ProvisionedThroughputExceededException",
  });
});

/**
 * A one-item table that evaluates the update's condition the way DynamoDB does. The
 * integration tests prove the same behaviour against DynamoDB itself; this checks that the
 * order key makes the outcome independent of delivery order.
 */
function fakeStateTable() {
  let item;
  return {
    read: () => item,
    async send(command) {
      const values = command.input.ExpressionAttributeValues;
      if (item && !(item.orderKey < values[":orderKey"])) {
        throw awsError("ConditionalCheckFailedException");
      }
      item = {
        orderKey: values[":orderKey"],
        status: values[":status"],
        lastEventId: values[":eventId"],
        version: (item?.version ?? 0) + 1,
      };
      return {};
    },
  };
}

/**
 * A shuffle that can be repeated: each item is sorted by a hash of the seed and its position.
 * Every seed gives a different order, and a failing seed gives the same order again.
 * Math.random cannot be seeded, so it could not reproduce a failure.
 */
function shuffled(items, seed) {
  const sortKey = (index) => createHash("sha256").update(`${seed}:${index}`).digest("hex");
  return items
    .map((item, index) => ({ item, key: sortKey(index) }))
    .sort((a, b) => (a.key < b.key ? -1 : 1))
    .map(({ item }) => item);
}

test("any delivery order, with duplicates, ends in the same state", async () => {
  const events = [
    event({ eventId: "e1", type: "shipment.created", occurredAt: "2026-12-01T08:00:00.000Z" }),
    event({ eventId: "e2", type: "shipment.picked_up", occurredAt: "2026-12-01T15:00:00.000Z" }),
    event({ eventId: "e3", type: "shipment.in_transit", occurredAt: "2026-12-01T15:00:00.000Z" }),
    event({ eventId: "e4", type: "shipment.exception", occurredAt: "2026-12-02T09:30:00.000Z" }),
    event({ eventId: "e5", type: "shipment.in_transit", occurredAt: "2026-12-02T16:00:00.000Z" }),
    event({ eventId: "e6", type: "shipment.delivered", occurredAt: "2026-12-03T10:00:00.000Z" }),
    event({ eventId: "e7", type: "shipment.delivered", occurredAt: "2026-12-03T10:00:00.000Z" }),
  ];
  const deliveries = [...events, ...events, ...events.slice(2, 5)];

  for (let seed = 1; seed <= 200; seed++) {
    const table = fakeStateTable();
    for (const delivery of shuffled(deliveries, seed)) {
      await applyEvent(table, "table", delivery);
    }
    const state = table.read();
    assert.equal(state.lastEventId, "e7", `seed ${seed}`);
    assert.equal(state.status, "delivered", `seed ${seed}`);
    assert.ok(state.version <= events.length, `seed ${seed}: duplicates must not apply`);
  }
});
