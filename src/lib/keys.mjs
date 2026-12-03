// Key design of the single table. The README documents the access patterns these serve.

export const STATE_SK = "STATE";
export const EVENT_SK_PREFIX = "EVENT#";
export const STATUS_INDEX = "GSI1";

export const shipmentPk = (source, shipmentId) => `SHIPMENT#${source}#${shipmentId}`;
export const eventSk = (eventId) => `${EVENT_SK_PREFIX}${eventId}`;
export const statusIndexPk = (status) => `STATUS#${status}`;
export const statusIndexSk = (lastEventAt, source, shipmentId) =>
  `${lastEventAt}#${source}#${shipmentId}`;
