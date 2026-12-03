import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { CloudWatchLogsClient, FilterLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createSqsClient } from "../../scripts/lib/clients.mjs";
import { signedHeaders } from "../../scripts/lib/sign.mjs";
import { loadStack } from "../../scripts/lib/stack.mjs";

assert.ok(
  process.env.AWS_ENDPOINT_URL,
  "these tests write to the stack they find, so they only run against LocalStack: use `make integration`",
);

export const stack = await loadStack();
export const secrets = JSON.parse(
  readFileSync(new URL("../../config/local-webhook-secrets.json", import.meta.url), "utf8"),
);
export const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
export const sqs = createSqsClient();
const logs = new CloudWatchLogsClient({});

/** Every test uses its own shipment ids, so tests do not see each other's data. */
export const unique = (prefix) => `${prefix}-${randomUUID().slice(0, 8)}`;

export const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();

export function shipmentEvent(overrides = {}) {
  return {
    eventId: unique("evt"),
    shipmentId: unique("TRK"),
    type: "shipment.in_transit",
    occurredAt: minutesAgo(1),
    ...overrides,
  };
}

/**
 * Signs and posts a webhook the way a carrier would. `sentBody` replaces the body after it
 * has been signed, which is what tampering in transit looks like.
 */
export async function postWebhook(source, payload, options = {}) {
  const { secret = secrets[source]?.[0] ?? "no-secret", timestampSeconds, headers } = options;
  const signedBody = JSON.stringify(payload);
  const response = await fetch(`${stack.apiBaseUrl}/webhooks/${source}`, {
    method: "POST",
    headers: { ...signedHeaders(secret, signedBody, timestampSeconds), ...headers },
    body: options.sentBody ?? signedBody,
  });
  return { status: response.status, body: await response.json() };
}

export async function get(path) {
  const response = await fetch(`${stack.apiBaseUrl}${path}`);
  return { status: response.status, body: await response.json() };
}

export const getShipment = (source, shipmentId) => get(`/shipments/${source}/${shipmentId}`);

/** Polls until `probe` returns something truthy and returns it. The pipeline is asynchronous. */
export async function eventually(
  description,
  probe,
  { timeoutMs = 45_000, intervalMs = 250 } = {},
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await probe();
    if (result) return result;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${description}`);
    await sleep(intervalMs);
  }
}

/** Waits until the worker has applied something to the shipment and `accept` likes the state. */
export function stateOf(source, shipmentId, accept = () => true) {
  return eventually(`state of ${source}/${shipmentId}`, async () => {
    const { status, body } = await getShipment(source, shipmentId);
    return status === 200 && body.state && accept(body.state) ? body : null;
  });
}

/** The function's log lines since `since`, parsed. Lines the runtime adds are not JSON. */
export async function logEntries(logGroupName, since) {
  const entries = [];
  let nextToken;
  do {
    const page = await logs.send(
      new FilterLogEventsCommand({ logGroupName, startTime: since, nextToken }),
    );
    for (const { message } of page.events) {
      if (message.startsWith("{")) entries.push(JSON.parse(message));
    }
    nextToken = page.nextToken;
  } while (nextToken);
  return entries;
}

export const workerLog = (since) => logEntries(stack.WorkerLogGroupName, since);

/** The SQS message body EventBridge would deliver for this event. */
export function envelopeFor(event, source = "acme") {
  return JSON.stringify({
    version: "0",
    id: randomUUID(),
    "detail-type": event.type,
    source: "webhook-pipeline.ingest",
    detail: { ...event, source, correlationId: unique("corr") },
  });
}
