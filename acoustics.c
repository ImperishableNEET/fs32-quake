/* Geometry-driven spatial cues for the FS32 Quake software mixer.
 * This file is compiled through snd_dma.c. It uses Quake's normal sound
 * channels and original sample data.
 */

#define FS32_REFLECTION_RANGE 256
#define FS32_REFLECTION_BUFFER 4096
#define FS32_ACOUSTIC_ONE 256

cvar_t fs32_acoustics = {"fs32_acoustics", "1", true};

static portable_samplepair_t fs32_reflection[FS32_REFLECTION_BUFFER];
static int fs32_delays[3], fs32_returns[3];
static int fs32_return_filter[2];
static unsigned fs32_reflection_cursor;
static qboolean fs32_acoustic_active;
static model_t *fs32_acoustic_world;

static trace_t FS32_AcousticTrace(vec3_t start, vec3_t end, int source)
{
    trace_t trace;
    hull_t *hull = cl.worldmodel->hulls;

    // The local server can also test brush doors and lifts in their current positions.
    if (sv.active && sv.worldmodel == cl.worldmodel)
        return SV_Move(start, vec3_origin, vec3_origin, end, MOVE_NOMONSTERS,
                       source > 0 && source < sv.num_edicts ? EDICT_NUM(source) : NULL);

    memset(&trace, 0, sizeof trace);
    trace.allsolid = true;
    trace.fraction = 1;
    SV_RecursiveHullCheck(hull, hull->firstclipnode, 0, 1, start, end, &trace);
    return trace;
}

void FS32_ClearAcoustics(void)
{
    memset(fs32_reflection, 0, sizeof fs32_reflection);
    memset(fs32_delays, 0, sizeof fs32_delays);
    memset(fs32_returns, 0, sizeof fs32_returns);
    memset(fs32_return_filter, 0, sizeof fs32_return_filter);
    fs32_reflection_cursor = 0;
}

static void FS32_UpdateAcousticRoom(void)
{
    int surface;
    vec3_t end;
    trace_t trace;
    qboolean active = fs32_acoustics.value && cl.worldmodel && shm->channels == 2;

    if (active != fs32_acoustic_active || cl.worldmodel != fs32_acoustic_world)
        FS32_ClearAcoustics();
    fs32_acoustic_active = active;
    fs32_acoustic_world = cl.worldmodel;
    if (!active)
        return;

    for (surface = 0; surface < 3; ++surface)
    {
        if (surface == 2)
        {
            VectorCopy(listener_origin, end);
            end[2] += FS32_REFLECTION_RANGE;
        }
        else
            VectorMA(listener_origin, surface == 0 ? -FS32_REFLECTION_RANGE : FS32_REFLECTION_RANGE,
                     listener_right, end);

        trace = FS32_AcousticTrace(listener_origin, end, 0);
        fs32_returns[surface] = 0;
        if (trace.startsolid || trace.fraction >= 1)
            continue;

        // Keep a short first return. Near surfaces stay distinct without
        // creating a prominent slap in small corridors.
        fs32_delays[surface] = (int)(shm->speed * (0.009f + 0.046f * trace.fraction));
        if (fs32_delays[surface] > FS32_REFLECTION_BUFFER - 512)
            fs32_delays[surface] = FS32_REFLECTION_BUFFER - 512;
        fs32_returns[surface] = (int)((surface == 2 ? 19 : 34) * (1 - trace.fraction));
    }
}

