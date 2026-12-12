"""Build the pinned software Quake engine using Emscripten 3.1.64."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
REV = "f56b5e71e4be8effede29bae1785a5306dcc0249"
URL = "https://github.com/GMH-Code/Qwasm.git"


def patch_acoustics(game):
    header = game / "sound.h"
    code = header.read_text()
    code = code.replace("} channel_t;", """    qboolean fs32_blocked;
    int fs32_filter, fs32_mix, fs32_send[3];
} channel_t;

qboolean FS32_AcousticsActive(void);
void FS32_PaintSpatialChannel(channel_t *ch, sfxcache_t *sc, int count,
                              portable_samplepair_t *paint, int offset);
void FS32_PaintAcousticRoom(portable_samplepair_t *paint, int count);""", 1)
    header.write_text(code)

    driver = game / "snd_dma.c"
    code = driver.read_text()
    code = code.replace("void S_Update_();", '#include "fs32_acoustics.inc"\n\nvoid S_Update_();', 1)
    code = code.replace("Cvar_RegisterVariable(&snd_show);",
                        "Cvar_RegisterVariable(&snd_show);\n\tCvar_RegisterVariable(&fs32_acoustics);", 1)
    code = code.replace("vec_t lscale, rscale, scale;", "vec_t lscale, rscale, scale, distance;", 1)
    code = code.replace("ch->rightvol = ch->master_vol;\n\t\treturn;",
                        "ch->rightvol = ch->master_vol;\n\t\tFS32_SpatializeAcoustics(ch, 0, 0);\n\t\treturn;", 1)
    code = code.replace("dist = VectorNormalize(source_vec) * ch->dist_mult;",
                        "distance = VectorNormalize(source_vec);\n\tdist = distance * ch->dist_mult;", 1)
    code = code.replace("ch->leftvol = 0;\n}","ch->leftvol = 0;\n\tFS32_SpatializeAcoustics(ch, distance, dot);\n}", 1)
    code = code.replace("void S_ClearBuffer (void)\n{",
                        "void S_ClearBuffer (void)\n{\n\tFS32_ClearAcoustics();", 1)
    code = code.replace("S_UpdateAmbientSounds ();", "S_UpdateAmbientSounds ();\n\tFS32_UpdateAcousticRoom();", 1)
    code = code.replace("if (i >= MAX_DYNAMIC_CHANNELS + NUM_AMBIENTS)",
                        "if (!fs32_acoustic_active && i >= MAX_DYNAMIC_CHANNELS + NUM_AMBIENTS)", 1)
    driver.write_text(code)

    mixer = game / "snd_mix.c"
    code = mixer.read_text()
    code = code.replace("if (sc->width == 1)\n\t\t\t\t\t\tSND_PaintChannelFrom8",
                        """if (i >= NUM_AMBIENTS && FS32_AcousticsActive())
                    {
                        int offset = ltime - paintedtime;
                        FS32_PaintSpatialChannel(ch, sc, count, paintbuffer + offset, offset);
                    }
                    else if (sc->width == 1)
                        SND_PaintChannelFrom8""", 1)
    code = code.replace("// transfer out according to DMA format\n",
                        "if (FS32_AcousticsActive())\n\t\t\tFS32_PaintAcousticRoom(paintbuffer, end - paintedtime);\n\n"
                        "\t// transfer out according to DMA format\n", 1)
    mixer.write_text(code)
    shutil.copyfile(HERE / "acoustics.c", game / "fs32_acoustics.inc")


SOURCE_SHA256 = "c3d915700b3f082824abd57db71d5939593814c20402cb757d3db291251cad87"


def build(source, emcc):
    with tempfile.TemporaryDirectory(prefix="fs32quake-") as work:
        root = Path(work)
        if source.is_file():
            if hashlib.sha256(source.read_bytes()).hexdigest() != SOURCE_SHA256:
                raise ValueError("Expected the included Qwasm source archive")
            shutil.unpack_archive(source, root)
        else:
            if subprocess.check_output(["git", "-C", source, "rev-parse", "HEAD"], text=True).strip() != REV:
                raise ValueError("Expected Qwasm " + REV)
            archive = root / "src.zip"
            subprocess.run(["git", "-C", source, "archive", "-o", str(archive), REV], check=True)
            shutil.unpack_archive(archive, root)
        game = root / "WinQuake"
        patch_acoustics(game)
        particles = game / "r_part.c"
        code = particles.read_text()
        for anchor, addition in (
            ("void R_InitParticles (void)", '#include "fs32_blood.inc"\n\nvoid R_InitParticles (void)'),
            ('i = COM_CheckParm ("-particles");', 'Cvar_RegisterVariable(&fs32_blood);\n\tCmd_AddCommand("fs32_bloodstats", BloodStats);\n\ti = COM_CheckParm ("-particles");'),
            ("void R_ClearParticles (void)\n{", "void R_ClearParticles (void)\n{\n\tBloodClear();"),
            ("R_RunParticleEffect (org, dir, color, count);", "if (color == 73 && count != 1024) BloodHit(org,dir,4+(count>32 ? 16 : count/2));\n\tR_RunParticleEffect (org, dir, color, count);"),
            ("while (len > 0)", "if ((type == 2 || type == 4) && len > 1) BloodHit(start,vec,type==2 ? 2 : 1);\n\twhile (len > 0)"),
            ("VectorCopy (vpn, r_ppn);", "VectorCopy (vpn, r_ppn);\n\tBloodFrame();"),
        ):
            if code.count(anchor) != 1:
                raise ValueError(anchor)
            code = code.replace(anchor, addition)
        particles.write_text(code)
        shutil.copyfile(HERE / "blood.c", game / "fs32_blood.inc")
        cache = game / "d_surf.c"
        cache.write_text(cache.read_text().replace("R_DrawSurface ();", "R_DrawSurface ();\n\textern void FS32_BloodSurface(void);\n\tFS32_BloodSurface();"))
        host = game / "host_cmd.c"
        host_code = host.read_text()
        init = host_code.index("void Host_InitCommands (void)")
        use_command = r"""
