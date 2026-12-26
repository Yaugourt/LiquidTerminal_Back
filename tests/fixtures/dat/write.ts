import { writeFileSync } from 'fs';
import { join } from 'path';
import { FIXTURES, index, OFF } from './answers';

/* `npx ts-node tests/fixtures/dat/write.ts` writes the answers again; copy them to the front's scripts/fixtures/dat. */
async function write(): Promise<void> {
  for (const { file, make } of FIXTURES) writeFileSync(join(__dirname, file), `${await make()}\n`);
  writeFileSync(join(__dirname, 'off.503.json'), `${JSON.stringify(OFF)}\n`);
  writeFileSync(join(__dirname, 'index.json'), `${JSON.stringify(index(), null, 2)}\n`);
}
// The Redis client the service imports keeps timers: end the process once the files are there.
void write().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  }
);
