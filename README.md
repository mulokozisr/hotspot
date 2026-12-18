# Hotspot Billing

A complete Wi-Fi hotspot billing system: captive portal, time/data vouchers,
plans, cash and online sales, and a MikroTik router integration, with an admin
dashboard.

## Features

**Customer portal** (`/portal/`)
- Log in with a voucher code; the clock starts on first use
- Buy a plan online with M-Pesa STK push (a demo provider is built in for testing)
- Check remaining time on a voucher
- Logs the device back in to the MikroTik hotspot automatically

**Admin panel** (`/admin/`)
- Dashboard: revenue today / 7 days / 30 days, 14-day chart, top plans, users online
- Plans: price, duration, data cap, speed limit (up/down), devices per voucher
- Vouchers: generate batches (up to 1000), filter/search, print voucher cards, download as CSV, disable, delete
- Sell voucher: cash sale at the counter, records the payment and prints the code
- Online users: live sessions from the router, disconnect a device
- Payments: all sales, manually confirm or fail pending online payments
- Settings: hotspot name, currency, support contact, payment provider, router connection, admin password
- Activity log

**Router integration**
- MikroTik RouterOS v7 REST API: creates a hotspot user per voucher with its time
  and data limits, and a user profile per plan with its speed and device limits
- One-device plans lock the voucher to the phone that first used it (by MAC address),
  so a code can't be shared
- Background job every 30 s removes expired vouchers (time or data used up) and
  disconnects them
- **Simulation mode** lets you try the whole system without a router

## Run it

Requires Node.js 22.13 or newer (uses the built-in SQLite, no database to install).

```powershell
npm install
npm start
npm test
```

- Portal: http://localhost:3000/portal/
- Admin: http://localhost:3000/admin/

On first start an admin account is created and its password is printed in the
console and saved to `data/initial-admin.txt`. Log in, change the password in
Settings, then delete that file. To choose it yourself, set `ADMIN_PASSWORD`
before the first start.

Environment variables: `PORT` (default 3000), `DATA_DIR` (default `./data`),
`ADMIN_USER`, `ADMIN_PASSWORD`, `TRUST_PROXY=1` when running behind a reverse proxy,
`HOTSPOT_SECRET_KEY` (optional, see below).

All data lives in `data/hotspot.db`. Back that file up **together with
`data/secret.key`**: the router and M-Pesa passwords in the database are encrypted
with that key, and without it they have to be entered again. To keep the key out of
the data folder, set `HOTSPOT_SECRET_KEY` to 64 hex characters instead
(`openssl rand -hex 32`); it is used in place of the file.

## Connect a MikroTik router

The billing server must be reachable from the hotspot clients (for the portal)
and must be able to reach the router (for the REST API). The simplest setup is
a small PC or server on the router's LAN with a fixed IP.

1. Run the hotspot wizard on the router: **IP > Hotspot > Hotspot Setup**.
2. Edit the three values at the top of [mikrotik/setup.rsc](mikrotik/setup.rsc)
   (billing server IP, port, API password) and paste it into the router terminal.
   It enables PAP login, adds the portal to the walled garden, creates a
   restricted `hotspot-billing` API user and enables the REST API for the
   billing server's IP only. (This also limits WebFig on plain HTTP to that IP.)
3. Edit `PORTAL_URL` in [mikrotik/login.html](mikrotik/login.html) and upload it
   to the router's `hotspot/` folder, replacing `login.html`.
4. In **Admin > Settings > Router**: choose MikroTik, enter the router IP, user
   `hotspot-billing` and the password, then **Test connection** and **Push plans to router**.
5. If your hotspot profile uses a DNS name (`dns-name`, for example `hotspot.lan`),
   add it under **Router login host names**. The portal only sends voucher codes to
   private addresses (10.x, 172.16–31.x, 192.168.x, 100.64–127.x) and the names
   listed there, so a fake link can't collect codes.

How a login works: the router sends a new client to `login.html`, which forwards
them to the portal with their MAC and the router's login URL. The portal checks
the voucher, creates the hotspot user on the router, and posts the credentials
back to the router, which lets the device online.

## Online payments: M-Pesa STK push

Customers pick a plan, enter their Safaricom number, get the M-Pesa PIN prompt
on their phone, and receive a voucher code as soon as they pay. The prompt
arrives over the phone network, so nothing extra is needed in the walled garden.

### What you need from Safaricom

1. Create an account on https://developer.safaricom.co.ke and create an app
   with **Lipa Na M-Pesa Sandbox** enabled. Copy its **Consumer Key** and **Consumer Secret**.
