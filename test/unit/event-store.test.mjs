import assert from "node:assert/strict";
import { test } from "node:test";
import { markPublished, recordEvent } from "../../src/lib/event-store.mjs";
import { awsError, fakeClient } from "./fakes.mjs";

const event = {
  eventId: "evt-1",
  source: "acme",
  shipmentId: "TRK-1",
  type: "shipment.created",
  occurredAt: "2026-12-03T10:00:00.000Z",
  receivedAt: "2026-12-03T10:00:01.000Z",
  correlationId: "corr-0001",
};
const KEY = { PK: "SHIPMENT#acme#TRK-1", SK: "EVENT#evt-1" };

test("stores a new event under the shipment's partition, only if the key is free", async () => {
  const doc = fakeClient();
  const result = await recordEvent(doc, "table", event);

  assert.deepEqual(result, { created: true, event });
  assert.equal(doc.calls.length, 1);
  assert.equal(doc.calls[0].name, "PutCommand");
  assert.deepEqual(doc.calls[0].input, {
    TableName: "table",
    Item: { ...KEY, ...event },
    ConditionExpression: "attribute_not_exists(PK)",
  });
});

test("on a duplicate returns the copy that is already stored, read consistently", async () => {
  const stored = { ...event, correlationId: "corr-first", publishedAt: "2026-12-03T10:00:02.000Z" };
  const doc = fakeClient(({ name }) => {
    if (name === "PutCommand") throw awsError("ConditionalCheckFailedException");
    return { Item: { ...KEY, ...stored } };
  });

  const result = await recordEvent(doc, "table", { ...event, correlationId: "corr-retry" });

  assert.deepEqual(result, { created: false, event: stored });
  assert.deepEqual(doc.calls[1], {
    name: "GetCommand",
    input: { TableName: "table", Key: KEY, ConsistentRead: true },
  });
});

test("lets other DynamoDB errors through", async () => {
  const doc = fakeClient(() => {
    throw awsError("InternalServerError");
  });
  await assert.rejects(recordEvent(doc, "table", event), { name: "InternalServerError" });
  assert.equal(doc.calls.length, 1);
});

test("markPublished stamps publishedAt on the existing event item", async () => {
  const doc = fakeClient();
  await markPublished(doc, "table", event, "2026-12-03T10:00:02.000Z");
  assert.deepEqual(doc.calls[0], {
    name: "UpdateCommand",
    input: {
      TableName: "table",
      Key: KEY,
      UpdateExpression: "SET publishedAt = :publishedAt",
      ConditionExpression: "attribute_exists(PK)",
      ExpressionAttributeValues: { ":publishedAt": "2026-12-03T10:00:02.000Z" },
    },
  });
});
