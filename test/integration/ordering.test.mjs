import assert from "node:assert/strict";
import { test } from "node:test";
import {
  eventually,
  minutesAgo,
  postWebhook,
  shipmentEvent,
  stateOf,
  unique,
  workerLog,
} from "./helpers.mjs";

/** Resolves once the worker has logged an outcome for the event, and returns that entry. */
const handledByWorker = (eventId, since) =>
  eventually(`the worker to handle ${eventId}`, async () =>
    (await workerLog(since)).find((entry) => entry.eventId === eventId && "applied" in entry),
  );

test("an older event that arrives late does not overwrite newer state", async () => {
  const since = Date.now();
  const shipmentId = unique("TRK");
  const delivered = shipmentEvent({
    shipmentId,
    type: "shipment.delivered",
    occurredAt: minutesAgo(5),
    location: "Tampa, FL",
  });
  const inTransit = shipmentEvent({
    shipmentId,
    type: "shipment.in_transit",
    occurredAt: minutesAgo(90),
    location: "Ocala, FL",
  });

  assert.equal((await postWebhook("acme", delivered)).status, 202);
  await stateOf("acme", shipmentId, (state) => state.status === "delivered");

  assert.equal((await postWebhook("acme", inTransit)).status, 202);
  const outcome = await handledByWorker(inTransit.eventId, since);
  assert.equal(outcome.applied, false);

  const shipment = await stateOf("acme", shipmentId);
  assert.equal(shipment.state.status, "delivered");
  assert.equal(shipment.state.lastEventId, delivered.eventId);
  assert.equal(shipment.state.location, "Tampa, FL");
  assert.equal(shipment.state.version, 1);
  assert.deepEqual(
    shipment.events.map((event) => event.type),
    ["shipment.in_transit", "shipment.delivered"],
    "the late event is still in the history, in carrier time order",
  );
});

test("events that arrive in carrier order each advance the state", async () => {
  const shipmentId = unique("TRK");
  const steps = [
    ["shipment.created", 60],
    ["shipment.picked_up", 45],
    ["shipment.in_transit", 30],
    ["shipment.exception", 20],
    ["shipment.in_transit", 10],
    ["shipment.delivered", 1],
  ];

  for (const [type, minutes] of steps) {
    const event = shipmentEvent({ shipmentId, type, occurredAt: minutesAgo(minutes) });
    assert.equal((await postWebhook("acme", event)).status, 202);
    await stateOf("acme", shipmentId, (state) => state.lastEventId === event.eventId);
  }

  const shipment = await stateOf("acme", shipmentId);
  assert.equal(shipment.state.status, "delivered");
  assert.equal(shipment.state.version, steps.length);
  assert.equal(shipment.events.length, steps.length);
});

test("two events with the same timestamp end in the same state in either arrival order", async () => {
  const since = Date.now();
  const occurredAt = minutesAgo(10);

  for (const order of [
    ["shipment.picked_up", "shipment.in_transit"],
    ["shipment.in_transit", "shipment.picked_up"],
  ]) {
    const shipmentId = unique("TRK");
    for (const type of order) {
      const event = shipmentEvent({ shipmentId, type, occurredAt });
      assert.equal((await postWebhook("acme", event)).status, 202);
      await handledByWorker(event.eventId, since);
    }
    const shipment = await stateOf("acme", shipmentId);
    assert.equal(shipment.state.status, "in_transit", `arrival order: ${order.join(", ")}`);
  }
});
