# ArtKnow

ArtKnow is an open art knowledge network MVP. It combines artwork discovery with source-aware community contributions while keeping disputed claims and evidence traceable.

## Run locally

Requires Node.js 18 or later. No third-party packages are needed.

```sh
npm start
```

Open http://localhost:3000. The server creates `data/store.json` on the first contribution. Set `PORT` or `ARTKNOW_DATA_FILE` to customize the port or data location.

## Included

- Responsive Chinese-language artwork discovery, search, and category filters.
- Artwork details with references and field-level context.
- API-backed contribution submission. New claims are separate records and enter `UNDER_REVIEW`; they do not overwrite the artwork record.
- Community support, oppose, and insufficient-evidence votes, with an append-only contribution history.
- Health endpoint at `GET /api/health`.
- Explicit `503 RECOGNITION_NOT_CONFIGURED` response until a licensed image corpus and visual embedding index are configured.

## API

- `GET /api/artworks?q=&type=` — list and search records.
- `GET /api/artworks/:id` — artwork detail and related contributions.
- `GET /api/contributions?status=UNDER_REVIEW` — review queue.
- `POST /api/contributions` — `{ "artworkId", "field", "value", "source", "contributor" }`.
- `POST /api/contributions/:id/votes` — `{ "choice": "support|oppose|insufficient_evidence", "voter" }`.
- `POST /api/recognize` — currently returns an explicit not-configured response.

## Scope and next steps

This is a runnable MVP, not a production deployment. The file-backed store is suited to a single-process demo; production needs a database, authentication, authorization, rate limits, moderation controls, audit retention, and backups. Sample records and external image URLs need source and license review before public or commercial use. Votes record community views and never automatically certify a claim. AI similarity is discovery assistance, not artwork authentication or appraisal.

