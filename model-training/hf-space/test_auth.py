import importlib.util
import os
import unittest

HERE = os.path.dirname(__file__)
spec = importlib.util.spec_from_file_location("auth", os.path.join(HERE, "auth.py"))
auth = importlib.util.module_from_spec(spec)
spec.loader.exec_module(auth)


class VerifySecretTests(unittest.TestCase):
    def test_rejects_when_no_secret_configured(self):
        self.assertFalse(auth.verify_secret("", ""))
        self.assertFalse(auth.verify_secret(None, None))

    def test_accepts_exact_secret(self):
        self.assertTrue(auth.verify_secret("s3cret-value-0123456789", "s3cret-value-0123456789"))

    def test_rejects_missing_wrong_and_non_string(self):
        for bad in ("", None, 123, ["x"], "wrong", "s3cret-value-012345678", "s3cret-value-01234567890"):
            self.assertFalse(auth.verify_secret(bad, "s3cret-value-0123456789"), repr(bad))

    def test_unicode_secret(self):
        self.assertTrue(auth.verify_secret("päss-wörd-ß-0123456789", "päss-wörd-ß-0123456789"))
        self.assertFalse(auth.verify_secret("pass-word-0123456789", "päss-wörd-ß-0123456789"))

    def test_input_limits(self):
        self.assertTrue(auth.input_within_limits("hello"))
        self.assertFalse(auth.input_within_limits("x" * (auth.MAX_PROMPT_CHARS + 1)))
        self.assertFalse(auth.input_within_limits(None))


if __name__ == "__main__":
    unittest.main()

