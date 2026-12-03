import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { EventBridgeClient } from "@aws-sdk/client-eventbridge";
import { SSMClient } from "@aws-sdk/client-ssm";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { correlationIdOf, json, lowerCaseHeaders, rawBodyOf } from "../lib/http.mjs";
import { handleWebhook } from "../lib/ingest.mjs";
import { createLogger } from "../lib/logger.mjs";
import { createSecretsLoader } from "../lib/secrets.mjs";

// Module scope runs once per execution environment (the cold start). Clients, their
// connections and the cached secrets are reused by every warm invocation after that.
const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const eventBridge = new EventBridgeClient({});
const getSecrets = createSecretsLoader({
  ssm: new SSMClient({}),
  parameterName: process.env.SECRETS_PARAMETER,
  ttlMs: 5 * 60 * 1000,
});
const config = {
  tableName: process.env.TABLE_NAME,
  busName: process.env.EVENT_BUS_NAME,
  replayWindowSeconds: Number(process.env.REPLAY_WINDOW_SECONDS),
};

export async function handler(event, context) {
  const headers = lowerCaseHeaders(event.headers);
  const correlationId = correlationIdOf(headers, context.awsRequestId);
  const log = createLogger({ function: "ingest", requestId: context.awsRequestId, correlationId });

  try {
    const { status, body } = await handleWebhook(
      { doc, eventBridge, getSecrets, config, log },
      { source: event.pathParameters?.source, headers, rawBody: rawBodyOf(event), correlationId },
    );
    return json(status, body);
  } catch (error) {
    // A 5xx tells the sender to deliver again, which is what recovers a failed publish.
    log.error("ingest failed", { error: error.message, stack: error.stack });
    return json(500, { error: "internal_error", correlationId });
  }
}
