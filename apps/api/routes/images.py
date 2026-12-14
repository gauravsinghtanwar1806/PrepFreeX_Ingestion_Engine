from __future__ import annotations

from fastapi import APIRouter, HTTPException, Depends
from fastapi.responses import Response
import anyio
import mimetypes

from apps.api.db import get_db_cursor
from engines.shared.config import settings
from engines.shared.storage import get_storage

router = APIRouter(prefix="/api/v1/images", tags=["Secure Image Delivery"])
_storage = get_storage()
_image_slots = anyio.CapacityLimiter(4)


async def image_delivery_slot():
    # Wait outside the sync worker pool so queued images cannot starve health checks.
    async with _image_slots:
        yield


@router.get("/{asset_id:path}/access", dependencies=[Depends(image_delivery_slot)])
def get_image_access(asset_id: str):
    """Generates a secure, short-lived presigned URL for an approved canonical image asset."""
    with get_db_cursor() as cur:
        # Check by id, object_key, sha256 or via question_image_links
        cur.execute("""
            SELECT id, object_key, bucket_name, detected_mime_type, width_px, height_px,
                   lifecycle_status, is_production_ready
            FROM public.image_assets
            WHERE (id::text = %s OR object_key = %s OR sha256 = %s)
              AND lifecycle_status = 'ACTIVE';
        """, (asset_id, asset_id, asset_id))
        asset = cur.fetchone()

        if not asset:
            cur.execute("""
                SELECT ia.id, ia.object_key, ia.bucket_name, ia.detected_mime_type, ia.width_px, ia.height_px,
                       ia.lifecycle_status, ia.is_production_ready
                FROM public.question_image_links qil
                JOIN public.image_assets ia ON ia.id = qil.asset_id
                JOIN public.completed_questions q ON q.id = qil.question_id
                WHERE (q.question_uid = %s OR qil.question_id::text = %s OR qil.asset_id::text = %s)
                  AND qil.is_active = true
                  AND ia.lifecycle_status = 'ACTIVE'
                LIMIT 1;
            """, (asset_id, asset_id, asset_id))
            asset = cur.fetchone()

    if not asset:
        raise HTTPException(status_code=404, detail="Approved canonical image asset not found.")

    bucket_name = settings.neon_storage_bucket if settings.object_storage_backend == "neon" else asset["bucket_name"]
    try:
        presigned_url = _storage.get_url(bucket_name, asset["object_key"], expires_in=3600)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to generate access URL: {e}")

    return {
        "asset_id": str(asset["id"]),
        "object_key": asset["object_key"],
        "url": presigned_url,
        "direct_url": f"/api/v1/images/{asset['id']}/raw",
        "mime_type": asset["detected_mime_type"],
        "width": asset["width_px"],
        "height": asset["height_px"]
    }


@router.get("/{asset_id:path}/raw", dependencies=[Depends(image_delivery_slot)])
def stream_image(asset_id: str):
    """Serves stored diagram bytes without decoding or re-encoding their pixels."""
    with get_db_cursor() as cur:
        cur.execute("""
            SELECT id, object_key, bucket_name, detected_mime_type, lifecycle_status
            FROM public.image_assets
            WHERE (id::text = %s OR object_key = %s OR sha256 = %s)
              AND lifecycle_status = 'ACTIVE';
        """, (asset_id, asset_id, asset_id))
        asset = cur.fetchone()

        if not asset:
            cur.execute("""
                SELECT ia.id, ia.object_key, ia.bucket_name, ia.detected_mime_type, ia.lifecycle_status
                FROM public.question_image_links qil
                JOIN public.image_assets ia ON ia.id = qil.asset_id
                JOIN public.completed_questions q ON q.id = qil.question_id
                WHERE (q.question_uid = %s OR qil.question_id::text = %s OR qil.asset_id::text = %s)
                  AND qil.is_active = true
                  AND ia.lifecycle_status = 'ACTIVE'
                LIMIT 1;
            """, (asset_id, asset_id, asset_id))
            asset = cur.fetchone()

        default_bucket = (
            settings.neon_storage_bucket
            if settings.object_storage_backend == "neon"
            else (settings.minio_bucket or "prepfreex-question-assets")
        )

        if not asset:
            # Fallback 1: Direct lookup in completed_questions table by diagram_s3_key, question_uid, or ID
            cur.execute("""
                SELECT id, diagram_s3_key as object_key, %s as bucket_name,
                       'image/png' as detected_mime_type, 'ACTIVE' as lifecycle_status
                FROM public.completed_questions
                WHERE (diagram_s3_key = %s OR question_uid = %s OR id::text = %s)
                  AND diagram_s3_key IS NOT NULL
                LIMIT 1;
            """, (default_bucket, asset_id, asset_id, asset_id))
            asset = cur.fetchone()

        if not asset and (asset_id.startswith("question-assets/") or "/" in asset_id):
            # Fallback 2: Direct object storage key (Neon / MinIO / S3)
            asset = {
                "id": asset_id,
                "object_key": asset_id,
                "bucket_name": default_bucket,
                "detected_mime_type": "image/png",
                "lifecycle_status": "ACTIVE"
            }

    if not asset:
        raise HTTPException(status_code=404, detail="Image asset not found or not active.")

    bucket_name = default_bucket if settings.object_storage_backend == "neon" else asset["bucket_name"]

    try:
        data = _storage.get_object(bucket_name, asset["object_key"])
        media_type = mimetypes.guess_type(asset["object_key"])[0] or asset.get("detected_mime_type") or "image/png"
        return Response(data, media_type=media_type, headers={"Cache-Control": "public, max-age=300"})
    except Exception as e:
        raise HTTPException(status_code=404, detail=f"Image could not be retrieved from storage: {e}")
