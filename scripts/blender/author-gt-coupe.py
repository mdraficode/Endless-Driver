"""
Atelier GT Coupé — parametric Blender source for the first Blender-authored vehicle.

Blender 4.3+ headless:  blender -b -P author-gt-coupe.py -- <out.glb>

Authoring conventions (must match the runtime pipeline in build-vehicle-models.mjs):
  - Modeled in Blender's NATIVE Z-up (Z = up, X = width, Y = length, nose at -Y).
    export_yup=True then yields glTF Y-up with the nose at glTF -Z == the game's forward,
    so the builder's wheel clustering + alignment lands it on the physics layout cleanly.
  - The builder finds the four wheels by vertex clustering and re-aligns/scales to
    src/config/vehicle-wheels.json — the source does NOT have to be pre-aligned.
  - Material names are a binding contract:
      wheel clusters → 'Tyre' | 'Wheel' | 'Brake Disc' | 'Rubber'
      head lamp lens → 'Head Lamp'   (builder renames to 'Glass - Clear')
      tail lamp lens → 'Tail Lamp'   (builder renames to 'Glass - Red')
      canopy         → 'Glass'       (kept at every LOD: the silhouette set)
  - Body, glasshouse, and each wheel part are separate meshes (the builder splits wheels
    from the body by nearest wheel centre).
"""

import bmesh
import math
import sys

import bpy
from mathutils import Vector

OUT_PATH = None
if "--" in sys.argv:
    OUT_PATH = sys.argv[sys.argv.index("--") + 1]

# ----------------------------------------------------------------------------- scene
bpy.ops.object.select_all(action="SELECT")
try:
    bpy.ops.object.delete()
except Exception:
    pass
for collection in (bpy.data.meshes, bpy.data.materials, bpy.data.lights, bpy.data.cameras):
    for block in list(collection):
        if block.users == 0:
            collection.remove(block)

# Physics wheel layout (src/config/vehicle-wheels.json) — authored directly on it so the
# builder's alignment is a near-identity scale. Ground at z=0.
WHEEL_X = 0.78
WHEEL_Z = 0.34          # centre height == radius (tyre touches ground)
WHEEL_FRONT_Y = -1.35
WHEEL_REAR_Y = 1.35
WHEEL_R = 0.34


def make_pbr(name, color, metallic=0.0, roughness=0.5, **extra):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes["Principled BSDF"]
    bsdf.inputs["Base Color"].default_value = (*color, 1.0)
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Roughness"].default_value = roughness
    for key, value in extra.items():
        if key not in bsdf.inputs:
            continue
        target = bsdf.inputs[key]
        try:
            target.default_value = value
        except (TypeError, ValueError):
            if isinstance(value, tuple) and len(value) == 3:
                target.default_value = (*value, 1.0)
            else:
                raise
    return mat


PAINT = make_pbr("Paint", (0.30, 0.010, 0.025), metallic=0.72, roughness=0.34,
                 **{"Coat Weight": 1.0, "Coat Roughness": 0.06})
GLASS = make_pbr("Glass", (0.35, 0.45, 0.50), metallic=0.0, roughness=0.05,
                 **{"Transmission Weight": 1.0, "IOR": 1.52, "Alpha": 0.45, "Specular IOR Level": 0.5})
GLASS.blend_method = "BLEND"
TRIM_DARK = make_pbr("Trim - Dark", (0.015, 0.015, 0.016), metallic=0.3, roughness=0.55)
CHROME = make_pbr("Chrome", (0.88, 0.89, 0.90), metallic=1.0, roughness=0.15)
TYRE = make_pbr("Tyre", (0.016, 0.016, 0.017), metallic=0.0, roughness=0.94)
WHEEL_RIM = make_pbr("Wheel", (0.30, 0.31, 0.33), metallic=1.0, roughness=0.34)
BRAKE_DISC = make_pbr("Brake Disc", (0.42, 0.42, 0.44), metallic=1.0, roughness=0.42)
HEAD_LAMP = make_pbr("Head Lamp", (0.90, 0.95, 1.0), metallic=0.0, roughness=0.18,
                     **{"Emission Color": (1.0, 0.97, 0.88), "Emission Strength": 2.5})
TAIL_LAMP = make_pbr("Tail Lamp", (0.55, 0.02, 0.02), metallic=0.0, roughness=0.25,
                     **{"Emission Color": (1.0, 0.05, 0.03), "Emission Strength": 3.5})

