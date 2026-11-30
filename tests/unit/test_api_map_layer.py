"""Server-side map layers: PNG encoding, colour ramps, contours, H/L and /api/map/layer."""

import base64
import struct
import zlib
from collections.abc import Iterator
from datetime import timedelta
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from rwi.api import map_render
from rwi.api.app import create_app
from rwi.api.routers import map as map_router
from rwi.config import get_settings
from rwi.core.provenance import DataKind
from rwi.core.timebase import utc_now


def _decode_png(png: bytes) -> np.ndarray:
    """Minimal RGBA/filter-0 PNG decoder that also verifies every chunk CRC."""
    assert png[:8] == b"\x89PNG\r\n\x1a\n"
    pos, idat, w, h = 8, b"", 0, 0
    while pos < len(png):
        (n,) = struct.unpack(">I", png[pos : pos + 4])
        tag, data = png[pos + 4 : pos + 8], png[pos + 8 : pos + 8 + n]
        (crc,) = struct.unpack(">I", png[pos + 8 + n : pos + 12 + n])
        assert crc == zlib.crc32(tag + data) & 0xFFFFFFFF
        if tag == b"IHDR":
            w, h, depth, ctype = struct.unpack(">IIBB", data[:10])
            assert (depth, ctype) == (8, 6)
        elif tag == b"IDAT":
            idat += data
        pos += 12 + n
    raw = np.frombuffer(zlib.decompress(idat), dtype=np.uint8).reshape(h, 1 + 4 * w)
    assert (raw[:, 0] == 0).all()
    return raw[:, 1:].reshape(h, w, 4)


# --------------------------------------------------------------------------- pure


def test_png_round_trip() -> None:
    rgba = np.random.default_rng(1).integers(0, 256, (7, 11, 4), dtype=np.uint8)
    png = map_render.encode_png(rgba)
    assert np.array_equal(_decode_png(png), rgba)
    with pytest.raises(ValueError):
        map_render.encode_png(rgba[..., :3])


def test_ramp_endpoints_clip_and_nan() -> None:
    colours = ("#000000", "#FF8000", "#FFFFFF")
    out = map_render.ramp_rgba(np.array([0.0, 50.0, 100.0, 150.0, np.nan]), colours, 0.0, 100.0)
    assert out[0].tolist() == [0, 0, 0, 255]
    assert out[1].tolist() == [255, 128, 0, 255]
    assert out[2].tolist() == [255, 255, 255, 255]
    assert out[3].tolist() == [255, 255, 255, 255]  # clipped to the top colour
    assert out[4][3] == 0  # missing is transparent, never a colour
    mid = map_render.ramp_rgba(np.array([25.0]), colours, 0.0, 100.0)[0]
    assert mid[:3].tolist() == [128, 64, 0]


def test_cloud_alpha() -> None:
    out = map_render.white_alpha_rgba(np.array([0.0, 50.0, 100.0, np.nan]))
    assert out[:, :3].min() == 255
    assert out[:, 3].tolist() == [0, round(0.5**1.2 * 0.92 * 255), round(0.92 * 255), 0]


def test_mercator_rows_are_equally_spaced_in_y() -> None:
    lat = map_render.mercator_rows(-36.0, -10.0, 50)
    y = np.log(np.tan(np.pi / 4 + np.radians(lat) / 2))
    assert lat[0] < -10.0 and lat[0] > lat[-1] > -36.0
    assert np.allclose(np.diff(y), np.diff(y)[0])
    w, h = map_render.mercator_size([-36.0, -10.0], [129.0, 139.0], 100)
    assert w == 100 and h > 260  # tall bbox: Mercator stretches the latitude span


def test_resample_reproduces_linear_fields() -> None:
    lats, lons = [-14.0, -13.0, -12.0], [130.0, 131.0, 132.0, 133.0]
    la, lo = np.meshgrid(lats, lons, indexing="ij")
    img = map_render.resample_mercator(lo * 2.0 + la, lats, lons, 8, 6)
    col_lon = 130.0 + (np.arange(8) + 0.5) * 3.0 / 8
    row_lat = map_render.mercator_rows(-14.0, -12.0, 6)
    assert np.allclose(img, col_lon[None, :] * 2.0 + row_lat[:, None])


