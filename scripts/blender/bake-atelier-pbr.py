"""
Bake the realistic PBR set for the Atelier GT's painted body.

  blender -b -P bake-atelier-pbr.py -- <source.glb> <out.glb>

Architecture (deterministic — no shader-pass guesswork):
  1. smart-project UVs
  2. per-vertex signals computed in numpy from mesh data (grime from local height)
  3. real Cycles noise for surface variation
  4. each scalar signal is read back through a faithful EMIT bake (1 sample — EMIT
     reports the shader input exactly, no lighting)
  5. the AO pass (Cycles AO bake) multiplies into the albedo
  6. the normal map is the one true Cycles surface bake (tangent orange-peel)
  7. baseColor + metallicRoughness (ORM: R=1, G=roughness, B=metallic) are composed
     in numpy and written as fresh images — full control over channel layout

Only the Paint material carries the baked maps; every other material bakes black into
the shared images and keeps its flat colour in the exported GLB.
"""

import math
import sys

import bpy
import numpy as np

args = sys.argv[sys.argv.index("--") + 1:]
SRC = args[0]
OUT = args[1]
SIZE = 1024

bpy.ops.object.select_all(action="SELECT")
bpy.ops.object.delete()
bpy.ops.import_scene.gltf(filepath=SRC)

body = bpy.data.objects.get("Body")
assert body is not None, "imported GLB has no Body mesh"
me = body.data

# ---------------------------------------------------------------- UVs
bpy.ops.object.select_all(action="DESELECT")
body.select_set(True)
bpy.context.view_layer.objects.active = body
bpy.ops.object.mode_set(mode="EDIT")
bpy.ops.mesh.select_all(action="SELECT")
bpy.ops.uv.smart_project(angle_limit=math.radians(66), island_margin=0.003)
bpy.ops.object.mode_set(mode="OBJECT")

paint = next((m for m in me.materials if m and m.name == "Paint"), None)
assert paint is not None, "Body has no Paint material"

scene = bpy.context.scene
scene.render.engine = "CYCLES"
scene.cycles.device = "CPU"
bs = scene.render.bake
bs.use_pass_color = True
bs.use_pass_direct = False
bs.use_pass_indirect = False
bs.cage_extrusion = 0.03
bs.max_ray_distance = 0.08
bs.margin = 24


def ensure_uv(mesh):
    if not mesh.uv_layers:
        mesh.uv_layers.new(name="UVMap")
    return mesh.uv_layers.active


ensure_uv(me)

# ---------------------------------------------------------------- per-vertex grime
# Find the local "up" axis: the axis whose span matches the authored body height
# (~0.94 m). The glTF round-trip stores the mesh in Y-up local space, so up is a
# different local axis than in the authoring scene — measure, don't assume.
co = np.array([v.co[:] for v in me.vertices], dtype=np.float64)
spans = co.max(axis=0) - co.min(axis=0)
# The authored body is 0.94 m tall (ground 0.21 .. roof 1.15); the up axis is the one
# whose span matches that (the car's length span is 4+ m, its width ~1.8 m).
cand = np.where((spans > 0.8) & (spans < 1.1))[0]
assert cand.size == 1, f"expected exactly one axis with a ~0.94 m span, got {spans}"
up_axis = int(cand[0])
hmin, hmax = float(co[:, up_axis].min()), float(co[:, up_axis].max())
assert abs(hmin - 0.21) < 0.05 and abs(hmax - 1.15) < 0.05, f"unexpected height range {hmin}..{hmax}"
hmetre = co[:, up_axis]  # local coords already in authored metres
print(f"LOCAL_SPANS {spans} up_axis={up_axis} h={hmin:.3f}..{hmax:.3f}")


def smoothstep(a, b, x):
    t = np.clip((x - a) / (b - a), 0.0, 1.0)
    return t * t * (3 - 2 * t)


# Grime: 1 at the sills (bottom), 0 above the belt line — in real height space.
grime = 1.0 - smoothstep(0.45, 0.85, hmetre)

# Store as a float colour attribute (per-corner).
for attr_name in ("gh_grime",):
    if attr_name in me.color_attributes:
        me.color_attributes.remove(me.color_attributes[attr_name])
attr = me.color_attributes.new(name="gh_grime", type="FLOAT_COLOR", domain="CORNER")
per_loop = np.zeros(len(me.loops), dtype=np.float32)
for t in me.loop_triangles:
    for loop_i in t.loops:
        per_loop[loop_i] = grime[me.loops[loop_i].vertex_index]
