// Runtime configuration, read once from the environment.
export function loadConfig(env = process.env) {
  const port = Number(env.HOTSPOT_PORT ?? 3100);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('HOTSPOT_PORT must be a valid port');
  const secretKey = env.HOTSPOT_SECRET_KEY ?? '';
  if (secretKey && !/^[a-f0-9]{64}$/i.test(secretKey)) throw new Error('HOTSPOT_SECRET_KEY must be 64 hex characters (32 bytes)');
  return {
    host: env.HOTSPOT_HOST ?? '127.0.0.1',
    port,
    database: env.HOTSPOT_DATABASE ?? './data/hotspot.sqlite',
    // Used to encrypt router API passwords at rest. Routers cannot be saved without it.
    secretKey,
    currency: env.HOTSPOT_CURRENCY ?? 'TZS',
    brandName: env.HOTSPOT_BRAND ?? 'Wi-Fi Hotspot',
    // Set to "true" when the admin panel is served over HTTPS (adds the Secure cookie flag).
    secureCookies: (env.HOTSPOT_SECURE_COOKIES ?? 'false') === 'true',
    // Host names (besides private IPv4 addresses) the portal may send credentials to as a router login URL.
    loginHosts: (env.HOTSPOT_LOGIN_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
    // How often expired vouchers are removed from routers.
    expiryIntervalMs: Number(env.HOTSPOT_EXPIRY_INTERVAL_MS ?? 60_000),
  };
}