2. For live payments, use **Go Live** on the portal with your Paybill or Till.
   Safaricom then emails you the production **Passkey**. For a Till (Buy Goods)
   you also need the **store number** (head office number) as the shortcode.

### Set it up

1. **Admin > Settings > M-Pesa**: choose Sandbox, paste the consumer key and
   secret. In sandbox the shortcode and passkey can stay empty (Safaricom's
   test shortcode 174379 is used).
2. **Public URL of this server**: Safaricom confirms each payment by calling
   this server over HTTPS, so it must be reachable from the internet, e.g.
   `https://billing.yourdomain.co.ke`. While testing on a PC you can use a
   tunnel such as Cloudflare Tunnel or ngrok. The full callback address
   (with its secret token) is shown under the field.
3. Press **Test connection**, then set **Online payments** to *M-Pesa STK push*
   in the General card.
4. Buy a plan on the portal with your own number. In sandbox you'll get a
   test prompt; no real money moves.
5. To go live: switch Environment to Production, enter your shortcode
   (and till number for Buy Goods) and the production passkey, and save.

### How payments are confirmed

- Safaricom's callback marks the payment paid, stores the M-Pesa receipt
  number and issues the voucher. Callbacks must carry the secret token in the
  URL, and an amount lower than the plan price is rejected.
- If a callback never arrives, the server asks Daraja for the result itself
  (while the customer's page is open, and every minute in the background), so
  payments still complete when the public URL is down. Unanswered requests
  fail after 5 minutes.
- In **Admin > Payments** you can search by M-Pesa receipt, press
  **Check status** on a pending payment, or mark it paid by hand after
  checking your M-Pesa statement.
- Prices are charged in whole shillings (rounded up).

### Other providers

Providers live in `src/billing.js` (`providers`); see `src/mpesa.js` for a
complete example (`initiate`, `parseCallback`, `query`, `test`). The demo
provider gives free vouchers: never leave it on in production.

## Going live checklist

- Change the admin password; delete `data/initial-admin.txt`
- Set **Online payments** to M-Pesa (Production) or Off. Never leave it on Demo
- M-Pesa: Production environment, live shortcode/passkey, HTTPS public URL, **Test connection** passes
- Put the admin panel behind HTTPS (e.g. Caddy or nginx reverse proxy with `TRUST_PROXY=1`)
- Run it as a service so it restarts on reboot (e.g. `pm2 start src/server.js --node-args="--no-warnings"`, or NSSM on Windows)
- Back up `data/hotspot.db` and `data/secret.key` regularly

## Running on a Linux server

```sh
sudo useradd --system --home /var/lib/hotspot --create-home hotspot
sudo git clone https://github.com/mulokozisr/hotspot.git /opt/hotspot
cd /opt/hotspot && sudo npm ci --omit=dev
sudo cp deploy/hotspot.service /etc/systemd/system/
sudo systemctl enable --now hotspot
sudo cat /var/lib/hotspot/initial-admin.txt     # first admin password
```

Put Caddy or nginx in front with HTTPS (needed for M-Pesa callbacks) and set
`TRUST_PROXY=1` in `/etc/hotspot/hotspot.env`. Keep `/portal/` reachable from the
hotspot network; you can restrict `/admin/` to your office or VPN.
Update with `cd /opt/hotspot && sudo git pull && sudo npm ci --omit=dev && sudo systemctl restart hotspot`.

## Security

- Admin passwords are hashed with scrypt; only a hash of each session token is stored.
  Sessions last 12 hours; changing the password signs out other sessions.
- Login (10 tries / 10 min), voucher entry (15 / 5 min) and purchases are rate limited per address.
- Cookies are `HttpOnly` and `SameSite=Strict`, and admin changes are refused if the
  browser says they came from another site.
- Router and M-Pesa passwords are encrypted (AES-256-GCM) and never sent back to the browser.
- Pages send a Content-Security-Policy that allows scripts from this server only.
- M-Pesa callbacks must carry a secret token and match a payment we started, for at least its price.
- CSV exports can't trigger spreadsheet formulas.

## Project layout

```
src/server.js     starts the server and background jobs
src/app.js        API routes and security middleware
src/billing.js    vouchers, activation, payments, expiry job
src/router.js     MikroTik REST client + simulation mode
src/mpesa.js      M-Pesa Daraja STK push client
src/auth.js       admin accounts and sessions
src/db.js         SQLite schema and settings
public/portal/    captive portal page (loginhost.js: which router addresses may receive codes)
public/admin/     admin dashboard
mikrotik/         router script and login.html redirect
deploy/           systemd service for Linux
test/             automated tests (npm test)
```