# FLOAT_COLOR is 4 floats per corner (RGBA); the signal rides in R.
vals = np.zeros(4 * len(per_loop), dtype=np.float32)
vals[0::4] = per_loop
attr.data.foreach_set("color", vals)

# ---------------------------------------------------------------- bake machinery
nt = paint.node_tree
nodes, links = nt.nodes, nt.links
bsdf = next(n for n in nodes if n.type == "BSDF_PRINCIPLED")
mat_out = next(n for n in nodes if n.type == "OUTPUT_MATERIAL")


def make_target(name, colorspace):
    img = bpy.data.images.new(name, SIZE, SIZE, alpha=False)
    img.colorspace_settings.name = colorspace
    return img


def set_paint_emission(signal):
    """Route a scalar/colour signal into the Paint material's emission for an EMIT bake."""
    em = nodes.get("Emission")
    if em is None:
        em = nodes.new("ShaderNodeEmission")
    for l in list(em.inputs["Color"].links):
        links.remove(l)
    if signal == "grime":
        at = nodes.get("attr_gh")
        if at is None:
            at = nodes.new("ShaderNodeAttribute")
            at.attribute_name = "gh_grime"
        sep = nodes.get("sep_gh")
        if sep is None:
            sep = nodes.new("ShaderNodeSeparateColor")
        comb = nodes.get("comb_gh")
        if comb is None:
            comb = nodes.new("ShaderNodeCombineColor")
        for ch in ("Red", "Green", "Blue"):
            for l in list(comb.inputs[ch].links):
                links.remove(l)
            links.new(sep.outputs[ch], comb.inputs[ch])
        links.new(at.outputs["Color"], sep.inputs["Color"])
        links.new(comb.outputs["Color"], em.inputs["Color"])
    elif signal == "noise":
        nz = nodes.get("bake_noise")
        if nz is None:
            nz = nodes.new("ShaderNodeTexNoise")
            nz.name = "bake_noise"
            nz.inputs["Scale"].default_value = 9.0
            nz.inputs["Detail"].default_value = 4.0
            tc = nodes.get("bake_texco")
            if tc is None:
                tc = nodes.new("ShaderNodeTexCoord")
                tc.name = "bake_texco"
            for l in list(nz.inputs["Vector"].links):
                links.remove(l)
            links.new(tc.outputs["Object"], nz.inputs["Vector"])
        comb = nodes.get("comb_gh")
        if comb is None:
            comb = nodes.new("ShaderNodeCombineColor")
        for ch in ("Red", "Green", "Blue"):
            for l in list(comb.inputs[ch].links):
                links.remove(l)
            links.new(nz.outputs["Fac"], comb.inputs[ch])
        links.new(comb.outputs["Color"], em.inputs["Color"])
    elif signal == "mask":
        em.inputs["Color"].default_value = (1.0, 1.0, 1.0, 1.0)
    # swap the paint output to pure emission
    for l in list(mat_out.inputs["Surface"].links):
        links.remove(l)
    links.new(em.outputs["Emission"], mat_out.inputs["Surface"])


def restore_paint():
    for l in list(mat_out.inputs["Surface"].links):
        links.remove(l)
    links.new(bsdf.outputs["BSDF"], mat_out.inputs["Surface"])


def other_mats_to_black(target=None):
    """Point every non-Paint material at a black emission (and an image target if given)."""
    saved = {}
    for mat in me.materials:
        if mat is None or mat is paint or not mat.use_nodes:
            continue
        mnt = mat.node_tree
        mout = next((n for n in mnt.nodes if n.type == "OUTPUT_MATERIAL"), None)
        if mout is None:
            continue
        orig = next((l.from_node for l in mout.inputs["Surface"].links), None)
        em2 = mnt.nodes.get("blk_emit")
        if em2 is None:
            em2 = mnt.nodes.new("ShaderNodeEmission")
            em2.name = "blk_emit"
            em2.inputs["Color"].default_value = (0.0, 0.0, 0.0, 1.0)
        for l in list(mout.inputs["Surface"].links):
            mnt.links.remove(l)
        mnt.links.new(em2.outputs["Emission"], mout.inputs["Surface"])
        if target is not None:
            n2 = mnt.nodes.get("bake_target")
            if n2 is None:
                n2 = mnt.nodes.new("ShaderNodeTexImage")
                n2.name = "bake_target"
            n2.image = target
        mnt.nodes.active = (mnt.nodes.get("bake_target") or em2)
        saved[mat.name] = orig
    return saved


