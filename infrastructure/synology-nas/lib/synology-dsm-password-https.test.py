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


def make_cert(tmp: str) -> tuple[Path, Path]:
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
    return cert, key


def start_server(handler, cert: Path, key: Path) -> ThreadingHTTPServer:
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(str(cert), str(key))
    server.socket = ctx.wrap_socket(server.socket, server_side=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server


def write_work(tmp: str, port: int) -> tuple[Path, Path]:
    work = Path(tmp) / "pw"
    work.mkdir()
    (work / "password").write_text(SECRET, encoding="utf-8")
    (work / "admin").write_text(ADMIN, encoding="utf-8")
    dsm_json = Path(tmp) / "DSM.json"
    dsm_json.write_text(json.dumps({"ssl": {"port": port}}), encoding="utf-8")
    return work, dsm_json


def run_helper(args: list[str]) -> subprocess.CompletedProcess[str]:
    cmd = [sys.executable, str(HERE / "synology-dsm-password.py"), *args]
    if SECRET in " ".join(cmd) or ADMIN in " ".join(cmd):
        raise SystemExit("password leaked into argv")
    return subprocess.run(cmd, capture_output=True, text=True)


def leaked(ran: subprocess.CompletedProcess[str]) -> bool:
    return SECRET in ran.stdout or SECRET in ran.stderr or ADMIN in ran.stdout or ADMIN in ran.stderr


def main() -> int:
    static_key = os.urandom(32)
    seen = {
        "set_body": "",
        "set_query": "",
        "login_body": "",
        "hash": "",
        "get": 0,
        "logout": 0,
        "set": 0,
        "mode": "ok",
        "redirect_followed": 0,
    }

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or "0")
            body = self.rfile.read(length).decode("utf-8")
            fields = {key: values[0] for key, values in parse_qs(body, keep_blank_values=True).items()}
            if self.path.startswith("/followed"):
                seen["redirect_followed"] += 1
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"success":true}')
                return
            if seen["mode"] == "redirect":
                self.send_response(302)
                self.send_header("Location", "https://127.0.0.1:%d/followed" % self.server.server_address[1])
                self.end_headers()
                return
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
                if seen["mode"] == "otp":
                    raw = b'{"success":false,"error":{"code":403}}'
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(raw)
                    return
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
            if fields.get("api") == "SYNO.API.Auth" and fields.get("method") == "logout":
                seen["logout"] += 1
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"success":true}')
                return
            if fields.get("api") == "SYNO.Core.User" and fields.get("method") == "get":
                seen["get"] += 1
                seen["hash"] = self.headers.get("X-SYNO-HASH") or seen["hash"]
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"success":true,"data":{"users":[{"name":"admin"}]}}')
                return
            if fields.get("api") == "SYNO.Core.User" and fields.get("method") == "set":
                seen["set"] += 1
                seen["set_body"] = body
                seen["set_query"] = self.path
                seen["hash"] = self.headers.get("X-SYNO-HASH") or ""
                if seen["mode"] == "set-fail":
                    self.send_response(500)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"success":false}')
                    return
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
        cert, key = make_cert(tmp)
        server = start_server(Handler, cert, key)
        port = server.server_address[1]
        work, dsm_json = write_work(tmp, port)
        ran = run_helper(["dylan", "admin", str(work), str(dsm_json)])
        if ran.returncode != 0:
            server.shutdown()
            sys.stderr.write(ran.stderr)
            return 1
        if leaked(ran):
            server.shutdown()
            print("password leaked into helper output", file=sys.stderr)
            return 1
        if SECRET not in seen["set_body"] or "password=" not in seen["set_body"]:
            server.shutdown()
            print("password was not in the POST body", file=sys.stderr)
            return 1
        if SECRET in seen["set_query"] or ADMIN in seen["login_body"] and "passwd=" not in seen["login_body"]:
            server.shutdown()
            print("password placement was wrong", file=sys.stderr)
            return 1
        if ADMIN not in seen["login_body"]:
            server.shutdown()
            print("login password was not in the POST body", file=sys.stderr)
            return 1
        if not seen["hash"]:
            server.shutdown()
            print("full-access hash header was missing", file=sys.stderr)
            return 1
        if seen["logout"] != 1:
            server.shutdown()
            print("successful set did not log out", file=sys.stderr)
            return 1
        print("https-post-ok")

        seen["mode"] = "ok"
        seen["get"] = 0
        seen["set"] = 0
        seen["logout"] = 0
        pre = run_helper(["--preflight", "admin", str(work), str(dsm_json)])
        if pre.returncode != 0 or leaked(pre) or seen["get"] != 1 or seen["set"] != 0 or seen["logout"] != 1:
            server.shutdown()
            sys.stderr.write(pre.stderr)
            print("preflight did not log in, read, and log out", file=sys.stderr)
            return 1
        print("preflight-ok")

        seen["mode"] = "otp"
        seen["logout"] = 0
        otp = run_helper(["--preflight", "admin", str(work), str(dsm_json)])
        want = "2FA/OTP required on admin; use an account without OTP or set the password manually"
        if otp.returncode == 0 or want not in otp.stderr or leaked(otp) or seen["logout"] != 0:
            server.shutdown()
            sys.stderr.write(otp.stderr)
            print("OTP login failure was not reported", file=sys.stderr)
            return 1
        print("otp-ok")

        try:
            pw.post("https://example.com/webapi/entry.cgi", {"api": "SYNO.API.Auth"})
            server.shutdown()
            print("non-loopback URL was accepted", file=sys.stderr)
            return 1
        except SystemExit as err:
            if "127.0.0.1" not in str(err):
                server.shutdown()
                print("loopback assertion message was missing", file=sys.stderr)
                return 1
        try:
            pw.post("https://localhost:%d/webapi/entry.cgi" % port, {"api": "SYNO.API.Auth"})
            server.shutdown()
            print("localhost URL was accepted", file=sys.stderr)
            return 1
        except SystemExit as err:
            if "127.0.0.1" not in str(err):
                server.shutdown()
                print("localhost was not rejected", file=sys.stderr)
                return 1
        print("loopback-ok")

        seen["mode"] = "redirect"
        seen["redirect_followed"] = 0
        redirected = run_helper(["--preflight", "admin", str(work), str(dsm_json)])
        if redirected.returncode == 0 or seen["redirect_followed"] != 0 or leaked(redirected):
            server.shutdown()
            sys.stderr.write(redirected.stderr)
            print("redirect was followed", file=sys.stderr)
            return 1
        print("redirect-ok")

        seen["mode"] = "set-fail"
        seen["logout"] = 0
        failed = run_helper(["dylan", "admin", str(work), str(dsm_json)])
        server.shutdown()
        if failed.returncode == 0 or seen["logout"] != 1 or leaked(failed):
            sys.stderr.write(failed.stderr)
            print("logout did not run after set failed", file=sys.stderr)
            return 1
        print("logout-finally-ok")
        return 0


if __name__ == "__main__":
    sys.exit(main())
