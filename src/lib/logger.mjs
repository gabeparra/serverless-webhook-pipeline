/**
 * One JSON object per line. Lines go straight to stdout instead of through console.log, because
 * the Lambda runtime prefixes console output with a timestamp and request id, and the line
 * would no longer be plain JSON.
 */
export function createLogger(context = {}, write = (line) => process.stdout.write(line)) {
  const at = (level) => (message, fields) => {
    const entry = { time: new Date().toISOString(), level, message, ...context, ...fields };
    write(`${JSON.stringify(entry)}\n`);
  };
  return {
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
    with: (extra) => createLogger({ ...context, ...extra }, write),
  };
}
