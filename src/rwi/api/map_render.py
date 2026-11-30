"""Server-side rendering of map layers: PNG rasters, colour ramps, contours, H/L centres.

Pure numpy + zlib, no plotting dependency. These are display products only: the
provenance-carrying numbers live in the `MapGrid`; this module turns one 2-D slice
of it into a picture and vector lines. Every array is indexed ``[i_lat, j_lon]``
with latitudes ascending (south -> north) on a regular lat/lon grid; NaN = missing.
"""

import math
import struct
import zlib
from collections.abc import Sequence
from typing import Any

import numpy as np

__all__ = [
    "contour_lines",
    "encode_png",
    "gaussian_smooth",
    "mercator_rows",
    "mercator_size",
    "pressure_centres",
    "ramp_rgba",
    "resample_mercator",
    "upsample",
    "white_alpha_rgba",
]

_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


# --------------------------------------------------------------------------- PNG


def _chunk(tag: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(tag + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)


def encode_png(rgba: np.ndarray) -> bytes:
    """Return an 8-bit RGBA PNG (filter 0, zlib) of an ``(h, w, 4)`` uint8 array."""
    if rgba.ndim != 3 or rgba.shape[2] != 4 or rgba.dtype != np.uint8:
        raise ValueError("encode_png expects an (h, w, 4) uint8 array")
    h, w, _ = rgba.shape
    raw = np.zeros((h, 1 + 4 * w), dtype=np.uint8)
    raw[:, 1:] = rgba.reshape(h, 4 * w)
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
    return (
        _PNG_SIGNATURE
        + _chunk(b"IHDR", ihdr)
        + _chunk(b"IDAT", zlib.compress(raw.tobytes(), 6))
        + _chunk(b"IEND", b"")
    )


# --------------------------------------------------------------------------- colour


def _hex_rgb(colour: str) -> tuple[int, int, int]:
    c = colour.lstrip("#")
    return int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16)


def ramp_rgba(values: np.ndarray, colours: Sequence[str], vmin: float, vmax: float) -> np.ndarray:
    """Return opaque RGBA for ``values`` on stops spread evenly over [vmin, vmax]; NaN -> clear."""
    if len(colours) < 2 or vmax <= vmin:
        raise ValueError("ramp needs at least two colours and vmax > vmin")
    stops = np.array([_hex_rgb(c) for c in colours], dtype=float)
    v = np.asarray(values, dtype=float)
    finite = np.isfinite(v)
    t = np.clip((np.where(finite, v, vmin) - vmin) / (vmax - vmin), 0.0, 1.0) * (len(colours) - 1)
    i0 = np.minimum(np.floor(t).astype(int), len(colours) - 2)
    frac = (t - i0)[..., None]
    rgb = stops[i0] * (1.0 - frac) + stops[i0 + 1] * frac
    out = np.zeros((*v.shape, 4), dtype=np.uint8)
    out[..., :3] = np.rint(rgb).astype(np.uint8)
    out[..., 3] = np.where(finite, 255, 0).astype(np.uint8)
    return out


def white_alpha_rgba(
    cover_pct: np.ndarray, gamma: float = 1.2, max_alpha: float = 0.92
) -> np.ndarray:
    """Return white RGBA with alpha = (cover/100)**gamma * max_alpha (satellite-like cloud)."""
    c = np.asarray(cover_pct, dtype=float)
    finite = np.isfinite(c)
    frac = np.clip(np.where(finite, c, 0.0) / 100.0, 0.0, 1.0)
    out = np.full((*c.shape, 4), 255, dtype=np.uint8)
    out[..., 3] = np.where(finite, np.rint(frac**gamma * max_alpha * 255.0), 0).astype(np.uint8)
    return out


# --------------------------------------------------------------------------- resampling


def _bilinear(field: np.ndarray, fi: np.ndarray, fj: np.ndarray) -> np.ndarray:
    """Sample ``field`` at fractional indices; outside the grid or any NaN corner -> NaN."""
    ny, nx = field.shape
    inside = (fi >= 0) & (fi <= ny - 1) & (fj >= 0) & (fj <= nx - 1)
    i0 = np.clip(np.floor(fi).astype(int), 0, max(ny - 2, 0))
    j0 = np.clip(np.floor(fj).astype(int), 0, max(nx - 2, 0))
    i1 = np.minimum(i0 + 1, ny - 1)
    j1 = np.minimum(j0 + 1, nx - 1)
    wy = np.clip(fi - i0, 0.0, 1.0)
    wx = np.clip(fj - j0, 0.0, 1.0)
    top = field[i0, j0] * (1 - wx) + field[i0, j1] * wx
    bot = field[i1, j0] * (1 - wx) + field[i1, j1] * wx
    out = top * (1 - wy) + bot * wy
    return np.where(inside, out, np.nan)


