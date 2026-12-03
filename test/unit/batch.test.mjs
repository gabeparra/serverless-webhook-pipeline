import assert from "node:assert/strict";
import { test } from "node:test";
import { processBatch } from "../../src/lib/batch.mjs";
import { capturingLogger } from "./fakes.mjs";

const record = (messageId, body = "ok") => ({
  messageId,
  body,
  attributes: { ApproximateReceiveCount: "2" },
});
const failOn = (bad) => async (item) => {
  if (item.body === bad) throw new Error(`cannot process ${item.messageId}`);
};

test("reports no failures when every record succeeds", async () => {
  const { log } = capturingLogger();
  const result = await processBatch([record("m1"), record("m2")], async () => {}, log);
  assert.deepEqual(result, { batchItemFailures: [] });
});

test("reports only the record that failed and still handles the records after it", async () => {
  const { log, entries } = capturingLogger();
  const handled = [];
  const handle = async (item) => {
    handled.push(item.messageId);
    await failOn("poison")(item);
  };

  const result = await processBatch(
    [record("m1"), record("m2", "poison"), record("m3")],
    handle,
    log,
  );

  assert.deepEqual(result, { batchItemFailures: [{ itemIdentifier: "m2" }] });
  assert.deepEqual(handled, ["m1", "m2", "m3"]);
  assert.deepEqual(
    entries.map(({ level, message, messageId, receiveCount, error }) => ({
      level,
      message,
      messageId,
      receiveCount,
      error,
    })),
    [
      {
        level: "error",
        message: "record failed",
        messageId: "m2",
        receiveCount: 2,
        error: "cannot process m2",
      },
    ],
  );
});

test("reports every record when all of them fail", async () => {
  const { log } = capturingLogger();
  const result = await processBatch(
    [record("m1", "poison"), record("m2", "poison")],
    failOn("poison"),
    log,
  );
  assert.deepEqual(result.batchItemFailures, [{ itemIdentifier: "m1" }, { itemIdentifier: "m2" }]);
});

test("an empty batch is a success", async () => {
  const { log } = capturingLogger();
  assert.deepEqual(await processBatch([], failOn("poison"), log), { batchItemFailures: [] });
});
