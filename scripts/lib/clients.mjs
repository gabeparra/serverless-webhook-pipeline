import { SQSClient } from "@aws-sdk/client-sqs";

/**
 * By default the SDK sends each SQS request to the host named in the queue URL. LocalStack
 * builds its queue URLs with the port it listens on inside the container, which is not the
 * port published on the host, so the client is told to use its configured endpoint instead.
 */
export const createSqsClient = () => new SQSClient({ useQueueUrlAsEndpoint: false });