def test_upsample_and_smoothing_keep_nan_and_constants() -> None:
    f = np.full((4, 5), 7.0)
    f[0, 0] = np.nan
    up = map_render.upsample(f, 4)
    assert up.shape == (13, 17)
    assert np.isnan(up[0, 0]) and np.isnan(up[2, 2]) and up[12, 16] == 7.0
    sm = map_render.gaussian_smooth(up, 1.5)
    assert np.isnan(sm[0, 0])
    assert np.allclose(sm[np.isfinite(sm)], 7.0)


def test_marching_squares_circle_is_one_closed_ring() -> None:
    ax = np.linspace(-1.0, 1.0, 41)
    z = np.hypot(*np.meshgrid(ax, ax, indexing="ij"))
    lines = map_render.contour_lines(z, 0.5, ax.tolist(), ax.tolist(), ndigits=6)
    assert len(lines) == 1
    ring = np.array(lines[0])
    assert np.allclose(ring[0], ring[-1])
    assert np.abs(np.hypot(ring[:, 0], ring[:, 1]) - 0.5).max() < 0.01


def test_marching_squares_open_line_and_saddle() -> None:
    lats, lons = [0.0, 1.0, 2.0], [10.0, 11.0, 12.0]
    ramp = np.array([[0.0, 1.0, 2.0]] * 3)
    lines = map_render.contour_lines(ramp, 1.5, lats, lons)
    assert lines == [[[11.5, 0.0], [11.5, 1.0], [11.5, 2.0]]] or lines == [
        [[11.5, 2.0], [11.5, 1.0], [11.5, 0.0]]
    ]
    saddle = np.array([[1.0, 0.0], [0.0, 1.0]])
    assert len(map_render.contour_lines(saddle, 0.5, [0.0, 1.0], [0.0, 1.0])) == 2


def test_pressure_centres_find_high_and_low() -> None:
    ax = np.arange(21, dtype=float)
    yy, xx = np.meshgrid(ax, ax, indexing="ij")
    z = (
        1012.0
        + 6 * np.exp(-((yy - 6) ** 2 + (xx - 6) ** 2) / 8)
        - 6 * np.exp(-((yy - 14) ** 2 + (xx - 14) ** 2) / 8)
    )
    found = map_render.pressure_centres(z, ax.tolist(), ax.tolist(), radius=3)
    assert {(c["kind"], c["lat"], c["lon"]) for c in found} == {("H", 6.0, 6.0), ("L", 14.0, 14.0)}
    assert (
        map_render.pressure_centres(np.full((9, 9), 1010.0), list(range(9)), list(range(9)), 2)
        == []
    )


# --------------------------------------------------------------------------- endpoint

LATS = [-14.0, -13.0, -12.0, -11.0, -10.0]
LONS = [130.0, 131.0, 132.0, 133.0, 134.0]


def _grid(*, ghi: bool = True) -> map_router.MapGrid:
    t0 = utc_now().replace(minute=0, second=0, microsecond=0)
    times = [t0 - timedelta(hours=6), t0, t0 + timedelta(hours=6)]
    la, lo = np.meshgrid(LATS, LONS, indexing="ij")
    p = 1012.0 + 6.0 * np.exp(-((la + 12.0) ** 2 + (lo - 132.0) ** 2) / 2.0)
    temp = 20.0 + (la + 14.0) * 3.0

    def series(a: np.ndarray | None) -> list[list[list[float | None]]]:
        return [[[None] * len(LONS) for _ in LATS] if a is None else a.tolist() for _ in times]

    fields = {
        "ghi": series(np.full(la.shape, 600.0) if ghi else None),
        "cloud_cover": series(np.full(la.shape, 40.0)),
        "wind_speed_kmh": series(np.full(la.shape, 18.0)),
        "wind_direction_deg": series(np.full(la.shape, 120.0)),
        "temperature_c": series(temp),
        "pressure_msl_hpa": series(p),
    }
    return map_router.MapGrid(
        available=True,
        model="aifs",
        lats=LATS,
        lons=LONS,
        valid_times_utc=times,
        fields=fields,
        provenance=map_router.GridProvenance(
            provider="ecmwf",
            dataset="aifs-single-open-data",
            model_name="aifs",
            model_version="aifs-single-0p25",
            kind=DataKind.FORECAST,
            init_time_utc=t0 - timedelta(hours=12),
            retrieved_at_utc=t0 - timedelta(hours=5),
            grid_step_deg=1.0,
            temporal_step_h=6.0,
            license="CC-BY-4.0",
            source_url="https://data.ecmwf.int/forecasts/",
            notes=["native AIFS"],
        ),
    )


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[TestClient]:
    monkeypatch.setenv("RWI_CACHE_DIR", str(tmp_path))
    get_settings.cache_clear()
    map_router._layer_cache.clear()
    with TestClient(create_app()) as c:
        yield c
    map_router._layer_cache.clear()
    get_settings.cache_clear()


