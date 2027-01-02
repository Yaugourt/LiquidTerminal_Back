/**
 * What a test waits on instead of a delay. A delay is a guess: on a loaded machine the event comes after it, or the delay
 * itself lasts long enough to run out a window of the code under test.
 */
import type WebSocket from 'ws';

/**
 * Resolves once the server has handled everything `ws` sent, and `ws` has received everything the server had sent it by then.
 *
 * A protocol ping leaves after the messages and its pong comes back after the answers: a connection keeps its order both ways.
 * It is not a message, so it does not count in the server's message rate. What was not received by then was not sent.
 */
export function settled(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const closed = (code: number): void => reject(new Error(`The socket closed (${code}) before the server answered`));
    ws.once('close', closed);
    ws.once('pong', () => {
      ws.off('close', closed);
      resolve();
    });
    ws.ping();
  });
}

/** Resolves once `done` holds. Gives up, naming `what`, before the 5 s limit of a test. */
export async function until(done: () => boolean, what: string): Promise<void> {
  // Turns, not a clock: a test may have frozen `Date.now`.
  for (let turn = 0; turn < 700; turn++) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Still waiting for ${what}`);
}
