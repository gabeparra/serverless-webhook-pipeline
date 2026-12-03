import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { json } from "../lib/http.mjs";
import { createLogger } from "../lib/logger.mjs";
import { InvalidTokenError, getShipment, listByStatus } from "../lib/shipment-queries.mjs";
import { statusOf } from "../lib/shipment-state.mjs";
import { EVENT_TYPES, isValidShipmentId, isValidSource } from "../lib/validation.mjs";

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const tableName = process.env.TABLE_NAME;

const STATUSES = EVENT_TYPES.map(statusOf);
const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;

export async function handler(event, context) {
  const log = createLogger({ function: "query", requestId: context.awsRequestId });
  try {
    return event.resource === "/shipments" ? await list(event) : await getOne(event);
  } catch (error) {
    if (error instanceof InvalidTokenError) return json(400, { error: "invalid_next_token" });
    log.error("query failed", { error: error.message, stack: error.stack });
    return json(500, { error: "internal_error" });
  }
}

async function getOne(event) {
  const { source, shipmentId } = event.pathParameters ?? {};
  if (!isValidSource(source) || !isValidShipmentId(shipmentId)) {
    return json(400, { error: "invalid_shipment_reference" });
  }
  const shipment = await getShipment(doc, tableName, source, shipmentId);
  return shipment ? json(200, shipment) : json(404, { error: "shipment_not_found" });
}

async function list(event) {
  const { status, limit, nextToken } = event.queryStringParameters ?? {};
  if (!STATUSES.includes(status)) {
    return json(400, { error: "invalid_status", allowed: STATUSES });
  }
  const pageSize = limit === undefined ? DEFAULT_PAGE_SIZE : Number(limit);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    return json(400, { error: "invalid_limit", max: MAX_PAGE_SIZE });
  }
  return json(200, await listByStatus(doc, tableName, { status, limit: pageSize, nextToken }));
}
