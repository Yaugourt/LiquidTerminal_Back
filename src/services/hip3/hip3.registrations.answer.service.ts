import type { RegistrationWindow, RegistrationsQueryStatus } from '../../contracts/hip3/registrations';
import type { SerializedAnswer } from '../perps/perps.markets';
import { knownDexes, type KnownDexes } from './hip3.registry';
import { snapshotKnownDexes } from './hip3.registry.snapshot';
import { registrationsAnswer, registrationsPage, type RegistrationsDexFilter, type RegistrationsView } from './hip3.registrations';
import { Hip3RegistrationsReader } from './hip3.registrations.reader';

/** The literal that asks for the attempts that name no DEX (a bare market name, or an empty `dex`). */
export const REGISTRATIONS_NO_DEX = 'none';

/** The request, as the route validated it. `dex` is a code, `none`, or absent. */
export interface RegistrationsRequest {
  status: RegistrationsQueryStatus;
  dex: string | null;
  window: RegistrationWindow;
  page: number;
}

/** What the route does next: send the answer, say there is no digest yet (503), or say the DEX is unknown (404). */
export type RegistrationsOutcome = { kind: 'ok'; answer: SerializedAnswer } | { kind: 'no_copy' } | { kind: 'unknown_dex' };

/** What the service leans on. Every one has a default; the tests give fakes. Every one is a copy in RAM or Redis, none calls an upstream. */
export interface Hip3RegistrationsAnswerDeps {
  view: () => Promise<RegistrationsView | null>;
  /** The DEX registry; `codes` are those of the digest. Null when there is no market snapshot to build it from. */
  registry: (codes: readonly string[]) => Promise<KnownDexes | null>;
  now: () => number;
}

const defaultDeps = (): Hip3RegistrationsAnswerDeps => ({
  view: () => Hip3RegistrationsReader.getInstance().get(),
  registry: (codes) => snapshotKnownDexes(codes).catch(() => null),
  now: Date.now,
});

/**
 * The answer of `GET /hip3/registrations`: a page of the digest, filtered in memory. The DEX is resolved against the
 * registry (the DEX of the universe and of the caps copy, and those of the digest) before the page is built, so an
 * unknown code never reaches the filters, and no key grows with the input: nothing is cached per request. Without a
 * market snapshot the registry is the digest's own DEX.
 */
export class Hip3RegistrationsAnswerService {
  private static instance: Hip3RegistrationsAnswerService;

  constructor(private readonly deps: Hip3RegistrationsAnswerDeps = defaultDeps()) {}

  public static getInstance(): Hip3RegistrationsAnswerService {
    if (!Hip3RegistrationsAnswerService.instance) Hip3RegistrationsAnswerService.instance = new Hip3RegistrationsAnswerService();
    return Hip3RegistrationsAnswerService.instance;
  }

  public async get(request: RegistrationsRequest): Promise<RegistrationsOutcome> {
    const view = await this.deps.view();
    if (!view) return { kind: 'no_copy' };
    const filter = await this.filterOf(request.dex, view);
    if (!filter) return { kind: 'unknown_dex' };
    return { kind: 'ok', answer: registrationsAnswer(registrationsPage(view, { status: request.status, dex: filter, window: request.window, page: request.page }, this.deps.now())) };
  }

  private async filterOf(dex: string | null, view: RegistrationsView): Promise<RegistrationsDexFilter | null> {
    if (dex === null) return { kind: 'all' };
    if (dex.toLowerCase() === REGISTRATIONS_NO_DEX) return { kind: 'none' };
    const registry = (await this.deps.registry(view.dexCodes)) ?? knownDexes(view.dexCodes);
    const resolved = registry.resolve(dex);
    return resolved === null ? null : { kind: 'dex', dex: resolved };
  }
}
