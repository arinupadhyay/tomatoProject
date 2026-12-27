import './lib/isolatedStores.js'; // must stay first: connects to TEST_DATABASE_URL, and only reads
import { connectMySQL, disconnectMySQL } from '../src/config/mysql.js';

async function runMySQLConnectionTest() {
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