def upsample(field: np.ndarray, factor: int) -> np.ndarray:
    """Return ``field`` bilinearly refined to ``(n-1)*factor+1`` nodes per axis (NaN spreads)."""
    ny, nx = field.shape
    fi = np.linspace(0.0, ny - 1, (ny - 1) * factor + 1)
    fj = np.linspace(0.0, nx - 1, (nx - 1) * factor + 1)
    return _bilinear(np.asarray(field, dtype=float), fi[:, None], fj[None, :])


def _merc_y(lat_deg: np.ndarray | float) -> np.ndarray:
    return np.log(np.tan(np.pi / 4 + np.radians(lat_deg) / 2))


def mercator_rows(lat_south: float, lat_north: float, height: int) -> np.ndarray:
    """Latitudes of pixel-row centres, north first, equally spaced in Web-Mercator y."""
    y_top, y_bot = _merc_y(lat_north), _merc_y(lat_south)
    y = y_top + (np.arange(height) + 0.5) * (y_bot - y_top) / height
    return np.asarray(np.degrees(2 * np.arctan(np.exp(y)) - np.pi / 2), dtype=float)


def mercator_size(lats: Sequence[float], lons: Sequence[float], width: int) -> tuple[int, int]:
    """Pixel (width, height) that keeps the bbox's Web-Mercator aspect ratio."""
    dx = math.radians(lons[-1] - lons[0])
    dy = float(_merc_y(lats[-1]) - _merc_y(lats[0]))
    height = max(2, round(width * dy / dx)) if dx > 0 else width
    return width, height


def resample_mercator(
    field: np.ndarray, lats: Sequence[float], lons: Sequence[float], width: int, height: int
) -> np.ndarray:
    """Return ``field`` on a (height, width) image, row 0 = north, rows linear in Mercator y."""
    dlat = (lats[-1] - lats[0]) / (len(lats) - 1)
    dlon = (lons[-1] - lons[0]) / (len(lons) - 1)
    row_lat = mercator_rows(lats[0], lats[-1], height)
    col_lon = lons[0] + (np.arange(width) + 0.5) * (lons[-1] - lons[0]) / width
    fi = (row_lat - lats[0]) / dlat
    fj = (col_lon - lons[0]) / dlon
    return _bilinear(np.asarray(field, dtype=float), fi[:, None], fj[None, :])


# --------------------------------------------------------------------------- smoothing


def _convolve_axis(a: np.ndarray, kernel: np.ndarray, axis: int) -> np.ndarray:
    r = kernel.size // 2
    pad = [(0, 0), (0, 0)]
    pad[axis] = (r, r)
    p = np.pad(a, pad, mode="reflect") if a.shape[axis] > r else np.pad(a, pad, mode="edge")
    out = np.zeros_like(a)
    n = a.shape[axis]
    for k, w in enumerate(kernel):
        out += w * (p[k : k + n, :] if axis == 0 else p[:, k : k + n])
    return out


def gaussian_smooth(field: np.ndarray, sigma: float) -> np.ndarray:
    """Return a NaN-aware separable gaussian blur (reflect padding); NaN nodes stay NaN."""
    a = np.asarray(field, dtype=float)
    if sigma <= 0:
        return a.copy()
    r = max(1, math.ceil(3 * sigma))
    x = np.arange(-r, r + 1, dtype=float)
    kernel = np.exp(-0.5 * (x / sigma) ** 2)
    kernel /= kernel.sum()
    valid = np.isfinite(a)
    num = np.where(valid, a, 0.0)
    den = valid.astype(float)
    for axis in (0, 1):
        num = _convolve_axis(num, kernel, axis)
        den = _convolve_axis(den, kernel, axis)
    with np.errstate(invalid="ignore", divide="ignore"):
        out = num / den
    return np.where(valid, out, np.nan)


# --------------------------------------------------------------------------- contours

# Corner bits: bottom-left 1, bottom-right 2, top-right 4, top-left 8 ("bottom" = lower i).
# Edges: B (i, j)-(i, j+1), R (i, j+1)-(i+1, j+1), T (i+1, j)-(i+1, j+1), L (i, j)-(i+1, j).
_CASES: dict[int, tuple[tuple[str, str], ...]] = {
    1: (("L", "B"),),
    2: (("B", "R"),),
    3: (("L", "R"),),
    4: (("R", "T"),),
    6: (("B", "T"),),
    7: (("L", "T"),),
    8: (("T", "L"),),
    9: (("B", "T"),),
    11: (("R", "T"),),
    12: (("L", "R"),),
    13: (("B", "R"),),
    14: (("L", "B"),),
}
EdgeKey = tuple[str, int, int]


def _edge_key(edge: str, i: int, j: int) -> EdgeKey:
    return {
        "B": ("h", i, j),
        "T": ("h", i + 1, j),
        "L": ("v", i, j),
        "R": ("v", i, j + 1),
    }[edge]


