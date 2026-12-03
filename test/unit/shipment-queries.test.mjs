import assert from "node:assert/strict";
import { test } from "node:test";
import {
  InvalidTokenError,
  decodeToken,
  encodeToken,
  getShipment,
  listByStatus,
} from "../../src/lib/shipment-queries.mjs";
import { fakeClient } from "./fakes.mjs";

const PK = "SHIPMENT#acme#TRK-1";
const eventItem = (eventId, type, occurredAt) => ({
  PK,
  SK: `EVENT#${eventId}`,
  eventId,
  source: "acme",
  shipmentId: "TRK-1",
  type,
  occurredAt,
  receivedAt: "2026-12-03T10:00:05.000Z",
  correlationId: `corr-${eventId}`,
});
const STATE_ITEM = {
  PK,
  SK: "STATE",
  GSI1PK: "STATUS#delivered",
  GSI1SK: "2026-12-03T10:00:00.000Z#acme#TRK-1",
  orderKey: "2026-12-03T10:00:00.000Z#5#e3",
  source: "acme",
  shipmentId: "TRK-1",
  status: "delivered",
  lastEventAt: "2026-12-03T10:00:00.000Z",
  lastEventId: "e3",
  location: "Tampa, FL",
  version: 2,
  updatedAt: "2026-12-03T10:00:06.000Z",
  correlationId: "corr-e3",
};
const STATE_VIEW = {
  source: "acme",
  shipmentId: "TRK-1",
  status: "delivered",
  lastEventAt: "2026-12-03T10:00:00.000Z",
  lastEventId: "e3",
  location: "Tampa, FL",
  version: 2,
  updatedAt: "2026-12-03T10:00:06.000Z",
  correlationId: "corr-e3",
};

test("getShipment returns null for a partition with no items", async () => {
  const doc = fakeClient(() => ({ Items: [] }));
  assert.equal(await getShipment(doc, "table", "acme", "TRK-1"), null);
  assert.deepEqual(doc.calls[0].input.ExpressionAttributeValues, { ":pk": PK });
});

test("getShipment splits one partition into state and time-ordered history, without key attributes", async () => {
  const doc = fakeClient(() => ({
    Items: [
      eventItem("e3", "shipment.delivered", "2026-12-03T10:00:00.000Z"),
      eventItem("e1", "shipment.created", "2026-12-01T08:00:00.000Z"),
      eventItem("e2", "shipment.in_transit", "2026-12-02T09:00:00.000Z"),
      STATE_ITEM,
    ],
  }));

  const shipment = await getShipment(doc, "table", "acme", "TRK-1");

  assert.deepEqual(shipment.state, STATE_VIEW);
  assert.deepEqual(
    shipment.events.map((event) => event.eventId),
    ["e1", "e2", "e3"],
  );
  assert.deepEqual(shipment.events[0], {
    eventId: "e1",
    type: "shipment.created",
    occurredAt: "2026-12-01T08:00:00.000Z",
    location: undefined,
    receivedAt: "2026-12-03T10:00:05.000Z",
    publishedAt: undefined,
    correlationId: "corr-e1",
  });
  assert.equal(doc.calls.length, 1);
});

test("getShipment reports no state while the worker has not applied anything yet", async () => {
  const doc = fakeClient(() => ({
    Items: [eventItem("e1", "shipment.created", "2026-12-01T08:00:00.000Z")],
  }));
  const shipment = await getShipment(doc, "table", "acme", "TRK-1");
  assert.equal(shipment.state, null);
  assert.equal(shipment.events.length, 1);
});

test("getShipment follows LastEvaluatedKey until the partition is read completely", async () => {
  const pages = [
    {
      Items: [eventItem("e1", "shipment.created", "2026-12-01T08:00:00.000Z")],
      LastEvaluatedKey: { PK, SK: "EVENT#e1" },
    },
    { Items: [STATE_ITEM] },
  ];
  const doc = fakeClient(() => pages.shift());

  const shipment = await getShipment(doc, "table", "acme", "TRK-1");

  assert.equal(shipment.events.length, 1);
  assert.deepEqual(shipment.state, STATE_VIEW);
  assert.deepEqual(doc.calls[1].input.ExclusiveStartKey, { PK, SK: "EVENT#e1" });
});

test("listByStatus queries the status index newest first and returns a page token", async () => {
  const lastKey = { PK, SK: "STATE", GSI1PK: STATE_ITEM.GSI1PK, GSI1SK: STATE_ITEM.GSI1SK };
  const doc = fakeClient(() => ({ Items: [STATE_ITEM], LastEvaluatedKey: lastKey }));

  const page = await listByStatus(doc, "table", { status: "delivered", limit: 1 });

  const { input } = doc.calls[0];
  assert.equal(input.IndexName, "GSI1");
  assert.deepEqual(input.ExpressionAttributeValues, { ":pk": "STATUS#delivered" });
  assert.equal(input.ScanIndexForward, false);
  assert.equal(input.Limit, 1);
  assert.equal(input.ExclusiveStartKey, undefined);
  assert.deepEqual(page.shipments, [STATE_VIEW]);
  assert.deepEqual(decodeToken(page.nextToken, "STATUS#delivered"), lastKey);
});

test("listByStatus resumes from a token and returns null when there is no further page", async () => {
  const lastKey = { PK, SK: "STATE", GSI1PK: STATE_ITEM.GSI1PK, GSI1SK: STATE_ITEM.GSI1SK };
  const doc = fakeClient(() => ({ Items: [] }));

  const page = await listByStatus(doc, "table", {
    status: "delivered",
    limit: 10,
    nextToken: encodeToken(lastKey),
  });

  assert.deepEqual(doc.calls[0].input.ExclusiveStartKey, lastKey);
  assert.deepEqual(page, { shipments: [], nextToken: null });
});

test("a page token that is malformed or belongs to another status is refused", () => {
  const key = { PK, SK: "STATE", GSI1PK: "STATUS#delivered", GSI1SK: "x" };
  const refused = [
    "%%%",
    encodeToken("text"),
    encodeToken(null),
    encodeToken({ ...key, extra: "field" }),
    encodeToken({ PK, SK: "STATE" }),
    encodeToken({ ...key, GSI1SK: 5 }),
    encodeToken({ ...key, GSI1PK: "STATUS#exception" }),
  ];
  for (const token of refused) {
    assert.throws(() => decodeToken(token, "STATUS#delivered"), InvalidTokenError, token);
  }
});
