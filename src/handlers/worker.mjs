import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { processBatch } from "../lib/batch.mjs";
import { createLogger } from "../lib/logger.mjs";
import { projectRecord } from "../lib/projector.mjs";

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const tableName = process.env.TABLE_NAME;

export async function handler(event, context) {
  const log = createLogger({ function: "worker", requestId: context.awsRequestId });
  const result = await processBatch(
    event.Records,
    (record) => projectRecord({ doc, tableName, log }, record),
    log,
  );
  log.info("batch processed", {
    records: event.Records.length,
    failed: result.batchItemFailures.length,
  });
  return result;
}
