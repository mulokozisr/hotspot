// Translates hotspot operations into RouterOS API commands.
import { withRouter } from './routeros.js';

export function formatUptime(minutes) {
  const days = Math.floor(minutes / 1440), hours = Math.floor((minutes % 1440) / 60), mins = minutes % 60;
  return `${days ? `${days}d` : ''}${hours ? `${hours}h` : ''}${mins || (!days && !hours) ? `${mins}m` : ''}`;
}

export const profileName = (pkg) => `hs-pkg-${pkg.id}`;

async function ensureProfile(client, pkg) {
  const name = profileName(pkg);
  const attributes = { 'shared-users': String(pkg.shared_users), 'rate-limit': pkg.rate_limit || undefined };
  const { rows } = await client.command('/ip/hotspot/user/profile/print', {}, { name });
  if (rows.length) await client.command('/ip/hotspot/user/profile/set', { '.id': rows[0]['.id'], ...attributes });
  else await client.command('/ip/hotspot/user/profile/add', { name, ...attributes });
  return name;
}

export function createRouterGateway(run = withRouter) {
  return {
    async test(router) {
      return run(router, async (client) => {
        const { rows } = await client.command('/system/identity/print');
        return { identity: rows[0]?.name ?? '' };
      });
    },

    // Creates or updates the hotspot user for a voucher. Username and password are the code.
    async ensureUser(router, voucher, pkg) {
      return run(router, async (client) => {
        const profile = await ensureProfile(client, pkg);
        const attributes = {
          password: voucher.code,
          profile,
          server: router.hotspotServer || 'all',
          'limit-uptime': formatUptime(pkg.duration_minutes),
          'limit-bytes-total': pkg.data_limit_mb ? String(pkg.data_limit_mb * 1024 * 1024) : undefined,
          comment: `hotspot voucher ${voucher.id}`,
        };
        if (voucher.mac_address && pkg.shared_users === 1) attributes['mac-address'] = voucher.mac_address;
        const { rows } = await client.command('/ip/hotspot/user/print', {}, { name: voucher.code });
        if (rows.length) await client.command('/ip/hotspot/user/set', { '.id': rows[0]['.id'], ...attributes });
        else await client.command('/ip/hotspot/user/add', { name: voucher.code, ...attributes });
      });
    },

    // Logs the voucher out everywhere and deletes its hotspot user.
    async removeUser(router, code) {
      return run(router, async (client) => {
        const active = await client.command('/ip/hotspot/active/print', {}, { user: code });
        for (const row of active.rows) await client.command('/ip/hotspot/active/remove', { '.id': row['.id'] });
        const users = await client.command('/ip/hotspot/user/print', {}, { name: code });
        for (const row of users.rows) await client.command('/ip/hotspot/user/remove', { '.id': row['.id'] });
      });
    },

    async activeSessions(router) {
      return run(router, async (client) => {
        const { rows } = await client.command('/ip/hotspot/active/print');
        return rows.map((row) => ({
          user: row.user, address: row.address, macAddress: row['mac-address'], uptime: row.uptime,
          bytesIn: Number(row['bytes-in'] ?? 0), bytesOut: Number(row['bytes-out'] ?? 0),
        }));
      });
    },
  };
}
