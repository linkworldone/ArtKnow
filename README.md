# ArtKnow

Open art knowledge network: bilingual (中文 / EN) artwork discovery, source-backed community submissions and voting, a timestamp-only forum, admin moderation, and an optional OpenCLIP + Qdrant visual similarity search service.

## Features

- **Bilingual Catalog & Shareable Links**: Browse and filter artworks (`GET /api/artworks` with `q`, `type`, `page`, `limit`), and link directly to any record via `#artwork-AK-000001`.
- **Source-Backed Contributions & Voting**: Signed-in users can submit new artworks (`UNVERIFIED`) or sourced field claims (`UNDER_REVIEW`). Community votes (`support`, `oppose`, `insufficient_evidence`) automatically transition contribution status (`COMMUNITY_SUPPORTED` / `DISPUTED`) once thresholds are reached.
- **SQLite Persistence**: Uses Node.js built-in `node:sqlite` (WAL mode) at `data/artknow.db`, with automatic one-time migration from legacy `data/store.json`.
- **Accounts & Privacy**: Passwordless Ethereum wallet authentication via SIWE (EIP-4361). Once a wallet signature is verified, the user can immediately post in the forum, add artworks, submit claims, and vote. Public APIs mask wallet addresses.
- **Admin Moderation**: Wallet addresses configured in `ADMIN_WALLETS` (or requests with `X-Admin-Token`) can update artwork/contribution statuses, apply verified claims to artworks, and delete forum messages or artworks.
- **Optional Visual Search**: OpenCLIP `ViT-B-32` + Qdrant cosine similarity search (`POST /api/recognize`) available to all visitors without signing in. Similarity results are discovery candidates only and do not authenticate artworks.

## Run Locally

Requires **Node.js 22.5+** (uses built-in `node:sqlite`).

```sh
npm install
npm start
```

Open `http://localhost:3000`. Data persists in SQLite (`data/artknow.db` by default; customize via `PORT` and `ARTKNOW_DB_FILE`).

Run the automated test suite:

```sh
npm test
```

## Deploy with Docker Compose

1. Copy `.env.example` to `.env` and configure production settings:
   - `NODE_ENV=production`
   - `ARTKNOW_DOMAIN` (public host or `IP:port`, must match the browser origin for SIWE)
   - `TRUST_PROXY=true` (when running behind Nginx, Caddy, or Cloudflare)
   - `ADMIN_WALLETS` / `ADMIN_TOKEN` (for moderation)

2. Start the web service (lightweight, ~100 MB RAM):

```sh
docker compose up --build -d
```

3. *(Optional)* Start with OpenCLIP + Qdrant image search (requires ~2 GB RAM; set `ARTKNOW_VISION_URL=http://vision:8000` and `ARTKNOW_VISION_TOKEN` in `.env` first):

```sh
docker compose --profile ai up --build -d
```

## Run Image Recognition Locally (Without Docker for Web)

Start Qdrant and the Python vision service via Docker Compose:

```sh
docker compose --profile ai up --build -d qdrant vision
```

Then start the Node server with `ARTKNOW_VISION_URL` configured (PowerShell):

```powershell
$env:ARTKNOW_VISION_URL = "http://localhost:8000"
npm start
```

First launch downloads OpenCLIP `ViT-B-32` weights (cached in the `hf_cache` volume). The server indexes catalog artworks automatically on startup or on the first `/api/recognize` request; contributed images are indexed under separate point IDs (`artworkId:imageId`) so they do not overwrite primary artwork embeddings.

## Accounts and Write Access

- **Wallet-Only (SIWE / EIP-4361)**: Connect an Ethereum wallet and sign a one-time, 5-minute nonce challenge. No password or email is required—once signed, you can immediately post forum messages, add artworks, submit sourced claims, and vote.
- **Sessions & Rate Limits**: Session cookies are `HttpOnly`, `SameSite=Strict`, and `Secure` in production. Wallet challenge and indexing endpoints are rate limited per IP (respecting `X-Forwarded-For` / `X-Real-IP` when `TRUST_PROXY=true`).

