import assert from "node:assert/strict";
import { test } from "node:test";
import {
  eventually,
  logEntries,
  postWebhook,
  shipmentEvent,
  stack,
  stateOf,
  unique,
} from "./helpers.mjs";

test("one correlation id links the webhook, the stored event, the worker's log and the state", async () => {
  const since = Date.now();
  const correlationId = unique("corr-it");
  const event = shipmentEvent();

  const response = await postWebhook("acme", event, {
    headers: { "X-Correlation-Id": correlationId },
  });
  assert.equal(response.body.correlationId, correlationId);

  const shipment = await stateOf("acme", event.shipmentId);
  assert.equal(shipment.events[0].correlationId, correlationId);
  assert.equal(shipment.state.correlationId, correlationId);

  const withId = (entries) => entries.filter((entry) => entry.correlationId === correlationId);
  const ingestLines = await eventually("the ingest log line", async () => {
    const lines = withId(await logEntries(stack.IngestLogGroupName, since));
    return lines.length > 0 ? lines : null;
  });
  const workerLines = await eventually("the worker log line", async () => {
    const lines = withId(await logEntries(stack.WorkerLogGroupName, since));
    return lines.length > 0 ? lines : null;
  });

  assert.deepEqual(
    ingestLines.map((line) => [line.function, line.level, line.message, line.eventId]),
    [["ingest", "info", "event accepted", event.eventId]],
  );
  assert.deepEqual(
    workerLines.map((line) => [line.function, line.level, line.message, line.eventId]),
    [["worker", "info", "state updated", event.eventId]],
  );
  for (const line of [...ingestLines, ...workerLines]) {
    assert.ok(!Number.isNaN(Date.parse(line.time)), "every line has a timestamp");
    assert.ok(line.requestId, "every line has the Lambda request id");
  }
});

test("a request without a correlation id gets one, and a rejected request is logged with its reason", async () => {
  const since = Date.now();
  const event = shipmentEvent();

  const rejected = await postWebhook("acme", event, { secret: "wrong" });
  assert.equal(rejected.status, 401);
  const accepted = await postWebhook("acme", event);
  assert.match(accepted.body.correlationId, /^[A-Za-z0-9-]{8,64}$/);

  const warning = await eventually("the rejection in the ingest log", async () =>
    (await logEntries(stack.IngestLogGroupName, since)).find(
      (entry) => entry.message === "webhook rejected" && entry.reason === "signature_mismatch",
    ),
  );
  assert.equal(warning.level, "warn");
  assert.equal(warning.source, "acme");
});
