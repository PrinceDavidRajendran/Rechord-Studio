"""
pcloud_crypto.py — app-level encryption for stored pCloud OAuth tokens.

Tokens must stay reversible (they're sent back to pCloud on every call),
so hashing is not an option. With PCLOUD_KEY set (base64 of 32 random
bytes), token dicts are sealed with AES-256-GCM before hitting disk or
Mongo, stored as:

    {"enc": "v1", "blob": "<base64 nonce(12) + ciphertext>"}

Without PCLOUD_KEY, tokens are kept as plaintext (legacy behaviour) and
both servers print a warning at startup. Legacy plaintext records keep
working and are upgraded to encrypted form on the next save (connect /
refresh / disconnect-reconnect).

Generate a key:
    python -c "import secrets,base64; print(base64.b64encode(secrets.token_bytes(32)).decode())"

Set it as the PCLOUD_KEY env var locally and in Vercel project settings.
If the key is lost or changed, stored tokens become unreadable and each
user simply reconnects pCloud (nothing else breaks).
"""
from __future__ import annotations

import base64
import json
import os
import re
import secrets


class UndecryptableError(RuntimeError):
    """Stored tokens can't be decrypted (key missing/wrong or tampered)."""


def key_bytes() -> bytes | None:
    """Raw 32-byte key, None when unset. Raises ValueError when malformed."""
    raw = os.environ.get("PCLOUD_KEY", "").strip()
    if not raw:
        return None
    # Tolerate copy-paste artifacts: surrounding quotes and/or a KEY=...
    # prefix, in any order (quotes may wrap the whole KEY=... assignment).
    for _ in range(2):
        raw = raw.strip().strip("\"'")
        raw = re.sub(r"^(PCLOUD_KEY\s*=\s*)", "", raw,
                     flags=re.IGNORECASE).strip()
    if not raw:
        return None
    try:
        key = base64.b64decode(raw, validate=True)
    except Exception:
        raise ValueError("PCLOUD_KEY must be base64")
    if len(key) != 32:
        raise ValueError("PCLOUD_KEY must decode to 32 bytes (256-bit)")
    return key


def key_status() -> str:
    """'on' (valid key), 'off' (unset, plaintext), 'invalid' (set, unusable)."""
    try:
        return "on" if key_bytes() is not None else "off"
    except ValueError:
        return "invalid"


def _aesgcm():
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        return AESGCM
    except ImportError:
        return None


def protect(data: dict) -> dict:
    """Seal a token dict for storage. Plaintext passthrough when no key."""
    key = key_bytes()  # raises ValueError while misconfigured: fail closed
    if key is None:
        return dict(data)
    AESGCM = _aesgcm()
    if AESGCM is None:
        raise RuntimeError("PCLOUD_KEY is set but the 'cryptography' package "
                           "is not installed (pip install cryptography)")
    nonce = secrets.token_bytes(12)
    ct = AESGCM(key).encrypt(nonce,
                             json.dumps(data, ensure_ascii=False).encode("utf-8"),
                             None)
    return {"enc": "v1", "blob": base64.b64encode(nonce + ct).decode()}


def unprotect(data) -> dict:
    """Reverse protect(). Legacy plaintext dicts pass through untouched."""
    if not isinstance(data, dict) or data.get("enc") != "v1":
        return data if isinstance(data, dict) else {}
    key = key_bytes()
    if key is None:
        raise UndecryptableError("tokens are encrypted but PCLOUD_KEY is not set")
    AESGCM = _aesgcm()
    if AESGCM is None:
        raise UndecryptableError("tokens are encrypted but 'cryptography' "
                                 "is not installed")
    try:
        raw = base64.b64decode(data["blob"])
        nonce, ct = raw[:12], raw[12:]
        out = json.loads(AESGCM(key).decrypt(nonce, ct, None).decode("utf-8"))
    except UndecryptableError:
        raise
    except Exception as exc:
        raise UndecryptableError(f"cannot decrypt tokens ({exc})") from exc
    return out if isinstance(out, dict) else {}
