# Installing a new YoSched server

This guide sets up YoSched on a new Linux server: a hosted server that will receive companies with
**Move a company in**, or a company's own server. It covers what the server needs, the database, the settings,
the first install, the first Server Admin, backups, mail and updates.

Throughout, replace the placeholders:

| Placeholder | Meaning | Example |
|---|---|---|
| `<service-user>` | The Linux account the app runs as. It owns the checkout. | `yosched` |
| `<checkout>` | The full path of the YoSched checkout | `/srv/yosched/YoSched` |
| `<address>` | The server's public address (an origin: scheme and host, no path) | `https://schedules.example.com` |

YoSched is always served under `/yosched`, so people open `<address>/yosched`.

## 1. What the server needs

- **Linux with systemd.** Debian and Ubuntu are tested. No extra system packages are needed: PDF and image output is
  made in the browser.
- **Node.js** `^20.19`, `^22.12` or `>=24.0`. Node 22 LTS is what YoSched is tested on. The service runs
  `/usr/bin/node`, so install Node system-wide (for example from the distribution or NodeSource packages).
- **pnpm** (installed with `corepack enable` or `npm install -g pnpm`).
- **git**: YoSched is built from a git checkout (the build records the version and commit it came from).
- **PostgreSQL 17** (13 or later works). It can run on the same server; keep it listening on 127.0.0.1 only.
- **A reverse proxy with HTTPS** in front of the app (nginx, Caddy, or a tunnel), see step 6.
- `<service-user>` needs passwordless `sudo` for `systemd-run` and `systemctl` (the update script restarts the app
  once per update, as one supervised job).

## 2. The database

As the PostgreSQL superuser, make a role and a database it owns:

```sql
CREATE ROLE yosched LOGIN PASSWORD '<a strong password>';
CREATE DATABASE yosched OWNER yosched;
```

Make the password with `openssl rand -hex 24` (hexadecimal: it goes into the database address in step 4 as it is). The app creates and drops one schema per schedule while it runs, so
the role must own the database. Everything lives in that one database: the server's directory (companies, schedules,
sign-ins, server settings) in schema `yosched_dir`, and each schedule in a schema of its own.

## 3. Get the code

As `<service-user>`:

```bash
git clone <the YoSched repository> <checkout>
cd <checkout>
```

Use a read-only deploy key for the repository. Stay on the `main` branch: updates are new commits on `main`.

## 4. The settings file

Create `<checkout>/.env`, owned by `<service-user>` with mode `0600` (it holds secrets). Every YoSched tool reads
this file: the app (through the service), the database migrations, the update script and the first-admin command.

```bash
DATABASE_URL="postgresql://yosched:<the role's password>@127.0.0.1:5432/yosched"
AUTH_URL="<address>"
AUTH_SECRET="<openssl rand -base64 32>"
TOTP_ENCRYPTION_KEY="<openssl rand -hex 32>"
YOSCHED_BACKUP_DIR="/srv/yosched/backups"
```

| Setting | Required | What it is |
|---|---|---|
| `DATABASE_URL` | yes | The database from step 2. Nothing else is needed for the directory: YoSched derives it. |
| `AUTH_URL` | yes | The public address: scheme and host only (`https://schedules.example.com`), never ending in `/yosched` and with no other path. Sign-in links and the address shown on Admin › Server come from it. The update script checks it before building. |
| `AUTH_SECRET` | yes | Signs the sign-in cookies. Changing it signs everyone out. |
| `TOTP_ENCRYPTION_KEY` | yes | 64 hexadecimal characters. Protects the two-factor sign-in secrets in the database. Backups carry those secrets protected by the backup's own passphrase, so a new server has its own key. |
| `YOSCHED_BACKUP_DIR` | no | The folder for backups and the first-run setup code. The default is `~/yosched-backups` in `<service-user>`'s home. Put it on storage that is itself backed up, ideally off the server. |
| `HOSTNAME`, `NODE_OPTIONS` | written for you | The update script sets `HOSTNAME=localhost` and adds `--dns-result-order=ipv4first`, so the app listens on 127.0.0.1:3000. Don't change them. |
| `PORT` | no | Leave it unset: the app listens on port 3000, which the update script checks. |

`SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD` and `SEED_SCHEDULE_ID` belong to the original server's seed and repair
scripts. A new server never uses them (see step 9). `YOSCHED_FIRST_ADMIN_PASSWORD` is optional and used once, in
step 9.

