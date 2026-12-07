# ArtKnow

Open art knowledge network MVP: bilingual artwork discovery, source-backed community submissions, a timestamp-only forum, and an optional OpenCLIP image similarity service.

## Run the web app

Requires Node.js 22.5+ (uses built-in `node:sqlite`).

```sh
npm install
npm start
```

Open http://localhost:3000. Data persists in SQLite (`data/artknow.db` by default; customize via `PORT` and `ARTKNOW_DB_FILE`).

## Deploy to a server

1. Copy `.env.example` to `.env` and set `NODE_ENV=production`, a random `AUTH_SECRET`, `ARTKNOW_DOMAIN`, `TRUST_PROXY=true` (when behind Nginx/Caddy/Cloudflare), `SMTP_*`, and `ADMIN_EMAILS`.
2. Start the web service with Docker Compose:

```sh
docker compose up --build -d
```

To also run the optional OpenCLIP + Qdrant image search service (requires ~2 GB RAM):

```sh
docker compose --profile ai up --build -d
```

## Accounts and write access

Install dependencies, copy `.env.example` to `.env`, and configure a real SMTP sender before using email registration. Email signup verifies a one-time code before accepting a password. Wallet signup uses a one-use, five-minute SIWE signature challenge and then requires password setup. Sign-in accepts the registered email or wallet address with that password.

Only signed-in accounts with a password can add artwork records, submit edits/evidence, or vote. Reads and image search remain available while signed out. Each account can vote once per contribution; email addresses and wallet addresses are unique, and signup/sign-in endpoints are rate limited. This raises the cost of automated abuse but email and wallet accounts do not prove one person per account.

For production, set a random `AUTH_SECRET`, `NODE_ENV=production`, `ARTKNOW_DOMAIN` to the exact public host, and valid `SMTP_*` settings. The session cookie is HttpOnly, SameSite Strict, and Secure in production. The wallet flow follows SIWE (EIP-4361) with a server-generated, one-time nonce.

## Run image recognition

The AI path follows the product brief: image preprocessing → OpenCLIP ViT-B/32 image embeddings → Qdrant cosine search → ranked artwork candidates. It does not claim to authenticate artworks. Docker Desktop is required for this optional service.

```sh
docker compose up --build -d
```

Then start the Node server with the vision service address configured. PowerShell:

```powershell
$env:ARTKNOW_VISION_URL = "http://localhost:8000"
npm start
```

First launch downloads OpenCLIP model weights. The first recognition request indexes the sample catalog; uploaded contribution images are also indexed to their selected artwork. The catalog and contributed photos are only candidates for visual search, and records retain their source/evidence fields separately.

## API

Public read endpoints do not require a key. Write endpoints for artworks, contributions, and votes require an authenticated session.

- `GET /api/health`
- `GET /api/docs` — machine-readable endpoint index.
- `GET /api/artworks?q=梵高&type=绘画`
- `POST /api/artworks` — add a lesser-known artwork with a required title, artist, and source, plus an optional image. New entries begin as `UNVERIFIED`.
- `GET /api/artworks/AK-000001`
- `GET /api/contributions?status=UNDER_REVIEW`
- `POST /api/contributions` — sourced claim; optional `imageData` data URL and `imageName` attach an image.
- `POST /api/contributions/{id}/votes` — support, oppose, or insufficient evidence.
- `GET /api/forum` and `POST /api/forum` — submit `{ "message": "Hello ArtKnow" }`; public display includes message and timestamp only.
- `POST /api/recognition/index-catalog` — initialize sample image embeddings.
- `POST /api/recognize` — `{ "imageData": "data:image/jpeg;base64,..." }`, returns up to five ranked candidates.

On each artwork detail page, users can suggest edits with a source. Edits are saved as separate review proposals and do not overwrite existing information.

Example:

```sh
curl "http://localhost:3000/api/artworks?q=梵高"
```

## Artwork image sources

Sample image URLs reference the corresponding Wikimedia Commons files for The Starry Night, Water Lilies, and Venus de Milo. Their source fields identify the associated museum record.

## Language and contact

Use the EN / 中文 control in the header. Contact: linkworldone@outlook.com.

## Production notes

This is a runnable MVP, not a production deployment. The file-backed store suits a single-process demo. A public service needs authentication and authorization for writes, rate limits, moderation, audit retention, backups, and durable storage. Similarity candidates are not authentication or appraisal. Review image rights and source licenses before public/commercial use.

