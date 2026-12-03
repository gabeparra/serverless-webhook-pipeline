import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
} from "@aws-sdk/client-sqs";

const RECEIVE_BATCH = 10;

/**
 * Lists up to `max` messages without consuming them. Each message is hidden while the
 * listing runs, so it is returned once, and is made visible again at the end.
 */
export async function peek(sqs, queueUrl, max = 100) {
  const messages = await receiveUpTo(sqs, queueUrl, max);
  for (const message of messages) {
    await sqs.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: queueUrl,
        ReceiptHandle: message.ReceiptHandle,
        VisibilityTimeout: 0,
      }),
    );
  }
  return messages;
}

/**
 * Moves up to `max` messages from a dead letter queue back to the queue they came from.
 *
 * Each message is sent first and deleted second. A crash between the two leaves the message
 * in both queues, so a redrive can deliver twice but cannot lose a message. The consumer is
 * idempotent, which makes the extra delivery harmless. The moved message is a new message:
 * its receive count starts again at zero.
 */
export async function redrive(sqs, { fromUrl, toUrl, max = 100 }) {
  const messages = await receiveUpTo(sqs, fromUrl, max);
  for (const message of messages) {
    await sqs.send(
      new SendMessageCommand({
        QueueUrl: toUrl,
        MessageBody: message.Body,
        MessageAttributes: message.MessageAttributes,
      }),
    );
    await sqs.send(
      new DeleteMessageCommand({ QueueUrl: fromUrl, ReceiptHandle: message.ReceiptHandle }),
    );
  }
  return messages;
}

async function receiveUpTo(sqs, queueUrl, max) {
  const messages = [];
  while (messages.length < max) {
    const { Messages = [] } = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: Math.min(RECEIVE_BATCH, max - messages.length),
        MessageAttributeNames: ["All"],
        VisibilityTimeout: 30,
        WaitTimeSeconds: 1,
      }),
    );
    if (Messages.length === 0) break;
    messages.push(...Messages);
  }
  return messages;
}
