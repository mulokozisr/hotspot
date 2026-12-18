# Hotspot

A voucher-based Wi-Fi hotspot for MikroTik routers. Customers connect to the Wi-Fi, see a login page, type the code from a printed voucher, and get online for the time and data their package allows. Staff use a web admin panel to set up packages, print voucher batches, watch sales and manage routers.

- **No dependencies.** Plain Node.js (22.13 or newer) with the built-in SQLite. Nothing to `npm install`.
- **One small server** that runs next to your routers, for example on a VPS.
- **Works with RouterOS 6.43+ and 7** through the RouterOS API (optionally API-SSL).

## How it works

```
Phone ──Wi-Fi──▶ MikroTik hotspot ──redirect──▶ Hotspot server /portal
                       ▲                               │ 1. checks the voucher
                       │ 3. PAP login with the code    │ 2. creates the hotspot user
                       └───────────────────────────────┘    on the router (RouterOS API)
```

1. The router sends a new device to its `login.html`. The file in `mikrotik/login.html` immediately forwards it to `/portal` on this server, passing along the device's MAC address, the router identity and the router's own login URL.
2. The customer enters a voucher code. The server checks it, then connects to the router over the RouterOS API and creates (or updates) a hotspot user named after the code, with the package's time limit, data limit, speed limit and device limit. If the package allows one device, the user is locked to that phone's MAC address.
3. The portal page then submits the code to the router's login URL, and the router lets the device online.

Rules worth knowing:

- **A voucher's clock starts at first use.** A "1 Day" voucher expires 24 hours after it is first entered, whether or not it is in use. A background job removes expired users from the router every minute.
- **A voucher is only used up if the router accepted it.** If the router can't be reached, the customer sees "try again in a minute" and the voucher stays unused.
- **The code only goes to a router.** The portal only submits codes to private network addresses (like `10.5.50.1`) or to hosts listed in `HOTSPOT_LOGIN_HOSTS`, so a fake link can't collect voucher codes.
- **Sales are counted when a voucher is first used**, not when it is printed.

## Quick start (on your computer)

```sh
git clone https://github.com/mulokozisr/hotspot.git
cd hotspot
export HOTSPOT_SECRET_KEY=$(openssl rand -hex 32)
npm run create-admin -- owner     # asks for a password (10+ characters)
npm start                         # http://127.0.0.1:3100/admin
npm test
```

Without a MikroTik router you can still create packages and print vouchers; redeeming a voucher needs a router.

## Using the admin panel

| Page | What it's for |
| --- | --- |
| **Dashboard** | Sales today, last 7 and 30 days, vouchers in use, sales by package, recent activations, router status. |
| **Packages** | Name, price, time, optional data limit (MB), speed limit (`upload/download`, for example `2M/5M`) and devices per voucher. Retire a package to stop selling it without losing its history. |
| **Vouchers** | Generate a batch (1–1000 codes), print it on A4 as cut-out tickets, or download it as CSV. Search vouchers and disable one (for example if a ticket was lost); it is also removed from the router. |
| **Routers** | Add each MikroTik router with its API address and an API user. **Test** checks the connection and fills in the router identity. You can also see who is online. |

Codes are 8 characters from an alphabet without look-alike characters (no 0/O, 1/I/L). Customers can type them in lower case or with spaces or dashes.

## Setting up the MikroTik router

These steps assume the hotspot itself is already set up (`IP > Hotspot > Hotspot Setup`).

1. **Create an API user** limited to what the server needs:
   ```
   /user group add name=hotspot-api policy=read,write,api,!local,!telnet,!ssh,!ftp,!reboot,!policy,!test,!winbox,!web,!sniff,!sensitive,!romon
   /user add name=hotspot-api group=hotspot-api password=CHANGE-ME address=<server IP>
   ```
2. **Enable the API** only for the server's address (use `api-ssl` on port 8729 if you have a certificate):
   ```
   /ip service set api address=<server IP>/32 disabled=no
   ```
3. **Allow PAP login**, which the portal uses to submit the code:
   ```
   /ip hotspot profile set [find] login-by=http-pap,mac-cookie
   ```
4. **Let devices reach the portal before they log in** (walled garden):
   ```
   /ip hotspot walled-garden add dst-host=portal.example.com
   /ip hotspot walled-garden ip add action=accept dst-address=<server IP>
   ```
5. **Upload the login page.** Edit `mikrotik/login.html`, replacing `https://portal.example.com` with your server's address, and upload it to the router as `hotspot/login.html` (Winbox `Files`, drag and drop).
6. In the admin panel, add the router under **Routers** and press **Test**.

