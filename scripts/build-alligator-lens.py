"""
Turns the Sketchfab alligator GLB into the camera lens assets: only the head, skinned once into its
bind pose and split into rigid parts (head, jaw, eyes, upper eyelids) so the phone needs no
skinning, normalised (1 unit = head width, snout towards +z, up +y), plus the skin as a JPEG.
The eyeballs are left out: the lens shows the user's own eyes there.

Model: "ALLIGATOR - Realistic 3D Model (DEMO FREE)" by WildMesh 3D, CC BY-NC 4.0. Non-commercial:
fine for the college project, must be replaced before a store release.

Run: python scripts/build-alligator-lens.py alligator_-_realistic_3d.glb assets/lens
"""
import io
import json
import os
import struct
import sys

import numpy as np
from PIL import Image

src, out = sys.argv[1], sys.argv[2]
os.makedirs(out, exist_ok=True)
raw = open(src, "rb").read()
json_len = struct.unpack("<I", raw[12:16])[0]
g = json.loads(raw[20 : 20 + json_len])
BIN = raw[20 + json_len + 8 :]

COMPONENT = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
WIDTH = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


def accessor(i):
    a = g["accessors"][i]
    view = g["bufferViews"][a["bufferView"]]
    dt = np.dtype(COMPONENT[a["componentType"]])
    n = WIDTH[a["type"]]
    start = view.get("byteOffset", 0) + a.get("byteOffset", 0)
    stride = view.get("byteStride", dt.itemsize * n)
    rows = [BIN[start + k * stride : start + k * stride + dt.itemsize * n] for k in range(a["count"])]
    arr = np.frombuffer(b"".join(rows), dtype=dt).reshape(a["count"], n)
    if a.get("normalized"):
        arr = arr.astype(np.float64) / np.iinfo(dt).max
    return arr


