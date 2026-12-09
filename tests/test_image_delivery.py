import unittest
from contextlib import contextmanager
from unittest.mock import Mock, patch
from fastapi import HTTPException
from fastapi.responses import Response
from apps.api.routes import images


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
        with patch.object(images, 'get_db_cursor', connection), patch.object(images, 'get_storage', return_value=storage), patch.object(images, 'remove_diagram_watermark', return_value=data):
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


if __name__ == '__main__':
    unittest.main()
