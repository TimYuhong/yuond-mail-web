"""Master-key loading, IMAP credential decryption and direct-link tokens (matches icloud-api secure.go)."""

import base64
import binascii
import hashlib
import hmac
import os
import struct

try:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
except ImportError:  # pragma: no cover - optional local test environment
    AESGCM = None

KEY_LEN = 32
CIPHERTEXT_PREFIX = "v1."
AAD = b"icloud-api/imap-credential/v1"

DIRECT_LINK_KEY_CONTEXT = b"icloud-api/direct-link/key/v1"
DIRECT_LINK_MAGIC = b"dlt"
DIRECT_LINK_PREFIX = "icm_"
DIRECT_LINK_VERSION_CONTEXTS = {
    1: b"icloud-api/direct-link/token/v1",
    2: b"icloud-api/direct-link/token/recent-mail/v2",
    3: b"icloud-api/direct-link/token/otp/v2",
}
DIRECT_LINK_TOKEN_VERSION = 3
DIRECT_LINK_HEADER_LEN = 12
DIRECT_LINK_TOKEN_BYTES = 32
DIRECT_LINK_MAC_LEN = DIRECT_LINK_TOKEN_BYTES - DIRECT_LINK_HEADER_LEN  # 20 bytes (matches secure.go)
DIRECT_LINK_BODY_B64_LEN = 43  # raw urlsafe base64 length of 32 bytes
MAX_ALIAS_ID = (1 << 63) - 1  # PostgreSQL bigint maximum


def load_master_key(path: str) -> bytes:
    try:
        with open(path, "r", encoding="utf-8") as fh:
            raw = fh.read().strip()
    except OSError as exc:
        raise ValueError(f"failed to read master key file: {exc}") from exc
    if not raw:
        raise ValueError("master key file is empty")

    attempts = [
        ("standard base64", lambda s: base64.b64decode(s, validate=True)),
        ("raw base64", lambda s: base64.b64decode(s + "=" * (-len(s) % 4), validate=True)),
        (
            "url base64",
            lambda s: base64.b64decode(s + "=" * (-len(s) % 4), altchars=b"-_", validate=True),
        ),
        ("hex", lambda s: bytes.fromhex(s)),
    ]
    for name, decode in attempts:
        try:
            key = decode(raw)
        except (binascii.Error, ValueError):
            continue
        if len(key) == KEY_LEN:
            return key
    raise ValueError("master key must decode to 32 bytes (base64, url-base64 or hex)")


def encrypt_imap_password(key: bytes, plaintext: str) -> str:
    if AESGCM is None:
        raise RuntimeError("cryptography is required to encrypt IMAP passwords")
    if not isinstance(key, (bytes, bytearray)) or len(key) != KEY_LEN:
        raise ValueError("master key must be 32 bytes")
    if not isinstance(plaintext, str):
        raise ValueError("plaintext must be a string")
    nonce = os.urandom(12)
    payload = AESGCM(bytes(key)).encrypt(nonce, plaintext.encode("utf-8"), AAD)
    body = base64.urlsafe_b64encode(nonce + payload).decode("ascii").rstrip("=")
    return CIPHERTEXT_PREFIX + body


def decrypt_imap_password(key: bytes, ciphertext: str) -> str:
    if AESGCM is None:
        raise RuntimeError("cryptography is required to decrypt IMAP passwords")
    if not isinstance(key, (bytes, bytearray)) or len(key) != KEY_LEN:
        raise ValueError("master key must be 32 bytes")
    if not ciphertext.startswith(CIPHERTEXT_PREFIX):
        raise ValueError("invalid ciphertext prefix")
    body = ciphertext[len(CIPHERTEXT_PREFIX):]
    try:
        raw = base64.urlsafe_b64decode(body + "=" * (-len(body) % 4))
    except (binascii.Error, ValueError) as exc:
        raise ValueError("invalid ciphertext encoding") from exc
    if len(raw) < 12 + 16:
        raise ValueError("ciphertext too short")
    nonce, payload = raw[:12], raw[12:]
    try:
        plain = AESGCM(bytes(key)).decrypt(nonce, payload, AAD)
    except Exception as exc:
        raise ValueError("failed to decrypt IMAP password") from exc
    return plain.decode("utf-8")


def _direct_link_key(master_key: bytes) -> bytes:
    if not isinstance(master_key, (bytes, bytearray)) or len(master_key) != KEY_LEN:
        raise ValueError("master key must be 32 bytes")
    return hmac.new(bytes(master_key), DIRECT_LINK_KEY_CONTEXT, hashlib.sha256).digest()


def _direct_link_mac(key: bytes, version: int, header: bytes, api_key_hash: bytes) -> bytes:
    context = DIRECT_LINK_VERSION_CONTEXTS[version]
    digest = hmac.new(key, context + header + bytes(api_key_hash), hashlib.sha256).digest()
    return digest[:DIRECT_LINK_MAC_LEN]


def make_otp_token(master_key: bytes, alias_id: int, api_key_hash: bytes) -> str:
    if not isinstance(alias_id, int) or isinstance(alias_id, bool) or alias_id < 1:
        raise ValueError("alias_id must be >= 1")
    if alias_id > MAX_ALIAS_ID:
        raise ValueError("alias_id exceeds PostgreSQL bigint range")
    if len(api_key_hash) != KEY_LEN:
        raise ValueError("api_key_hash must be 32 bytes")
    header = DIRECT_LINK_MAGIC + bytes([DIRECT_LINK_TOKEN_VERSION]) + struct.pack(">Q", alias_id)
    mac = _direct_link_mac(_direct_link_key(master_key), DIRECT_LINK_TOKEN_VERSION, header, api_key_hash)
    raw = header + mac
    return DIRECT_LINK_PREFIX + base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def parse_direct_link_token(token: str) -> tuple[int, int, bytes] | None:
    """Return (version, alias_id, mac_bytes) or None when the token is malformed."""
    if not isinstance(token, str) or not token.startswith(DIRECT_LINK_PREFIX):
        return None
    body = token[len(DIRECT_LINK_PREFIX):]
    if len(body) != DIRECT_LINK_BODY_B64_LEN or "=" in body:
        return None
    try:
        raw = base64.b64decode(body + "=" * (-len(body) % 4), altchars=b"-_", validate=True)
    except (binascii.Error, ValueError):
        return None
    if len(raw) != DIRECT_LINK_TOKEN_BYTES or raw[:3] != DIRECT_LINK_MAGIC:
        return None
    # Strict canonical check matching Go base64.RawURLEncoding.Strict()
    if base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=") != body:
        return None
    version = raw[3]
    if version not in DIRECT_LINK_VERSION_CONTEXTS:
        return None
    alias_id = struct.unpack(">Q", raw[4:DIRECT_LINK_HEADER_LEN])[0]
    if alias_id < 1 or alias_id > MAX_ALIAS_ID:
        return None
    return version, alias_id, raw[DIRECT_LINK_HEADER_LEN:]


def verify_direct_link_token(
    master_key: bytes,
    token: str,
    alias_id: int,
    api_key_hash: bytes,
) -> bool:
    if len(api_key_hash) != KEY_LEN:
        return False
    parsed = parse_direct_link_token(token)
    if parsed is None:
        return False
    version, token_alias_id, mac = parsed
    if token_alias_id != alias_id:
        return False
    try:
        header = DIRECT_LINK_MAGIC + bytes([version]) + struct.pack(">Q", alias_id)
        expected = _direct_link_mac(
            _direct_link_key(master_key), version, header, api_key_hash
        )
    except Exception:
        return False
    return hmac.compare_digest(mac, expected)
