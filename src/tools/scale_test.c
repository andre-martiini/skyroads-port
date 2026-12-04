/* Self-check for the Scale2x smoothing filter. */
#undef NDEBUG /* Release builds must still check */
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "../platform/sdl/scale2x.h"

int main(void)
{
    uint8_t out[36];

    /* a flat area and a straight edge are left as plain pixel doubling */
    const uint8_t edge[9] = { 0,1,1, 0,1,1, 0,1,1 };
    sr_scale2x(edge, 3, 3, out);
    for (int y = 0; y < 6; y++)
        for (int x = 0; x < 6; x++)
            assert(out[y * 6 + x] == (x >= 2));

    /* a diagonal step gets its corner cut */
    const uint8_t diag[9] = { 1,1,1, 0,1,1, 0,0,1 };
    sr_scale2x(diag, 3, 3, out);
    const uint8_t center[4] = { out[2*6+2], out[2*6+3], out[3*6+2], out[3*6+3] };
    const uint8_t want[4] = { 1,1, 0,1 };
    assert(!memcmp(center, want, 4));

    puts("scale2x ok");
    return 0;
}
