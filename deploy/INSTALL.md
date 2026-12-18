# IPower Investments – Install on a client machine

There are two ways to install. **Part C (from GitHub)** builds the app on the client machine from the repository.
**Parts A + B (package)** use ready-built Docker images on a USB drive: no source code, no Node.js, no internet.

## Part C – Install from GitHub (client machine)

Needs internet for the first build only (about 5–15 minutes).

### Requirements
- Windows 10/11 64-bit on an **Intel/AMD (x64)** CPU, virtualization enabled in BIOS, WSL2 and Docker Desktop installed
- [Git for Windows](https://git-scm.com/download/win)
- 8 GB RAM or more, 15 GB free disk space, port 3000 free

### Steps
1. Start Docker Desktop and wait until it shows "Engine running".
2. Open PowerShell and get the code:
   ```powershell
   cd C:\
   git clone https://github.com/earunkumar6-hub/Ipower_Investment.git IPower
   cd C:\IPower\deploy
   ```
3. Create the settings file:
   ```powershell
   Copy-Item .env.example .env
   notepad .env
   ```
   - `BETTER_AUTH_SECRET`: any long random text (sign-in sessions). Make one with
     `$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b)`
   - `DATA_ENCRYPTION_KEY`: a second value made the same way. It is used **only for bank account numbers** saved in
     Settings / Products. Aadhaar and PAN are stored and shown in full and need no key. Keep the key and never change
     it once bank accounts are saved.
   - **Demo / training:** leave `INSTALL_MODE="demo"` (sample customers; logins `arun`, `divya`, `admin`,
     `superadmin`, password `demo1234`).
   - **Real business:** set `INSTALL_MODE="live"`, `SETUP_OWNER_NAME`, `SETUP_OWNER_USERNAME`, `SETUP_OWNER_PASSWORD`
     (single quotes, 8+ characters), optional `SETUP_CASH_OPENING` / `SETUP_WALLET_OPENING`, and your own
     `POSTGRES_PASSWORD` (letters and digits). These are read **once**, on the first start.
4. Build and start (the first build is slow; later starts take seconds):
   ```powershell
   docker compose -f docker-compose.source.yml up -d --build
   ```
5. Open http://localhost:3000. Live installs: sign in with the owner login, then clear `SETUP_OWNER_PASSWORD=''` in `.env`.
6. Docker Desktop → Settings → General → tick **Start Docker Desktop when you sign in** (the app restarts after a reboot).
7. Other PCs on the office network: same as "Open from other PCs" below, but use `docker compose -f docker-compose.source.yml up -d` after editing `.env`.

### Updating (GitHub install)
```powershell
cd C:\IPower
git pull
cd deploy
docker compose -f docker-compose.source.yml up -d --build
```
Database changes are applied automatically on start; existing data is kept. Keep `deploy\.env`.

Everyday commands, backup and "never run `down -v`" below work the same: add `-f docker-compose.source.yml` to each
`docker compose` command, run from `C:\IPower\deploy`.

## Part A – Prepare the package (developer machine, in `app/`)

1. Build and verify:
   ```powershell
   pnpm demo:up      # builds image ipower-crm:1.1
   pnpm e2e          # must pass 11/11
   pnpm demo:reseed  # e2e leaves today closed
   ```
2. Export the images (about 5.3 GB together):
   ```powershell
   mkdir D:\IPower_package
   docker save -o D:\IPower_package\ipower-crm.tar ipower-crm:1.1
   docker save -o D:\IPower_package\postgres16.tar postgres:16-alpine
   ```
3. Copy into the same folder: `deploy\docker-compose.yml`, `deploy\.env.example`, `deploy\INSTALL.md`.
   Do **not** copy your own `app\.env`.
4. Put the folder on a USB drive or external SSD.

Package contents:
```
IPower_package\
  ipower-crm.tar
  postgres16.tar
  docker-compose.yml
  .env.example
  INSTALL.md
```

## Part B – Install (client machine)

### Requirements
- Windows 10/11 64-bit on an **Intel/AMD (x64)** CPU (ARM laptops and Apple Silicon Macs won't run this image)
- Virtualization enabled in BIOS, WSL2 and Docker Desktop installed
- 8 GB RAM or more, 15 GB free disk space
- Port 3000 free

### Steps
1. Copy `IPower_package` to the client PC, e.g. `C:\IPower`.
2. Start Docker Desktop and wait until it shows "Engine running".
3. Open PowerShell in `C:\IPower` and load the images:
   ```powershell
   docker load -i ipower-crm.tar
   docker load -i postgres16.tar
   ```
4. Create `.env` and set the two keys (the second key encrypts **bank account numbers**; Aadhaar and PAN are stored in full):
   1. Copy `.env.example` to `.env` in the same folder:
      ```powershell
      Copy-Item .env.example .env
      ```
   2. Make a random key. Run this command **twice** – each run prints a different 44-character value:
      ```powershell
      $b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b)
      ```
   3. Open `.env` in Notepad. Paste the first value as `BETTER_AUTH_SECRET="..."` (sign-in sessions) and the
      second as `DATA_ENCRYPTION_KEY="..."` (bank account numbers). Keep the double quotes; no spaces.
      Never reuse the developer's keys or another client's keys.
   4. Choose the kind of install in the same file:
      - **Demo / training:** leave `INSTALL_MODE="demo"`. Sample customers and four sample logins are loaded.
      - **Real business:** set `INSTALL_MODE="live"` and fill `SETUP_OWNER_NAME`, `SETUP_OWNER_USERNAME`
        (3–30 small letters, digits, dot or underscore) and `SETUP_OWNER_PASSWORD` (8 characters or more, inside
        **single** quotes). Optionally set the first-day balances `SETUP_CASH_OPENING` and `SETUP_WALLET_OPENING`
        (rupees, e.g. `12000.50`). Set `POSTGRES_PASSWORD` to letters and digits of your own. These are read
        **once**, on the first start; the database password can never be changed afterwards.
   5. Save the file. Copy `.env` to a safe place outside this PC (see "Bank account numbers – encryption" below).

   After editing `.env` at any later time, apply it with `docker compose up -d` (a plain restart or reboot does
   not reread `.env`).
5. Start:
   ```powershell
   docker compose up -d
   ```
   The first start creates the database and loads the demo data, or for a live install the company and the
   owner's login (about 30 seconds).
6. Open http://localhost:3000.
   - Demo: users `arun`, `divya`, `admin`, `superadmin`, password `demo1234`.
   - Live: sign in with the owner username and password from `.env`. Then open `.env` again and clear
     `SETUP_OWNER_PASSWORD=''` so the password is not left in the file. Add staff logins in Settings → Users and
     bank accounts in Settings → Bank accounts and wallets.
7. Docker Desktop → Settings → General → tick **Start Docker Desktop when you sign in**. The app restarts by itself after a reboot.

### Open from other PCs on the office network (optional)
1. Find this PC's IP: `ipconfig` (e.g. `192.168.1.20`). Ideally give it a fixed IP in the router.
2. In `.env` set `BETTER_AUTH_URL="http://192.168.1.20:3000"`, then `docker compose up -d`.
3. Allow the port, in PowerShell **as Administrator**:
   ```powershell
   New-NetFirewallRule -DisplayName "IPower Investments 3000" -Direction Inbound -Protocol TCP -LocalPort 3000 -RemoteAddress LocalSubnet -Action Allow
   ```
4. On the other PC open `http://192.168.1.20:3000`.

## Bank account numbers – encryption

### What the app does
- **Aadhaar and PAN** are stored and shown in full (owner decision, 24 Nov 2026) and may repeat across customers.
  They need no key.
- **Bank account numbers** (company accounts in Settings → Bank accounts and wallets, and product bank details) are
  encrypted with **AES-256-GCM** before they are saved. The key is `DATA_ENCRYPTION_KEY` in `.env`; it is never
  stored in the database. They can't be saved while the key is missing or still `change-me`.
- Screens, PDFs and downloads show only the last 4 digits of a bank account (`••1234`).

### Check the key is accepted
```powershell
docker compose logs app | Select-String "DATA_ENCRYPTION_KEY"
```
No output = good. If a `!!! DATA_ENCRYPTION_KEY` warning shows, the key is missing, still `change-me` or not a
32-byte base64 value: fix it in `.env`, then run `docker compose up -d` again.

### Keep the key safe
- Without `DATA_ENCRYPTION_KEY`, saved bank account numbers **cannot be read again by anyone**, and a database backup
  is useless for them. Keep two copies of `.env` away from this PC and store them separately from the backups.
- **Never change the key once bank accounts are saved.** Moving to a new PC: restore the database backup **and**
  copy the same `.env`.
- Photos / scans attached to a customer are ordinary files in the app's storage volume (not encrypted). Turn on
  Windows BitLocker on the PC's drive to protect them and the database if the PC is stolen.

## Everyday commands (in `C:\IPower`)

| Task | Command |
|---|---|
| Stop | `docker compose down` (data is kept) |
| Start | `docker compose up -d` |
| Reset demo to a fresh day | `docker compose exec app pnpm db:seed` |
| See logs | `docker compose logs -f app` (a `!!! DATA_ENCRYPTION_KEY ...` line means the key in `.env` is missing or invalid; only images built from the 10 Nov 2026 source or later print it) |

## Updating to a new version
1. Developer sends a new `ipower-crm.tar` and `docker-compose.yml` (it names the image version, e.g. `ipower-crm:1.1`). Replace the old `docker-compose.yml`; keep your `.env`.
2. On the client:
   ```powershell
   docker load -i ipower-crm.tar
   docker compose up -d
   ```
   Database changes are applied automatically on start; existing data is kept.

## Backup
Data lives in two Docker volumes: `flcrm_pgdata` (database) and `flcrm_bills` (uploaded bill files).
```powershell
docker compose exec postgres pg_dump -U flcrm -Fc -f /tmp/flcrm.dump flcrm
docker compose cp postgres:/tmp/flcrm.dump .\flcrm.dump
docker compose cp app:/app/storage .\storage-backup
```
Keep a copy of `.env` with every backup set, in a separate place: the dump holds bank account numbers only in
encrypted form (Aadhaar and PAN are in it in full).

**Never run `docker compose down -v`** – `-v` deletes all data.
