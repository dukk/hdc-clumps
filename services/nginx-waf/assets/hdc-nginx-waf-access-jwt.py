#!/usr/bin/env python3
"""Local Cloudflare Access JWT verifier for nginx auth_request.

Listens on 127.0.0.1:9081 only. nginx sends the Cf-Access-Jwt-Assertion header
and the expected AUD. The verifier checks RS256 against the team JWKS, plus
iss, aud, exp, and nbf. It never logs the token.
"""
from __future__ import annotations

import base64
import json
import os
import subprocess
import tempfile
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

CONFIG_PATH = os.environ.get(
    "HDC_NGINX_WAF_ACCESS_JWT_CONFIG", "/etc/hdc/nginx-waf-access-jwt.json"
)
LISTEN = ("127.0.0.1", 9081)
JWKS_TTL_SEC = 3600

_jwks_cache: dict[str, tuple[float, dict]] = {}


def b64url_decode(data: str) -> bytes:
    pad = "=" * (-len(data) % 4)
    return base64.urlsafe_b64decode(data + pad)


def load_config() -> dict:
    with open(CONFIG_PATH, encoding="utf-8") as fh:
        return json.load(fh)


def team_domain_for_aud(aud: str) -> str:
    cfg = load_config()
    for app in cfg.get("apps", []):
        if str(app.get("aud", "")) == aud:
            domain = str(app.get("team_domain", "")).strip().rstrip("/")
            if domain and not domain.startswith("https://"):
                domain = "https://" + domain
            return domain
    return ""


def fetch_jwks(team_domain: str) -> dict:
    now = time.time()
    cached = _jwks_cache.get(team_domain)
    if cached and now - cached[0] < JWKS_TTL_SEC:
        return cached[1]
    url = team_domain.rstrip("/") + "/cdn-cgi/access/certs"
    with urllib.request.urlopen(url, timeout=10) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    _jwks_cache[team_domain] = (now, data)
    return data


def jwk_to_pem(jwk: dict) -> str:
    n = int.from_bytes(b64url_decode(jwk["n"]), "big")
    e = int.from_bytes(b64url_decode(jwk["e"]), "big")

    def der_len(length: int) -> bytes:
        if length < 0x80:
            return bytes([length])
        raw = length.to_bytes((length.bit_length() + 7) // 8, "big")
        return bytes([0x80 | len(raw)]) + raw

    def der_int(value: int) -> bytes:
        raw = value.to_bytes((value.bit_length() + 7) // 8 or 1, "big")
        if raw[0] & 0x80:
            raw = b"\x00" + raw
        return b"\x02" + der_len(len(raw)) + raw

    rsa = der_int(n) + der_int(e)
    rsa_seq = b"\x30" + der_len(len(rsa)) + rsa
    bit_string = b"\x03" + der_len(len(rsa_seq) + 1) + b"\x00" + rsa_seq
    alg = bytes.fromhex("300d06092a864886f70d0101010500")
    spki = b"\x30" + der_len(len(alg) + len(bit_string)) + alg + bit_string
    b64 = base64.encodebytes(spki).decode("ascii")
    return "-----BEGIN PUBLIC KEY-----\n" + b64 + "-----END PUBLIC KEY-----\n"


def verify_rs256(pem: str, signing_input: bytes, signature: bytes) -> bool:
    with tempfile.TemporaryDirectory() as tmp:
        key_path = os.path.join(tmp, "key.pem")
        sig_path = os.path.join(tmp, "sig.bin")
        data_path = os.path.join(tmp, "data.bin")
        with open(key_path, "w", encoding="utf-8") as fh:
            fh.write(pem)
        with open(sig_path, "wb") as fh:
            fh.write(signature)
        with open(data_path, "wb") as fh:
            fh.write(signing_input)
        proc = subprocess.run(
            ["openssl", "dgst", "-sha256", "-verify", key_path, "-signature", sig_path, data_path],
            capture_output=True,
            check=False,
        )
        return proc.returncode == 0


def verify_token(token: str, aud: str) -> bool:
    if not token or token.count(".") != 2:
        return False
    team = team_domain_for_aud(aud)
    if not team or not aud:
        return False
    header_b64, payload_b64, sig_b64 = token.split(".")
    try:
        header = json.loads(b64url_decode(header_b64))
        payload = json.loads(b64url_decode(payload_b64))
        signature = b64url_decode(sig_b64)
    except (ValueError, json.JSONDecodeError):
        return False
    if header.get("alg") != "RS256":
        return False
    now = int(time.time())
    if int(payload.get("exp", 0)) <= now:
        return False
    nbf = payload.get("nbf")
    if nbf is not None and int(nbf) > now + 60:
        return False
    iss = str(payload.get("iss", "")).rstrip("/")
    if iss != team:
        return False
    claim_aud = payload.get("aud")
    audiences = claim_aud if isinstance(claim_aud, list) else [claim_aud]
    if aud not in [str(a) for a in audiences]:
        return False
    jwks = fetch_jwks(team)
    kid = header.get("kid")
    keys = jwks.get("keys") if isinstance(jwks, dict) else None
    if not isinstance(keys, list):
        return False
    signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
    for jwk in keys:
        if kid and jwk.get("kid") != kid:
            continue
        if jwk.get("kty") != "RSA":
            continue
        try:
            if verify_rs256(jwk_to_pem(jwk), signing_input, signature):
                return True
        except (KeyError, ValueError, OSError):
            continue
    return False


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt: str, *args) -> None:
        return

    def do_GET(self) -> None:
        self._verify()

    def do_POST(self) -> None:
        self._verify()

    def _verify(self) -> None:
        if self.path.split("?", 1)[0] != "/verify":
            self.send_response(404)
            self.end_headers()
            return
        token = self.headers.get("Cf-Access-Jwt-Assertion", "")
        aud = self.headers.get("X-HDC-Access-Aud", "")
        ok = False
        try:
            ok = verify_token(token, aud)
        except Exception:
            ok = False
        if ok:
            self.send_response(200)
            self.send_header("X-HDC-Access-Aud", aud)
            self.end_headers()
            return
        self.send_response(403)
        self.end_headers()


def main() -> None:
    server = ThreadingHTTPServer(LISTEN, Handler)
    server.serve_forever()


if __name__ == "__main__":
    main()