# ----------------------------------------------------------------------------- lofting
# Cross-section as (x_frac, z_frac) control points, RIGHT half, bottom-centre -> top-centre.
# x_frac: 0 = centreline, 1 = full half-width. z_frac: 0 = section floor, 1 = section roof.
BODY_PROFILE = [
    (0.00, 0.030),
    (0.35, 0.010),
    (0.62, 0.000),
    (0.82, 0.040),
    (0.94, 0.140),
    (1.00, 0.340),
    (1.00, 0.560),
    (0.96, 0.740),
    (0.86, 0.860),
    (0.68, 0.940),
    (0.40, 0.990),
    (0.00, 1.000),
]
GLASS_PROFILE = [
    (0.00, 0.00),
    (0.72, 0.06),
    (0.96, 0.42),
    (1.00, 0.78),
    (0.82, 0.96),
    (0.42, 1.00),
    (0.00, 1.00),
]


def ring_points(profile, y, floor, roof, half_width):
    pts = []
    for xf, zf in profile:
        x = xf * half_width
        z = floor + (roof - floor) * zf
        pts.append(Vector((x, y, z)))
    n = len(profile)
    for i in range(n - 2, 0, -1):
        xf, zf = profile[i]
        pts.append(Vector((-xf * half_width, y, floor + (roof - floor) * zf)))
    return pts


def catmull_rom(t, p0, p1, p2, p3):
    t2, t3 = t * t, t * t * t
    return 0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2
                  + (-p0 + 3 * p1 - 3 * p2 + p3) * t3)


def interpolate_stations(stations, step=0.12):
    ys = [s[0] for s in stations]
    out, y = [], ys[0]
    while y <= ys[-1] + 1e-6:
        i = 0
        for k in range(len(ys) - 1):
            if ys[k] <= y <= ys[k + 1]:
                i = k
                break
        t = (y - ys[i]) / max(1e-6, ys[i + 1] - ys[i])
        p0 = stations[max(0, i - 1)]
        p1 = stations[i]
        p2 = stations[i + 1]
        p3 = stations[min(len(stations) - 1, i + 2)]
        out.append((y, catmull_rom(t, p0[1], p1[1], p2[1], p3[1]),
                    catmull_rom(t, p0[2], p1[2], p2[2], p3[2]),
                    catmull_rom(t, p0[3], p1[3], p2[3], p3[3])))
        y += step
    if abs(out[-1][0] - stations[-1][0]) > 1e-4:
        last = stations[-1]
        out.append((last[0], last[1], last[2], last[3]))
    return out


def loft(name, profile, stations, step=0.12):
    bm = bmesh.new()
    rings = []
    for (y, floor, roof, hw) in interpolate_stations(stations, step):
        rings.append([bm.verts.new(p) for p in ring_points(profile, y, floor, roof, hw)])
    n = len(rings[0])
    for r in range(len(rings) - 1):
        for i in range(n):
            bm.faces.new((rings[r][i], rings[r][(i + 1) % n],
                          rings[r + 1][(i + 1) % n], rings[r + 1][i]))
    bm.faces.new(list(reversed(rings[0])))
    bm.faces.new(list(rings[-1]))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    return obj


def apply_all(obj):
    bpy.ops.object.select_all(action="DESELECT")
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    for mod in list(obj.modifiers):
        bpy.ops.object.modifier_apply(modifier=mod.name)


# ----------------------------------------------------------------------------- body
# (y, floor_z, roof_z, half_width) — long-hood front-engine GT, nose at -Y.
BODY_STATIONS = [
    (-2.05, 0.300, 0.560, 0.640),  # nose tip
    (-1.80, 0.240, 0.720, 0.820),
    (-1.45, 0.210, 0.810, 0.895),
    (-1.05, 0.200, 0.865, 0.930),
    (-0.65, 0.200, 0.900, 0.945),
    (-0.25, 0.200, 0.975, 0.940),  # belt line / A-pillar base
    (0.15, 0.200, 1.120, 0.915),   # cabin (low roof; glass canopy sits above)
    (0.60, 0.200, 1.150, 0.875),
    (1.05, 0.210, 1.040, 0.820),   # rear window / trunk
    (1.50, 0.230, 0.900, 0.770),
    (1.85, 0.260, 0.730, 0.650),
    (2.05, 0.300, 0.610, 0.490),   # tail tip
]
body = loft("Body", BODY_PROFILE, BODY_STATIONS, step=0.09)
body.data.materials.append(PAINT)

