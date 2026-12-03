import assert from "node:assert/strict";
import { test } from "node:test";
import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { SendMessageBatchCommand } from "@aws-sdk/client-sqs";
import {
  doc,
  envelopeFor,
  eventually,
  getShipment,
  postWebhook,
  shipmentEvent,
  sqs,
  stack,
  stateOf,
  unique,
  workerLog,
} from "./helpers.mjs";

test("a duplicate delivery is acknowledged and changes state once", async () => {
  const event = shipmentEvent();

  const first = await postWebhook("acme", event);
  const second = await postWebhook("acme", event);
  const third = await postWebhook("acme", event);

  assert.equal(first.status, 202);
  assert.deepEqual(second, { status: 200, body: { status: "duplicate", eventId: event.eventId } });
  assert.deepEqual(third, { status: 200, body: { status: "duplicate", eventId: event.eventId } });

  const shipment = await stateOf("acme", event.shipmentId);
  assert.equal(shipment.events.length, 1, "the event is in the history once");
  assert.equal(shipment.state.version, 1, "the state was written once");
});

test("the same message delivered twice by SQS changes state once", async () => {
  const since = Date.now();
  const event = shipmentEvent();
  const body = envelopeFor(event);

  const sent = await sqs.send(
    new SendMessageBatchCommand({
      QueueUrl: stack.StateQueueUrl,
      Entries: [
        { Id: "first", MessageBody: body },
        { Id: "second", MessageBody: body },
      ],
    }),
  );
  const messageIds = sent.Successful.map((entry) => entry.MessageId);

  // Wait until the worker has logged an outcome for both messages, then look at the state.
  const outcomes = await eventually("the worker to handle both copies", async () => {
    const handled = (await workerLog(since)).filter((entry) =>
      messageIds.includes(entry.messageId),
    );
    return handled.length === 2 ? handled : null;
  });
  assert.deepEqual(outcomes.map((entry) => entry.applied).sort(), [false, true]);

  const { body: shipment } = await getShipment("acme", event.shipmentId);
  assert.equal(shipment.state.version, 1);
  assert.equal(shipment.state.lastEventId, event.eventId);
});

test("a redelivery of an event that was stored but never published is published", async () => {
  // The state ingest leaves behind if it stops between the DynamoDB write and PutEvents.
  const event = shipmentEvent({ occurredAt: new Date(Date.now() - 60_000).toISOString() });
  await doc.send(
    new PutCommand({
      TableName: stack.TableName,
      Item: {
        PK: `SHIPMENT#acme#${event.shipmentId}`,
        SK: `EVENT#${event.eventId}`,
        ...event,
        source: "acme",
        receivedAt: new Date().toISOString(),
        correlationId: unique("first-attempt"),
      },
    }),
  );
  const before = await getShipment("acme", event.shipmentId);
  assert.equal(before.body.state, null);
  assert.equal(before.body.events[0].publishedAt, undefined);

  const retry = await postWebhook("acme", event);
  assert.deepEqual(retry, { status: 200, body: { status: "duplicate", eventId: event.eventId } });

  const shipment = await stateOf("acme", event.shipmentId);
  assert.equal(shipment.state.lastEventId, event.eventId);
  assert.equal(shipment.events.length, 1);
  assert.ok(shipment.events[0].publishedAt);
});
