import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import { EVENT_SK_PREFIX, STATE_SK, STATUS_INDEX, shipmentPk, statusIndexPk } from "./keys.mjs";
import { orderKey } from "./shipment-state.mjs";

export class InvalidTokenError extends Error {}

/**
 * One Query on the shipment's partition returns its state item and its whole event history.
 * History is sorted with the same key the state uses, so once every event has been applied
 * the last entry is the event the state reflects.
 */
export async function getShipment(doc, tableName, source, shipmentId) {
  const items = [];
  let startKey;
  do {
    const page = await doc.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "PK = :pk",
        ExpressionAttributeValues: { ":pk": shipmentPk(source, shipmentId) },
        ExclusiveStartKey: startKey,
      }),
    );
    items.push(...page.Items);
    startKey = page.LastEvaluatedKey;
  } while (startKey);

  if (items.length === 0) return null;

  const stateItem = items.find((item) => item.SK === STATE_SK);
  const events = items
    .filter((item) => item.SK.startsWith(EVENT_SK_PREFIX))
    .sort((a, b) => (orderKey(a) < orderKey(b) ? -1 : 1))
    .map(toEventView);
  return { source, shipmentId, state: stateItem ? toStateView(stateItem) : null, events };
}

/** Shipments currently in `status`, most recent event first, one page at a time. */
export async function listByStatus(doc, tableName, { status, limit, nextToken }) {
  const indexPk = statusIndexPk(status);
  const page = await doc.send(
    new QueryCommand({
      TableName: tableName,
      IndexName: STATUS_INDEX,
      KeyConditionExpression: "GSI1PK = :pk",
      ExpressionAttributeValues: { ":pk": indexPk },
      ScanIndexForward: false,
      Limit: limit,
      ExclusiveStartKey: nextToken ? decodeToken(nextToken, indexPk) : undefined,
    }),
  );
  return {
    shipments: page.Items.map(toStateView),
    nextToken: page.LastEvaluatedKey ? encodeToken(page.LastEvaluatedKey) : null,
  };
}

// The views name their fields, so keys and other internal attributes never reach a client.
function toStateView(item) {
  const { source, shipmentId, status, lastEventAt, lastEventId, location } = item;
  const { version, updatedAt, correlationId } = item;
  return {
    source,
    shipmentId,
    status,
    lastEventAt,
    lastEventId,
    location,
    version,
    updatedAt,
    correlationId,
  };
}

function toEventView(item) {
  const { eventId, type, occurredAt, location, receivedAt, publishedAt, correlationId } = item;
  return { eventId, type, occurredAt, location, receivedAt, publishedAt, correlationId };
}

// The page token is DynamoDB's LastEvaluatedKey. It comes back from the client, so it is
// checked for shape and for belonging to the status being listed before it is used.
const TOKEN_KEYS = ["GSI1PK", "GSI1SK", "PK", "SK"];

export function encodeToken(lastEvaluatedKey) {
  return Buffer.from(JSON.stringify(lastEvaluatedKey)).toString("base64url");
}

export function decodeToken(token, expectedIndexPk) {
  let key;
  try {
    key = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    throw new InvalidTokenError("nextToken is not valid");
  }
  const wellFormed =
    key !== null &&
    typeof key === "object" &&
    Object.keys(key).sort().join() === TOKEN_KEYS.join() &&
    TOKEN_KEYS.every((name) => typeof key[name] === "string") &&
    key.GSI1PK === expectedIndexPk;
  if (!wellFormed) throw new InvalidTokenError("nextToken is not valid");
  return key;
}