# wheel-arch cuts (guarded: if the boolean breaks the mesh we keep the pre-cut body)
bpy.ops.object.select_all(action="DESELECT")
body.select_set(True)
bpy.context.view_layer.objects.active = body
pre_cut_tris = len(body.data.polygons)
ok = True
for sx in (-1, 1):
    for sy in (WHEEL_FRONT_Y, WHEEL_REAR_Y):
        bpy.ops.mesh.primitive_cylinder_add(vertices=48, radius=0.44, depth=2.4,
                                            location=(sx * WHEEL_X, sy, WHEEL_Z),
                                            rotation=(math.pi / 2, 0, 0))
        cutter = bpy.context.active_object
        cut = body.modifiers.new("Arch", "BOOLEAN")
        cut.operation = "DIFFERENCE"
        cut.solver = "EXACT"
        cut.object = cutter
        bpy.context.view_layer.objects.active = body
        bpy.ops.object.modifier_apply(modifier=cut.name)
        bpy.data.objects.remove(cutter, do_unlink=True)
if len(body.data.polygons) < pre_cut_tris * 0.6:
    ok = False  # boolean ate the mesh — fall back to a clean rebuild
if not ok:
    bpy.data.objects.remove(body, do_unlink=True)
    body = loft("Body", BODY_PROFILE, BODY_STATIONS, step=0.09)
    body.data.materials.append(PAINT)

sub = body.modifiers.new("Subsurf", "SUBSURF")
sub.levels = 2
sub.render_levels = 2
apply_all(body)
bpy.ops.object.shade_smooth()

# ----------------------------------------------------------------------------- glasshouse
# A closed canopy that rises above the body's low cabin roof: windshield slope at the
# front, glass roof in the middle, rear-window slope at the back.
GLASS_STATIONS = [
    (-0.55, 0.880, 0.960, 0.820),  # windshield base (low, forward)
    (-0.10, 0.930, 1.220, 0.790),  # A-pillar
    (0.35, 0.960, 1.340, 0.770),   # roof
    (0.80, 0.960, 1.280, 0.740),   # top of rear window
    (1.20, 0.930, 1.040, 0.620),   # rear-window base (low)
]
glasshouse = loft("Glasshouse", GLASS_PROFILE, GLASS_STATIONS, step=0.15)
glasshouse.data.materials.append(GLASS)
sub = glasshouse.modifiers.new("Subsurf", "SUBSURF")
sub.levels = 2
sub.render_levels = 2
apply_all(glasshouse)
bpy.ops.object.shade_smooth()

# ----------------------------------------------------------------------------- wheels
def build_wheel(sx, sy):
    centre = Vector((sx * WHEEL_X, sy, WHEEL_Z))
    parts = []

    bpy.ops.mesh.primitive_cylinder_add(vertices=32, radius=WHEEL_R, depth=0.24,
                                        location=centre, rotation=(0, math.pi / 2, 0))
    tyre = bpy.context.active_object
    bev = tyre.modifiers.new("Bevel", "BEVEL")
    bev.width = 0.03
    bev.segments = 3
    tyre.data.materials.append(TYRE)
    parts.append(tyre)

    bpy.ops.mesh.primitive_cylinder_add(vertices=32, radius=0.21, depth=0.246,
                                        location=centre, rotation=(0, math.pi / 2, 0))
    rim = bpy.context.active_object
    rim.data.materials.append(WHEEL_RIM)
    parts.append(rim)

    for k in range(5):
        ang = k * (2 * math.pi / 5)
        off = Vector((0, math.cos(ang) * 0.115, math.sin(ang) * 0.115))
        bpy.ops.mesh.primitive_cube_add(size=1, location=centre + off,
                                        rotation=(ang + math.pi / 2, 0, 0))
        spoke = bpy.context.active_object
        spoke.scale = (0.115, 0.045, 0.125)
        spoke.data.materials.append(WHEEL_RIM)
        parts.append(spoke)

    bpy.ops.mesh.primitive_cylinder_add(vertices=24, radius=0.055, depth=0.252,
                                        location=centre, rotation=(0, math.pi / 2, 0))
    hub = bpy.context.active_object
    hub.data.materials.append(CHROME)
    parts.append(hub)

    disc_x = sx * (WHEEL_X - sx * 0.075)
    bpy.ops.mesh.primitive_cylinder_add(vertices=32, radius=0.185, depth=0.028,
                                        location=(disc_x, sy, WHEEL_Z),
                                        rotation=(0, math.pi / 2, 0))
    disc = bpy.context.active_object
    disc.data.materials.append(BRAKE_DISC)
    parts.append(disc)

    for p in parts:
        apply_all(p)
        bpy.ops.object.shade_smooth()
    return parts


