import { HypeDexerInfoClient, resetInfoPacing, resetInfoProxyOutages } from '../../../src/clients/hypedexer/rest/info/info.client';
import { CircuitBreakerService } from '../../../src/core/circuit.breaker.service';

/**
 * HypeDexer's `/info` relay over a fake `fetch`, so that a test runs the REAL client (its pacing, its `hypedexer-info`
 * breaker, its payload checks) against recorded answers or failures, with no network. The breaker reads `Date.now`.
 */

/** One request the relay received: the body a loop sent. */
export type RelayRequest = Record<string, unknown>;

/** What the fake relay does with a request: an answer (any JSON), or one of the failure kinds a read can meet. */
export type RelayReply = { json: unknown } | { status: number } | { timeout: true } | { networkError: true };

export interface FakeRelay {
  /** The requests received, in order. */
  requests: RelayRequest[];
  /** The URL of every request the fake `fetch` received, relay or not (a request to Hyperliquid itself is answered like the relay's: tests tell them apart here). */
  urls: string[];
  /** What it answers from now on: one reply for every request, or a function of the request. */
  replyWith(reply: RelayReply | ((request: RelayRequest) => RelayReply)): void;
  /** The real client, the one the loops use. */
  client: HypeDexerInfoClient;
  /** Gives the global `fetch` back, and a fresh breaker. */
  restore(): void;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A fresh breaker and pacing for the next test: the breaker is a process-wide singleton by name. */
export function resetRelayState(): void {
  resetInfoProxyOutages();
  resetInfoPacing(0);
  const client = HypeDexerInfoClient.getInstance();
  (CircuitBreakerService as unknown as { instances: Map<string, unknown> }).instances.delete('hypedexer-info');
  (client as unknown as { circuitBreaker: CircuitBreakerService }).circuitBreaker = CircuitBreakerService.getInstance('hypedexer-info');
}

export function installFakeRelay(initial: RelayReply | ((request: RelayRequest) => RelayReply)): FakeRelay {
  const realFetch = global.fetch;
  let reply = initial;
  const requests: RelayRequest[] = [];
  const urls: string[] = [];
  global.fetch = (async (url: unknown, init?: RequestInit) => {
    urls.push(String(url));
    const request = JSON.parse(String(init?.body)) as RelayRequest;
    requests.push(request);
    const answer = typeof reply === 'function' ? reply(request) : reply;
    if ('json' in answer) return json(200, answer.json);
    if ('status' in answer) return json(answer.status, { error: 'refused' });
    if ('timeout' in answer) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'AbortError' });
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  resetRelayState();
  return {
    requests,
    urls,
    replyWith: (next) => {
      reply = next;
    },
    client: HypeDexerInfoClient.getInstance(),
    restore: () => {
      global.fetch = realFetch;
      resetRelayState();
    },
  };
}

/** The failure kinds of a relay read, each with the reply that makes it. The wrong shape is a 200 that is not what the type answers. */
export const RELAY_FAILURES: ReadonlyArray<{ kind: string; reply: RelayReply }> = [
  { kind: 'an error status', reply: { status: 500 } },
  { kind: 'a refusal (402)', reply: { status: 402 } },
  { kind: 'a timeout', reply: { timeout: true } },
  { kind: 'a dropped connection', reply: { networkError: true } },
  { kind: 'an answer of the wrong shape', reply: { json: { unexpected: 'shape' } } },
];
