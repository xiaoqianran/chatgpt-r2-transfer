"""Validate Modal transfer boundaries without starting remote resources."""
import ast
import re
import unittest
from pathlib import Path
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

# Extract the pure validation function without importing Modal itself.
source = Path(__file__).resolve().parents[1] / "modal" / "receive.py"
module = ast.parse(source.read_text(encoding="utf-8"))
validator = next(n for n in module.body if isinstance(n, ast.FunctionDef) and n.name == "check_download")
scope = {"re": re, "NAME": re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$")}
exec(compile(ast.Module(body=[validator], type_ignores=[]), str(source), "exec"), scope)
check_download = scope["check_download"]


class ModalReceiverTests(unittest.TestCase):
    def test_valid_signed_link(self):
        check_download(
            "https://chatgpt-file-transfer-mcp.wangran.workers.dev/download/chatgpt/"
            "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/frame.png?expires=123&sig=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "a" * 64, "frame.png",
        )

    def test_bad_sources_and_names(self):
        good = ("https://chatgpt-file-transfer-mcp.wangran.workers.dev/download/chatgpt/"
                "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/frame.png?expires=123&sig=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
        for url in [good.replace("https:", "http:"), good.replace("workers.dev", "example.com"),
                    good.split("?")[0], good + "#fragment", good.replace("frame.png", "../frame.png")]:
            with self.subTest(url=url), self.assertRaises(ValueError):
                check_download(url, "a" * 64, "image.png")
        for name in ["../foo.zip", "images/file.png", ".env", "name\\file"]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                check_download(good, "a" * 64, name)

    def test_native_r2_presigned_url(self):
        url = ("https://f863e42ff2096d089d4d4129197abd17.r2.cloudflarestorage.com/chatgpt-transfer/chatgpt/"
               "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/frame.png?"
               "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=test&X-Amz-Date=20261208T000000Z"
               "&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=" + "a"*64)
        check_download(url, "a"*64, "frame.png")
        for bad in [url.replace("chatgpt-transfer/", "other/"), url.replace("f863e42ff2096d089d4d4129197abd17", "0"*32),
                    url + "&X-Amz-Expires=7", url.replace("AWS4-HMAC-SHA256", "bad")]:
            with self.assertRaises(ValueError):
                check_download(bad, "a"*64, "frame.png")
