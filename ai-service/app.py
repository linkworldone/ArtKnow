import base64
import io
import ipaddress
import os
import socket
import uuid
from urllib.parse import urlparse

import httpx
import open_clip
import torch
from fastapi import FastAPI, Header, HTTPException
from PIL import Image, UnidentifiedImageError
from qdrant_client import QdrantClient, models

COLLECTION = os.getenv('ARTKNOW_COLLECTION', 'artworks')
QDRANT_URL = os.getenv('QDRANT_URL', 'http://qdrant:6333')
VISION_TOKEN = os.getenv('ARTKNOW_VISION_TOKEN', '')

app = FastAPI(title='ArtKnow OpenCLIP Search', version='1.0.0')
client = QdrantClient(url=QDRANT_URL)
model, _, preprocess = open_clip.create_model_and_transforms('ViT-B-32', pretrained='laion2b_s34b_b79k')
tokenizer = open_clip.get_tokenizer('ViT-B-32')
model.eval()
VECTOR_SIZE = model.visual.output_dim

try:
    if not client.collection_exists(COLLECTION):
        client.create_collection(
            COLLECTION,
            vectors_config=models.VectorParams(size=VECTOR_SIZE, distance=models.Distance.COSINE),
        )
except Exception as exc:
    raise RuntimeError(f'Cannot connect to Qdrant at {QDRANT_URL}: {exc}')


def verify_token(x_internal_token: str | None) -> None:
    if VISION_TOKEN and x_internal_token != VISION_TOKEN:
        raise HTTPException(status_code=401, detail='Unauthorized')


def validate_public_url(url: str) -> None:
    parsed = urlparse(url)
    if parsed.scheme not in ('http', 'https') or not parsed.hostname:
        raise HTTPException(status_code=400, detail='Invalid image URL')
    try:
        infos = socket.getaddrinfo(parsed.hostname, None)
    except socket.gaierror as exc:
        raise HTTPException(status_code=400, detail='Could not resolve image host') from exc
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_reserved:
            raise HTTPException(status_code=400, detail='Blocked private or local image URL')


def image_from_data(data: str) -> Image.Image:
    try:
        raw = data.split(',', 1)[1] if ',' in data else data
        image = Image.open(io.BytesIO(base64.b64decode(raw, validate=True))).convert('RGB')
        image.thumbnail((1200, 1200))
        return image
    except (ValueError, IndexError, UnidentifiedImageError) as exc:
        raise HTTPException(status_code=400, detail='Invalid image data') from exc


def embed_image(image: Image.Image) -> torch.Tensor:
    tensor = preprocess(image).unsqueeze(0)
    with torch.no_grad():
        vector = model.encode_image(tensor)
        vector /= vector.norm(dim=-1, keepdim=True)
    return vector[0]


def embed_query(image: Image.Image, query: str = '') -> list[float]:
    vec = embed_image(image)
    clean_query = (query or '').strip()
    if clean_query:
        tokens = tokenizer([clean_query])
        with torch.no_grad():
            text_vec = model.encode_text(tokens)
            text_vec /= text_vec.norm(dim=-1, keepdim=True)
        vec = 0.85 * vec + 0.15 * text_vec[0]
        vec /= vec.norm(dim=-1, keepdim=True)
    return vec.cpu().tolist()


def index_image(artwork_id: str, image: Image.Image, payload: dict, image_id: str = '') -> dict:
    vector = embed_image(image).cpu().tolist()
    point_key = f'{artwork_id}:{image_id}' if image_id else artwork_id
    point_id = str(uuid.uuid5(uuid.NAMESPACE_URL, point_key))
    client.upsert(
        collection_name=COLLECTION,
        points=[
            models.PointStruct(
                id=point_id,
                vector=vector,
                payload={'artworkId': artwork_id, 'imageId': image_id, **payload},
            )
        ],
    )
    return {'artworkId': artwork_id, 'indexed': True}


@app.get('/health')
def health():
    return {'status': 'ok', 'model': 'OpenCLIP ViT-B-32', 'collection': COLLECTION}


@app.post('/index')
def index(body: dict, x_internal_token: str | None = Header(default=None)):
    verify_token(x_internal_token)
    if not body.get('artworkId') or not body.get('imageData'):
        raise HTTPException(400, 'artworkId and imageData are required')
    return index_image(
        body['artworkId'],
        image_from_data(body['imageData']),
        {
            'title': body.get('title', ''),
            'artist': body.get('artist', ''),
            'source': body.get('source', ''),
        },
        image_id=body.get('imageId', ''),
    )


@app.post('/index-url')
async def index_url(body: dict, x_internal_token: str | None = Header(default=None)):
    verify_token(x_internal_token)
    if not body.get('artworkId') or not body.get('imageUrl'):
        raise HTTPException(400, 'artworkId and imageUrl are required')
    validate_public_url(body['imageUrl'])
    try:
        async with httpx.AsyncClient(timeout=20, follow_redirects=True) as session:
            response = await session.get(body['imageUrl'])
            response.raise_for_status()
        image = Image.open(io.BytesIO(response.content)).convert('RGB')
        image.thumbnail((1200, 1200))
        return index_image(
            body['artworkId'],
            image,
            {
                'title': body.get('title', ''),
                'artist': body.get('artist', ''),
                'source': body.get('source', ''),
            },
            image_id=body.get('imageId', body['imageUrl']),
        )
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(400, f'Could not download artwork image: {exc}') from exc


@app.post('/search')
def search(body: dict, x_internal_token: str | None = Header(default=None)):
    verify_token(x_internal_token)
    if not body.get('imageData'):
        raise HTTPException(400, 'imageData is required')
    vector = embed_query(image_from_data(body['imageData']), body.get('query', ''))
    hits = client.query_points(
        collection_name=COLLECTION,
        query=vector,
        limit=15,
        with_payload=True,
    ).points

    best_by_artwork: dict[str, dict] = {}
    for h in hits:
        artwork_id = h.payload.get('artworkId')
        if not artwork_id:
            continue
        score = round(float(h.score), 4)
        existing = best_by_artwork.get(artwork_id)
        if not existing or score > existing['similarity']:
            best_by_artwork[artwork_id] = {
                'artworkId': artwork_id,
                'title': h.payload.get('title'),
                'artist': h.payload.get('artist'),
                'source': h.payload.get('source'),
                'similarity': score,
            }

    items = sorted(best_by_artwork.values(), key=lambda x: x['similarity'], reverse=True)[:5]
    return {'items': items, 'total': len(items), 'model': 'OpenCLIP ViT-B-32'}


@app.post('/delete')
def delete_artwork_vectors(body: dict, x_internal_token: str | None = Header(default=None)):
    verify_token(x_internal_token)
    artwork_id = body.get('artworkId')
    if not artwork_id:
        raise HTTPException(400, 'artworkId is required')
    client.delete(
        collection_name=COLLECTION,
        points_selector=models.FilterSelector(
            filter=models.Filter(
                must=[models.FieldCondition(key='artworkId', match=models.MatchValue(value=artwork_id))]
            )
        ),
    )
    return {'artworkId': artwork_id, 'deleted': True}
