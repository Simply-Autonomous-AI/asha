"""The preview rasterizer (docs/plans/archive/nonneural-3d-modeler.md R15, B13).

The pack's own rasterizer, numpy only: 512×512, white background, orthographic,
the fixed views front, right, top and isometric front-left-top, a fixed light,
flat shading in each face's 3MF colour, the bbox filling 80 % of the frame, no
back-face culling (a flipped mesh still shows). View directions in the model
frame (X right, Y away, Z up): front (0, 1, 0), right (−1, 0, 0), top
(0, 0, −1) with up (0, 1, 0), iso normalize(1, 1, −1) with up (0, 0, 1); basis
``r = normalize(d × up)``, ``u = r × d``; project ``p → (p·r, p·u)``, depth
``p·d``; scale ``0.8 × 512 / (the larger projected extent)``, centred; for each
triangle the integer bbox clipped to the image, barycentric coordinates on that
pixel block, inside test, interpolated depth, z-buffer compare (nearer wins);
flat shade ``colour × (0.35 + 0.65 × max(0, n·l))`` with
``l = normalize(−0.3, −0.5, 0.8)`` and ``n`` the face normal.
"""

from __future__ import annotations

import numpy as np

#: The preview's side (B13).
SIZE = 512

#: The fixed light, in the model frame (B13).
LIGHT = np.asarray([-0.3, -0.5, 0.8]) / np.linalg.norm(np.asarray([-0.3, -0.5, 0.8]))

#: The four fixed views: (direction, up) in the model frame (B13), in preview order 1–4. The top view's
#: up is (0, 1, 0) — away is the top of a top view — and (0, 0, 1) is up "for the others", the front and
#: right views and the isometric one: Z is up in the model frame, and a front view whose up were its own
#: direction had no basis.
VIEWS: list[tuple[np.ndarray, np.ndarray]] = [
    (np.asarray([0.0, 1.0, 0.0]), np.asarray([0.0, 0.0, 1.0])),                  # front
    (np.asarray([-1.0, 0.0, 0.0]), np.asarray([0.0, 0.0, 1.0])),                 # right
    (np.asarray([0.0, 0.0, -1.0]), np.asarray([0.0, 1.0, 0.0])),                 # top
    (np.asarray([1.0, 1.0, -1.0]) / np.sqrt(3.0), np.asarray([0.0, 0.0, 1.0])),  # isometric front-left-top
]

#: The bbox fills this fraction of the frame (B13).
FILL = 0.8


def _normalize(v: np.ndarray) -> np.ndarray:
    length = float(np.linalg.norm(v))
    if length == 0:
        raise ValueError("a view direction parallel to its up has no basis")
    return v / length


def render(
    vertices: np.ndarray,
    triangles: np.ndarray,
    colours: np.ndarray,
    views: list[tuple[np.ndarray, np.ndarray]] | None = None,
) -> list[np.ndarray]:
    """The four previews of one mesh: an H×W×3 uint8 image per view, white where nothing shows.

    ``vertices`` (N, 3) float, ``triangles`` (M, 3) int, ``colours`` (M, 3) uint8 —
    each triangle's 3MF colour, one per triangle.
    """
    if colours.ndim != 2 or colours.shape[0] != triangles.shape[0] or colours.shape[1] != 3:
        raise ValueError(f"colours is {colours.shape}, not one RGB row per triangle of {triangles.shape[0]}")
    if triangles.shape[0] == 0:
        # Nothing to draw (an object of no triangles — the checker's not_watertight): four white frames.
        return [np.full((SIZE, SIZE, 3), 255, dtype=np.uint8) for _ in (views if views is not None else VIEWS)]
    images: list[np.ndarray] = []
    for direction, up in views if views is not None else VIEWS:
        d = _normalize(np.asarray(direction, dtype=np.float64))
        r = _normalize(np.cross(d, up))
        u = np.cross(r, d)
        images.append(_render_view(vertices, triangles, colours, d, r, u))
    return images


def _render_view(
    vertices: np.ndarray,
    triangles: np.ndarray,
    colours: np.ndarray,
    d: np.ndarray,
    r: np.ndarray,
    u: np.ndarray,
) -> np.ndarray:
    px = vertices @ r
    py = vertices @ u
    depth = vertices @ d
    lo_x, hi_x = float(px.min()), float(px.max())
    lo_y, hi_y = float(py.min()), float(py.max())
    extent = max(hi_x - lo_x, hi_y - lo_y, 1e-9)
    scale = FILL * SIZE / extent
    centre_x = (lo_x + hi_x) / 2.0
    centre_y = (lo_y + hi_y) / 2.0
    sx = (px - centre_x) * scale + SIZE / 2.0
    sy = SIZE / 2.0 - (py - centre_y) * scale  # +u is up on the image

    image = np.full((SIZE, SIZE, 3), 255, dtype=np.float64)
    zbuf = np.full((SIZE, SIZE), np.inf, dtype=np.float64)
    for index, (a, b, c) in enumerate(triangles):
        p0 = np.asarray([sx[a], sy[a], depth[a]])
        p1 = np.asarray([sx[b], sy[b], depth[b]])
        p2 = np.asarray([sx[c], sy[c], depth[c]])
        x_lo = max(int(np.floor(min(p0[0], p1[0], p2[0]))), 0)
        x_hi = min(int(np.ceil(max(p0[0], p1[0], p2[0]))) + 1, SIZE - 1)
        y_lo = max(int(np.floor(min(p0[1], p1[1], p2[1]))), 0)
        y_hi = min(int(np.ceil(max(p0[1], p1[1], p2[1]))) + 1, SIZE - 1)
        if x_lo > x_hi or y_lo > y_hi:
            continue
        xs = np.arange(x_lo, x_hi + 1) + 0.5
        ys = np.arange(y_lo, y_hi + 1) + 0.5
        grid_x, grid_y = np.meshgrid(xs, ys)

        det = (p1[1] - p2[1]) * (p0[0] - p2[0]) + (p2[0] - p1[0]) * (p0[1] - p2[1])
        if abs(det) < 1e-12:
            continue
        w0 = ((p1[1] - p2[1]) * (grid_x - p2[0]) + (p2[0] - p1[0]) * (grid_y - p2[1])) / det
        w1 = ((p2[1] - p0[1]) * (grid_x - p2[0]) + (p0[0] - p2[0]) * (grid_y - p2[1])) / det
        w2 = 1.0 - w0 - w1
        inside = (w0 >= 0) & (w1 >= 0) & (w2 >= 0)
        if not inside.any():
            continue
        pixel_depth = w0 * p0[2] + w1 * p1[2] + w2 * p2[2]

        world_a, world_b, world_c = vertices[a], vertices[b], vertices[c]
        normal = np.cross(world_b - world_a, world_c - world_a)
        length = float(np.linalg.norm(normal))
        normal = normal / length if length > 0 else np.asarray([0.0, 0.0, 1.0])
        lit = 0.35 + 0.65 * max(0.0, float(normal @ LIGHT))
        shade = np.asarray(colours[index], dtype=np.float64) * lit

        block = zbuf[y_lo : y_hi + 1, x_lo : x_hi + 1]
        nearer = inside & (pixel_depth < block)
        block[nearer] = pixel_depth[nearer]
        image_block = image[y_lo : y_hi + 1, x_lo : x_hi + 1]
        image_block[nearer] = shade
    return image.astype(np.uint8)
