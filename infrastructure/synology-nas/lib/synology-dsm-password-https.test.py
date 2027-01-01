#!/usr/bin/env python3
"""Local HTTPS stand-in for the DSM password helper test."""
from __future__ import annotations

import importlib.util
import json
import os
import ssl
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs

HERE = Path(__file__).resolve().parent
SECRET = "dylan-test-secret-value"
ADMIN = "admin-ssh-secret"

spec = importlib.util.spec_from_file_location("pw", HERE / "synology-dsm-password.py")
pw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pw)


class Responder:
    def __init__(self, static_key: bytes):
        name = pw.PROTOCOL
        self.h = name + b"\x00" * (pw.HASH_LEN - len(name))
        self.ck = self.h
        self.k = None
        self.n = 0
        self.mix_hash(b"")
        self.s = static_key
        self.rs = pw.x25519_public(static_key)
        self.mix_hash(self.rs)

    def read1(self, message: bytes) -> None:
        self.re = message[:32]
        self.mix_hash(self.re)
        self.mix_key(pw.x25519(self.s, self.re))
        remote_static = self.decrypt_and_hash(message[32:80])
        self.remote_static = remote_static
        self.mix_key(pw.x25519(self.s, remote_static))
        self.decrypt_and_hash(message[80:])

    def write2(self, ephemeral: bytes, payload: bytes) -> bytes:
        public = pw.x25519_public(ephemeral)
        self.mix_hash(public)
        self.mix_key(pw.x25519(ephemeral, self.re))
        self.mix_key(pw.x25519(ephemeral, self.remote_static))
        message = public + self.encrypt_and_hash(payload)
        send, _recv = pw.hkdf(self.ck, b"")
        self.send_key = send[: pw.KEY_LEN]
        self.handshake_hash = self.h
        return message

    def mix_hash(self, data: bytes) -> None:
        self.h = pw.blake2b(self.h + data)

    def mix_key(self, ikm: bytes) -> None:
        ck, key = pw.hkdf(self.ck, ikm)
        self.ck = ck
        self.k = key[: pw.KEY_LEN]
        self.n = 0

    def encrypt_and_hash(self, plain: bytes) -> bytes:
        out = pw.aead_encrypt(self.k, self.n, self.h, plain) if self.k else plain
        if self.k:
            self.n += 1
        self.mix_hash(out)
        return out

    def decrypt_and_hash(self, data: bytes) -> bytes:
        out = pw.aead_decrypt(self.k, self.n, self.h, data) if self.k else data
        if self.k:
            self.n += 1
        self.mix_hash(data)
        return out


def main() -> int:
    static_key = os.urandom(32)
    seen = {"set_body": "", "set_query": "", "login_body": "", "hash": ""}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or "0")
            body = self.rfile.read(length).decode("utf-8")
            fields = {key: values[0] for key, values in parse_qs(body, keep_blank_values=True).items()}
            if self.path.endswith("SYNO.API.Auth.UIConfig"):
                cookie = pw.b64url_encode(pw.x25519_public(static_key))
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Set-Cookie", "_SSID=%s; path=/" % cookie)
                self.end_headers()
                self.wfile.write(b'{"success":true}')
                return
            if fields.get("api") == "SYNO.API.Auth" and fields.get("method") == "login":
                seen["login_body"] = body
                responder = Responder(static_key)
                responder.read1(pw.b64url_decode(fields.get("ik_message") or ""))
                reply = responder.write2(os.urandom(32), b"{}")
                self.server.responder = responder
                payload = {
                    "success": True,
                    "data": {"sid": "sid-test", "ik_message": pw.b64url_encode(reply)},
                }
                raw = json.dumps(payload).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(raw)
                return
            if fields.get("api") == "SYNO.Core.User" and fields.get("method") == "set":
                seen["set_body"] = body
                seen["set_query"] = self.path
                seen["hash"] = self.headers.get("X-SYNO-HASH") or ""
                raw = b'{"success":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(raw)
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"success":true}')

    with tempfile.TemporaryDirectory() as tmp:
        cert = Path(tmp) / "cert.pem"
        key = Path(tmp) / "key.pem"
        subprocess.run(
            [
                "openssl",
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-keyout",
                str(key),
                "-out",
                str(cert),
                "-days",
                "1",
                "-nodes",
                "-subj",
                "/CN=localhost",
            ],
            check=True,
            capture_output=True,
        )
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(str(cert), str(key))
        server.socket = ctx.wrap_socket(server.socket, server_side=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        port = server.server_address[1]
        work = Path(tmp) / "pw"
        work.mkdir()
        (work / "password").write_text(SECRET, encoding="utf-8")
        (work / "admin").write_text(ADMIN, encoding="utf-8")
        dsm_json = Path(tmp) / "DSM.json"
        dsm_json.write_text(json.dumps({"ssl": {"port": port}}), encoding="utf-8")
        cmd = [
            sys.executable,
            str(HERE / "synology-dsm-password.py"),
            "dylan",
            "admin",
            str(work),
            str(dsm_json),
        ]
        if SECRET in " ".join(cmd) or ADMIN in " ".join(cmd):
            print("password leaked into argv", file=sys.stderr)
            return 1
        ran = subprocess.run(cmd, capture_output=True, text=True)
        server.shutdown()
        if ran.returncode != 0:
            sys.stderr.write(ran.stderr)
            return 1
        if SECRET in ran.stdout or SECRET in ran.stderr or ADMIN in ran.stdout or ADMIN in ran.stderr:
            print("password leaked into helper output", file=sys.stderr)
            return 1
        if SECRET not in seen["set_body"] or "password=" not in seen["set_body"]:
            print("password was not in the POST body", file=sys.stderr)
            return 1
        if SECRET in seen["set_query"] or ADMIN in seen["login_body"] and "passwd=" not in seen["login_body"]:
            print("password placement was wrong", file=sys.stderr)
            return 1
        if ADMIN not in seen["login_body"]:
            print("login password was not in the POST body", file=sys.stderr)
            return 1
        if not seen["hash"]:
            print("full-access hash header was missing", file=sys.stderr)
            return 1
        print("https-post-ok")
        return 0


if __name__ == "__main__":
    sys.exit(main())
