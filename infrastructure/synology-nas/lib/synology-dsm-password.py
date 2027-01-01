#!/usr/bin/env python3
"""Set one DSM user password over localhost HTTPS.

The user password and the DSM login password are read from mode-600 files.
Neither value is taken from argv or the environment.

Sources:
- SYNO.Core.User set is POST and the password field is in the request body
  (N4S4/synology-api core_user.py user_set; JackZeng-G dsm-api handbook).
- DSM 7 grants a limited session unless login completes the web UI Noise
  handshake. A limited administrator session answers 105 on Core writes
  (pvulgaris/synology-cli docs/dsm-api-quirks.md; N4S4/synology-api#239
  and #282). Login is SYNO.API.Auth version 7 with ik_message, then each
  later request sends X-SYNO-HASH.
- HTTPS port is ssl.port in /usr/syno/etc/www/DSM.json
  (alexlnos/dsm-mini docs/synology-api.md, checked on DSM 7.2.2).
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

PROTOCOL = b"Noise_IK_25519_ChaChaPoly_BLAKE2b"
HASH_LEN = 64
KEY_LEN = 32
TAG_LEN = 16
DSM_JSON = "/usr/syno/etc/www/DSM.json"


def b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def b64url_decode(text: str) -> bytes:
    padded = text.replace("-", "+").replace("_", "/")
    padded += "=" * (-len(padded) % 4)
    return base64.b64decode(padded)


def blake2b(data: bytes) -> bytes:
    return hashlib.blake2b(data, digest_size=HASH_LEN).digest()


def hmac_blake2b(key: bytes, data: bytes) -> bytes:
    return hmac.new(key, data, hashlib.blake2b).digest()


def hkdf(ck: bytes, ikm: bytes) -> tuple[bytes, bytes]:
    temp = hmac_blake2b(ck, ikm)
    one = hmac_blake2b(temp, b"\x01")
    two = hmac_blake2b(temp, one + b"\x02")
    return one, two


def _rotl32(v: int, n: int) -> int:
    return ((v << n) & 0xFFFFFFFF) | (v >> (32 - n))


def _quarter(state: list[int], a: int, b: int, c: int, d: int) -> None:
    state[a] = (state[a] + state[b]) & 0xFFFFFFFF
    state[d] = _rotl32(state[d] ^ state[a], 16)
    state[c] = (state[c] + state[d]) & 0xFFFFFFFF
    state[b] = _rotl32(state[b] ^ state[c], 12)
    state[a] = (state[a] + state[b]) & 0xFFFFFFFF
    state[d] = _rotl32(state[d] ^ state[a], 8)
    state[c] = (state[c] + state[d]) & 0xFFFFFFFF
    state[b] = _rotl32(state[b] ^ state[c], 7)


def chacha20_block(key: bytes, counter: int, nonce: bytes) -> bytes:
    constants = [0x61707865, 0x3320646E, 0x79622D32, 0x6B206574]
    state = constants + [
        int.from_bytes(key[i : i + 4], "little") for i in range(0, 32, 4)
    ]
    state.append(counter & 0xFFFFFFFF)
    state.extend(int.from_bytes(nonce[i : i + 4], "little") for i in range(0, 12, 4))
    working = state[:]
    for _ in range(10):
        _quarter(working, 0, 4, 8, 12)
        _quarter(working, 1, 5, 9, 13)
        _quarter(working, 2, 6, 10, 14)
        _quarter(working, 3, 7, 11, 15)
        _quarter(working, 0, 5, 10, 15)
        _quarter(working, 1, 6, 11, 12)
        _quarter(working, 2, 7, 8, 13)
        _quarter(working, 3, 4, 9, 14)
    out = bytearray()
    for i in range(16):
        out.extend(((working[i] + state[i]) & 0xFFFFFFFF).to_bytes(4, "little"))
    return bytes(out)


def chacha20_xor(key: bytes, nonce: bytes, counter: int, data: bytes) -> bytes:
    out = bytearray()
    block_counter = counter
    for offset in range(0, len(data), 64):
        block = chacha20_block(key, block_counter, nonce)
        chunk = data[offset : offset + 64]
        out.extend(a ^ b for a, b in zip(chunk, block))
        block_counter += 1
    return bytes(out)


def poly1305(key: bytes, msg: bytes) -> bytes:
    r = int.from_bytes(key[:16], "little") & 0x0FFFFFFC0FFFFFFC0FFFFFFC0FFFFFFF
    s = int.from_bytes(key[16:], "little")
    acc = 0
    p = (1 << 130) - 5
    for offset in range(0, len(msg), 16):
        chunk = msg[offset : offset + 16]
        n = int.from_bytes(chunk + b"\x01", "little")
        acc = ((acc + n) * r) % p
    acc = (acc + s) & ((1 << 128) - 1)
    return acc.to_bytes(16, "little")


def pad16(data: bytes) -> bytes:
    if len(data) % 16 == 0:
        return b""
    return b"\x00" * (16 - (len(data) % 16))


def chacha_nonce(n: int) -> bytes:
    return b"\x00\x00\x00\x00" + n.to_bytes(8, "little")


def aead_encrypt(key: bytes, n: int, ad: bytes, plain: bytes) -> bytes:
    nonce = chacha_nonce(n)
    otk = chacha20_block(key, 0, nonce)[:32]
    cipher = chacha20_xor(key, nonce, 1, plain)
    mac_data = ad + pad16(ad) + cipher + pad16(cipher)
    mac_data += len(ad).to_bytes(8, "little") + len(cipher).to_bytes(8, "little")
    return cipher + poly1305(otk, mac_data)


def aead_decrypt(key: bytes, n: int, ad: bytes, data: bytes) -> bytes:
    if len(data) < TAG_LEN:
        raise ValueError("short ciphertext")
    cipher, tag = data[:-TAG_LEN], data[-TAG_LEN:]
    nonce = chacha_nonce(n)
    otk = chacha20_block(key, 0, nonce)[:32]
    mac_data = ad + pad16(ad) + cipher + pad16(cipher)
    mac_data += len(ad).to_bytes(8, "little") + len(cipher).to_bytes(8, "little")
    expect = poly1305(otk, mac_data)
    if not hmac.compare_digest(expect, tag):
        raise ValueError("bad tag")
    return chacha20_xor(key, nonce, 1, cipher)


def x25519(scalar: bytes, point: bytes) -> bytes:
    k = bytearray(scalar)
    k[0] &= 248
    k[31] &= 127
    k[31] |= 64
    u = int.from_bytes(point, "little") & ((1 << 255) - 1)
    x1 = u
    x2, z2 = 1, 0
    x3, z3 = u, 1
    swap = 0
    p = (1 << 255) - 19
    a24 = 121665
    for t in range(254, -1, -1):
        kt = (k[t >> 3] >> (t & 7)) & 1
        swap ^= kt
        if swap:
            x2, x3 = x3, x2
            z2, z3 = z3, z2
        swap = kt
        a = (x2 + z2) % p
        aa = (a * a) % p
        b = (x2 - z2) % p
        bb = (b * b) % p
        e = (aa - bb) % p
        c = (x3 + z3) % p
        d = (x3 - z3) % p
        da = (d * a) % p
        cb = (c * b) % p
        x3 = ((da + cb) ** 2) % p
        z3 = (x1 * ((da - cb) ** 2)) % p
        x2 = (aa * bb) % p
        z2 = (e * (aa + a24 * e)) % p
    if swap:
        x2, x3 = x3, x2
        z2, z3 = z3, z2
    out = (x2 * pow(z2, p - 2, p)) % p
    return out.to_bytes(32, "little")


def x25519_public(private: bytes) -> bytes:
    return x25519(private, (9).to_bytes(32, "little"))


class NoiseInitiator:
    def __init__(self, responder_static: bytes, payload: bytes, static_key: bytes | None = None, ephemeral_key: bytes | None = None):
        name = PROTOCOL
        self.h = name + b"\x00" * (HASH_LEN - len(name)) if len(name) <= HASH_LEN else blake2b(name)
        self.ck = self.h
        self.k = None
        self.n = 0
        self.mix_hash(b"")
        self.mix_hash(responder_static)
        self.s = static_key or os.urandom(32)
        self.e = ephemeral_key or os.urandom(32)
        e_pub = x25519_public(self.e)
        self.mix_hash(e_pub)
        self.mix_key(x25519(self.e, responder_static))
        s_enc = self.encrypt_and_hash(x25519_public(self.s))
        self.mix_key(x25519(self.s, responder_static))
        self.message1 = e_pub + s_enc + self.encrypt_and_hash(payload)

    def finish(self, message2: bytes) -> tuple[bytes, bytes]:
        remote = message2[:KEY_LEN]
        self.mix_hash(remote)
        self.mix_key(x25519(self.e, remote))
        self.mix_key(x25519(self.s, remote))
        self.decrypt_and_hash(message2[KEY_LEN:])
        send, _recv = hkdf(self.ck, b"")
        return send[:KEY_LEN], self.h

    def mix_hash(self, data: bytes) -> None:
        self.h = blake2b(self.h + data)

    def mix_key(self, ikm: bytes) -> None:
        ck, key = hkdf(self.ck, ikm)
        self.ck = ck
        self.k = key[:KEY_LEN]
        self.n = 0

    def encrypt_and_hash(self, plain: bytes) -> bytes:
        out = aead_encrypt(self.k, self.n, self.h, plain) if self.k else plain
        if self.k:
            self.n += 1
        self.mix_hash(out)
        return out

    def decrypt_and_hash(self, data: bytes) -> bytes:
        out = aead_decrypt(self.k, self.n, self.h, data) if self.k else data
        if self.k:
            self.n += 1
        self.mix_hash(data)
        return out


def request_hash(send_key: bytes, handshake_hash: bytes, nonce: int) -> str:
    tag = aead_encrypt(send_key, nonce, b"", b"")
    return b64url_encode(handshake_hash)[:8] + b64url_encode(tag) + "." + b64url_encode(str(nonce).encode("ascii"))


def read_secret(path: str) -> str:
    with open(path, encoding="utf-8") as handle:
        value = handle.read()
    if value.endswith("\n"):
        value = value[:-1]
    return value


def https_port(path: str) -> int:
    with open(path, encoding="utf-8") as handle:
        data = json.load(handle)
    port = data.get("ssl", {}).get("port") if isinstance(data, dict) else None
    if not isinstance(port, int) or port < 1 or port > 65535:
        raise SystemExit("DSM HTTPS port was not found in DSM.json")
    return port


def ssl_context() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return ctx


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, "redirect refused", headers, fp)


def assert_loopback_https(url: str) -> None:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https" or parsed.hostname != "127.0.0.1":
        raise SystemExit("DSM HTTPS URL host must be 127.0.0.1")


def post(url: str, fields: dict[str, str], headers: dict[str, str] | None = None) -> tuple[dict, list[str]]:
    assert_loopback_https(url)
    body = urllib.parse.urlencode(fields).encode("utf-8")
    req = urllib.request.Request(url, data=body, method="POST")
    req.add_header("Content-Type", "application/x-www-form-urlencoded")
    for key, value in (headers or {}).items():
        req.add_header(key, value)
    opener = urllib.request.build_opener(NoRedirect, urllib.request.HTTPSHandler(context=ssl_context()))
    try:
        with opener.open(req, timeout=30) as resp:
            final = urllib.parse.urlparse(resp.geturl())
            if final.hostname != "127.0.0.1":
                raise SystemExit("DSM HTTPS URL host must be 127.0.0.1")
            raw = resp.read().decode("utf-8")
            cookies = resp.headers.get_all("Set-Cookie") or []
    except urllib.error.HTTPError as err:
        raise SystemExit("DSM HTTPS request failed with HTTP %s" % err.code)
    except urllib.error.URLError:
        raise SystemExit("DSM HTTPS request failed")
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        raise SystemExit("DSM HTTPS response was not JSON")
    if not isinstance(parsed, dict):
        raise SystemExit("DSM HTTPS response was not an object")
    return parsed, cookies


def cookie_value(cookies: list[str], name: str) -> str:
    prefix = name + "="
    for cookie in cookies:
        first = cookie.split(";", 1)[0]
        if first.startswith(prefix):
            return first[len(prefix) :]
    return ""


def api_error(payload: dict) -> int:
    err = payload.get("error")
    if isinstance(err, dict) and isinstance(err.get("code"), int):
        return err["code"]
    return 0


OTP_LOGIN_CODES = {403, 404, 406}


def login_failure(account: str, payload: dict) -> str:
    code = api_error(payload)
    if code in OTP_LOGIN_CODES:
        return "2FA/OTP required on %s; use an account without OTP or set the password manually" % account
    return "DSM login failed with error %s" % code


def open_session(account: str, admin_password: str, base: str) -> tuple[str, bytes, bytes]:
    ui, cookies = post(
        base + "entry.cgi/SYNO.API.Auth.UIConfig",
        {"api": "SYNO.API.Auth.UIConfig", "method": "get", "version": "1"},
    )
    if ui.get("success") is not True:
        raise SystemExit("DSM UIConfig failed")
    ssid = cookie_value(cookies, "_SSID")
    if not ssid:
        raise SystemExit("DSM UIConfig did not return the Noise cookie")
    payload = json.dumps({"time": int(time.time())}, separators=(",", ":")).encode("utf-8")
    noise = NoiseInitiator(b64url_decode(ssid), payload)
    login, _cookies = post(
        base + "entry.cgi",
        {
            "api": "SYNO.API.Auth",
            "method": "login",
            "version": "7",
            "account": account,
            "passwd": admin_password,
            "session": "webui",
            "format": "sid",
            "client": "browser",
            "ik_message": b64url_encode(noise.message1),
        },
    )
    if login.get("success") is not True:
        raise SystemExit(login_failure(account, login))
    data = login.get("data") if isinstance(login.get("data"), dict) else {}
    sid = data.get("sid") if isinstance(data.get("sid"), str) else ""
    reply = data.get("ik_message") if isinstance(data.get("ik_message"), str) else ""
    if not sid or not reply:
        raise SystemExit("DSM login did not return a full-access session")
    send_key, handshake_hash = noise.finish(b64url_decode(reply))
    return sid, send_key, handshake_hash


def logout(base: str, sid: str, send_key: bytes, handshake_hash: bytes, nonce: int) -> None:
    try:
        post(
            base + "entry.cgi",
            {"api": "SYNO.API.Auth", "method": "logout", "version": "7", "session": "webui", "_sid": sid},
            {"X-SYNO-HASH": request_hash(send_key, handshake_hash, nonce)},
        )
    except SystemExit:
        pass


def main() -> int:
    preflight = len(sys.argv) == 5 and sys.argv[1] == "--preflight"
    if preflight:
        account, directory, dsm_json = sys.argv[2], sys.argv[3], sys.argv[4]
        user = ""
        user_password = ""
    elif len(sys.argv) == 5:
        user, account, directory, dsm_json = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
        user_password = read_secret(os.path.join(directory, "password"))
    else:
        print("usage: synology-dsm-password.py <user> <account> <dir> <dsm-json>", file=sys.stderr)
        print("       synology-dsm-password.py --preflight <account> <dir> <dsm-json>", file=sys.stderr)
        return 2
    admin_password = read_secret(os.path.join(directory, "admin"))
    port = https_port(dsm_json)
    base = "https://127.0.0.1:%d/webapi/" % port
    sid = ""
    send_key = b""
    handshake_hash = b""
    nonce = 0
    try:
        sid, send_key, handshake_hash = open_session(account, admin_password, base)
        if preflight:
            checked, _cookies = post(
                base + "entry.cgi",
                {
                    "api": "SYNO.Core.User",
                    "method": "get",
                    "version": "1",
                    "name": account,
                    "_sid": sid,
                },
                {"X-SYNO-HASH": request_hash(send_key, handshake_hash, nonce)},
            )
            nonce += 1
            if checked.get("success") is not True:
                print("DSM login read failed with error %s" % api_error(checked), file=sys.stderr)
                return 1
            return 0
        changed, _cookies = post(
            base + "entry.cgi",
            {
                "api": "SYNO.Core.User",
                "method": "set",
                "version": "1",
                "name": user,
                "password": user_password,
                "_sid": sid,
            },
            {"X-SYNO-HASH": request_hash(send_key, handshake_hash, nonce)},
        )
        nonce += 1
        if changed.get("success") is not True:
            print("SYNO.Core.User set failed with error %s" % api_error(changed), file=sys.stderr)
            return 1
        return 0
    except SystemExit as err:
        message = str(err) if err.code not in (0, None) else ""
        if message:
            print(message, file=sys.stderr)
        return 1 if err.code not in (0, None) else 0
    finally:
        if sid:
            logout(base, sid, send_key, handshake_hash, nonce)


if __name__ == "__main__":
    sys.exit(main())