## API

Public read endpoints and `POST /api/recognize` do not require authentication. Write endpoints require an authenticated session.

- `GET /api/health` — service and SQLite status
- `GET /api/docs` — machine-readable endpoint index
- `GET /api/artworks?q=梵高&type=绘画&page=1&limit=24`
- `POST /api/artworks` — propose an artwork with title, artist, source, and optional image
- `GET /api/artworks/{id}` — artwork details and related contributions
- `PATCH /api/artworks/{id}/status` — *(admin)* update artwork status
- `GET /api/contributions?status=UNDER_REVIEW&page=1&limit=50`
- `POST /api/contributions` — submit a sourced claim with optional `imageData` and `imageName`
- `PATCH /api/contributions/{id}/status` — *(admin)* update contribution status
- `POST /api/contributions/{id}/votes` — vote `support`, `oppose`, or `insufficient_evidence`
- `GET /api/forum?page=1&limit=20` and `POST /api/forum`
- `DELETE /api/forum/{id}` — *(admin)* remove a forum message
- `POST /api/auth/email/code`, `POST /api/auth/email/register`, `POST /api/auth/login`, `POST /api/auth/logout`
- `POST /api/auth/password/set`, `POST /api/auth/password/reset/code`, `POST /api/auth/password/reset`
- `POST /api/auth/wallet/challenge`, `POST /api/auth/wallet/verify`
- `POST /api/recognition/index-catalog` — *(auth)* manually re-index catalog images
- `POST /api/recognize` — `{ "imageData": "data:image/jpeg;base64,...", "query": "..." }`, returns up to 5 ranked candidates

## Artwork Image Sources

Sample image URLs reference the corresponding Wikimedia Commons files for *The Starry Night*, *Water Lilies*, and *Venus de Milo*. Their source fields identify the associated museum record.

## Language and Contact

Use the `EN / 中文` control in the header. Contact: `linkworldone@outlook.com`.


## Artwork authenticity review / 作品真实性评审

每个作品页面提供支持、质疑和证据不足三种意见。账户对同一作品只能投一票，投稿者不能给自己的作品投票。质疑必须填写理由和来源。投票反映意见，不能代替来源核查或实物鉴定。

默认 REVIEW_MODE=open，所有登录钱包均可参与评审并计入下架门槛。钱包可以批量创建，开放模式无法防止女巫攻击。需要限制自动下架权时，将 REVIEW_MODE 设为 allowlist，由管理员核验评审者身份和利益冲突，将钱包地址填入 REVIEWER_WALLETS（逗号分隔）。此模式下账户注册满 7 天后其票才计入授权评审。

至少 5 个符合当前评审资格的钱包投反对票，且反对票占授权评审支持与反对票总数的 70% 或以上时，系统将作品设为 QUARANTINED，从公开目录和详情页隐藏。证据不足票不计入比例。开放模式下任何登录钱包都可触发门槛，建议管理员持续检查质疑证据。名单模式下普通票无法触发下架。隔离保留记录和历史，管理员可以复核恢复。

管理员使用 GET /api/admin/artwork-review 查看质疑理由、来源和隔离记录。使用管理员钱包会话或 X-Admin-Token 请求头访问。通过 PATCH /api/artworks/{id}/status 提交 JSON {"status":"UNDER_REVIEW"} 或经核查后选用 SOURCE_VERIFIED 等状态恢复展示。恢复前应检查历史评审，必要时调整授权名单。接口仍用于页面交互，首页开发者 API 展示区已移除。

新增接口 POST /api/artworks/{id}/votes 接收 choice、reason、source。choice 为 support、oppose 或 insufficient_evidence。部署前备份 SQLite，启动时会自动创建投票表。生产环境应配置 HTTPS、可信代理和管理员凭据，并定期审查评审名单。
