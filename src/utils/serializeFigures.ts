import { createHash } from 'crypto';
import type { SerializedAnswer } from '../services/perps/perps.markets';

/**
 * An answer serialized once whose figures carry their own time: the ETag is a hash of the whole body, so a poll that
 * finds the same figures gets a 304. Shared by the HIP-3 and HIP-4 sections.
 */
export function serializeFigures(etagPrefix: string, answer: object): SerializedAnswer {
  const body = JSON.stringify(answer);
  return { etag: `W/"${etagPrefix}-${createHash('sha1').update(body).digest('hex').slice(0, 16)}"`, json: `{"success":true,"data":${body}}` };
}
