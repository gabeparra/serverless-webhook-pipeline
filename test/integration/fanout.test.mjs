import assert from "node:assert/strict";
import { test } from "node:test";
import { DeleteMessageCommand, ReceiveMessageCommand } from "@aws-sdk/client-sqs";
import {
  eventually,
  minutesAgo,
  postWebhook,
  shipmentEvent,
  sqs,
  stack,
  stateOf,
  unique,
} from "./helpers.mjs";

/** Takes everything that is on the exception queue right now. Nothing else consumes it. */
async function drainExceptionQueue() {
  const details = [];
  for (;;) {
    const { Messages = [] } = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: stack.ExceptionQueueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 1,
      }),
    );
    if (Messages.length === 0) return details;
    for (const message of Messages) {
      const envelope = JSON.parse(message.Body);
      details.push({ detailType: envelope["detail-type"], ...envelope.detail });
      await sqs.send(
        new DeleteMessageCommand({
          QueueUrl: stack.ExceptionQueueUrl,
          ReceiptHandle: message.ReceiptHandle,
        }),
      );
    }
  }
}

test("an exception event is routed to both queues, any other event only to the worker's", async () => {
  const shipmentId = unique("TRK");
  const inTransit = shipmentEvent({ shipmentId, occurredAt: minutesAgo(30) });
  const exception = shipmentEvent({
    shipmentId,
    type: "shipment.exception",
    occurredAt: minutesAgo(5),
    location: "Customs hold, Miami, FL",
  });

  assert.equal((await postWebhook("acme", inTransit)).status, 202);
  assert.equal((await postWebhook("acme", exception)).status, 202);

  // The worker's queue got both: the state passed through in_transit and ended on exception.
  const shipment = await stateOf("acme", shipmentId, (state) => state.status === "exception");
  assert.equal(shipment.state.version, 2);

  // The exception queue got only the exception. The in_transit event was published first,
  // so had it been routed here it would be on the queue by now.
  const seen = [];
  await eventually("the exception event on the exception queue", async () => {
    seen.push(...(await drainExceptionQueue()));
    return seen.some((detail) => detail.eventId === exception.eventId);
  });
  const forThisShipment = seen.filter((detail) => detail.shipmentId === shipmentId);
  assert.equal(forThisShipment.length, 1);
  assert.equal(forThisShipment[0].detailType, "shipment.exception");
  assert.equal(forThisShipment[0].location, "Customs hold, Miami, FL");
  assert.ok(
    seen.every((detail) => detail.detailType === "shipment.exception"),
    "nothing but exception events reaches the exception queue",
  );
});
