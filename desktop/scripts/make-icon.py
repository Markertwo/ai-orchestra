"""Draw the app icon (two overlapping circles: leader = indigo, executor = green) with only the
standard library. Writes desktop/assets/icon.png and desktop/assets/icon.ico.

    python desktop/scripts/make-icon.py
"""
import struct
import zlib
from pathlib import Path

ASSETS = Path(__file__).resolve().parent.parent / "assets"
SS = 4  # subsamples per axis for anti-aliasing

BG = (28, 32, 39)
LEADER = (122, 117, 255)
EXECUTOR = (47, 191, 143)


def inside_rounded_square(x, y, r=0.22):
    cx = min(max(x, r), 1 - r)
    cy = min(max(y, r), 1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def colour_at(x, y):
    """RGBA (0-255) of the exact point (x, y) in the unit square."""
    if not inside_rounded_square(x, y):
        return (0, 0, 0, 0)
    r, g, b = BG
    for centre, col, alpha in (((0.385, 0.5), LEADER, 1.0), ((0.615, 0.5), EXECUTOR, 0.88)):
        if (x - centre[0]) ** 2 + (y - centre[1]) ** 2 <= 0.235 ** 2:
            r, g, b = (c * alpha + o * (1 - alpha) for c, o in zip(col, (r, g, b)))
    return (r, g, b, 255)


def render(size):
    rows = []
    n = SS * SS
    for py in range(size):
        row = bytearray()
        for px in range(size):
            acc = [0.0, 0.0, 0.0, 0.0]
            for sy in range(SS):
                for sx in range(SS):
                    r, g, b, a = colour_at((px + (sx + 0.5) / SS) / size, (py + (sy + 0.5) / SS) / size)
                    acc[0] += r * a; acc[1] += g * a; acc[2] += b * a; acc[3] += a
            alpha = acc[3] / n
            if acc[3] == 0:
                row += bytes(4)
            else:  # un-premultiply the averaged colour
                row += bytes([round(acc[0] / acc[3]), round(acc[1] / acc[3]), round(acc[2] / acc[3]), round(alpha)])
        rows.append(bytes(row))
    return rows


def png(size):
    raw = b"".join(b"\x00" + row for row in render(size))

    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


def ico(images):
    """images: list of (size, png_bytes). Modern Windows reads PNG-compressed icon entries."""
    head = struct.pack("<HHH", 0, 1, len(images))
    offset = 6 + 16 * len(images)
    entries, blobs = b"", b""
    for size, data in images:
        entries += struct.pack("<BBBBHHII", size % 256, size % 256, 0, 0, 1, 32, len(data), offset)
        blobs += data
        offset += len(data)
    return head + entries + blobs


if __name__ == "__main__":
    ASSETS.mkdir(exist_ok=True)
    sizes = [256, 64, 48, 32, 16]
    images = [(s, png(s)) for s in sizes]
    (ASSETS / "icon.png").write_bytes(images[0][1])
    (ASSETS / "icon.ico").write_bytes(ico(images))
    print("wrote", ASSETS / "icon.png", "and", ASSETS / "icon.ico")
