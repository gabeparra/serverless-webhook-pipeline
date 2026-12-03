import { PutEventsCommand } from "@aws-sdk/client-eventbridge";

export const EVENT_SOURCE = "webhook-pipeline.ingest";

/**
 * Publishes one shipment event; the detail-type is the event type, which the rules route on.
 *
 * PutEvents answers HTTP 200 even when it rejects an entry, and reports that only through
 * FailedEntryCount. Without the check below a rejected event would be lost silently.
 */
export async function publishEvent(eventBridge, busName, event) {
  const { publishedAt, ...detail } = event;
  const result = await eventBridge.send(
    new PutEventsCommand({
      Entries: [
        {
          EventBusName: busName,
          Source: EVENT_SOURCE,
          DetailType: event.type,
          Detail: JSON.stringify(detail),
        },
      ],
    }),
  );
  if (result.FailedEntryCount > 0) {
    const [entry] = result.Entries;
    throw new Error(`EventBridge rejected the event: ${entry.ErrorCode}: ${entry.ErrorMessage}`);
  }
}