static void FS32_SpatializeAcoustics(channel_t *ch, float distance, float side)
{
    vec3_t end;
    trace_t trace;
    int surface;

    ch->fs32_blocked = false;
    memset(ch->fs32_send, 0, sizeof ch->fs32_send);
    if (!fs32_acoustic_active || (!ch->leftvol && !ch->rightvol))
        return;

    if (ch->entnum != cl.viewentity && ch->dist_mult > 0 && distance > 12)
    {
        // Leave a little tolerance around sources authored against a surface.
        VectorSubtract(listener_origin, ch->origin, end);
        VectorMA(ch->origin, 6.0f / distance, end, end);
        trace = FS32_AcousticTrace(listener_origin, end, ch->entnum);
        ch->fs32_blocked = !trace.startsolid && trace.fraction < 1;
    }
    if (ch->entchannel == -1)
        return;

    for (surface = 0; surface < 3; ++surface)
    {
        float spread = surface == 0 ? 0.78f - 0.22f * side
                     : surface == 1 ? 0.78f + 0.22f * side : 1.0f;
        ch->fs32_send[surface] = (int)(fs32_returns[surface] * spread);
    }
}

qboolean FS32_AcousticsActive(void)
{
    return fs32_acoustic_active;
}

void FS32_PaintSpatialChannel(channel_t *ch, sfxcache_t *sc, int count,
                              portable_samplepair_t *paint, int offset)
{
    int i, surface, data, direct, energy, delayed, index;
    int left = ch->leftvol, right = ch->rightvol;
    int target = ch->fs32_blocked ? 150 : 0;
    int master = (left + right) / 2;
    const signed char *sfx8 = (const signed char *)sc->data + ch->pos;
    const signed short *sfx16 = (const signed short *)sc->data;

    if (sc->width == 1)
    {
        // Preserve WinQuake's gain quantization and ceiling for 8-bit sources.
        left = (left > 255 ? 255 : left) & ~7;
        right = (right > 255 ? 255 : right) & ~7;
        master = (left + right) / 2;
    }
    for (i = 0; i < count; ++i)
    {
        data = sc->width == 1 ? sfx8[i] * 256 : sfx16[ch->pos + i];
        ch->fs32_filter += (data - ch->fs32_filter) * 77 / FS32_ACOUSTIC_ONE;
        ch->fs32_mix += (target > ch->fs32_mix) - (target < ch->fs32_mix);
        direct = data + (ch->fs32_filter - data) * ch->fs32_mix / 180;
        direct = direct * (FS32_ACOUSTIC_ONE - ch->fs32_mix / 2) / FS32_ACOUSTIC_ONE;
        paint[i].left += (direct * left) >> 8;
        paint[i].right += (direct * right) >> 8;

        // Send a darker copy of the voice to the surface that returns it.
        energy = (ch->fs32_filter * master) >> 8;
        energy = energy * (FS32_ACOUSTIC_ONE - ch->fs32_mix) / FS32_ACOUSTIC_ONE;
        for (surface = 0; surface < 3; ++surface)
        {
            delayed = energy * ch->fs32_send[surface] / FS32_ACOUSTIC_ONE;
            if (!delayed)
                continue;
            index = (fs32_reflection_cursor + offset + i + fs32_delays[surface])
                    & (FS32_REFLECTION_BUFFER - 1);
            fs32_reflection[index].left += surface == 0 ? delayed : delayed / 3;
            fs32_reflection[index].right += surface == 1 ? delayed : delayed / 3;
        }
    }
    ch->pos += count;
}

void FS32_PaintAcousticRoom(portable_samplepair_t *paint, int count)
{
    int i;
    for (i = 0; i < count; ++i)
    {
        portable_samplepair_t *sample = &fs32_reflection[fs32_reflection_cursor];
        fs32_return_filter[0] += (sample->left - fs32_return_filter[0]) * 44 / FS32_ACOUSTIC_ONE;
        fs32_return_filter[1] += (sample->right - fs32_return_filter[1]) * 44 / FS32_ACOUSTIC_ONE;
        paint[i].left += fs32_return_filter[0];
        paint[i].right += fs32_return_filter[1];
        sample->left = sample->right = 0;
        fs32_reflection_cursor = (fs32_reflection_cursor + 1) & (FS32_REFLECTION_BUFFER - 1);
    }
}
