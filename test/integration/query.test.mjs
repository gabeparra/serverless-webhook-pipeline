import assert from "node:assert/strict";
import { test } from "node:test";
import { get, minutesAgo, postWebhook, shipmentEvent, stateOf } from "./helpers.mjs";

test("an unknown shipment is a 404 and malformed requests are 400s", async () => {
  assert.equal((await get("/shipments/acme/TRK-does-not-exist")).status, 404);
  assert.equal((await get("/shipments/acme/has%23hash")).status, 400);
  assert.equal((await get("/shipments?status=lost")).status, 400);
  assert.equal((await get("/shipments")).status, 400);
  assert.equal((await get("/shipments?status=delivered&limit=0")).status, 400);
  assert.equal((await get("/shipments?status=delivered&limit=1000")).status, 400);
  assert.deepEqual((await get("/shipments?status=delivered&nextToken=garbage")).body, {
    error: "invalid_next_token",
  });
});

test("listing by status pages through the index, most recent event first", async () => {
  // Three shipments picked up 30, 20 and 10 minutes ago.
  const events = [30, 20, 10].map((minutes) =>
    shipmentEvent({ type: "shipment.picked_up", occurredAt: minutesAgo(minutes) }),
  );
  for (const event of events) {
    assert.equal((await postWebhook("globex", event)).status, 202);
  }
  for (const event of events) {
    await stateOf("globex", event.shipmentId);
  }

  // The index is eventually consistent and other tests add shipments, so read every page
  // and look at where this test's three shipments sit relative to each other.
  const listed = [];
  let pages = 0;
  let nextToken;
  do {
    const query = new URLSearchParams({ status: "picked_up", limit: "2" });
    if (nextToken) query.set("nextToken", nextToken);
    const { status, body } = await get(`/shipments?${query}`);
    assert.equal(status, 200);
    assert.ok(body.shipments.length <= 2);
    listed.push(...body.shipments);
    nextToken = body.nextToken;
    pages += 1;
  } while (nextToken);

  assert.ok(pages >= 2, "three shipments at two per page need a second page");
  assert.ok(listed.every((shipment) => shipment.status === "picked_up"));
  const mine = listed.filter((shipment) =>
    events.some((event) => event.shipmentId === shipment.shipmentId),
  );
  assert.deepEqual(
    mine.map((shipment) => shipment.shipmentId),
    events.map((event) => event.shipmentId).reverse(),
    "newest first, each shipment once",
  );
  const timestamps = listed.map((shipment) => shipment.lastEventAt);
  assert.deepEqual(timestamps, [...timestamps].sort().reverse(), "the whole listing is ordered");
});

test("a shipment leaves its old status listing when its status changes", async () => {
  const pickedUp = shipmentEvent({ type: "shipment.picked_up", occurredAt: minutesAgo(40) });
  const delivered = shipmentEvent({
    shipmentId: pickedUp.shipmentId,
    type: "shipment.delivered",
    occurredAt: minutesAgo(2),
  });
  await postWebhook("acme", pickedUp);
  await stateOf("acme", pickedUp.shipmentId, (state) => state.status === "picked_up");
  await postWebhook("acme", delivered);
  await stateOf("acme", pickedUp.shipmentId, (state) => state.status === "delivered");

  const idsWith = async (status) => {
    const ids = [];
    let nextToken;
    do {
      const query = new URLSearchParams({ status, limit: "100" });
      if (nextToken) query.set("nextToken", nextToken);
      const { body } = await get(`/shipments?${query}`);
      ids.push(...body.shipments.map((shipment) => shipment.shipmentId));
      nextToken = body.nextToken;
    } while (nextToken);
    return ids;
  };

  assert.ok((await idsWith("delivered")).includes(pickedUp.shipmentId));
  assert.equal((await idsWith("picked_up")).includes(pickedUp.shipmentId), false);
});
