#!/usr/bin/env node
// Lists the worker's dead letter queue, or moves its messages back to the worker queue.
//
//   node scripts/redrive.mjs --list
//   node scripts/redrive.mjs [--max 50]
import { parseArgs } from "node:util";
import { createSqsClient } from "./lib/clients.mjs";
import { peek, redrive } from "./lib/redrive.mjs";
import { loadStack } from "./lib/stack.mjs";

const { values } = parseArgs({
  options: {
    list: { type: "boolean", default: false },
    max: { type: "string", default: "100" },
  },
});
const max = Number(values.max);
if (!Number.isInteger(max) || max < 1) {
  console.error("--max must be a positive integer");
  process.exit(2);
}

const stack = await loadStack();
const sqs = createSqsClient();
const fromUrl = stack.StateDeadLetterQueueUrl;

const messages = values.list
  ? await peek(sqs, fromUrl, max)
  : await redrive(sqs, { fromUrl, toUrl: stack.StateQueueUrl, max });

for (const message of messages) {
  console.log(`${message.MessageId}  ${message.Body.slice(0, 120)}`);
}
console.log(`${values.list ? "in the dead letter queue" : "redriven"}: ${messages.length}`);
