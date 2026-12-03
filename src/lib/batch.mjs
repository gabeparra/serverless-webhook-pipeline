/**
 * Runs the handler for every SQS record and returns the partial batch response.
 *
 * Lambda deletes the records that are not listed in `batchItemFailures` and leaves the listed
 * ones on the queue, where they become visible again and count one more receive towards the
 * dead letter queue. Throwing instead would put the whole batch back, including the records
 * that succeeded. This only works when the event source mapping is created with
 * `FunctionResponseTypes: [ReportBatchItemFailures]`; without it Lambda ignores the return
 * value and treats a handler that did not throw as a full success.
 */
export async function processBatch(records, handleRecord, log) {
  const batchItemFailures = [];
  for (const record of records) {
    try {
      await handleRecord(record);
    } catch (error) {
      log.error("record failed", {
        messageId: record.messageId,
        receiveCount: Number(record.attributes?.ApproximateReceiveCount),
        error: error.message,
      });
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures };
}
