import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';

/**
 * Whether the running code answers a request someone is waiting for.
 *
 * It is over when the response ends or its connection drops: what a request starts keeps its async context for good, so a
 * timer or a loop created by the first visitor of a page would otherwise count as a visitor for ever.
 */
const storage = new AsyncLocalStorage<{ open: boolean }>();

export function answeringRequestMiddleware(_req: Request, res: Response, next: NextFunction): void {
  const request = { open: true };
  const close = (): void => {
    request.open = false;
  };
  res.once('finish', close);
  res.once('close', close);
  storage.run(request, next);
}

export const isAnsweringRequest = (): boolean => storage.getStore()?.open === true;
