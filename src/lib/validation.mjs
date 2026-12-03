export const EVENT_TYPES = Object.freeze([
  "shipment.created",
  "shipment.picked_up",
  "shipment.in_transit",
  "shipment.exception",
  "shipment.delivered",
]);

// "#" separates the parts of the DynamoDB keys, so no identifier may contain it.
const SOURCE = /^[a-z0-9-]{1,32}$/;
const SHIPMENT_ID = /^[A-Za-z0-9._-]{1,64}$/;
const EVENT_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

const MAX_LOCATION_LENGTH = 120;
// State is ordered by the carrier's own event time. An event dated far in the future would
// outrank every real event that follows it, so it is refused instead.
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

export const isValidSource = (value) => typeof value === "string" && SOURCE.test(value);
export const isValidShipmentId = (value) => typeof value === "string" && SHIPMENT_ID.test(value);

/**
 * Validates a shipment event and returns it in canonical form: only the known fields, with
 * `occurredAt` as a UTC ISO string with milliseconds, so timestamps compare as plain strings.
 * Unknown fields are ignored, because carriers add fields without notice.
 */
export function validateEvent(payload, now = new Date()) {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, errors: ["body must be a JSON object"] };
  }

  const errors = [];
  const { eventId, shipmentId, type, occurredAt, location } = payload;

  if (typeof eventId !== "string" || !EVENT_ID.test(eventId)) {
    errors.push("eventId must be 1 to 128 characters of letters, digits, '.', '_', ':' or '-'");
  }
  if (!isValidShipmentId(shipmentId)) {
    errors.push("shipmentId must be 1 to 64 characters of letters, digits, '.', '_' or '-'");
  }
  if (!EVENT_TYPES.includes(type)) {
    errors.push(`type must be one of: ${EVENT_TYPES.join(", ")}`);
  }

  let occurredAtMs = NaN;
  if (typeof occurredAt === "string" && ISO_TIMESTAMP.test(occurredAt)) {
    occurredAtMs = Date.parse(occurredAt);
  }
  if (Number.isNaN(occurredAtMs)) {
    errors.push("occurredAt must be an ISO 8601 timestamp with a time zone");
  } else if (occurredAtMs > now.getTime() + MAX_FUTURE_SKEW_MS) {
    errors.push("occurredAt is in the future");
  }

  if (location !== undefined) {
    if (typeof location !== "string" || location.length === 0) {
      errors.push("location must be a non-empty string when present");
    } else if (location.length > MAX_LOCATION_LENGTH) {
      errors.push(`location must be at most ${MAX_LOCATION_LENGTH} characters`);
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  const value = {
    eventId,
    shipmentId,
    type,
    occurredAt: new Date(occurredAtMs).toISOString(),
  };
  if (location !== undefined) value.location = location;
  return { ok: true, value };
}
