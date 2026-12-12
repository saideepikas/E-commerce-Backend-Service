import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import pg from 'pg';

const { Client } = pg;
const databaseName = 'mango_ecommerce';
const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const schemaPath = join(scriptDirectory, '../../schema.sql');
const connection = process.env.DATABASE_URL
  ? { connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000 }
  : {
      host: process.env.PGHOST || 'localhost',
      port: Number(process.env.PGPORT || 5432),
      user: process.env.PGUSER || 'postgres',
      password: process.env.PGPASSWORD,
      connectionTimeoutMillis: 5000,
    };

function connectionForDatabase(database) {
  if (!connection.connectionString) return { ...connection, database };
  const url = new URL(connection.connectionString);
  url.pathname = `/${database}`;
  return {
    connectionString: url.toString(),
    connectionTimeoutMillis: connection.connectionTimeoutMillis,
  };
}

let maintenanceClient;
let databaseClient;
try {
  maintenanceClient = new Client(connectionForDatabase('postgres'));
  await maintenanceClient.connect();
  const existing = await maintenanceClient.query('SELECT 1 FROM pg_database WHERE datname = $1', [
    databaseName,
  ]);
  if (!existing.rowCount) {
    await maintenanceClient.query(`CREATE DATABASE "${databaseName}"`);
    console.log(`Created PostgreSQL database ${databaseName}.`);
  } else {
    console.log(`PostgreSQL database ${databaseName} already exists.`);
  }

  databaseClient = new Client(connectionForDatabase(databaseName));
  await databaseClient.connect();
  const schema = await readFile(schemaPath, 'utf8');
  await databaseClient.query(schema);
  console.log(`PostgreSQL schema initialized successfully from ${schemaPath}.`);
} catch (error) {
  const message =
    error.message || [error.code, error.address, error.port].filter(Boolean).join(' ');
  console.error(`PostgreSQL initialization error: ${message || String(error)}`);
  process.exitCode = 1;
} finally {
  await databaseClient?.end().catch(() => {});
  await maintenanceClient?.end().catch(() => {});
}
