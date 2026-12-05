/* Touch controls: two big steering buttons under the left hand; under the
 * right one, a throttle lever (up = accelerate, middle = neutral, down =
 * brake) at the screen edge and the jump button beside it.
 * Pure geometry/state, no SDL (self-check: src/tools/lever_test.c). */
#ifndef SR_LEVER_H
#define SR_LEVER_H

typedef struct {
    float x, y, w, h;
} sr_rect;

typedef struct {
    sr_rect lever, left, right;   /* drawn rectangles, in window pixels */
    float jx, jy, jr;             /* jump button center + radius */
} sr_pad_geom;

enum { SR_PAD_NONE, SR_PAD_LEVER, SR_PAD_LEFT, SR_PAD_RIGHT, SR_PAD_JUMP };

static sr_pad_geom sr_pad_layout(float w, float h)
{
    float m = w < h ? w : h;                   /* shorter side */
    float edge = m * 0.03f, gap = m * 0.025f;
    float lw = m * 0.15f, lh = m * 0.55f;      /* lever */
    sr_pad_geom g;
    g.jr = m * 0.13f;
    g.lever = (sr_rect){ w - edge - lw, h - edge - lh, lw, lh };
    g.jx = g.lever.x - gap - g.jr;
    g.jy = h - g.jr * 1.7f;
    /* arrows: as wide as the right-hand cluster allows (portrait) */
    float aw = (g.jx - g.jr - 2 * gap - edge - gap) / 2, ah = m * 0.62f;
    if (aw > m * 0.28f)
        aw = m * 0.28f;
    g.left = (sr_rect){ edge, h - edge - ah, aw, ah };
    g.right = (sr_rect){ edge + aw + gap, h - edge - ah, aw, ah };
    return g;
}

/* Which control is under (px,py). Lever and arrow zones reach the screen
 * edges and a bit above the drawing; jump has a generous round halo, cut
 * where the other zones start. For the lever, *pos gets +1 (up), 0
 * (neutral) or -1 (down). */
static int sr_pad_hit(const sr_pad_geom *g, float px, float py, int *pos)
{
    float half_gap = (g->right.x - g->left.x - g->left.w) / 2;
    float above = g->lever.w * 0.5f;
    if (px >= g->lever.x - half_gap && py >= g->lever.y - above) {
        float d = py - (g->lever.y + g->lever.h / 2), dead = g->lever.h / 6;
        *pos = d < -dead ? 1 : d > dead ? -1 : 0;
        return SR_PAD_LEVER;
    }
    if (px < g->right.x + g->right.w + half_gap && py >= g->left.y - above)
        return px >= g->right.x - half_gap ? SR_PAD_RIGHT : SR_PAD_LEFT;
    float dx = px - g->jx, dy = py - g->jy, r = g->jr * 1.6f;
    return dx * dx + dy * dy <= r * r ? SR_PAD_JUMP : SR_PAD_NONE;
}

/* One frame of lever state. `touched`: a finger is on the lever, at `pos`.
 * `latch` (racing): with no finger it stays where it was left; otherwise
 * (menus, pause, crash, level change) it springs back to neutral.
 * Returns +1/-1 when it has just moved up/down, for menu navigation. */
static int sr_lever_update(int *lever, int touched, int pos, int latch)
{
    int next = touched ? pos : latch ? *lever : 0;
    int moved = next != *lever ? next : 0;
    *lever = next;
    return moved;
}

#endif
