"""Cycles hero preview of an exported vehicle GLB.

  blender -b -P render-preview.py -- <glb> <out.png> [width height samples]
"""

import sys

import bpy

args = sys.argv[sys.argv.index("--") + 1:]
GLB = args[0]
OUT = args[1]
WIDTH = int(args[2]) if len(args) > 2 else 1280
HEIGHT = int(args[3]) if len(args) > 3 else 800
SAMPLES = int(args[4]) if len(args) > 4 else 64

# clean scene
bpy.ops.object.select_all(action="SELECT")
bpy.ops.object.delete()

bpy.ops.import_scene.gltf(filepath=GLB)

# ground
bpy.ops.mesh.primitive_plane_add(size=60, location=(0, 0, 0))
ground = bpy.context.active_object
gmat = bpy.data.materials.new("Ground")
gmat.use_nodes = True
gb = gmat.node_tree.nodes["Principled BSDF"]
gb.inputs["Base Color"].default_value = (0.045, 0.047, 0.05, 1.0)
gb.inputs["Roughness"].default_value = 0.85
ground.data.materials.append(gmat)

# sky + sun
world = bpy.data.worlds.new("PreviewWorld")
bpy.context.scene.world = world
world.use_nodes = True
wn = world.node_tree
bg = wn.nodes["Background"]
sky = wn.nodes.new("ShaderNodeTexSky")
sky.sky_type = "NISHITA"
sky.sun_elevation = 0.9
sky.sun_rotation = 2.1
sky.sun_intensity = 0.35
sky.altitude = 500
wn.links.new(sky.outputs["Color"], bg.inputs["Color"])
bg.inputs["Strength"].default_value = 0.35

bpy.ops.object.light_add(type="SUN", location=(0, 0, 8))
sun = bpy.context.active_object
sun.name = "Sun"
sun.data.energy = 3.5
sun.data.angle = 0.02
sun.rotation_euler = (0.9, 0.0, 2.1)

# key area light for paint reflections
bpy.ops.object.light_add(type="AREA", location=(4.5, 4.0, 1.5))
key = bpy.context.active_object
key.name = "Key"
key.data.energy = 900
key.data.size = 6
key.rotation_euler = (0.7, 0.4, -0.7)

# camera — three-quarter front
bpy.ops.object.camera_add(location=(0, 0, 0))
cam = bpy.context.active_object
cam.name = "Cam"
cam.data.lens = 45
# glTF Y-up → Blender Z-up flips the forward axis: the car's nose (game -Z) faces +Y here.
cam.location = (3.4, 5.0, 0.75)
# aim at the car centre
from mathutils import Vector

target = Vector((0, 0.0, 0.45))
direction = target - cam.location
cam.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
bpy.context.scene.camera = cam

scene = bpy.context.scene
scene.render.engine = "CYCLES"
scene.cycles.device = "CPU"
scene.cycles.samples = SAMPLES
scene.cycles.use_denoising = False  # Debian build lacks OIDN
scene.render.resolution_x = WIDTH
scene.render.resolution_y = HEIGHT
scene.render.film_transparent = False
scene.view_settings.view_transform = "AgX"
scene.view_settings.look = "AgX - Base Contrast"

scene.render.filepath = OUT
bpy.ops.render.render(write_still=True)
print(f"PREVIEW_OK {OUT}")
