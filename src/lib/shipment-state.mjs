import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { STATE_SK, shipmentPk, statusIndexPk, statusIndexSk } from "./keys.mjs";

// Only used to break ties between events with the same timestamp.
const STATUS_RANK = Object.freeze({
  created: 1,
  picked_up: 2,
  in_transit: 3,
  exception: 4,
  delivered: 5,
});

export const statusOf = (type) => type.slice("shipment.".length);

/**
 * A string that sorts events by carrier timestamp, then lifecycle rank, then event id.
 *
 * It is a total order, so the state after any set of events is the event with the largest
 * key, whatever order they arrived in and however often they were repeated. `occurredAt` is
 * fixed width (validation normalises it) and the rank is one digit, so comparing the strings
 * compares the three parts in turn.
 */
export function orderKey(event) {
  return `${event.occurredAt}#${STATUS_RANK[statusOf(event.type)]}#${event.eventId}`;
}

/**
 * Moves the shipment's state item to this event if the event is newer than what is stored.
 *
 * The comparison happens inside DynamoDB as a condition on the write, not as a read followed
 * by a write, so two workers handling events for the same shipment cannot interleave. A
 * failed condition means the event is a duplicate or older than the current state: that is a
 * normal outcome and the message is done.
 */
export async function applyEvent(doc, tableName, event, now = new Date()) {
  const status = statusOf(event.type);
  const names = { "#status": "status", "#source": "source", "#version": "version" };
  const values = {
    ":status": status,
    ":orderKey": orderKey(event),
    ":occurredAt": event.occurredAt,
    ":eventId": event.eventId,
    ":correlationId": event.correlationId,
    ":source": event.source,
    ":shipmentId": event.shipmentId,
    ":indexPk": statusIndexPk(status),
    ":indexSk": statusIndexSk(event.occurredAt, event.source, event.shipmentId),
    ":updatedAt": now.toISOString(),
    ":zero": 0,
    ":one": 1,
  };
  let update =
    "SET #status = :status, orderKey = :orderKey, lastEventAt = :occurredAt, " +
    "lastEventId = :eventId, correlationId = :correlationId, #source = :source, " +
    "shipmentId = :shipmentId, GSI1PK = :indexPk, GSI1SK = :indexSk, updatedAt = :updatedAt, " +
    "#version = if_not_exists(#version, :zero) + :one";

  // The state mirrors the newest event, so a location from an older event must not linger.
  names["#location"] = "location";
  if (event.location === undefined) {
    update += " REMOVE #location";
  } else {
    update += ", #location = :location";
    values[":location"] = event.location;
  }

  try {
    await doc.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { PK: shipmentPk(event.source, event.shipmentId), SK: STATE_SK },
        UpdateExpression: update,
        ConditionExpression: "attribute_not_exists(PK) OR orderKey < :orderKey",
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }),
    );
    return { applied: true };
  } catch (error) {
    if (error.name === "ConditionalCheckFailedException") return { applied: false };
    throw error;
  }
}
