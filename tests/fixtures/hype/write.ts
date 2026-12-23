import { writeFileSync } from 'fs';
import { join } from 'path';
import { answerOf, ERRORS, FIXTURES, index } from './answers';

for (const fixture of FIXTURES) writeFileSync(join(__dirname, fixture.file), answerOf(fixture));
for (const [file, body] of Object.entries(ERRORS)) writeFileSync(join(__dirname, file), `${JSON.stringify(body)}\n`);
writeFileSync(join(__dirname, 'index.json'), `${JSON.stringify(index(), null, 2)}\n`);
