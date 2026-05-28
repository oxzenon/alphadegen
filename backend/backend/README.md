# AlphaDegen Backend

This scaffold provides simple endpoints to:

- Upload wallet files: `POST /api/upload-wallet` (multipart form-data, field `wallets`)
- Ingest token data (webhook style): `POST /api/ingest-token` (JSON body)
- Trigger training: `POST /api/train` (runs `training/train.py`)

Quick start:

1. cd backend
2. npm install
3. npm run dev (or `npm start`)

The server will store data under `backend/storage/`.

Note: The training script is a placeholder in `training/train.py`. Edit it to implement your model training pipeline.
