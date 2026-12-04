/* Scale2x (EPX) on 8bpp pixel art: rounds the staircase of diagonal edges
 * without inventing colours. dst is (2*w) x (2*h). */
#ifndef SR_SCALE2X_H
#define SR_SCALE2X_H
#include <stdint.h>

static inline void sr_scale2x(const uint8_t *src, int w, int h, uint8_t *dst)
{
    for (int y = 0; y < h; y++) {
        const uint8_t *row = src + y * w;
        const uint8_t *up = y ? row - w : row;
        const uint8_t *dn = y < h - 1 ? row + w : row;
        uint8_t *o0 = dst + y * 4 * w, *o1 = o0 + 2 * w;
        for (int x = 0; x < w; x++) {
            uint8_t e = row[x], b = up[x], hh = dn[x];
            uint8_t d = row[x ? x - 1 : x], f = row[x < w - 1 ? x + 1 : x];
            int edge = b != hh && d != f;
            o0[2 * x]     = edge && d == b  ? d : e;
            o0[2 * x + 1] = edge && b == f  ? f : e;
            o1[2 * x]     = edge && d == hh ? d : e;
            o1[2 * x + 1] = edge && hh == f ? f : e;
        }
    }
}
#endif
