#ifndef SR_HUD_H
#define SR_HUD_H

#include "sr.h"
#include "assets.h"
#include "gfx.h"
#include "play.h"

/* What the dashboard shows, in the original's units: lit segments of the
 * speedometer (0..34), oxygen and fuel gauges (0..10), progress-bar steps
 * (0..29), the jump-o-master stamp (0 IDLE, 1 IN USE) and the
 * GRAV-O-METER reading. Shared by sr_hud_draw and the 3D panel (web). */
typedef struct {
    int speed, oxy, fuel, progress, jump, grav;
} sr_hud_values;

void sr_hud_read(const sr_play *p, sr_hud_values *v);

void sr_hud_draw(sr_fb *fb, const sr_assets *a, const uint8_t *pristine,
                 const sr_play *p, uint32_t tick);

#endif