def restore_others(saved):
    for matname, orig in saved.items():
        mat = bpy.data.materials[matname]
        mnt = mat.node_tree
        mout = next((n for n in mnt.nodes if n.type == "OUTPUT_MATERIAL"), None)
        if mout is None or orig is None:
            continue
        for l in list(mout.inputs["Surface"].links):
            mnt.links.remove(l)
        mnt.links.new(orig.outputs["BSDF"], mout.inputs["Surface"])
        n2 = mnt.nodes.get("bake_target")
        if n2 is not None:
            mnt.nodes.remove(n2)


def run_bake(btype, target, samples):
    n = nodes.new("ShaderNodeTexImage")
    n.image = target
    n.select = True
    nodes.active = n
    scene.cycles.samples = samples
    bpy.ops.object.select_all(action="DESELECT")
    body.select_set(True)
    bpy.context.view_layer.objects.active = body
    bpy.ops.object.bake(type=btype, use_clear=True)
    nodes.remove(n)
    return np.array(target.pixels[:], dtype=np.float32).reshape(SIZE, SIZE, 4)


# ---------------------------------------------------------------- scalar signal bakes
print("BAKE_STAGE grime")
set_paint_emission("grime")
t = make_target("bake_grime", "Non-Color")
saved = other_mats_to_black(t)
grime_map = run_bake("EMIT", t, 1)[:, :, 0]
restore_others(saved)
restore_paint()

print("BAKE_STAGE noise")
set_paint_emission("noise")
t = make_target("bake_noise", "Non-Color")
saved = other_mats_to_black(t)
noise_map = run_bake("EMIT", t, 1)[:, :, 0]
restore_others(saved)
restore_paint()

print("BAKE_STAGE mask")
set_paint_emission("mask")
t = make_target("bake_mask", "Non-Color")
saved = other_mats_to_black(t)
mask_map = run_bake("EMIT", t, 1)[:, :, 0]
restore_others(saved)
restore_paint()
paint_mask = mask_map > 0.5
print("PAINT_TEXELS", int(paint_mask.sum()))

# ---------------------------------------------------------------- AO
print("BAKE_STAGE ao")
ao_target = make_target("bake_ao", "Non-Color")
saved = other_mats_to_black(ao_target)
ao_map = run_bake("AO", ao_target, 48)[:, :, 0]
restore_others(saved)

# ---------------------------------------------------------------- compose (numpy)
u = np.tile(np.linspace(0, 1, SIZE), (SIZE, 1))
v = np.tile(np.linspace(0, 1, SIZE), (SIZE, 1)).T

paint_lin = np.array([0.30, 0.010, 0.025], dtype=np.float32)  # deep red, linear
# base colour: paint, grime darkening toward the sills, AO in the crevices, fine mottle.
albedo = np.zeros((SIZE, SIZE, 4), dtype=np.float32)
for ch in range(3):
    layer = paint_lin[ch] * (1.0 - 0.85 * grime_map) * (1.0 + 0.06 * (noise_map * 2 - 1)) * ao_map
    albedo[:, :, ch] = np.where(paint_mask, np.clip(layer, 0, 1), 0.0)
albedo[:, :, 3] = 1.0
albedo_srgb = np.zeros_like(albedo)
for ch in range(3):
    c = albedo[:, :, ch]
    albedo_srgb[:, :, ch] = np.where(c <= 0.0031308, 12.92 * c, 1.055 * np.power(c, 1 / 2.4) - 0.055)
albedo_srgb[:, :, 3] = 1.0

# roughness: 0.30 base + fine noise + grime, clamped to <= 0.62.
rough = np.clip(0.30 + 0.10 * noise_map + 0.18 * grime_map, 0.0, 0.62)
orm = np.zeros((SIZE, SIZE, 4), dtype=np.float32)
orm[:, :, 0] = 1.0  # occlusion already multiplied into the albedo
orm[:, :, 1] = np.where(paint_mask, rough, 0.0)
orm[:, :, 2] = np.where(paint_mask, 0.72, 0.0)  # metallic paint
orm[:, :, 3] = 1.0

# ---------------------------------------------------------------- normal (orange peel)
# Park the other car parts: the spots in the first normal map were cage rays striking a
# tyre 3 cm from the lower panels. AO ran with the wheels present (their shadowing is real).
others = [o for o in bpy.data.objects if o is not body and o.type == "MESH"]
parked = [(o, o.location[:]) for o in others]
for o, _ in parked:
    o.location.y += 100.0
bpy.context.view_layer.update()
print("BAKE_STAGE normal")
bump = nodes.new("ShaderNodeBump")
bump.inputs["Strength"].default_value = 0.5
bump.inputs["Distance"].default_value = 0.004
peel = nodes.new("ShaderNodeTexNoise")
peel.inputs["Scale"].default_value = 160.0
peel.inputs["Detail"].default_value = 3.0
peel.inputs["Roughness"].default_value = 0.6
tc = nodes.get("bake_texco") or nodes.new("ShaderNodeTexCoord")
for l in list(peel.inputs["Vector"].links):
    links.remove(l)
