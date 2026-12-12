#include "d_local.h"
// Client-only ballistic spray and texture-space stains for the WinQuake renderer.
static cvar_t fs32_blood = {"fs32_blood","1",true};
static struct blood_drop {
    vec3_t pos, vel;
    double expires;
} spray[96];
static struct blood_mark {
    msurface_t *face;
    float s,t,ds,dt,length,width;
    unsigned seed;
    float pool_growth;
} marks[192];
static unsigned next_drop, next_mark, visible_marks, blood_rng;
static double blood_time;
static unsigned joined_samples, pools, transfers;
static double next_flow_step;
static struct blood_run {
    vec3_t pos, normal;
    int remaining;
} runs[24];
static unsigned next_run;
// Texture animation and dynamic lights rebuild many clean faces each frame.
static unsigned char occupied[256];
static unsigned BloodBucket(const msurface_t *face) {
    return ((size_t)face >> 5) & 255;
}

static float BloodRandom(void) {
    blood_rng = blood_rng*1664525u + 1013904223u;
    return (blood_rng >> 8)*(1.0f/16777216.0f);
}

static void BloodClear(void) {
    memset(marks,0,sizeof(marks));
    memset(occupied,0,sizeof(occupied));
    memset(spray,0,sizeof(spray));
    next_drop=next_mark=visible_marks=0;
    blood_rng=135791u;
    blood_time=-1;
    joined_samples=pools=transfers=next_run=0;
    next_flow_step=0;
    memset(runs,0,sizeof(runs));
}

static void BloodStats(void) {
    Con_Printf("FS32 blood: %u drops, %u surface hits, %u cached marks, %u overlapping samples, %u pools, %u floor transfers\n",
               next_drop,next_mark,visible_marks,joined_samples,pools,transfers);
}

static void BloodHit(vec3_t org, vec3_t dir, int count) {
    if (!fs32_blood.value || !cl.worldmodel) return;
    vec3_t axis;
    VectorCopy(dir,axis);
    VectorNormalize(axis);
    for (int i=0; i<count; ++i) {
        struct blood_drop *d=&spray[next_drop++ % 96];
        VectorCopy(org,d->pos);
        float speed=50+BloodRandom()*170;
        for (int j=0;j<3;++j)
            d->vel[j]=speed*axis[j]+(BloodRandom()-.5f)*180;
        d->vel[2]+=35;
        d->expires=cl.time+1.4;
    }
}

static void BloodDirty(msurface_t *s) {
    if (s) for (int i=0;i<MIPLEVELS;++i)
        if (s->cachespots[i]) s->cachespots[i]->dlight=1;
}

static struct blood_mark *BloodDeposit(trace_t *hit,vec3_t vel) {
    mleaf_t *leaf=Mod_PointInLeaf(hit->endpos,cl.worldmodel);
    for (int i=0;i<leaf->nummarksurfaces;++i) {
        msurface_t *s=leaf->firstmarksurface[i];
        if (s->flags & SURF_DRAWTILED) continue;
        float facing=DotProduct(s->plane->normal,hit->plane.normal);
        if (s->flags & SURF_PLANEBACK) facing=-facing;
        if (facing<.99f || fabs(DotProduct(s->plane->normal,hit->endpos)-s->plane->dist)>1) continue;
        float uv[2], v[2];
        for (int j=0;j<2;++j) {
            float *row=s->texinfo->vecs[j];
            uv[j]=DotProduct(hit->endpos,row)+row[3]-s->texturemins[j];
            v[j]=DotProduct(vel,row);
        }
        if (uv[0]<0 || uv[1]<0 || uv[0]>=s->extents[0] || uv[1]>=s->extents[1]) continue;
        // Coplanar faces may have overlapping texture bounds. Test the convex
        // winding before assigning this impact to a particular BSP face.
        int side=0, edge;
        for (edge=0;edge<s->numedges;++edge) {
            int e=cl.worldmodel->surfedges[s->firstedge+edge];
            medge_t *line=&cl.worldmodel->edges[abs(e)];
            float *a=cl.worldmodel->vertexes[line->v[e<0]].position;
            float *b=cl.worldmodel->vertexes[line->v[e>=0]].position;
            vec3_t ab,ap,cross;
            VectorSubtract(b,a,ab); VectorSubtract(hit->endpos,a,ap);
            CrossProduct(ab,ap,cross);
            float sign=DotProduct(cross,s->plane->normal);
            if (fabsf(sign)<.01f) continue;
            if (side && (sign>0)!=(side>0)) break;
            side=sign>0 ? 1 : -1;
        }
        if (edge<s->numedges) continue;
        struct blood_mark *m=&marks[next_mark++ % 192];
        if (m->face) --occupied[BloodBucket(m->face)];
        ++occupied[BloodBucket(s)];
        BloodDirty(m->face);
        float speed=sqrtf(v[0]*v[0]+v[1]*v[1]);
        m->face=s; m->s=uv[0]; m->t=uv[1];
        m->ds=speed>1 ? v[0]/speed : 1; m->dt=speed>1 ? v[1]/speed : 0;
        m->width=2+BloodRandom()*3;
        m->length=m->width+fminf(15,speed*.07f);
        m->seed=blood_rng;
        m->pool_growth=0;
        BloodDirty(s);
        return m;
    }
    return NULL;
}

