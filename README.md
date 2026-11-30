# ArtKnow

Open art knowledge network MVP with a bilingual discovery UI and a callable JSON API.

## Run locally

Requires Node.js 18+. No third-party packages are required.

```sh
npm start
```

Open `http://localhost:3000`. Data is persisted in `data/store.json`. Configure `PORT` and `ARTKNOW_DATA_FILE` with environment variables.

## Public API

Read endpoints are public and require no API key. JSON responses are enabled for cross-origin browser clients.

- `GET /api/health` — service health.
- `GET /api/docs` — machine-readable endpoint list and example requests.
- `GET /api/artworks?q=梵高&type=绘画` — search the catalog. `q` searches title, artist, and movement; `type` filters by category.
- `GET /api/artworks/AK-000001` — artwork detail and related submissions.
- `GET /api/contributions?status=UNDER_REVIEW` — review queue.
- `GET /api/forum` / `POST /api/forum` — public timestamped message board; POST JSON `{ "message": "Hello ArtKnow" }`.
- `POST /api/contributions` — submit a sourced claim. JSON: `{ "artworkId": "AK-000001", "field": "Creation date", "value": "1889", "source": "https://museum.example/item/1", "contributor": "Name" }`.
- `POST /api/contributions/{id}/votes` — JSON `{ "choice": "support|oppose|insufficient_evidence", "voter": "Name" }`.
- `POST /api/recognize` — returns `503 RECOGNITION_NOT_CONFIGURED` until visual search is connected.

Example:

```sh
curl "http://localhost:3000/api/artworks?q=梵高"
```

## Contact and language

Use the EN/中文 button in the header to switch languages. Contact: linkworldone@outlook.com.

## Images and language

The sample artwork photos link to the corresponding Wikimedia Commons files. Use the EN / 中文 header control to switch languages.

## Production notes

This is a runnable MVP, not a production deployment. The file-backed store is suited to a single-process demo. A public production service needs durable database storage, authentication and authorization for writes, rate limits, moderation controls, audit retention, and backups. Votes do not certify facts. Similarity search is discovery assistance, not artwork authentication or appraisal.

