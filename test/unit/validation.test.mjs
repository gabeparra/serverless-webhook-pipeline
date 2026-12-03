import assert from "node:assert/strict";
import { test } from "node:test";
import { isValidShipmentId, isValidSource, validateEvent } from "../../src/lib/validation.mjs";

const NOW = new Date("2026-12-03T12:00:00.000Z");
const valid = (overrides = {}) => ({
  eventId: "evt-1",
  shipmentId: "TRK-1",
  type: "shipment.in_transit",
  occurredAt: "2026-12-03T11:00:00Z",
  ...overrides,
});

test("accepts a minimal event and returns it in canonical form", () => {
  assert.deepEqual(validateEvent(valid(), NOW), {
    ok: true,
    value: {
      eventId: "evt-1",
      shipmentId: "TRK-1",
      type: "shipment.in_transit",
      occurredAt: "2026-12-03T11:00:00.000Z",
    },
  });
});

test("normalises offsets and sub-millisecond precision to UTC milliseconds", () => {
  const offset = validateEvent(valid({ occurredAt: "2026-12-03T06:00:00-05:00" }), NOW);
  assert.equal(offset.value.occurredAt, "2026-12-03T11:00:00.000Z");
  const micros = validateEvent(valid({ occurredAt: "2026-12-03T11:00:00.123456Z" }), NOW);
  assert.equal(micros.value.occurredAt, "2026-12-03T11:00:00.123Z");
});

test("keeps a location and drops fields it does not know", () => {
  const result = validateEvent(valid({ location: "Orlando, FL", carrierInternal: { a: 1 } }), NOW);
  assert.equal(result.value.location, "Orlando, FL");
  assert.equal("carrierInternal" in result.value, false);
});

test("reports every problem in one response", () => {
  const result = validateEvent({ eventId: "", type: "shipment.lost" }, NOW);
  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 4);
});

test("rejects identifiers that contain the key separator", () => {
  assert.equal(validateEvent(valid({ eventId: "evt#1" }), NOW).ok, false);
  assert.equal(validateEvent(valid({ shipmentId: "TRK#1" }), NOW).ok, false);
  assert.equal(isValidShipmentId("TRK#1"), false);
  assert.equal(isValidSource("acme#x"), false);
});

test("rejects a timestamp without a time zone or one that is not a date", () => {
  assert.equal(validateEvent(valid({ occurredAt: "2026-12-03T11:00:00" }), NOW).ok, false);
  assert.equal(validateEvent(valid({ occurredAt: "2026-13-45T11:00:00Z" }), NOW).ok, false);
  assert.equal(validateEvent(valid({ occurredAt: 1796270400 }), NOW).ok, false);
});

test("rejects an event dated beyond the allowed clock skew, accepts one inside it", () => {
  const inside = validateEvent(valid({ occurredAt: "2026-12-03T12:04:59Z" }), NOW);
  assert.equal(inside.ok, true);
  const beyond = validateEvent(valid({ occurredAt: "2026-12-03T12:05:01Z" }), NOW);
  assert.deepEqual(beyond.errors, ["occurredAt is in the future"]);
});

test("rejects bodies that are not JSON objects", () => {
  for (const body of [null, [], "text", 42]) {
    assert.deepEqual(validateEvent(body, NOW), {
      ok: false,
      errors: ["body must be a JSON object"],
    });
  }
});

test("rejects an empty, non-string or oversized location", () => {
  assert.equal(validateEvent(valid({ location: "" }), NOW).ok, false);
  assert.equal(validateEvent(valid({ location: 7 }), NOW).ok, false);
  assert.equal(validateEvent(valid({ location: "x".repeat(121) }), NOW).ok, false);
});

test("source names are lowercase letters, digits and hyphens", () => {
  assert.equal(isValidSource("acme-logistics-2"), true);
  assert.equal(isValidSource("Acme"), false);
  assert.equal(isValidSource(""), false);
  assert.equal(isValidSource(undefined), false);
});
