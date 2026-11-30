# ArtKnow

Open art knowledge network MVP: bilingual artwork discovery, source-backed community submissions, a timestamp-only forum, and an optional OpenCLIP image similarity service.

## Run the web app

Requires Node.js 18+. No npm dependencies are required.

```sh
npm start
```

Open http://localhost:3000. Data persists under `data/`; set `PORT` and `ARTKNOW_DATA_FILE` to customize the server and store locations.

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

Public read endpoints do not require a key. All API responses are JSON and include CORS headers.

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

