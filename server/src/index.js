import { app } from './app.js';
import { env } from './config/env.js';
import { pool } from './config/database.js';
import cron from 'node-cron';
import { InventoryService } from './services/inventory.service.js';

const server = app.listen(env.apiPort, '127.0.0.1', () => {
  console.log(`API listening at http://127.0.0.1:${env.apiPort}`);
});

const inventoryService = new InventoryService({ pool });
cron.schedule('*/1 * * * *', () =>
  inventoryService
    .expireReservations()
    .catch((error) => console.error('Reservation expiry job failed:', error.message)),
);
cron.schedule('5 0 * * *', () =>
  inventoryService
    .runExpiryChecks()
    .catch((error) => console.error('Inventory expiry check failed:', error.message)),
);

function shutdown(signal) {
  console.log(`${signal} received; shutting down API`);
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
