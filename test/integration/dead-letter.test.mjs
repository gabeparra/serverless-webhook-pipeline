import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageBatchCommand,
} from "@aws-sdk/client-sqs";
import {
  InvokeCommand,
  LambdaClient,
  ListEventSourceMappingsCommand,
} from "@aws-sdk/client-lambda";
import { DeleteCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { peek } from "../../scripts/lib/redrive.mjs";
import {
  doc,
  envelopeFor,
  eventually,
  postWebhook,
  shipmentEvent,
  sqs,
  stack,
  stateOf,
  unique,
  workerLog,
} from "./helpers.mjs";

const run = promisify(execFile);

// Three receives five seconds apart, then the move to the dead letter queue.
const DEAD_LETTER_WAIT = { timeoutMs: 90_000, intervalMs: 1_000 };
const MAX_RECEIVE_COUNT = 3;

const inDeadLetterQueue = (marker) =>
  eventually(
    `a message containing ${marker} in the dead letter queue`,
    async () =>
      (await peek(sqs, stack.StateDeadLetterQueueUrl)).find((message) =>
        message.Body.includes(marker),
      ),
    DEAD_LETTER_WAIT,
  );

async function removeFromDeadLetterQueue(marker) {
  const { Messages = [] } = await sqs.send(
    new ReceiveMessageCommand({
      QueueUrl: stack.StateDeadLetterQueueUrl,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: 1,
      VisibilityTimeout: 0,
    }),
  );
  for (const message of Messages.filter((candidate) => candidate.Body.includes(marker))) {
    await sqs.send(
      new DeleteMessageCommand({
        QueueUrl: stack.StateDeadLetterQueueUrl,
        ReceiptHandle: message.ReceiptHandle,
      }),
    );
  }
}

test("the deployed worker returns only the failed record from a mixed batch", async () => {
  const valid = shipmentEvent();
  const records = [
    { messageId: "bad", body: "invalid payload" },
    { messageId: "good", body: envelopeFor(valid) },
  ];
  const lambda = new LambdaClient({});
  const functionName = `${stack.stackName}-worker`;
  try {
    const queue = await sqs.send(
      new GetQueueAttributesCommand({
        QueueUrl: stack.StateQueueUrl,
        AttributeNames: ["QueueArn"],
      }),
    );
    const mappings = await lambda.send(
      new ListEventSourceMappingsCommand({
        FunctionName: functionName,
        EventSourceArn: queue.Attributes.QueueArn,
      }),
    );
    assert.ok(
      mappings.EventSourceMappings.some((mapping) =>
        mapping.FunctionResponseTypes?.includes("ReportBatchItemFailures"),
      ),
    );
    const result = await lambda.send(
      new InvokeCommand({
        FunctionName: functionName,
        Payload: Buffer.from(JSON.stringify({ Records: records })),
      }),
    );
    assert.equal(result.FunctionError, undefined);
    assert.deepEqual(JSON.parse(Buffer.from(result.Payload).toString()), {
      batchItemFailures: [{ itemIdentifier: "bad" }],
    });
    assert.equal((await stateOf("acme", valid.shipmentId)).state.version, 1);
  } finally {
    lambda.destroy();
  }
});

test("SQS redrives a poison message and the two valid messages are applied", async () => {
  const since = Date.now();
  const before = shipmentEvent();
  const after = shipmentEvent();
  const poison = `this is not an event ${unique("poison")}`;

  const sent = await sqs.send(
    new SendMessageBatchCommand({
      QueueUrl: stack.StateQueueUrl,
      Entries: [
        { Id: "before", MessageBody: envelopeFor(before) },
        { Id: "poison", MessageBody: poison },
        { Id: "after", MessageBody: envelopeFor(after) },
      ],
    }),
  );
  const idOf = (entryId) => sent.Successful.find((entry) => entry.Id === entryId).MessageId;

  // The two good messages are applied although the message between them fails.
  assert.equal((await stateOf("acme", before.shipmentId)).state.version, 1);
  assert.equal((await stateOf("acme", after.shipmentId)).state.version, 1);

  // The poison message is retried until its receive count runs out, then moved.
  const dead = await inDeadLetterQueue(poison);
  assert.equal(dead.Body, poison);

  const log = await workerLog(since);
  const failures = log.filter((entry) => entry.messageId === idOf("poison"));
  assert.deepEqual(
    failures.map((entry) => [entry.message, entry.receiveCount]),
    Array.from({ length: MAX_RECEIVE_COUNT }, (_, i) => ["record failed", i + 1]),
    "the poison message failed once per allowed receive",
  );

  // SQS chooses how to group messages for delivery, independently of the send batch.
  for (const entryId of ["before", "after"]) {
    const handled = log.filter((entry) => entry.messageId === idOf(entryId));
    assert.equal(handled.length, 1, `the "${entryId}" message was handled exactly once`);
    assert.equal(handled[0].applied, true);
  }

  await removeFromDeadLetterQueue(poison);
});

test("a message that failed on bad table data is applied after the data is fixed and the queue is redriven", async () => {
  // A state item whose version was written as a string, as a careless backfill would do.
  // The worker's "version + 1" fails on it, which DynamoDB reports as a ValidationException.
  const event = shipmentEvent();
  const badItemKey = { PK: `SHIPMENT#acme#${event.shipmentId}`, SK: "STATE" };
  await doc.send(
    new PutCommand({
      TableName: stack.TableName,
      Item: { ...badItemKey, orderKey: "0", version: "1" },
    }),
  );

  assert.equal((await postWebhook("acme", event)).status, 202);
  await inDeadLetterQueue(event.eventId);

  await doc.send(new DeleteCommand({ TableName: stack.TableName, Key: badItemKey }));
  const { stdout } = await run(process.execPath, ["scripts/redrive.mjs"]);
  assert.match(stdout, /redriven: [1-9]/);

  const shipment = await stateOf(
    "acme",
    event.shipmentId,
    (state) => state.status === "in_transit",
  );
  assert.equal(shipment.state.lastEventId, event.eventId);
  assert.equal(shipment.state.version, 1);

  const left = await peek(sqs, stack.StateDeadLetterQueueUrl);
  assert.equal(
    left.some((message) => message.Body.includes(event.eventId)),
    false,
    "the redriven message is gone from the dead letter queue",
  );
});
