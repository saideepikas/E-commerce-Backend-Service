import { checkDatabase } from '../config/database.js';

export function getHealth(_request, response) {
  response.status(200).json({
    data: {
      status: 'ok',
      service: 'mymango-orchard-api',
      timestamp: new Date().toISOString(),
    },
  });
}

export async function getReadiness(_request, response, next) {
  try {
    await checkDatabase();
    response.status(200).json({ data: { status: 'ready', database: 'connected' } });
  } catch (error) {
    next(error);
  }
}