static void BloodPool(struct blood_mark *m) {
    m->length=m->width*1.25f;
    m->pool_growth=3+BloodRandom()*5;
    ++pools;
}

static void BloodLand(trace_t *hit,vec3_t vel) {
    struct blood_mark *m=BloodDeposit(hit,vel);
    if (!m) return;
    if (hit->plane.normal[2]>.65f) {
        BloodPool(m);
    } else if (fabsf(hit->plane.normal[2])<.25f) {
        struct blood_run *r=&runs[next_run++ % 24];
        VectorMA(hit->endpos,.25f,hit->plane.normal,r->pos);
        VectorCopy(hit->plane.normal,r->normal);
        r->remaining=16+(int)(BloodRandom()*12);
    }
}

static trace_t BloodTrace(vec3_t from,vec3_t to) {
    trace_t h={0}; h.fraction=1;
    SV_RecursiveHullCheck(cl.worldmodel->hulls,0,0,1,from,to,&h);
    return h;
}

static void BloodFlow(void) {
    if (cl.time<next_flow_step) return;
    next_flow_step=cl.time+.1;
    for (int i=0;i<192;++i) {
        struct blood_mark *m=&marks[i];
        if (m->pool_growth<=0) continue;
        float growth=fminf(.55f,m->pool_growth);
        m->pool_growth-=growth;
        m->width+=growth;
        m->length+=growth*1.25f;
        BloodDirty(m->face);
    }
    for (int i=0;i<24;++i) {
        struct blood_run *r=&runs[i];
        if (r->remaining<=0) continue;
        --r->remaining;
        vec3_t down={0,0,-1}, tangent, end, back;
        VectorMA(down,r->normal[2],r->normal,tangent);
        VectorNormalize(tangent);
        VectorMA(r->pos,4,tangent,end);
        trace_t h=BloodTrace(r->pos,end);
        if (h.startsolid || h.fraction<1) {
            if (!h.startsolid && h.plane.normal[2]>.65f) {
                struct blood_mark *m=BloodDeposit(&h,tangent);
                if (m) { BloodPool(m); ++transfers; }
            }
            r->remaining=0;
            continue;
        }
        VectorMA(end,-1,r->normal,back);
        h=BloodTrace(end,back);
        struct blood_mark *m=NULL;
        if (!h.startsolid && h.fraction<1 && DotProduct(h.plane.normal,r->normal)>.99f)
            m=BloodDeposit(&h,tangent);
        if (!m) { r->remaining=0; continue; }
        m->width=1.65f;
        m->length=4.5f;
        VectorMA(h.endpos,.25f,h.plane.normal,r->pos);
    }
}
void FS32_BloodSurface(void) {
    if (!occupied[BloodBucket(r_drawsurf.surf)]) return;
    int step=1<<r_drawsurf.surfmip;
    unsigned count=next_mark<192 ? next_mark : 192;
    // WinQuake's surface-cache allocator caps rows at 256 pixels. Process
    // sixteen rows at a time so tall textures cost no extra scratch space.
    enum { STRIDE=256, ROWS=16 };
    static byte coverage[ROWS*STRIDE];
    static unsigned short touched[ROWS*STRIDE];
    if (r_drawsurf.surfwidth>STRIDE) return;
    struct blood_mark *local[192];
    unsigned n=0;
    for (unsigned i=0;i<count;++i)
        if (marks[i].face==r_drawsurf.surf) local[n++]=&marks[i];
    if (!n) return;
    visible_marks+=n;
    for (int top=0;top<r_drawsurf.surfheight;top+=ROWS) {
        unsigned used=0;
        for (unsigned i=0;i<n;++i) {
            struct blood_mark *m=local[i];
            float reach=m->length+m->width;
            int y0=fmaxf(top,(m->t-reach)/step);
            int y1=fminf(r_drawsurf.surfheight-1,(m->t+reach)/step);
            if (y1>=top+ROWS) y1=top+ROWS-1;
            if (y0>y1) continue;
            int x0=fmaxf(0,(m->s-reach)/step);
            int x1=fminf(r_drawsurf.surfwidth-1,(m->s+reach)/step);
            for (int y=y0;y<=y1;++y) for (int x=x0;x<=x1;++x) {
                float u=(x+.5f)*step-m->s, v=(y+.5f)*step-m->t;
                float along=u*m->ds+v*m->dt, across=v*m->ds-u*m->dt;
                float a=along/(along>0 ? m->length : m->width), b=across/m->width;
                unsigned h=m->seed ^ ((unsigned)(x*step)*2654435761u) ^ ((unsigned)(y*step)*2246822519u);
                float mass=(1.05f+(h>>24)*.0015f-a*a-b*b)*255;
                if (mass<1) continue;
                unsigned k=(y-top)*STRIDE+x;
                if (!coverage[k]) touched[used++]=k;
                else ++joined_samples;
                coverage[k]=(byte)fminf(255,coverage[k]+mass);
            }
        }
        for (unsigned i=0;i<used;++i) {
            unsigned k=touched[i], mass=coverage[k];
            coverage[k]=0;
            int x=k%STRIDE, y=top+k/STRIDE;
            unsigned h=(unsigned)(x*step)*2654435761u ^ (unsigned)(y*step)*2246822519u;
            h^=h>>16;
            // Dither sparse edges into the original material. Shared edges
            // fill in as their deposit accumulates, up to one pigment coat.
            if (mass < 32+((h>>24)*3/4)) continue;
            byte *pixel=(byte *)r_drawsurf.surfdat+y*r_drawsurf.rowbytes+x;
            byte *rgb=host_basepal+3*(*pixel);
            *pixel=68+((rgb[0]+2*rgb[1]+rgb[2])>>8)+(h>>31);
        }
    }
}

static void BloodFrame(void) {
    if (!cl.worldmodel) return;
    float dt=fminf(.06f,fmaxf(0,cl.time-blood_time));
    blood_time=cl.time;
    if (!fs32_blood.value) {
        if (next_mark || next_drop) {
            for (int i=0;i<192;++i) BloodDirty(marks[i].face);
            BloodClear();
        }
        return;
    }
    BloodFlow();
    for (int i=0;i<96;++i) {
        struct blood_drop *d=&spray[i];
        if (d->expires<=cl.time) continue;
        vec3_t end;
        VectorMA(d->pos,dt,d->vel,end);
        trace_t hit={0}; hit.fraction=1;
        if (dt>0) {
            SV_RecursiveHullCheck(cl.worldmodel->hulls,0,0,1,d->pos,end,&hit);
            if (hit.startsolid || hit.fraction<1) {
                if (!hit.startsolid) BloodLand(&hit,d->vel);
                d->expires=0; continue;
            }
        }
        VectorCopy(end,d->pos);
        d->vel[2]-=420*dt;
        particle_t pixel={0};
        VectorCopy(end,pixel.org);
        pixel.color=69+(i&3);
        D_DrawParticle(&pixel);
    }
}