unsigned fs32_use_count;

// Reach the touch handler of a visible, nearby hand-operated brush.
// Preserve QuakeC's key, debounce and one-shot rules by calling touch.
static void Host_FS32Use_f (void)
{
    edict_t *player, *target;
    vec3_t eye, forward, end;
    trace_t trace;
    const char *classname;
    int old_self, old_other;
    float old_time;

    if (cmd_source != src_command || !sv.active || svs.maxclients != 1 ||
        !svs.clients[0].active || !svs.clients[0].spawned)
        return;
    player = svs.clients[0].edict;
    if (player->v.health <= 0)
        return;
    VectorAdd(player->v.origin, player->v.view_ofs, eye);
    AngleVectors(cl.viewangles, forward, NULL, NULL);
    VectorMA(eye, 48, forward, end);
    trace = SV_Move(eye, vec3_origin, vec3_origin, end, MOVE_NORMAL, player);
    target = trace.ent;
    if (!target || trace.startsolid || target->v.solid != SOLID_BSP ||
        !target->v.touch || target->v.takedamage)
        return;
    classname = pr_strings + target->v.classname;
    if (strcmp(classname, "func_button") && strcmp(classname, "func_door"))
        return;

    old_self = pr_global_struct->self;
    old_other = pr_global_struct->other;
    old_time = pr_global_struct->time;
    pr_global_struct->self = EDICT_TO_PROG(target);
    pr_global_struct->other = EDICT_TO_PROG(player);
    pr_global_struct->time = sv.time;
    PR_ExecuteProgram(target->v.touch);
    pr_global_struct->self = old_self;
    pr_global_struct->other = old_other;
    pr_global_struct->time = old_time;
    ++fs32_use_count;
}

"""
        host_code = host_code[:init] + use_command + host_code[init:]
        host_code = host_code.replace('Cmd_AddCommand ("status", Host_Status_f);',
                                      'Cmd_AddCommand ("status", Host_Status_f);\n'
                                      '\tCmd_AddCommand ("fs32_use", Host_FS32Use_f);', 1)
        host.write_text(host_code)
        client = game / "cl_input.c"
        client_code = client.read_text()
        client_code = client_code.replace('void CL_BaseMove (usercmd_t *cmd)', """
static float pad_side, pad_forward, pad_yaw, pad_pitch;

void FS32_SetPadAxes(float side, float forward, float yaw, float pitch)
{
    pad_side = side;
    pad_forward = forward;
    pad_yaw = yaw;
    pad_pitch = pitch;
}

void CL_BaseMove (usercmd_t *cmd)""", 1)
        client_code = client_code.replace('// adjust for speed key', """// Apply analog movement before the existing run modifier.
    if (key_dest == key_game) {
        cmd->sidemove += pad_side * cl_sidespeed.value;
        cmd->forwardmove += pad_forward * (pad_forward < 0 ? cl_backspeed.value : cl_forwardspeed.value);
        cl.viewangles[YAW] = anglemod(cl.viewangles[YAW] - pad_yaw * cl_yawspeed.value * host_frametime);
        if (pad_pitch != 0) {
            V_StopPitchDrift();
            cl.viewangles[PITCH] += pad_pitch * cl_pitchspeed.value * host_frametime;
            if (cl.viewangles[PITCH] > 80) cl.viewangles[PITCH] = 80;
            if (cl.viewangles[PITCH] < -70) cl.viewangles[PITCH] = -70;
        }
    }