With several routers, set a unique `/system identity` on each one; the portal uses it to know which router a customer is on. With a single router, identity doesn't matter.

The server creates one user profile per package on the router, named `hs-pkg-<id>`, and one hotspot user per voucher. Don't edit those by hand.

## Configuration

All settings are environment variables. See `.env.example`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `HOTSPOT_HOST` | `127.0.0.1` | Address to listen on. Keep it local and put nginx in front. |
| `HOTSPOT_PORT` | `3100` | Port to listen on. |
| `HOTSPOT_DATABASE` | `./data/hotspot.sqlite` | SQLite database file. |
| `HOTSPOT_SECRET_KEY` | (none) | 64 hex characters (`openssl rand -hex 32`). Encrypts router API passwords. Required before adding routers. If you lose it, re-enter the router passwords. |
| `HOTSPOT_BRAND` | `Wi-Fi Hotspot` | Name shown on the portal and vouchers. |
| `HOTSPOT_CURRENCY` | `TZS` | Currency shown with prices. |
| `HOTSPOT_SECURE_COOKIES` | `false` | Set to `true` when served over HTTPS. |
| `HOTSPOT_LOGIN_HOSTS` | (none) | Extra router login host names allowed besides private IPs, comma separated. |
| `HOTSPOT_EXPIRY_INTERVAL_MS` | `60000` | How often expired vouchers are removed from routers. |

## Deploying on a Linux server

```sh
sudo useradd --system --home /var/lib/hotspot --create-home hotspot
sudo git clone https://github.com/mulokozisr/hotspot.git /opt/hotspot
sudo mkdir -p /etc/hotspot
sudo cp /opt/hotspot/.env.example /etc/hotspot/hotspot.env
sudo chmod 600 /etc/hotspot/hotspot.env        # then fill in HOTSPOT_SECRET_KEY and the rest
sudo -u hotspot env $(sudo cat /etc/hotspot/hotspot.env | grep -v '^#' | xargs) \
  node --disable-warning=ExperimentalWarning /opt/hotspot/src/cli.js create-admin owner
sudo cp /opt/hotspot/deploy/hotspot.service /etc/systemd/system/
sudo systemctl enable --now hotspot
```

Put nginx (or Caddy) in front with HTTPS and proxy to `127.0.0.1:3100`. Keep `/portal` reachable from the hotspot network; you can restrict `/admin` to your office or VPN.

**Backups:** the whole state is the SQLite file. Back it up with `sqlite3 /var/lib/hotspot/hotspot.sqlite ".backup /backups/hotspot-$(date +%F).sqlite"`, and keep `HOTSPOT_SECRET_KEY` somewhere safe as well.

**Updating:** `cd /opt/hotspot && sudo git pull && sudo systemctl restart hotspot`. Database changes are applied automatically at start-up.

## Security

- Admin passwords are hashed with scrypt; sign-in is rate limited (10 tries per 15 minutes per address), and so is voucher entry on the portal (15 tries per 15 minutes) to stop code guessing.
- Sessions last 8 hours. Cookies are `HttpOnly` and `SameSite=Strict`, and only a hash of the session token is stored.
- Admin form posts must come from the same site (Origin check), as well as the cookie rules above.
- Router API passwords are encrypted with AES-256-GCM.
- Pages send a strict Content-Security-Policy with no inline scripts.

## Project layout

```
src/server.js     HTTP server and routes (portal + admin)
src/hotspot.js    Business logic: packages, vouchers, redemption, expiry, dashboard
src/gateway.js    What the server does on a router (profiles, users, sessions)
src/routeros.js   Minimal RouterOS API client
src/auth.js       Admin accounts and sessions
src/db.js         SQLite schema and migrations
src/views.js      HTML pages
src/cli.js        create-admin command
public/           CSS and small scripts
mikrotik/         login.html to upload to the router
deploy/           systemd unit
test/             Tests (npm test)
```

## Database

| Table | Holds |
| --- | --- |
| `admins`, `admin_sessions` | Admin accounts and sign-in sessions |
| `routers` | MikroTik routers, encrypted API passwords, last contact and error |
| `packages` | What you sell: price, time, data, speed and device limits |
| `voucher_batches` | Each generated batch, with its note |
| `vouchers` | Each code: status (`unused`, `active`, `expired`, `disabled`), router, device MAC, first use, expiry |
| `voucher_events` | History of each voucher (created, activated, expired, disabled) |
| `schema_migrations` | Which database changes have been applied |
