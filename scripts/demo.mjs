#!/usr/bin/env node
// Sends one shipment's webhooks to the deployed stack out of order, with a carrier retry and
// a forged request, then prints the state and history the pipeline ends up with.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { signedHeaders } from "./lib/sign.mjs";
import { loadStack } from "./lib/stack.mjs";

const stack = await loadStack();
const secrets = JSON.parse(
  readFileSync(new URL("../config/local-webhook-secrets.json", import.meta.url), "utf8"),
);
const shipmentId = `DEMO-${randomUUID().slice(0, 8)}`;

const event = (type, minutesAgo, location) => ({
  eventId: `evt-${randomUUID().slice(0, 8)}`,
  shipmentId,
  type,
  occurredAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  location,
});

async function deliver(label, payload, secret = secrets.acme[0]) {
  const body = JSON.stringify(payload);
  const response = await fetch(`${stack.apiBaseUrl}/webhooks/acme`, {
    method: "POST",
    headers: signedHeaders(secret, body),
    body,
  });
  console.log(`${label.padEnd(46)} ${response.status} ${await response.text()}`);
}

const created = event("shipment.created", 180, "Jacksonville, FL");
const inTransit = event("shipment.in_transit", 90, "Ocala, FL");
const delivered = event("shipment.delivered", 5, "Tampa, FL");

console.log(`shipment acme/${shipmentId}\n`);
await deliver("1. created (3 h ago)", created);
await deliver("2. delivered (5 min ago)", delivered);
await deliver("3. in_transit (90 min ago), arriving late", inTransit);
await deliver("4. delivered again, a carrier retry", delivered);
await deliver("5. forged request, wrong secret", event("shipment.exception", 1), "forged");

// The worker is asynchronous: wait until the newest event shows up as the state.
let shipment;
for (let attempt = 0; attempt < 120; attempt++) {
  const response = await fetch(`${stack.apiBaseUrl}/shipments/acme/${shipmentId}`);
  shipment = await response.json();
  if (shipment.state?.lastEventId === delivered.eventId) break;
  await sleep(250);
}

console.log(`\nGET /shipments/acme/${shipmentId}\n`);
console.log(JSON.stringify(shipment, null, 2));