// adjust for speed key""", 1)
        client.write_text(client_code)
        vid = game / "vid_sdl.c"
        code = vid.read_text()
        code += r"""
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE void fs32_mouse_button(int button, int pressed)
{
    if (button >= 0 && button <= 2)
        Key_Event(K_MOUSE1 + button, pressed != 0);
}

EMSCRIPTEN_KEEPALIVE void fs32_mouse_motion(float dx, float dy)
{
    mouse_x += dx;
    mouse_y += dy;
}

extern void FS32_SetPadAxes(float side, float forward, float yaw, float pitch);

EMSCRIPTEN_KEEPALIVE void fs32_pad_axes(float side, float forward, float yaw, float pitch)
{
    FS32_SetPadAxes(side, forward, yaw, pitch);
}

EMSCRIPTEN_KEEPALIVE int fs32_pad_mode(void)
{
    return key_dest == key_game;
}

EMSCRIPTEN_KEEPALIVE void fs32_pad_key(int key, int pressed)
{
    Key_Event(key, pressed != 0);
}

EMSCRIPTEN_KEEPALIVE void fs32_pad_cycle(int direction)
{
    const int weapons[] = {IT_AXE, IT_SHOTGUN, IT_SUPER_SHOTGUN, IT_NAILGUN,
                          IT_SUPER_NAILGUN, IT_GRENADE_LAUNCHER, IT_ROCKET_LAUNCHER, IT_LIGHTNING};
    int current, offset;
    char command[16];
    if (key_dest != key_game) return;
    for (current = 0; current < 8; ++current)
        if (weapons[current] == cl.stats[STAT_ACTIVEWEAPON]) break;
    for (offset = 1; offset < 8; ++offset) {
        const int slot = (current + 8 + offset * direction) % 8;
        if (cl.items & weapons[slot]) {
            snprintf(command, sizeof command, "impulse %d\n", slot + 1);
            Cbuf_AddText(command);
            return;
        }
    }
}
#endif
"""
        start = code.index('            case SDL_MOUSEMOTION:')
        end = code.index('            case SDL_MOUSEWHEEL:', start)
        code = code[:start] + code[end:]
        start = code.index('    int i;', code.index('void IN_Commands (void)'))
        end = code.index('\n}', start)
        code = code[:start] + '    // The browser player forwards button transitions directly.\n' + code[end:]
        code = code.replace("void    VID_SetPalette", "static byte fs32_palette[768];\nvoid    VID_SetPalette")
        start = code.index("    int i;", code.index("d_15to8table[i]=k;"))
        end = code.index("#endif", start)
        code = code[:start] + "    memcpy(fs32_palette, palette, 768);\n" + code[end:]
        start = code.index("    renderer = SDL_CreateRenderer(")
        end = code.index("    SDL_SetWindowTitle", start)
        code = code[:start] + "    VID_SetPalette(palette);\n" + code[end:]
        start = code.index("    vrect_t *rect;", code.index("void    VID_Update"))
        end = code.index("\n}", start)
        code = code[:start] + """    extern unsigned fs32_use_count;
    extern qboolean sb_showscores;
    EM_ASM({
        Module.presentIndexed(HEAPU8.subarray($0, $0 + 64000),
                              HEAPU8.subarray($1, $1 + 768),
                              $2 ? UTF8ToString($2) : "", $3, $4, $5, $6, $7, $8, $9, $10);
    }, vid.buffer, fs32_palette, cl.worldmodel ? cl.worldmodel->name : NULL,
       cl_entities[cl.viewentity].origin[0], cl_entities[cl.viewentity].origin[1],
       cl_entities[cl.viewentity].origin[2], cl.stats[STAT_AMMO], cl.viewangles[YAW],
       cl.viewangles[PITCH], fs32_use_count, sb_showscores);""" + code[end:]
        vid.write_text(code)
        make = (game / "Makefile.emscripten").read_text()
        files = [m for m in re.findall(r"^[ \t]*([a-z_0-9]+\.c)\b", make, re.M) if not m.startswith("gl_")]
        command = [emcc, *files, "-O1", "-ffast-math", "-DSDL", "-Wno-implicit-function-declaration",
                   "-Wno-int-conversion", "-sUSE_SDL=2", "-sINITIAL_MEMORY=64MB", "-sSTACK_SIZE=2MB",
                   "-sALLOW_MEMORY_GROWTH", "-lidbfs.js", "-sEXPORTED_RUNTIME_METHODS=FS",
                   "-o", str(root / "quake.js")]
        subprocess.run(command, cwd=game, check=True)
        for name in ("quake.js", "quake.wasm"):
            shutil.copyfile(root / name, HERE / name)
        shutil.copyfile(root / "gnu.txt", HERE / "COPYING.txt")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", nargs="?", type=Path, default=HERE / "Qwasm-engine-source.zip",
                        help="Included source archive or Qwasm checkout at the documented revision")
    parser.add_argument("--emcc", default="emcc.bat" if os.name == "nt" else "emcc")
    args = parser.parse_args()
    build(args.source.resolve(), args.emcc)


