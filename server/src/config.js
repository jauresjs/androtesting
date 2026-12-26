import { fileURLToPath } from 'node:url';

export const dataDir = process.env.DATA_DIR ?? fileURLToPath(new URL('../data', import.meta.url));
