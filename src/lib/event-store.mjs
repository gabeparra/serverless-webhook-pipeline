import { GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { eventSk, shipmentPk } from "./keys.mjs";

const keyOf = (event) => ({
  PK: shipmentPk(event.source, event.shipmentId),
  SK: eventSk(event.eventId),
});

/**
 * Stores the event unless one with the same key is already there. The conditional put is the
 * idempotency check: DynamoDB evaluates the condition and writes in one atomic step, so two
 * concurrent deliveries of the same event cannot both be "first".
 *
 * Returns the stored event either way. On a duplicate that is the first delivery's copy,
 * which carries `publishedAt` once it has been handed to the bus.
 */
export async function recordEvent(doc, tableName, event) {
  try {
    await doc.send(
      new PutCommand({
        TableName: tableName,
        Item: { ...keyOf(event), ...event },
        ConditionExpression: "attribute_not_exists(PK)",
      }),
    );
    return { created: true, event };
  } catch (error) {
    if (error.name !== "ConditionalCheckFailedException") throw error;
  }

  const { Item } = await doc.send(
    new GetCommand({ TableName: tableName, Key: keyOf(event), ConsistentRead: true }),
  );
  if (!Item) throw new Error(`event ${event.eventId} vanished between the put and the read`);
  const { PK, SK, ...stored } = Item;
  return { created: false, event: stored };
}

export async function markPublished(doc, tableName, event, publishedAt) {
  await doc.send(
    new UpdateCommand({
      TableName: tableName,
      Key: keyOf(event),
      UpdateExpression: "SET publishedAt = :publishedAt",
      ConditionExpression: "attribute_exists(PK)",
      ExpressionAttributeValues: { ":publishedAt": publishedAt },
    }),
  );
}
