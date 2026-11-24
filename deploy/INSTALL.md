# IPower Investments – Install on a client machine

The client gets ready-built Docker images. No source code, no Node.js and no internet are needed.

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
4. Create `.env` and set the two keys (**this step switches on Aadhaar / PAN / bank encryption**):
   1. Copy `.env.example` to `.env` in the same folder:
      ```powershell
      Copy-Item .env.example .env
      ```
   2. Make a random key. Run this command **twice** – each run prints a different 44-character value:
      ```powershell
      $b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b)
      ```
   3. Open `.env` in Notepad. Paste the first value as `BETTER_AUTH_SECRET="..."` (sign-in sessions) and the
      second as `DATA_ENCRYPTION_KEY="..."` (Aadhaar, PAN and bank details). Keep the double quotes; no spaces.
      Never reuse the developer's keys or another client's keys.
   4. Choose the kind of install in the same file:
      - **Demo / training:** leave `INSTALL_MODE="demo"`. Sample customers and four sample logins are loaded.
      - **Real business:** set `INSTALL_MODE="live"` and fill `SETUP_OWNER_NAME`, `SETUP_OWNER_USERNAME`
        (3–30 small letters, digits, dot or underscore) and `SETUP_OWNER_PASSWORD` (8 characters or more, inside
        **single** quotes). Optionally set the first-day balances `SETUP_CASH_OPENING` and `SETUP_WALLET_OPENING`
        (rupees, e.g. `12000.50`). Set `POSTGRES_PASSWORD` to letters and digits of your own. These are read
        **once**, on the first start; the database password can never be changed afterwards.
   5. Save the file. Copy `.env` to a safe place outside this PC (see "Aadhaar, PAN and bank details" below).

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

## Aadhaar, PAN and bank details – encryption

### What the app does
- Full Aadhaar and PAN numbers and bank account numbers are encrypted with **AES-256-GCM** before they are written
  to the database. The key is `DATA_ENCRYPTION_KEY` in `.env`; it is never stored in the database.
- Screens, the change log, PDFs and Excel downloads show only masked forms: the last 4 digits of Aadhaar,
  `ABCxxxxx4M` for PAN, `••1234` for accounts.
- A keyed fingerprint of each Aadhaar / PAN (made with the same key) lets the app refuse a number that already
  belongs to another customer, without storing the number in clear.
- Nothing is switched on in the app itself: encryption is on as soon as a valid key is in `.env` (step 4).

### Check that encryption is on (do this before entering real customers)
1. Look at the start-up log. No line starting with `!!! DATA_ENCRYPTION_KEY` means the key is accepted:
   ```powershell
   docker compose logs app | Select-String "DATA_ENCRYPTION_KEY"
   ```
   No output = good. If the warning shows, the key is missing, still `change-me` or not a 32-byte base64 value:
   repeat step 4, then `docker compose up -d`.
2. Save a number through the screen. Open a customer → **Add Aadhaar / PAN** (or a proposal's Account holders
   panel), tick **Customer consent taken**, type the numbers and save. The app only accepts:
   - Aadhaar: 12 digits, not starting with 0 or 1, with the correct last (check) digit.
   - PAN: 5 letters, 4 digits, 1 letter (e.g. `ABCDE1234F`).
   The page should now show only the masked forms.
3. Confirm what was stored in the database:
   ```powershell
   'select "aadhaarLast4", left("aadhaarEnc", 12) as aadhaar_stored, "panMasked", left("panEnc", 12) as pan_stored from "Customer" where "aadhaarEnc" is not null or "panEnc" is not null limit 5;' | docker compose exec -T postgres psql -U flcrm -d flcrm
   ```
   `aadhaar_stored` and `pan_stored` must start with `v1:` followed by random-looking text. The full number
   must not appear anywhere in the row.

### Keep the key safe
- Without `DATA_ENCRYPTION_KEY`, saved Aadhaar, PAN and bank account numbers **cannot be read again by anyone**.
  A database backup is useless for these fields without the key.
- Keep two copies of `.env` away from this PC (for example a USB drive held by the owner and a sealed printout).
  Do not email it or put it in a shared folder, and store it separately from the database backups.
- **Never change the key once real data is saved.** There is no re-encryption tool: with a new key the old
  numbers can't be read and the duplicate check stops matching them.
- Moving to a new PC: restore the database backup **and** copy the same `.env`.

### Limits to know
- Photos / scans of Aadhaar and PAN cards attached to a customer are kept as ordinary files in the app's
  storage volume – the app does not encrypt them (they are limited to a JPG of 50 KB and opened only by signed-in
  staff allowed to see that customer). Turn on Windows BitLocker on the PC's drive to protect these files and
  the database if the PC is stolen.
- Customers saved by a version older than this feature have only the masked values; the full number is
  encrypted when staff enter it again.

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
Keep a copy of `.env` with every backup set, in a separate place: the dump holds Aadhaar, PAN and bank details
only in encrypted form.

**Never run `docker compose down -v`** – `-v` deletes all data.
