/* Self-check for the touch lever (src/platform/sdl/lever.h). */
#include <stdio.h>
#include "../platform/sdl/lever.h"

#define CHECK(c) do { if (!(c)) { \
    printf("FAIL line %d: %s\n", __LINE__, #c); return 1; } } while (0)

int main(void)
{
    /* phone in landscape and portrait */
    const float screens[2][2] = { { 915, 412 }, { 412, 915 } };
    for (int s = 0; s < 2; s++) {
        float w = screens[s][0], h = screens[s][1];
        sr_pad_geom g = sr_pad_layout(w, h);
        float cx = g.lever.x + g.lever.w / 2, cy = g.lever.y + g.lever.h / 2;
        int pos = 9;
        CHECK(sr_pad_hit(&g, cx, g.lever.y + 2, &pos) == SR_PAD_LEVER && pos == 1);
        CHECK(sr_pad_hit(&g, cx, cy, &pos) == SR_PAD_LEVER && pos == 0);
        CHECK(sr_pad_hit(&g, cx, h - 1, &pos) == SR_PAD_LEVER && pos == -1);
        CHECK(sr_pad_hit(&g, g.left.x + g.left.w / 2, cy, &pos) == SR_PAD_LEFT);
        CHECK(sr_pad_hit(&g, g.right.x + g.right.w / 2, cy, &pos) == SR_PAD_RIGHT);
        CHECK(sr_pad_hit(&g, cx, h * 0.1f, &pos) == SR_PAD_NONE);   /* Esc corner */
        CHECK(sr_pad_hit(&g, w - 20, h - 20, &pos) == SR_PAD_NONE); /* jump side */
        /* the jump button's touch halo (main_sdl.c) must not overlap */
        float m = w < h ? w : h;
        CHECK(g.right.x + g.right.w * 1.25f < w - m * 0.13f * (1.7f + 1.6f));
    }

    int lever = 0;
    /* racing: stays where left; reports each move once */
    CHECK(sr_lever_update(&lever, 1, 1, 1) == 1 && lever == 1);
    CHECK(sr_lever_update(&lever, 1, 1, 1) == 0 && lever == 1);
    CHECK(sr_lever_update(&lever, 0, 0, 1) == 0 && lever == 1);
    CHECK(sr_lever_update(&lever, 1, -1, 1) == -1 && lever == -1);
    CHECK(sr_lever_update(&lever, 1, 0, 1) == 0 && lever == 0);
    /* crash / pause / exit: back to neutral */
    sr_lever_update(&lever, 1, 1, 1);
    CHECK(sr_lever_update(&lever, 0, 0, 0) == 0 && lever == 0);
    /* menus: spring, so every tap navigates again */
    CHECK(sr_lever_update(&lever, 1, -1, 0) == -1);
    sr_lever_update(&lever, 0, 0, 0);
    CHECK(sr_lever_update(&lever, 1, -1, 0) == -1);

    puts("lever ok");
    return 0;
}
