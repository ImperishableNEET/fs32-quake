# Quake for Field Station 32

On Windows, extract **FS32-Quake-Shareware-Windows.zip** and run **Play Quake Shareware.cmd**. Quake 1.06 shareware is selected automatically. The first run downloads and verifies id's original complete shareware archive from [Gamers.org](https://www.gamers.org/pub/idgames/idstuff/quake/quake106.zip). The launcher caches that archive locally. If you have the original `quake106.zip` already, place it in the launcher's `support` folder for offline setup. Select a starting map, then press **Play**.

To use your own Quake data, open **FS32 Quake.html** in Firefox, choose the original DOS Quake `id1/pak0.pak`, select Introduction or The Slipgate Complex, then press Play. Include the original `pak1.pak` alongside `pak0.pak` for registered content. The launcher runs from disk and reads selected files into browser memory. The game data remains external. Refresh to change the starting map.

WASD moves. Q and R turn left and right. The left and right arrows also turn. Page Down looks up, Z and Delete look down, and End recenters. Left click or Ctrl fires, right click moves forward, Space jumps, and Esc opens the menu. Click the display to capture the mouse. Quake's console is available on the backtick key.

Press E while facing a nearby hand-operated button or a touchable door. The local port traces from the player's eyes and invokes the brush's original touch handler. Keys, floorplates, remote triggers and shootable switches retain Quake's original rules.

Quake blood impacts and flying gibs shed extra droplets. Droplets can strike static level geometry and leave directional stains on walls, floors, and ceilings. Floor impacts spread into pools. Narrow runs travel down walls and feed pools when they reach a solid floor or ledge. Overlapping droplets fill in the edges of a stain on the same level face. The software renderer shades each affected texel once using the underlying lit texture. Enter `fs32_blood 0` for the stock particles, or `fs32_blood 1` to restore the enhanced effects.

## Implementation

The original WinQuake BSP, span renderer, QuakeC interpreter, physics, menus and weapon logic run as host WebAssembly through Gregory Maynard-Hoare's Qwasm SDL2 port. The video driver passes its original 320 × 200 byte framebuffer and 768-byte current RGB palette directly to the shared FS32 FieldDevices indexed display. The display expands to 320 × 240 for 4:3 presentation. SDL handles host keyboard, mouse and sound. Qwasm uses IndexedDB for save storage, whose persistence depends on the browser and origin. This launcher uses the FS32 video device directly and does not boot cartridge firmware or run game logic on a guest CPU.

The native mixer keeps Quake's positional panning and uses its BSP collision hull to soften and darken individual voices behind walls. In local play, solid moving brushes such as doors also contribute. Left, right and ceiling probes add short filtered stereo reflections from nearby surfaces, using the original effects from the PAK. Enter `fs32_acoustics 0` in the console to use the original mixer, or `fs32_acoustics 1` to re-enable the effects.

[Qwasm pinned engine source](https://github.com/GMH-Code/Qwasm/tree/f56b5e71e4be8effede29bae1785a5306dcc0249) · [id Software original source and asset terms](https://github.com/id-Software/Quake) · [Emscripten SDK](https://github.com/emscripten-core/emsdk)

## Build

With Python 3 and an activated Emscripten 3.1.64 environment, run these commands here.

```sh
python build.py
python portable.py
```

The included Qwasm engine source comes from commit `f56b5e71e4be8effede29bae1785a5306dcc0249`. The build checks its digest, applies the FS32 input, video and mixer changes in a temporary directory, then compiles with SDL2. You can also pass a Git checkout at that commit to `build.py`. The portable builder embeds the generated engine and the included FS32 video implementation.

The integrated port is distributed under GPL version 2. The original engine source retains its upstream GPLv2-or-later notices. See [COPYING.txt](COPYING.txt). The standalone display source retains its [MIT license](LICENSE-FS32). The [runtime notices](notices/) cover Emscripten 3.1.64 and its musl and LLVM runtime components, and SDL 2.28.4. Bring your own Quake PAK files for the original maps, music and sound effects.

## Verification

```sh
python -m pip install playwright
python -m playwright install firefox
python verify.py /path/to/id1/pak0.pak
```

The test opens the portable file in a fresh Firefox context per map. It checks the engine's actual loaded BSP name, the number of distinct indices in FS32 front VRAM, movement of the player entity and ammunition use after firing. It used a private extraction of Quake 1.06 shareware with PAK SHA-256 `35a9c55e5e5a284a159ad2a62e0e8def23d829561fe2f54eb402dbc0a9a946af`. [Original shareware distribution mirror](https://www.gamers.org/pub/idgames/idstuff/quake/quake106.zip)

The two shareware maps were also checked with the spatial mixer enabled. A Firefox Web Audio probe captured nonzero stereo output in The Slipgate Complex with the mixer enabled and disabled. Physical playback, save restoration, registered levels and a full level playthrough have not been verified.