## 5. The service

Copy `ops/yosched-app.service.example`, replace `<service-user>` and `<checkout>`, and install it:

```bash
sudo install -m 0644 yosched-app.service /etc/systemd/system/yosched-app.service
sudo systemctl daemon-reload && sudo systemctl enable yosched-app
```

Keep the name `yosched-app`: the update script restarts the app by that name. Its log:
`journalctl -u yosched-app`.

## 6. The reverse proxy

The app listens on `127.0.0.1:3000` only. Put the proxy in front of it:

- Serve `<address>` over HTTPS (YoSched always sends HSTS).
- Pass `/yosched` and everything under it to `http://127.0.0.1:3000`, **keeping** the `/yosched` prefix.
- Forward the original host and scheme (`Host` or `X-Forwarded-Host`, and `X-Forwarded-Proto`).

For example, with nginx:

```nginx
location /yosched {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

## 7. The first install

The first install is an update with nothing to update:

```bash
cd <checkout>
bash scripts/server-update.sh
```

It checks the settings, installs the packages, sets up the database (on the empty database it makes every table; on
later updates it only migrates), builds the app and starts the service. It
stops at the first problem with a line starting `==> ABORT` and says what is wrong. Run it again after fixing it.

## 8. Check it

- `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/yosched/login` prints `200`.
- `<address>/yosched` in a browser shows the sign-in page.

The script checks both of these too.

## 9. The first Server Admin

A new server has no sign-ins. Choose one of these:

- **Start fresh** (a server that will receive companies, or a new company): as `<service-user>`,

  ```bash
  cd <checkout>
  pnpm run server:first-admin -- user-1@example.com "Their Name"
  ```

  It makes one Server Admin and prints a temporary password once. Give it to them: at the first sign-in they
  must choose their own password. To choose the temporary password yourself instead, put 12 characters or more in
  `YOSCHED_FIRST_ADMIN_PASSWORD` for that one command. The command works only while the server has no sign-in at
  all; afterward it refuses and changes nothing. It also closes the first-run restore below.
  Don't use `prisma db seed` on a new server: it adds the original department's sample shift types.

- **Rebuild a server from its backup** (the same server after a disaster): open `<address>/yosched/login`, choose
  **Restore from a backup file**, and give the one-time setup code. Loading that page writes the code to
  `<YOSCHED_BACKUP_DIR>/setup-code`; read it as `<service-user>`. A whole-server backup brings back every company,
  schedule and sign-in in one step. See the User Manual, "A fresh install".

## 10. After the first sign-in

As the Server Admin:

1. **Admin › Server**: check the server's name and public address. Make the **server's key**
   and keep its file and passphrase safe, away from the server: automatic backups are locked with it, and a restore
   needs both.
2. Turn on **automatic backups** and choose the time. They are written under `YOSCHED_BACKUP_DIR`.
3. The server starts with one company, `main`, which holds the server's first schedule. It can be renamed but not
   deleted. On a server that only receives companies, rename it (for example to the server's name) and leave it
   empty.
4. **Mail** is set per schedule, in that schedule's **Settings › Email** (server, port, user, password, from
   address). Until it is set, YoSched sends no mail.
5. To receive a company: on the old server, a Server Admin freezes the company and uses **Export for another
   server**; here, use **Move a company in** with that file, and choose whether people keep their sign-ins. After
   the import, the old server's Server Admin switches the company to this server, and its old addresses forward
   here.

## 11. Updates

```bash
cd <checkout>
git pull --ff-only
bash scripts/server-update.sh
```

The script runs every step in order: checks, packages, database migrations, build, and one supervised restart.
The app keeps running the old build until the restart, and is down only for the restart. When a step fails, the
script stops with a line starting `==> ABORT` (or a warning naming what is left to do); fix it and run the script
again.

**Rolling back:** never check out an older commit. A fix or a revert comes as a new release on `main` with a
higher version; pull it and run the script, as for any update.

## 12. Where things are

| What | Where |
|---|---|
| Settings and secrets | `<checkout>/.env` |
| The service | `/etc/systemd/system/yosched-app.service`, log: `journalctl -u yosched-app` |
| Backups and the setup code | `YOSCHED_BACKUP_DIR` (default `~/yosched-backups`) |
| The database | the `yosched` database: schema `yosched_dir` and one schema per schedule |
