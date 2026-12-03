import { applyEvent } from "./shipment-state.mjs";
import { isValidSource, validateEvent } from "./validation.mjs";

/**
 * Reads a shipment event out of an SQS message body, which is the EventBridge envelope with
 * the event under `detail`. Anything else throws: a queue accepts messages from any producer
 * with permission to send, so the worker checks the shape again instead of trusting it.
 */
export function parseShipmentEvent(body, now = new Date()) {
  let envelope;
  try {
    envelope = JSON.parse(body);
  } catch {
    throw new Error("message body is not JSON");
  }
  const detail = envelope?.detail;
  const validation = validateEvent(detail, now);
  if (!validation.ok) {
    throw new Error(`message is not a shipment event: ${validation.errors.join("; ")}`);
  }
  if (!isValidSource(detail.source)) {
    throw new Error("message is not a shipment event: source is missing or malformed");
  }
  const correlationId =
    typeof detail.correlationId === "string" ? detail.correlationId : String(envelope.id);
  return { ...validation.value, source: detail.source, correlationId };
}

/** Applies one SQS record to the current-state view. Throws if the record cannot be applied. */
export async function projectRecord({ doc, tableName, log, now = () => new Date() }, record) {
  const event = parseShipmentEvent(record.body, now());
  const { applied } = await applyEvent(doc, tableName, event, now());
  log.info(applied ? "state updated" : "event ignored, state is already newer", {
    correlationId: event.correlationId,
    messageId: record.messageId,
    source: event.source,
    eventId: event.eventId,
    shipmentId: event.shipmentId,
    type: event.type,
    applied,
  });
}