def local_matrix(node):
    if "matrix" in node:
        return np.array(node["matrix"], dtype=np.float64).reshape(4, 4).T
    t = node.get("translation", [0, 0, 0])
    x, y, z, w = node.get("rotation", [0, 0, 0, 1])
    s = node.get("scale", [1, 1, 1])
    rot = np.array(
        [
            [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
            [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
            [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
        ]
    )
    m = np.eye(4)
    m[:3, :3] = rot * np.array(s)
    m[:3, 3] = t
    return m


parent = {c: i for i, n in enumerate(g["nodes"]) for c in n.get("children", [])}


def world_matrix(i):
    m = local_matrix(g["nodes"][i])
    while i in parent:
        i = parent[i]
        m = local_matrix(g["nodes"][i]) @ m
    return m


skin = g["skins"][0]
names = [g["nodes"][j]["name"] for j in skin["joints"]]
joint_world = np.array([world_matrix(j) for j in skin["joints"]])
inverse_bind = accessor(skin["inverseBindMatrices"]).reshape(-1, 4, 4).transpose(0, 2, 1)


def joint_pos(prefix):
    k = next(i for i, name in enumerate(names) if name.startswith(prefix))
    return joint_world[k][:3, 3]


def rotation_about(axis, degrees, centre):
    axis = axis / np.linalg.norm(axis)
    a = np.radians(degrees)
    k = np.array([[0, -axis[2], axis[1]], [axis[2], 0, -axis[0]], [-axis[1], axis[0], 0]])
    r = np.eye(3) + np.sin(a) * k + (1 - np.cos(a)) * k @ k
    m = np.eye(4)
    m[:3, :3] = r
    m[:3, 3] = centre - r @ centre
    return m


# A real alligator holds its neck out behind the head; a face lens needs it to go down, under the
# chin. Bend the neck joints about the head joint, more the further they are from it.
head_joint = joint_pos("Head_")
eye_axis = joint_pos("fLeftEye_0") - joint_pos("fRightEye_0")
eye_up = (joint_pos("fLeftEye_0") + joint_pos("fRightEye_0")) / 2 - head_joint
BEND = {"Neck03": 20, "Neck02": 40, "Neck01": 60, "Spine4": 80, "Spine3": 95}
sign = 1
probe = rotation_about(eye_axis, 45, head_joint) @ np.append(joint_pos("Neck01"), 1)
if (probe[:3] - head_joint).dot(eye_up) > (joint_pos("Neck01") - head_joint).dot(eye_up):
    sign = -1  # that way bent the neck up
for k, name in enumerate(names):
    for prefix, degrees in BEND.items():
        if name.startswith(prefix):
            joint_world[k] = rotation_about(eye_axis, sign * degrees, head_joint) @ joint_world[k]
skin_matrix = joint_world @ inverse_bind


HEAD_JOINTS = ("Head", "Neck", "Spine4", "Spine3", "fJaw", "fLeft", "fRight")


def part_of(joint_name):
    return "jaw" if joint_name.startswith("fJaw") else "head"


parts = {}
for mesh in g["meshes"]:
    for prim in mesh["primitives"]:
        att = prim["attributes"]
        pos = accessor(att["POSITION"]).astype(np.float64)
        nor = accessor(att["NORMAL"]).astype(np.float64)
        uv = accessor(att["TEXCOORD_0"]).astype(np.float32)
        joints = accessor(att["JOINTS_0"]).astype(np.int64)
        weights = accessor(att["WEIGHTS_0"]).astype(np.float64)
        tri = accessor(prim["indices"]).reshape(-1, 3).astype(np.int64)
        m = np.einsum("vk,vkij->vij", weights, skin_matrix[joints])
        p = np.einsum("vij,vj->vi", m[:, :3, :3], pos) + m[:, :3, 3]
        n = np.einsum("vij,vj->vi", m[:, :3, :3], nor)
        n /= np.linalg.norm(n, axis=1, keepdims=True) + 1e-12
        top = [names[t] for t in joints[np.arange(len(joints)), weights.argmax(1)]]
        if "Eye" in g["materials"][prim["material"]]["name"]:
            continue
        in_head = np.array([t.startswith(HEAD_JOINTS) for t in top])
        tri = tri[in_head[tri].all(1)]
        # Bending the neck stretches some neck and torso triangles into long shards: drop those.
        edge = np.max(
            [np.linalg.norm(p[tri[:, i]] - p[tri[:, (i + 1) % 3]], axis=1) for i in range(3)], axis=0
        )
        bent = np.array([t.startswith(("Neck", "Spine")) for t in top])[tri].any(1)
        tri = tri[~bent | (edge < 3 * np.median(edge))]
        labels = np.array([part_of(top[t[0]]) for t in tri])
        for name in sorted(set(labels.tolist())):
            sel = tri[labels == name]
            used, inv = np.unique(sel.reshape(-1), return_inverse=True)
            parts.setdefault(name, []).append((p[used], n[used], uv[used], inv.reshape(-1, 3)))

# Frame: origin at the head joint, x along the line between the eyes, z = forward to the jaw tip.
head = joint_pos("Head_")
right = joint_pos("fLeftEye_0") - joint_pos("fRightEye_0")
right /= np.linalg.norm(right)
forward = joint_pos("fJaw_end_end_end") - head
forward -= right * forward.dot(right)
forward /= np.linalg.norm(forward)
up = np.cross(forward, right)
axes = np.stack([right, up, forward])
every = np.concatenate([q[0] for v in parts.values() for q in v]) - head
local = every @ axes.T
lo, hi = local.min(0), local.max(0)
centre = (lo + hi) / 2
width = hi[0] - lo[0]


def to_lens(points):
    return ((points - head) @ axes.T - centre) / width


blobs, offset = [], 0


def put(arr):
    global offset
    data = np.ascontiguousarray(arr).tobytes()
    at = offset
    blobs.append(data)
    offset += len(data)
    pad = (-offset) % 4
    if pad:
        blobs.append(b"\0" * pad)
        offset += pad
    return at


meta = {"parts": [], "pivots": {}, "size": (((hi - lo) / width).round(4)).tolist()}
for name, items in parts.items():
    for p, n, uv, tri in items:
        meta["parts"].append(
            {
                "name": name,
                "vertices": len(p),
                "triangles": len(tri),
                "position": put(to_lens(p).astype(np.float32)),
                "normal": put((n @ axes.T).astype(np.float32)),
                "uv": put(uv.astype(np.float32)),
                "index": put(tri.astype(np.uint16)),
            }
        )
        assert len(p) < 65536
for key, prefix in (
    ("jaw", "fJaw_0"),
    ("jawTip", "fJaw_end_end_end"),
    ("eyeL", "fLeftEye_0"),
    ("eyeR", "fRightEye_0"),
):
    meta["pivots"][key] = to_lens(joint_pos(prefix)[None])[0].round(5).tolist()
open(f"{out}/alligator.bin", "wb").write(b"".join(blobs))

view = g["bufferViews"][g["images"][0]["bufferView"]]
start = view.get("byteOffset", 0)
img = Image.open(io.BytesIO(BIN[start : start + view["byteLength"]])).convert("RGB")
# WebGL 1 needs power-of-two textures to tile and mipmap.
img.resize((1024, 1024), Image.LANCZOS).save(f"{out}/alligator-skin.jpg", quality=85)
json.dump(meta, open(f"{out}/alligator.json", "w"), indent=1)
print({k: sum(q[3].shape[0] for q in v) for k, v in parts.items()}, meta["pivots"], meta["size"], "bytes", offset)
