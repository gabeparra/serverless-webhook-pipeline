import { createLogger } from "../../src/lib/logger.mjs";

/**
 * Stands in for an AWS SDK v3 client. It records each command as `{ name, input }` and
 * answers with whatever `respond` returns or throws, so no test here touches the network.
 */
export function fakeClient(respond = () => ({})) {
  const calls = [];
  return {
    calls,
    async send(command) {
      const call = { name: command.constructor.name, input: command.input };
      calls.push(call);
      return respond(call);
    },
  };
}

export function awsError(name, message = name) {
  return Object.assign(new Error(message), { name });
}

/** A logger that keeps its entries as parsed objects. */
export function capturingLogger() {
  const entries = [];
  const log = createLogger({}, (line) => entries.push(JSON.parse(line)));
  return { log, entries };
}
