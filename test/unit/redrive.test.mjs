import assert from "node:assert/strict";
import { test } from "node:test";
import { peek, redrive } from "../../scripts/lib/redrive.mjs";
import { fakeClient } from "./fakes.mjs";

const message = (id) => ({
  MessageId: id,
  Body: `body-${id}`,
  ReceiptHandle: `handle-${id}`,
  MessageAttributes: { origin: { DataType: "String", StringValue: "test" } },
});

/** A queue that hands out its messages once, the way a receive hides them from the next one. */
function fakeSqs(messages, { failSend = false } = {}) {
  const remaining = [...messages];
  return fakeClient(({ name, input }) => {
    if (name === "ReceiveMessageCommand") {
      return { Messages: remaining.splice(0, input.MaxNumberOfMessages) };
    }
    if (name === "SendMessageCommand" && failSend) throw new Error("send failed");
    return {};
  });
}
const namesOf = (client) => client.calls.map((call) => call.name);

test("redrive sends each message to the target queue and only then deletes it", async () => {
  const sqs = fakeSqs([message("m1"), message("m2")]);

  const moved = await redrive(sqs, { fromUrl: "dlq", toUrl: "queue" });

  assert.deepEqual(
    moved.map((item) => item.MessageId),
    ["m1", "m2"],
  );
  assert.deepEqual(namesOf(sqs), [
    "ReceiveMessageCommand",
    "ReceiveMessageCommand",
    "SendMessageCommand",
    "DeleteMessageCommand",
    "SendMessageCommand",
    "DeleteMessageCommand",
  ]);
  assert.deepEqual(sqs.calls[2].input, {
    QueueUrl: "queue",
    MessageBody: "body-m1",
    MessageAttributes: message("m1").MessageAttributes,
  });
  assert.deepEqual(sqs.calls[3].input, { QueueUrl: "dlq", ReceiptHandle: "handle-m1" });
});

test("redrive stops at max", async () => {
  const sqs = fakeSqs(Array.from({ length: 25 }, (_, i) => message(`m${i}`)));
  const moved = await redrive(sqs, { fromUrl: "dlq", toUrl: "queue", max: 12 });
  assert.equal(moved.length, 12);
  assert.deepEqual(
    sqs.calls
      .filter((call) => call.name === "ReceiveMessageCommand")
      .map((call) => call.input.MaxNumberOfMessages),
    [10, 2],
  );
});

test("a message whose send fails is not deleted from the dead letter queue", async () => {
  const sqs = fakeSqs([message("m1")], { failSend: true });
  await assert.rejects(redrive(sqs, { fromUrl: "dlq", toUrl: "queue" }), /send failed/);
  assert.equal(namesOf(sqs).includes("DeleteMessageCommand"), false);
});

test("peek lists messages and makes them visible again instead of consuming them", async () => {
  const sqs = fakeSqs([message("m1")]);

  const listed = await peek(sqs, "dlq");

  assert.deepEqual(
    listed.map((item) => item.Body),
    ["body-m1"],
  );
  assert.deepEqual(sqs.calls.at(-1), {
    name: "ChangeMessageVisibilityCommand",
    input: { QueueUrl: "dlq", ReceiptHandle: "handle-m1", VisibilityTimeout: 0 },
  });
  assert.equal(namesOf(sqs).includes("DeleteMessageCommand"), false);
});
