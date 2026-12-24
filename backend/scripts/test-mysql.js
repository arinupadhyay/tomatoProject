import { env } from '../src/config/env.js';
import { connectMySQL, disconnectMySQL } from '../src/config/mysql.js';

async function runMySQLConnectionTest() {
  if (!env.mysqlUrl) {
    console.error('[Test] DATABASE_URL is not set in backend/.env. Aborting test.');
    process.exitCode = 1;
    return;
  }

  try {
    console.log('[Test] Testing MySQL connection via Prisma...');
    const connected = await connectMySQL();
    if (!connected) {
      process.exitCode = 1;
      return;
    }
    console.log('[Test] SUCCESS: MySQL connected and responded to SELECT 1.');
  } finally {
    await disconnectMySQL();
  }
}

runMySQLConnectionTest();