def _segments(z: np.ndarray, level: float) -> list[tuple[EdgeKey, EdgeKey]]:
    bl, br = z[:-1, :-1], z[:-1, 1:]
    tl, tr = z[1:, :-1], z[1:, 1:]
    ok = np.isfinite(bl) & np.isfinite(br) & np.isfinite(tl) & np.isfinite(tr)
    case = (
        (bl >= level).astype(int)
        | ((br >= level).astype(int) << 1)
        | ((tr >= level).astype(int) << 2)
        | ((tl >= level).astype(int) << 3)
    )
    case = np.where(ok, case, 0)
    segs: list[tuple[EdgeKey, EdgeKey]] = []
    for i, j in zip(*np.nonzero((case != 0) & (case != 15)), strict=True):
        c = int(case[i, j])
        if c in (5, 10):
            centre_high = (bl[i, j] + br[i, j] + tl[i, j] + tr[i, j]) / 4 >= level
            # centre high: high corners join through the middle -> cut off the low corners
            if (c == 5) == centre_high:
                pairs: tuple[tuple[str, str], ...] = (("B", "R"), ("T", "L"))
            else:
                pairs = (("L", "B"), ("R", "T"))
        else:
            pairs = _CASES[c]
        for a, b in pairs:
            segs.append((_edge_key(a, int(i), int(j)), _edge_key(b, int(i), int(j))))
    return segs


def _edge_point(z: np.ndarray, key: EdgeKey, level: float) -> tuple[float, float]:
    kind, i, j = key
    if kind == "h":
        z0, z1 = z[i, j], z[i, j + 1]
        return float(i), j + float((level - z0) / (z1 - z0))
    z0, z1 = z[i, j], z[i + 1, j]
    return i + float((level - z0) / (z1 - z0)), float(j)


def _join(segs: list[tuple[EdgeKey, EdgeKey]]) -> list[list[EdgeKey]]:
    by_edge: dict[EdgeKey, list[int]] = {}
    for n, (a, b) in enumerate(segs):
        by_edge.setdefault(a, []).append(n)
        by_edge.setdefault(b, []).append(n)
    used = [False] * len(segs)

    def walk(start: EdgeKey, chain: list[EdgeKey]) -> None:
        cur = start
        while True:
            nxt = [n for n in by_edge[cur] if not used[n]]
            if not nxt:
                return
            n = nxt[0]
            used[n] = True
            a, b = segs[n]
            cur = b if a == cur else a
            chain.append(cur)

    lines: list[list[EdgeKey]] = []
    for n, (a, b) in enumerate(segs):
        if used[n]:
            continue
        used[n] = True
        fwd = [a, b]
        walk(b, fwd)
        back: list[EdgeKey] = []
        if fwd[-1] != fwd[0]:
            walk(a, back)
        lines.append([*reversed(back), *fwd])
    return lines


def contour_lines(
    z: np.ndarray,
    level: float,
    lats: Sequence[float],
    lons: Sequence[float],
    ndigits: int = 3,
) -> list[list[list[float]]]:
    """Return the ``level`` iso-lines of ``z`` as ``[[lon, lat], ...]`` polylines."""
    z = np.asarray(z, dtype=float)
    dlat = (lats[-1] - lats[0]) / (len(lats) - 1)
    dlon = (lons[-1] - lons[0]) / (len(lons) - 1)
    out: list[list[list[float]]] = []
    for chain in _join(_segments(z, level)):
        line = []
        for key in chain:
            fi, fj = _edge_point(z, key, level)
            line.append([round(lons[0] + fj * dlon, ndigits), round(lats[0] + fi * dlat, ndigits)])
        if len(line) >= 2:
            out.append(line)
    return out


def pressure_centres(
    z: np.ndarray, lats: Sequence[float], lons: Sequence[float], radius: int
) -> list[dict[str, Any]]:
    """Return strict local maxima (H) and minima (L) of ``z`` within a (2r+1)^2 window.

    Nodes closer than ``radius`` to the grid edge or with a NaN in their window are
    skipped. No magnitude threshold is applied: a centre is purely geometric.
    """
    z = np.asarray(z, dtype=float)
    ny, nx = z.shape
    dlat = (lats[-1] - lats[0]) / (ny - 1)
    dlon = (lons[-1] - lons[0]) / (nx - 1)
    found: list[dict[str, Any]] = []
    for i in range(radius, ny - radius):
        for j in range(radius, nx - radius):
            win = z[i - radius : i + radius + 1, j - radius : j + radius + 1]
            if not np.isfinite(win).all():
                continue
            v = z[i, j]
            others = np.delete(win.ravel(), win.size // 2)
            kind = "H" if v > others.max() else "L" if v < others.min() else None
            if kind:
                found.append(
                    {
                        "kind": kind,
                        "value": float(v),
                        "lon": lons[0] + j * dlon,
                        "lat": lats[0] + i * dlat,
                    }
                )
    return found
