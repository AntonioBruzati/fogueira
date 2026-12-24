import { createApp } from './app.js';

const env = process.env;
const list = (value) => (value ?? '').split(',').map((item) => item.trim()).filter(Boolean);

const port = Number(env.PORT) || 3000;
const app = createApp({
  dbPath: env.DB_PATH || 'data/fogueira.db',
  stunUrls: list(env.STUN_URLS ?? 'stun:stun.l.google.com:19302'),
  turnUrls: list(env.TURN_URLS),
  turnSecret: env.TURN_SECRET ?? '',
  maxCall: Number(env.MAX_CALL) || 8,
  trustProxy: env.TRUST_PROXY === '1',
});

app.server.listen(port, env.HOST || undefined, () => {
  console.log(`Fogueira no ar em http://localhost:${port}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => app.close().then(() => process.exit(0)));
}