def _serve(monkeypatch: pytest.MonkeyPatch, grid: map_router.MapGrid) -> None:
    async def fake(*_: object) -> map_router.MapGrid:
        return grid

    monkeypatch.setattr(map_router, "_aifs", fake)


def test_layer_temperature_png_isolines_and_provenance(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    grid = _grid()
    _serve(monkeypatch, grid)
    body = client.get("/api/map/layer", params={"variable": "temperature"}).json()
    assert body["available"] is True, body.get("message")
    # nearest valid time to now
    assert body["valid_time_utc"] == grid.valid_times_utc[1].isoformat().replace("+00:00", "Z")
    png = base64.b64decode(body["image_url"].removeprefix("data:image/png;base64,"))
    img = _decode_png(png)
    assert img.shape[1] == map_router._IMAGE_WIDTH_PX and (img[..., 3] == 255).all()
    assert body["coordinates"] == [[130.0, -10.0], [134.0, -10.0], [134.0, -14.0], [130.0, -14.0]]
    assert body["legend"]["unit"] == "degC" and len(body["legend"]["colours"]) == 7
    isobar_levels = {f["properties"]["level"] for f in body["isobars"]["features"]}
    assert isobar_levels and all(lv % 2 == 0 for lv in isobar_levels)
    assert all(1012.0 < lv < 1018.0 for lv in isobar_levels)
    centres = body["pressure_centres"]["features"]
    assert [c["properties"]["kind"] for c in centres] == ["H"]
    assert centres[0]["geometry"]["coordinates"] == [132.0, -12.0]
    assert 25.0 in {f["properties"]["level"] for f in body["isotherms"]["features"]}
    prov = body["provenance"]
    assert prov["kind"] == "forecast"
    assert prov["notes"][0] == "native AIFS" and any("display" in n for n in prov["notes"])


def test_layer_cloud_has_alpha_and_no_isotherms(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    _serve(monkeypatch, _grid())
    body = client.get("/api/map/layer", params={"variable": "cloud"}).json()
    img = _decode_png(base64.b64decode(body["image_url"].split(",", 1)[1]))
    assert (img[..., :3] == 255).all()
    assert (img[..., 3] == round(0.4**1.2 * 0.92 * 255)).all()
    assert body["isotherms"]["features"] == []
    assert body["isobars"]["features"]


def test_layer_valid_time_selection_and_cache(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    grid = _grid()
    _serve(monkeypatch, grid)
    t = grid.valid_times_utc[2].isoformat()
    a = client.get("/api/map/layer", params={"variable": "wind", "valid_time": t}).json()
    assert a["valid_time_utc"] == t.replace("+00:00", "Z")
    assert a["legend"]["unit"] == "km/h"
    client.get("/api/map/layer", params={"variable": "wind", "valid_time": t})
    assert len(map_router._layer_cache) == 1
    off = (grid.valid_times_utc[2] + timedelta(minutes=30)).isoformat()
    r = client.get("/api/map/layer", params={"variable": "wind", "valid_time": off})
    assert r.status_code == 422


def test_layer_missing_field_and_unavailable_grid(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    _serve(monkeypatch, _grid(ghi=False))
    body = client.get("/api/map/layer", params={"variable": "ghi"}).json()
    assert body["available"] is False and body["image_url"] is None
    assert "ghi" in body["message"]
    assert body["isobars"]["features"]  # pressure is still there

    _serve(monkeypatch, map_router._empty("aifs", "no AIFS GRIB yet"))
    body = client.get("/api/map/layer", params={"variable": "ghi"}).json()
    assert body == {**body, "available": False, "message": "no AIFS GRIB yet", "image_url": None}
