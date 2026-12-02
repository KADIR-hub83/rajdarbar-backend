import dns from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';

function readDatabaseUrl(): string | undefined {
  if (process.env.DATABASE_URL) {
    return process.env.DATABASE_URL;
  }

  const candidates = ['.env', '.env.local', '.env.development'];

  for (const file of candidates) {
    const fullPath = path.join(process.cwd(), file);

    if (!fs.existsSync(fullPath)) continue;

    const content = fs.readFileSync(fullPath, 'utf8');
    const match = content.match(/^\s*DATABASE_URL\s*=\s*(.*)$/m);

    if (match) {
      let value = match[1].trim();

      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }

      return value;
    }
  }

  return undefined;
}

async function main() {
  const raw = readDatabaseUrl();

  if (!raw) {
    console.log('DATABASE_URL not found in environment or checked env files.');
    return;
  }

  try {
    const url = new URL(raw);

    console.log('===== SAFE DATABASE CONFIG =====');
    console.log('Protocol:', url.protocol);
    console.log('Hostname:', url.hostname);
    console.log('Port:', url.port || '(default)');
    console.log('Database:', url.pathname.replace('/', '') || '(unspecified)');
    console.log('Username/password: REDACTED');

    console.log('\n===== DNS CHECK =====');

    try {
      const result = await dns.lookup(url.hostname, { all: true });
      console.table(result);
      console.log('DNS resolution succeeded.');
    } catch (err: any) {
      console.log('DNS resolution failed.');
      console.log('Error code:', err.code);
      console.log('No credentials displayed.');
    }
  } catch {
    console.log('DATABASE_URL format is invalid.');
    console.log('Value intentionally not displayed.');
  }
}

main();
