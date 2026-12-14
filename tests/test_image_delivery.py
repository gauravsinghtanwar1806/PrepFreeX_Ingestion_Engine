import unittest
import io
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from unittest.mock import Mock, patch
from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from fastapi.testclient import TestClient
from apps.api.routes import images
from engines.shared.storage import S3ObjectStorage


class ImageDeliveryTests(unittest.TestCase):
    def test_complete_response_has_length_cache_and_intact_bytes(self):
        cursor = Mock()
        cursor.fetchone.return_value = dict(object_key='question-assets/test.png', bucket_name='assets')
        @contextmanager
        def connection():
            yield cursor
        data = b'\x89PNG\r\n\x1a\n' + b'binary\nimage\n' * 100
        storage = Mock()
        storage.get_object.return_value = data
        with patch.object(images, 'get_db_cursor', connection), patch.object(images, '_storage', storage):
            result = images.stream_image('question-assets/test.png')
        self.assertIs(type(result), Response)
        self.assertEqual(result.body, data)
        self.assertEqual(int(result.headers['content-length']), len(data))
        self.assertEqual(result.headers['cache-control'], 'public, max-age=300')
        self.assertEqual(result.headers['content-type'], 'image/png')

    def test_missing_asset_remains_404(self):
        cursor = Mock()
        cursor.fetchone.return_value = None
        @contextmanager
        def connection():
            yield cursor
        with patch.object(images, 'get_db_cursor', connection):
            with self.assertRaises(HTTPException) as error:
                images.stream_image('missing-asset-id')
        self.assertEqual(error.exception.status_code, 404)

    def test_existing_lookup_paths_keep_original_bytes(self):
        data = b'original JPEG bytes, including pale diagram labels'
        asset = dict(object_key='question-assets/test.jpg', bucket_name='assets', detected_mime_type='image/jpeg')
        for asset_id, lookups in [('asset-id', [asset]), ('question-uid', [None, asset]),
                                  ('question-id', [None, None, asset]), ('question-assets/test.jpg', [None, None, None])]:
            with self.subTest(asset_id=asset_id):
                cursor = Mock()
                cursor.fetchone.side_effect = lookups
                @contextmanager
                def connection():
                    yield cursor
                storage = Mock()
                storage.get_object.return_value = data
                with patch.object(images, 'get_db_cursor', connection), patch.object(images, '_storage', storage):
                    response = images.stream_image(asset_id)
                self.assertEqual(response.body, data)
                self.assertEqual(response.media_type, 'image/jpeg')
                storage.get_object.assert_called_once()

    def test_concurrency_is_bounded_without_blocking_health_and_recovers_after_errors(self):
        app = FastAPI()
        app.include_router(images.router)
        @app.get('/health')
        def health():
            return {'status': 'ok'}
        @contextmanager
        def connection():
            cursor = Mock()
            cursor.fetchone.return_value = dict(object_key='question-assets/test.png', bucket_name='assets')
            yield cursor
        lock = threading.Lock()
        release = threading.Event()
        full = threading.Event()
        active = peak = calls = 0
        def download(*_):
            nonlocal active, peak, calls
            with lock:
                active += 1
                calls += 1
                call = calls
                peak = max(peak, active)
                if active == 4:
                    full.set()
            try:
                if not release.wait(10):
                    raise TimeoutError('Test did not release downloads')
                if call == 1:
                    raise FileNotFoundError('Missing image')
                return b'original PNG bytes'
            finally:
                with lock:
                    active -= 1
        storage = Mock()
        storage.get_object.side_effect = download
        with patch.object(images, 'get_db_cursor', connection), patch.object(images, '_storage', storage), TestClient(app) as client:
            with ThreadPoolExecutor(max_workers=45) as pool:
                requests = [pool.submit(client.get, '/api/v1/images/question-assets/test.png/raw') for _ in range(44)]
                try:
                    self.assertTrue(full.wait(10))
                    health_response = pool.submit(client.get, '/health').result(timeout=5)
                    self.assertEqual(health_response.status_code, 200)
                    self.assertEqual(peak, 4)
                finally:
                    release.set()
                responses = [r.result(timeout=15) for r in requests]
            self.assertEqual([r.status_code for r in responses].count(404), 1)
            self.assertEqual([r.status_code for r in responses].count(200), 43)
            self.assertEqual(peak, 4)
            self.assertEqual(client.get('/api/v1/images/question-assets/test.png/raw').status_code, 200)

    def test_presigned_access_uses_shared_storage_and_neon_bucket(self):
        cursor = Mock()
        cursor.fetchone.return_value = dict(id='asset-id', object_key='question-assets/test.png', bucket_name='legacy-bucket',
                                          detected_mime_type='image/png', width_px=100, height_px=80)
        @contextmanager
        def connection():
            yield cursor
        storage = Mock()
        storage.get_url.return_value = 'https://storage.example/signed'
        with patch.object(images, 'get_db_cursor', connection), patch.object(images, '_storage', storage), patch.object(images, 'settings', object_storage_backend='neon', neon_storage_bucket='assets'):
            result = images.get_image_access('asset-id')
        storage.get_url.assert_called_once_with('assets', 'question-assets/test.png', expires_in=3600)
        self.assertEqual(result['url'], 'https://storage.example/signed')

    def test_shared_s3_client_initializes_once_under_concurrency(self):
        storage = S3ObjectStorage()
        client = Mock()
        def create(*_, **__):
            time.sleep(0.01)
            return client
        with patch('boto3.client', side_effect=create) as create_client:
            with ThreadPoolExecutor(max_workers=8) as pool:
                clients = list(pool.map(lambda _: storage._get_client(), range(16)))
        self.assertTrue(all(c is client for c in clients))
        create_client.assert_called_once()

    def test_s3_response_body_closes_after_success_failure_and_stream_cancel(self):
        storage = S3ObjectStorage()
        storage._client = Mock()
        body = io.BytesIO(b'abcdef')
        storage._client.get_object.return_value = {'Body': body}
        self.assertEqual(storage.get_object('assets', 'test.png'), b'abcdef')
        self.assertTrue(body.closed)
        body = io.BytesIO(b'abcdef')
        storage._client.get_object.return_value = {'Body': body}
        stream = storage.get_object_stream('assets', 'test.png', chunk_size=2)
        self.assertEqual(next(stream), b'ab')
        stream.close()
        self.assertTrue(body.closed)
        class BrokenBody(io.BytesIO):
            def read(self, *_):
                raise OSError('Connection interrupted')
        body = BrokenBody()
        storage._client.get_object.return_value = {'Body': body}
        with self.assertRaises(OSError):
            storage.get_object('assets', 'test.png')
        self.assertTrue(body.closed)


if __name__ == '__main__':
    unittest.main()
