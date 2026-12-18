/**
 * Decides whether the portal may send a voucher code to a router login URL.
 *
 * The router passes its own login address in the link that opens the portal. Someone could
 * craft a link with a different address to collect codes, so the portal only posts to
 * addresses on a private network (where hotspot routers live) or to host names the
 * owner listed in Admin > Settings > Router.
 */
export function isPrivateAddress(host) {
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, '');
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = v4.slice(1, 3).map(Number);
    if (v4.slice(1).some(n => Number(n) > 255)) return false;
    return a === 10
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127) // carrier-grade NAT range, used by some hotspots
      || (a === 169 && b === 254);
  }
  if (h.includes(':')) return /^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h);
  return false;
}

export function isAllowedLoginUrl(url, extraHosts = []) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  const allowed = extraHosts.map(x => String(x).trim().toLowerCase()).filter(Boolean);
  if (allowed.includes(u.hostname.toLowerCase()) || allowed.includes(u.host.toLowerCase())) return true;
  return isPrivateAddress(u.hostname);
}