for sx in (-1, 1):
    for sy in (WHEEL_FRONT_Y, WHEEL_REAR_Y):
        build_wheel(sx, sy)

# ----------------------------------------------------------------------------- lamps + trim
def box(name, size, location, material, rotation=(0, 0, 0)):
    bpy.ops.mesh.primitive_cube_add(size=1, location=location, rotation=rotation)
    obj = bpy.context.active_object
    obj.name = name
    obj.scale = (size[0], size[1], size[2])
    obj.data.materials.append(material)
    bev = obj.modifiers.new("Bevel", "BEVEL")
    bev.width = 0.015
    bev.segments = 2
    apply_all(obj)
    bpy.ops.object.shade_smooth()
    return obj


# Head lamps at the nose extreme (the builder reads their vertex sums to set forward).
box("HeadLampL", (0.34, 0.06, 0.10), (-0.50, -1.985, 0.47), HEAD_LAMP,
    rotation=(math.radians(16), 0, math.radians(-6)))
box("HeadLampR", (0.34, 0.06, 0.10), (0.50, -1.985, 0.47), HEAD_LAMP,
    rotation=(math.radians(16), 0, math.radians(6)))
# Tail lamps at the rear extreme.
box("TailLampL", (0.30, 0.05, 0.11), (-0.44, 2.015, 0.52), TAIL_LAMP,
    rotation=(math.radians(-18), 0, math.radians(8)))
box("TailLampR", (0.30, 0.05, 0.11), (0.44, 2.015, 0.52), TAIL_LAMP,
    rotation=(math.radians(-18), 0, math.radians(-8)))

# trim
box("Grille", (0.72, 0.05, 0.14), (0, -2.010, 0.38), TRIM_DARK,
    rotation=(math.radians(28), 0, 0))
box("Splitter", (1.44, 0.26, 0.045), (0, -1.94, 0.175), TRIM_DARK)
box("Diffuser", (1.38, 0.26, 0.08), (0, 1.98, 0.22), TRIM_DARK)
for sx in (-1, 1):
    bpy.ops.mesh.primitive_cylinder_add(vertices=20, radius=0.038, depth=0.16,
                                        location=(sx * 0.34, 2.05, 0.30),
                                        rotation=(math.pi / 2, 0, 0))
    tip = bpy.context.active_object
    tip.data.materials.append(CHROME)
    apply_all(tip)
    bpy.ops.object.shade_smooth()
for sx in (-1, 1):
    box(f"MirrorStalk{sx}", (0.04, 0.13, 0.04), (sx * 0.965, -0.62, 0.84), PAINT,
        rotation=(0, sx * math.radians(24), 0))
    box(f"MirrorHead{sx}", (0.08, 0.07, 0.13), (sx * 1.015, -0.68, 0.88), PAINT)

# ----------------------------------------------------------------------------- report + export
def _bbox(obj):
    bb = [obj.matrix_world @ Vector(c) for c in obj.bound_box]
    mn = Vector((min(v.x for v in bb), min(v.y for v in bb), min(v.z for v in bb)))
    mx = Vector((max(v.x for v in bb), max(v.y for v in bb), max(v.z for v in bb)))
    return mn, mx


if body:
    mn, mx = _bbox(body)
    print(f"DBG Body  x[{mn.x:.2f},{mx.x:.2f}] y[{mn.y:.2f},{mx.y:.2f}] z[{mn.z:.2f},{mx.z:.2f}] "
          f"tri={len(body.data.polygons)}")
if OUT_PATH:
    bpy.ops.export_scene.gltf(filepath=OUT_PATH, export_format="GLB", use_selection=False,
                              export_apply=True, export_yup=True, export_materials="EXPORT")
    print(f"ATELIER_EXPORT_OK {OUT_PATH}")
