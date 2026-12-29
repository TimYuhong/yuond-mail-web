import base64
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app import crypto  # noqa: E402


def _make_ciphertext(key: bytes, plaintext: str, nonce: bytes | None = None, aad: bytes | None = None) -> str:
    nonce = nonce or bytes(range(12))
    ct = crypto.AESGCM(key).encrypt(
        nonce, plaintext.encode("utf-8"), aad if aad is not None else crypto.AAD
    )
    return "v1." + base64.urlsafe_b64encode(nonce + ct).decode("ascii").rstrip("=")


class MasterKeyTests(unittest.TestCase):
    KEY = bytes(range(1, 33))

    def _write_and_load(self, text: str) -> bytes:
        with tempfile.NamedTemporaryFile("w", delete=False, encoding="utf-8") as fh:
            fh.write(text)
            path = fh.name
        try:
            return crypto.load_master_key(path)
        finally:
            Path(path).unlink(missing_ok=True)

    def test_loads_hex_and_base64_variants(self):
        key = self.KEY
        variants = [
            key.hex(),
            base64.b64encode(key).decode("ascii"),
            base64.b64encode(key).decode("ascii").rstrip("="),
            base64.b64encode(key).decode("ascii").rstrip("="),
        ]
        # Force url-safe raw form with chars that differ from standard base64.
        key2 = bytes([0xFB] * 32)
        for text in variants:
            self.assertEqual(self._write_and_load("  " + text + "\n"), key)
        self.assertEqual(
            self._write_and_load(base64.urlsafe_b64encode(key2).decode("ascii").rstrip("=")),
            key2,
        )

    def test_rejects_missing_or_wrong_length_or_garbage(self):
        with self.assertRaises(ValueError):
            crypto.load_master_key("/nonexistent/path/master.key")
        with self.assertRaises(ValueError):
            self._write_and_load("")
        with self.assertRaises(ValueError):
            self._write_and_load("!!not-a-key!!")
        with self.assertRaises(ValueError):
            self._write_and_load(base64.b64encode(b"short").decode("ascii"))


@unittest.skipIf(crypto.AESGCM is None, "cryptography not installed")
class DecryptPasswordTests(unittest.TestCase):
    KEY = bytes(range(1, 33))

    def test_decrypts_valid_v1_ciphertext(self):
        self.assertEqual(crypto.AAD, b"icloud-api/imap-credential/v1")
        ct = _make_ciphertext(self.KEY, "abcd-efgh-ijkl-mnop")
        self.assertTrue(ct.startswith("v1."))
        self.assertNotIn("=", ct)
        self.assertEqual(crypto.decrypt_imap_password(self.KEY, ct), "abcd-efgh-ijkl-mnop")

    def test_wrong_aad_and_tampered_ciphertext_fail(self):
        wrong_aad = _make_ciphertext(self.KEY, "secret", aad=b"wrong-aad")
        with self.assertRaises(ValueError):
            crypto.decrypt_imap_password(self.KEY, wrong_aad)

        good = _make_ciphertext(self.KEY, "secret")
        raw = bytearray(base64.urlsafe_b64decode(good[3:] + "=" * (-len(good[3:]) % 4)))
        raw[-1] ^= 0x01
        tampered = "v1." + base64.urlsafe_b64encode(bytes(raw)).decode("ascii").rstrip("=")
        with self.assertRaises(ValueError):
            crypto.decrypt_imap_password(self.KEY, tampered)

        other_key = bytes(range(33, 65))
        with self.assertRaises(ValueError):
            crypto.decrypt_imap_password(other_key, good)

    def test_encrypt_decrypt_roundtrip_and_tamper_rejection(self):
        plaintext = "relay-secret-p@ss-2026!"
        ct1 = crypto.encrypt_imap_password(self.KEY, plaintext)
        ct2 = crypto.encrypt_imap_password(self.KEY, plaintext)
        self.assertTrue(ct1.startswith("v1."))
        self.assertNotIn("=", ct1)
        self.assertNotEqual(ct1, ct2)  # random 12-byte nonce each call
        self.assertEqual(crypto.decrypt_imap_password(self.KEY, ct1), plaintext)
        self.assertEqual(crypto.decrypt_imap_password(self.KEY, ct2), plaintext)

        # Tampering with ciphertext or nonce must fail authentication.
        raw = bytearray(base64.urlsafe_b64decode(ct1[3:] + "=" * (-len(ct1[3:]) % 4)))
        raw[0] ^= 0x80
        tampered_nonce = "v1." + base64.urlsafe_b64encode(bytes(raw)).decode("ascii").rstrip("=")
        with self.assertRaises(ValueError):
            crypto.decrypt_imap_password(self.KEY, tampered_nonce)

        raw2 = bytearray(base64.urlsafe_b64decode(ct1[3:] + "=" * (-len(ct1[3:]) % 4)))
        raw2[-1] ^= 0x01
        tampered_tag = "v1." + base64.urlsafe_b64encode(bytes(raw2)).decode("ascii").rstrip("=")
        with self.assertRaises(ValueError):
            crypto.decrypt_imap_password(self.KEY, tampered_tag)

        other_key = bytes(range(33, 65))
        with self.assertRaises(ValueError):
            crypto.decrypt_imap_password(other_key, ct1)

        with self.assertRaises(ValueError):
            crypto.encrypt_imap_password(b"short", plaintext)
        with self.assertRaises(ValueError):
            crypto.encrypt_imap_password(self.KEY, 12345)  # type: ignore[arg-type]

    def test_bad_prefix_and_truncated_input_fail(self):
        good = _make_ciphertext(self.KEY, "secret")
        with self.assertRaises(ValueError):
            crypto.decrypt_imap_password(self.KEY, "v2." + good[3:])
        with self.assertRaises(ValueError):
            crypto.decrypt_imap_password(self.KEY, "secret")
        with self.assertRaises(ValueError):
            crypto.decrypt_imap_password(self.KEY, "v1." + base64.urlsafe_b64encode(b"short").decode())
        with self.assertRaises(ValueError):
            crypto.decrypt_imap_password(b"x" * 31, good)


class AliasIdRangeTests(unittest.TestCase):
    KEY = bytes(range(1, 33))
    API_KEY_HASH = bytes(range(32))

    def test_rejects_alias_id_above_pg_bigint(self):
        max_id = (1 << 63) - 1
        token = crypto.make_otp_token(self.KEY, max_id, self.API_KEY_HASH)
        parsed = crypto.parse_direct_link_token(token)
        self.assertEqual(parsed[1], max_id)
        with self.assertRaises(ValueError):
            crypto.make_otp_token(self.KEY, max_id + 1, self.API_KEY_HASH)
        with self.assertRaises(ValueError):
            crypto.make_otp_token(self.KEY, 0, self.API_KEY_HASH)

    def test_parse_rejects_alias_id_above_pg_bigint(self):
        import struct
        max_id = (1 << 63) - 1
        for alias_id in (max_id + 1, (1 << 64) - 1):
            header = crypto.DIRECT_LINK_MAGIC + bytes([3]) + struct.pack(">Q", alias_id)
            raw = header + b"\x00" * crypto.DIRECT_LINK_MAC_LEN
            token = "icm_" + base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
            self.assertIsNone(crypto.parse_direct_link_token(token))
            self.assertFalse(
                crypto.verify_direct_link_token(self.KEY, token, alias_id, self.API_KEY_HASH)
            )


if __name__ == "__main__":
    unittest.main()
