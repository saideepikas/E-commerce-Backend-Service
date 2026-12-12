import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import pg from 'pg';
import { env } from '../src/config/env.js';

const { Client } = pg;
const databaseName = 'mango_ecommerce_test';
const schemaPath = join(dirname(fileURLToPath(import.meta.url)), '../schema.sql');

function connectionForDatabase(database) {
  if (!env.databaseUrl) {
    return {
      host: process.env.PGHOST || 'localhost',
      port: Number(process.env.PGPORT || 5432),
      user: process.env.PGUSER || 'postgres',
      password: process.env.PGPASSWORD,
      database,
      connectionTimeoutMillis: 5000,
    };
  }

  const url = new URL(env.databaseUrl);
  url.pathname = `/${database}`;
  return { connectionString: url.toString(), connectionTimeoutMillis: 5000 };
}

let adminClient;
let testClient;
try {
  adminClient = new Client(connectionForDatabase('postgres'));
  await adminClient.connect();
  const result = await adminClient.query('SELECT 1 FROM pg_database WHERE datname = $1', [
    databaseName,
  ]);
  if (!result.rowCount) {
    await adminClient.query(`CREATE DATABASE "${databaseName}"`);
    console.log(`Created ${databaseName}.`);
  } else {
    console.log(`${databaseName} already exists; applying the idempotent schema.`);
  }

  testClient = new Client(connectionForDatabase(databaseName));
  await testClient.connect();
  await testClient.query(await readFile(schemaPath, 'utf8'));
  console.log(`Initialized ${databaseName} from ${schemaPath}.`);
  console.log(
    `For backend integration tests, set DATABASE_URL to the ${databaseName} connection URL.`,
  );
} catch (error) {
  const message =
    error.message || [error.code, error.address, error.port].filter(Boolean).join(' ');
  console.error(`Test database initialization error: ${message || String(error)}`);
  process.exitCode = 1;
} finally {
  await testClient?.end().catch(() => {});
  await adminClient?.end().catch(() => {});
}
