/* Left-hand touch control: a throttle lever (up = accelerate, middle =
 * neutral, down = brake) with two tall steering buttons beside it.
 * Pure geometry/state, no SDL (self-check: src/tools/lever_test.c). */
#ifndef SR_LEVER_H
#define SR_LEVER_H

typedef struct {
    float x, y, w, h;
} sr_rect;

typedef struct {
    sr_rect lever, left, right;   /* drawn rectangles, in window pixels */
} sr_pad_geom;

enum { SR_PAD_NONE, SR_PAD_LEVER, SR_PAD_LEFT, SR_PAD_RIGHT };

static sr_pad_geom sr_pad_layout(float w, float h)
{
    float m = w < h ? w : h;                   /* shorter side */
    float bw = m * 0.15f, bh = m * 0.55f;      /* column width / height */
    float edge = m * 0.03f, gap = m * 0.025f;
    float y = h - edge - bh;
    sr_pad_geom g;
    g.lever = (sr_rect){ edge, y, bw, bh };
    g.left = (sr_rect){ edge + bw + gap, y, bw, bh };
    g.right = (sr_rect){ edge + 2 * (bw + gap), y, bw, bh };
    return g;
}

/* Which control is under (px,py). The zones are contiguous (split in the
 * middle of the gaps), reach the screen edges and a bit above the drawing.
 * For the lever, *pos gets +1 (up), 0 (neutral) or -1 (down). */
static int sr_pad_hit(const sr_pad_geom *g, float px, float py, int *pos)
{
    float half_gap = (g->left.x - g->lever.x - g->lever.w) / 2;
    if (py < g->lever.y - g->lever.w * 0.5f ||
        px >= g->right.x + g->right.w + g->right.w * 0.25f)
        return SR_PAD_NONE;
    if (px >= g->right.x - half_gap)
        return SR_PAD_RIGHT;
    if (px >= g->left.x - half_gap)
        return SR_PAD_LEFT;
    float d = py - (g->lever.y + g->lever.h / 2), dead = g->lever.h / 6;
    *pos = d < -dead ? 1 : d > dead ? -1 : 0;
    return SR_PAD_LEVER;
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
