import { markPublished, recordEvent } from "./event-store.mjs";
import { publishEvent } from "./publisher.mjs";
import { verifySignature } from "./signature.mjs";
import { isValidSource, validateEvent } from "./validation.mjs";

/**
 * Verifies, validates, stores and publishes one webhook delivery.
 *
 * The store and the publish are two separate calls that cannot be made atomic. The order is
 * store first, then publish, then stamp `publishedAt` on the stored event. If anything after
 * the store fails, the error propagates, the sender gets a 5xx and redelivers, and the
 * redelivery finds an event without `publishedAt` and publishes it then. A redelivery of an
 * event that is already published is acknowledged without publishing again.
 */
export async function handleWebhook(deps, request) {
  const { doc, eventBridge, getSecrets, config, log, now = () => new Date() } = deps;
  const { source, headers, rawBody, correlationId } = request;

  const secrets = isValidSource(source) ? (await getSecrets()).get(source) : undefined;
  const verdict = verifySignature({
    secrets,
    timestamp: headers["x-webhook-timestamp"],
    signature: headers["x-webhook-signature"],
    rawBody,
    nowSeconds: Math.floor(now().getTime() / 1000),
    toleranceSeconds: config.replayWindowSeconds,
  });
  if (!verdict.ok) {
    log.warn("webhook rejected", { source, reason: verdict.reason });
    const error = verdict.reason === "stale_timestamp" ? "stale_timestamp" : "invalid_signature";
    return { status: 401, body: { error } };
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    log.warn("webhook rejected", { source, reason: "invalid_json" });
    return { status: 400, body: { error: "invalid_json" } };
  }
  const validation = validateEvent(payload, now());
  if (!validation.ok) {
    log.warn("webhook rejected", { source, reason: "invalid_payload", details: validation.errors });
    return { status: 400, body: { error: "invalid_payload", details: validation.errors } };
  }

  const event = { ...validation.value, source, receivedAt: now().toISOString(), correlationId };
  const stored = await recordEvent(doc, config.tableName, event);
  const fields = { source, eventId: event.eventId, shipmentId: event.shipmentId, type: event.type };

  if (!stored.created && stored.event.publishedAt) {
    log.info("duplicate delivery acknowledged", fields);
    return { status: 200, body: { status: "duplicate", eventId: event.eventId } };
  }

  // On a redelivery this publishes the stored copy, not the new request: first write wins.
  await publishEvent(eventBridge, config.busName, stored.event);
  await markPublished(doc, config.tableName, stored.event, now().toISOString());

  if (!stored.created) {
    log.info("stored event published on redelivery", {
      ...fields,
      originalCorrelationId: stored.event.correlationId,
    });
    return { status: 200, body: { status: "duplicate", eventId: event.eventId } };
  }
  log.info("event accepted", fields);
  return { status: 202, body: { status: "accepted", eventId: event.eventId, correlationId } };
}
