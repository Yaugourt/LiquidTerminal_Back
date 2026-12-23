import { writeFileSync } from 'fs';
import { join } from 'path';
import { ERRORS, FIXTURES, index } from './answers';

async function write(): Promise<void> {
  for (const { file, make } of FIXTURES) writeFileSync(join(__dirname, file), `${await make()}\n`);
  for (const [file, { body }] of Object.entries(ERRORS)) writeFileSync(join(__dirname, file), `${JSON.stringify(body)}\n`);
  writeFileSync(join(__dirname, 'index.json'), `${JSON.stringify(index(), null, 2)}\n`);
}
// The clients the service imports keep timers: end the process once the files are there.
void write().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  }
);
