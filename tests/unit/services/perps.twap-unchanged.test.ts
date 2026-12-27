/**
 * The shared TWAP view also serves the Spot section: the perpetual figures made from it, over the recorded source, are
 * those the code gave before (the golden file was written by that code).
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { perpsTwapAnswers } from '../../fixtures/perps/twap-perps-answers';

const golden = readFileSync(join(__dirname, '../../fixtures/perps/twap-perps-golden-2026-12-07.json'), 'utf8');

describe('the perpetual answers made from the shared TWAP view', () => {
  it('are byte for byte what they were', () => {
    expect(`${JSON.stringify(perpsTwapAnswers())}\n`).toBe(golden);
  });
});
