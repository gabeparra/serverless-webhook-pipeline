import assert from "node:assert/strict";
import { test } from "node:test";
import { getShipment, postWebhook, secrets, shipmentEvent, stateOf } from "./helpers.mjs";

const nowSeconds = () => Math.floor(Date.now() / 1000);

test("a valid signed webhook is accepted and becomes queryable state", async () => {
  const event = shipmentEvent({ location: "Orlando, FL" });

  const response = await postWebhook("acme", event);
  assert.equal(response.status, 202);
  assert.equal(response.body.status, "accepted");
  assert.equal(response.body.eventId, event.eventId);

  const shipment = await stateOf("acme", event.shipmentId);
  assert.equal(shipment.state.status, "in_transit");
  assert.equal(shipment.state.lastEventId, event.eventId);
  assert.equal(shipment.state.lastEventAt, event.occurredAt);
  assert.equal(shipment.state.location, "Orlando, FL");
  assert.equal(shipment.state.version, 1);
  assert.equal(shipment.events.length, 1);
  assert.equal(shipment.events[0].eventId, event.eventId);
  assert.ok(shipment.events[0].publishedAt, "the stored event is marked as published");
});

test("a bad signature is rejected and nothing is stored", async () => {
  const event = shipmentEvent();

  const response = await postWebhook("acme", event, { secret: "not-the-acme-secret" });

  assert.equal(response.status, 401);
  assert.deepEqual(response.body, { error: "invalid_signature" });
  assert.equal((await getShipment("acme", event.shipmentId)).status, 404);
});

test("a body changed after signing is rejected", async () => {
  const event = shipmentEvent();
  const tampered = JSON.stringify({ ...event, type: "shipment.delivered" });

  const response = await postWebhook("acme", event, { sentBody: tampered });

  assert.equal(response.status, 401);
  assert.deepEqual(response.body, { error: "invalid_signature" });
  assert.equal((await getShipment("acme", event.shipmentId)).status, 404);
});

test("a validly signed request with a stale timestamp is rejected", async () => {
  const event = shipmentEvent();

  const stale = await postWebhook("acme", event, { timestampSeconds: nowSeconds() - 301 });
  assert.equal(stale.status, 401);
  assert.deepEqual(stale.body, { error: "stale_timestamp" });
  assert.equal((await getShipment("acme", event.shipmentId)).status, 404);

  // The same request inside the window is fine, so it was the timestamp that failed it.
  const fresh = await postWebhook("acme", event, { timestampSeconds: nowSeconds() - 200 });
  assert.equal(fresh.status, 202);
});

test("an unknown source is rejected exactly like a bad signature", async () => {
  const response = await postWebhook("initech", shipmentEvent());
  assert.equal(response.status, 401);
  assert.deepEqual(response.body, { error: "invalid_signature" });
});

test("a signed payload that fails validation is rejected with the reasons", async () => {
  const event = shipmentEvent({ type: "shipment.teleported", occurredAt: "yesterday" });

  const response = await postWebhook("acme", event);

  assert.equal(response.status, 400);
  assert.equal(response.body.error, "invalid_payload");
  assert.equal(response.body.details.length, 2);
  assert.equal((await getShipment("acme", event.shipmentId)).status, 404);
});

test("a source that is rotating its secret is accepted with the current and the previous one", async () => {
  const [current, previous] = secrets.globex;
  const withCurrent = await postWebhook("globex", shipmentEvent(), { secret: current });
  const withPrevious = await postWebhook("globex", shipmentEvent(), { secret: previous });
  const withAcmeSecret = await postWebhook("globex", shipmentEvent(), { secret: secrets.acme[0] });

  assert.equal(withCurrent.status, 202);
  assert.equal(withPrevious.status, 202);
  assert.equal(withAcmeSecret.status, 401, "one source's secret does not open another source");
});
