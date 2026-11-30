import base64, io, os, uuid
import httpx
import open_clip
import torch
from fastapi import FastAPI, HTTPException
from PIL import Image, UnidentifiedImageError
from qdrant_client import QdrantClient, models

COLLECTION = os.getenv('ARTKNOW_COLLECTION', 'artworks')
QDRANT_URL = os.getenv('QDRANT_URL', 'http://qdrant:6333')
app = FastAPI(title='ArtKnow OpenCLIP Search', version='1.0.0')
client = QdrantClient(url=QDRANT_URL)
model, _, preprocess = open_clip.create_model_and_transforms('ViT-B-32', pretrained='laion2b_s34b_b79k')
model.eval()
VECTOR_SIZE = model.visual.output_dim
try:
    if not client.collection_exists(COLLECTION):
        client.create_collection(COLLECTION, vectors_config=models.VectorParams(size=VECTOR_SIZE, distance=models.Distance.COSINE))
except Exception as exc:
    raise RuntimeError(f'Cannot connect to Qdrant at {QDRANT_URL}: {exc}')

def image_from_data(data: str) -> Image.Image:
    try:
        raw = data.split(',', 1)[1] if ',' in data else data
        image = Image.open(io.BytesIO(base64.b64decode(raw, validate=True))).convert('RGB')
        image.thumbnail((1200, 1200))
        return image
    except (ValueError, IndexError, UnidentifiedImageError) as exc:
        raise HTTPException(status_code=400, detail='Invalid image data') from exc

def embed(image: Image.Image) -> list[float]:
    tensor = preprocess(image).unsqueeze(0)
    with torch.no_grad():
        vector = model.encode_image(tensor)
        vector /= vector.norm(dim=-1, keepdim=True)
    return vector[0].cpu().tolist()

def index_image(artwork_id: str, image: Image.Image, payload: dict) -> dict:
    vector = embed(image)
    client.upsert(collection_name=COLLECTION, points=[models.PointStruct(id=str(uuid.uuid5(uuid.NAMESPACE_URL, artwork_id)), vector=vector, payload={'artworkId': artwork_id, **payload})])
    return {'artworkId': artwork_id, 'indexed': True}

@app.get('/health')
def health():
    return {'status': 'ok', 'model': 'OpenCLIP ViT-B-32', 'collection': COLLECTION}

@app.post('/index')
def index(body: dict):
    if not body.get('artworkId') or not body.get('imageData'):
        raise HTTPException(400, 'artworkId and imageData are required')
    return index_image(body['artworkId'], image_from_data(body['imageData']), {'title': body.get('title', ''), 'artist': body.get('artist', ''), 'source': body.get('source', '')})

@app.post('/index-url')
async def index_url(body: dict):
    if not body.get('artworkId') or not body.get('imageUrl'):
        raise HTTPException(400, 'artworkId and imageUrl are required')
    try:
        async with httpx.AsyncClient(timeout=20, follow_redirects=True) as session:
            response = await session.get(body['imageUrl'])
            response.raise_for_status()
        image = Image.open(io.BytesIO(response.content)).convert('RGB')
        return index_image(body['artworkId'], image, {'title': body.get('title', ''), 'artist': body.get('artist', ''), 'source': body.get('source', '')})
    except Exception as exc:
        raise HTTPException(400, f'Could not download artwork image: {exc}') from exc

@app.post('/search')
def search(body: dict):
    if not body.get('imageData'):
        raise HTTPException(400, 'imageData is required')
    vector = embed(image_from_data(body['imageData']))
    hits = client.query_points(collection_name=COLLECTION, query=vector, limit=5, with_payload=True).points
    return {'items': [{'artworkId': h.payload.get('artworkId'), 'title': h.payload.get('title'), 'artist': h.payload.get('artist'), 'source': h.payload.get('source'), 'similarity': round(float(h.score), 4)} for h in hits], 'total': len(hits), 'model': 'OpenCLIP ViT-B-32'}

