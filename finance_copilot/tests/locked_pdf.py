"""Put a password on a fixture statement, for the tests and the browser journeys
(e2e/lib/statement.js runs this file).

None of the app's dependencies can write a locked PDF, so this does the standard 128-bit
RC4 encryption of the PDF format (security handler revision 3) itself. It handles the
plain, uncompressed object layout of the fixtures in this folder and nothing more.
"""
from __future__ import annotations

import hashlib
import re
import sys
from pathlib import Path

_PAD = bytes.fromhex("28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A")
_ID = bytes(range(16))
_ALLOWED = (-4).to_bytes(4, "little", signed=True)


def _md5(data: bytes) -> bytes:
    return hashlib.md5(data).digest()


def _rc4(key: bytes, data: bytes) -> bytes:
    s, j, out = list(range(256)), 0, bytearray()
    for i in range(256):
        j = (j + s[i] + key[i % len(key)]) % 256
        s[i], s[j] = s[j], s[i]
    i = j = 0
    for byte in data:
        i = (i + 1) % 256
        j = (j + s[i]) % 256
        s[i], s[j] = s[j], s[i]
        out.append(byte ^ s[(s[i] + s[j]) % 256])
    return bytes(out)


def _twenty_rounds(key: bytes, data: bytes) -> bytes:
    for n in range(20):
        data = _rc4(bytes(b ^ n for b in key), data)
    return data


def lock(pdf: bytes, password: str) -> bytes:
    """The same PDF, which opens only with `password`."""
    padded = (password.encode("latin-1") + _PAD)[:32]
    owner_key = padded
    for _ in range(51):
        owner_key = _md5(owner_key)
    owner = _twenty_rounds(owner_key, padded)
    key = _md5(padded + owner + _ALLOWED + _ID)
    for _ in range(50):
        key = _md5(key)
    user = _twenty_rounds(key, _md5(_PAD + _ID)) + bytes(16)

    objects = {int(n): body for n, body in re.findall(rb"(\d+) 0 obj\s(.*?)\s*endobj", pdf, re.S)}
    for number, body in objects.items():
        found = re.search(rb"^(.*?)stream\r?\n(.*?)\s*endstream", body, re.S)
        if found:
            own = _md5(key + number.to_bytes(3, "little") + bytes(2))
            head = re.sub(rb"/Length \d+", b"/Length %d" % len(found[2]), found[1])
            objects[number] = head + b"stream\n" + _rc4(own, found[2]) + b"\nendstream"
    root = re.search(rb"/Root (\d+) 0 R", pdf)[1]
    return _written(objects, root, b"<< /Filter /Standard /V 2 /R 3 /Length 128 /P -4 /O <%s> /U <%s> >>"
                    % (owner.hex().encode(), user.hex().encode()))


def locked_with_aes_256() -> bytes:
    """A PDF that says it is locked the newest way (AES-256, revision 6) and opens with
    nothing: enough for what the reader does before it tries a password."""
    hashes, keys = b"00" * 48, b"00" * 32
    return _written(
        {1: b"<< /Type /Catalog /Pages 2 0 R >>", 2: b"<< /Type /Pages /Kids [] /Count 0 >>"}, b"1",
        b"<< /Filter /Standard /V 5 /R 6 /Length 256 /P -4 /O <%s> /U <%s> /OE <%s> /UE <%s> "
        b"/CF << /StdCF << /CFM /AESV3 /Length 32 >> >> /StmF /StdCF /StrF /StdCF >>" % (hashes, hashes, keys, keys))


def _written(objects: dict[int, bytes], root: bytes, encrypt: bytes) -> bytes:
    lock_number = max(objects) + 1
    objects[lock_number] = encrypt
    out, places = bytearray(b"%PDF-1.4\n"), {}
    for number, body in sorted(objects.items()):
        places[number] = len(out)
        out += b"%d 0 obj\n%s\nendobj\n" % (number, body)
    table = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (lock_number + 1)
    for number in range(1, lock_number + 1):
        out += b"%010d 00000 n \n" % places[number]
    # No /Info: its texts would have to be encrypted too, and nothing reads them.
    out += b"trailer\n<< /Size %d /Root %s 0 R /Encrypt %d 0 R /ID [<%s> <%s>] >>\nstartxref\n%d\n%%%%EOF\n" % (
        lock_number + 1, root, lock_number, _ID.hex().encode(), _ID.hex().encode(), table)
    return bytes(out)


if __name__ == "__main__":  # locked_pdf.py <statement.pdf> <password>: the locked copy on stdout
    sys.stdout.buffer.write(lock(Path(sys.argv[1]).read_bytes(), sys.argv[2]))