links.new(tc.outputs["Object"], peel.inputs["Vector"])
links.new(peel.outputs["Fac"], bump.inputs["Height"])
for l in list(bsdf.inputs["Normal"].links):
    links.remove(l)
links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
normal_target = make_target("bake_normal", "Non-Color")
saved = other_mats_to_black(normal_target)
norm = run_bake("NORMAL", normal_target, 16)
restore_others(saved)
for o, loc in parked:
    o.location = loc
bpy.context.view_layer.update()
# clear non-paint texels to flat normal so they never perturb anything
norm[~paint_mask] = np.array([0.5, 0.5, 1.0, 1.0], dtype=np.float32)

# Outlier cleanup: a tangent normal deviating > 0.15 from its 5x5 neighbourhood is a ray
# artefact (degenerate tangent frame or a stray hit) — replace it with the local average.
def _box(a, k=2):
    out = a.copy()
    for ch in range(3):
        c = a[:, :, ch]
        acc = np.zeros_like(c)
        n = np.zeros_like(c)
        for dy in range(-k, k + 1):
            for dx in range(-k, k + 1):
                acc += np.roll(np.roll(c, dy, axis=0), dx, axis=1)
                n += 1
        out[:, :, ch] = acc / (2 * k + 1) ** 2
    return out

blur = _box(norm[:, :, :3])
dev = np.abs(norm[:, :, :3] - blur).max(axis=2)
bad = dev > 0.15
norm[bad, 0:3] = blur[bad, 0:3]
norm[bad, 3] = 1.0
# Second pass: a valid tangent-space normal points outward (B >= ~0.7). Spots with a
# collapsed B are degenerate-tangent artefacts at island edges; the deviation test above
# misses them inside small clusters, so use the physical invariant instead.
blur = _box(norm[:, :, :3])
bad2 = (norm[:, :, 2] < 0.6) & paint_mask
norm[bad2, 0:3] = blur[bad2, 0:3]
norm[bad2, 3] = 1.0
print(f"NORMAL_OUTLIERS {int(bad.sum())} {int(bad2.sum())}")

# ---------------------------------------------------------------- write final images
def write_final(name, pixels, colorspace):
    img = bpy.data.images.get(name)
    if img is not None:
        bpy.data.images.remove(img)
    img = bpy.data.images.new(name, SIZE, SIZE, alpha=False)
    img.colorspace_settings.name = colorspace
    img.pixels[:] = pixels.ravel()
    img.update()
    return img


color_img = write_final("atelier_baseColor", albedo_srgb, "sRGB")
orm_img = write_final("atelier_metallicRoughness", orm, "Non-Color")
normal_img = write_final("atelier_normal", norm, "Non-Color")
for stale in ("bake_grime", "bake_noise", "bake_mask", "bake_ao", "bake_normal"):
    img = bpy.data.images.get(stale)
    if img is not None:
        bpy.data.images.remove(img)

# ---------------------------------------------------------------- wire into Paint
for l in list(bsdf.inputs["Base Color"].links):
    links.remove(l)
for l in list(bsdf.inputs["Roughness"].links):
    links.remove(l)
for l in list(bsdf.inputs["Normal"].links):
    links.remove(l)
bsdf.inputs["Metallic"].default_value = 1.0  # carried by the ORM B channel

c_node = nodes.new("ShaderNodeTexImage")
c_node.image = color_img
links.new(c_node.outputs["Color"], bsdf.inputs["Base Color"])
o_node = nodes.new("ShaderNodeTexImage")
o_node.image = orm_img
sep2 = nodes.new("ShaderNodeSeparateColor")
links.new(o_node.outputs["Color"], sep2.inputs["Color"])
links.new(sep2.outputs["Green"], bsdf.inputs["Roughness"])
links.new(sep2.outputs["Blue"], bsdf.inputs["Metallic"])
n_node = nodes.new("ShaderNodeTexImage")
n_node.image = normal_img
nmap = nodes.new("ShaderNodeNormalMap")
links.new(n_node.outputs["Color"], nmap.inputs["Color"])
links.new(nmap.outputs["Normal"], bsdf.inputs["Normal"])

bpy.ops.export_scene.gltf(filepath=OUT, export_format="GLB", use_selection=False,
                          export_apply=True, export_yup=True, export_materials="EXPORT")
print(f"BAKE_EXPORT_OK {OUT}")
