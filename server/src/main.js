import { Store } from './store.js';
import { createApp } from './app.js';
import { dataDir } from './config.js';
import { googleSignIn } from './google.js';

// 127.0.0.1 keeps it on this PC. Set HOST=0.0.0.0 to let phones on the same Wi-Fi in.
const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 8080);

const store = new Store(dataDir);
// The web client ID from Google Cloud. Without it, hosts cannot sign in on their phones.
const clientId = process.env.GOOGLE_CLIENT_ID;
if (!clientId) console.log('GOOGLE_CLIENT_ID is not set: new phones cannot sign in yet.');
const server = createApp(store, {
  secureCookies: process.env.HTTPS === '1', google: clientId ? googleSignIn(clientId) : null, emulators: process.env.ALLOW_EMULATORS === '1',
  // The main address of the landing pages, e.g. androtesting.online: other addresses send visitors there.
  siteHost: process.env.SITE_HOST?.toLowerCase() || null,
});
server.listen(port, host, () => console.log(`AndroTesting server on http://${host}:${port}`));

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => { store.close(); process.exit(0); });
    server.closeAllConnections();
  });
}
