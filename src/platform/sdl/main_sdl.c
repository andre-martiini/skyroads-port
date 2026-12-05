/* SDL2 shell: works on macOS/Windows/Linux/iOS and (via Emscripten) web.
 * Renders the core's 320x200 8bpp framebuffer through a streaming texture
 * with aspect-correct integer-ish scaling, and drives exact 36.0036 Hz
 * ticks from a rational accumulator. */
#include <SDL.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "../../core/game.h"
#include "../../core/audio.h"
#include "../../core/hud.h"
#include "scale2x.h"
#include "lever.h"

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#endif
#ifdef __APPLE__
#include <TargetConditionals.h>
#endif

static char data_dir[1024] = ".";
static char pref_dir[1024] = "";     /* writable dir (iOS/Android sandbox) */

static void *read_at(const char *dir, const char *name, size_t *out_size)
{
    char path[1200];

    /* try exact name, then upper-case (retail files are upper-case) */
    for (int attempt = 0; attempt < 2; attempt++) {
        char fname[64];
        size_t n = strlen(name);
        if (n >= sizeof fname) return NULL;
        for (size_t i = 0; i <= n; i++) {
            char c = name[i];
            fname[i] = attempt ? (char)((c >= 'a' && c <= 'z') ? c - 32 : c) : c;
        }
        snprintf(path, sizeof path, "%s/%s", dir, fname);
        SDL_RWops *rw = SDL_RWFromFile(path, "rb");
        if (!rw) continue;
        Sint64 size = SDL_RWsize(rw);
        if (size <= 0) { SDL_RWclose(rw); return NULL; }
        void *buf = malloc((size_t)size);
        size_t got = SDL_RWread(rw, buf, 1, (size_t)size);
        SDL_RWclose(rw);
        if (got != (size_t)size) { free(buf); return NULL; }
        *out_size = (size_t)size;
        return buf;
    }
    return NULL;
}

static void *io_read_file(const char *name, size_t *out_size)
{
    /* sandboxed platforms: saved cfg lives in the pref dir, data in the
     * bundle; try the writable location first so saves win */
    if (pref_dir[0]) {
        void *buf = read_at(pref_dir, name, out_size);
        if (buf)
            return buf;
    }
    return read_at(data_dir, name, out_size);
}

static bool io_write_file(const char *name, const void *data, size_t size)
{
    /* writable pref dir first: on the web the data dir is in-memory and
     * would swallow the save; elsewhere one of the two is read-only */
    const char *dirs[2] = { pref_dir, data_dir };
    for (int i = 0; i < 2; i++) {
        if (!dirs[i][0])
            continue;
        char path[1300];
        snprintf(path, sizeof path, "%s/%s", dirs[i], name);
        SDL_RWops *rw = SDL_RWFromFile(path, "wb");
        if (!rw)
            continue;
        size_t n = SDL_RWwrite(rw, data, 1, size);
        SDL_RWclose(rw);
        if (n == size) {
#ifdef __EMSCRIPTEN__
            /* persist /save (IndexedDB, mounted in web/shell.html) */
            if (dirs[i] == pref_dir)
                EM_ASM(FS.syncfs(false, function (e) { if (e) console.error(e); }););
#endif
            return true;
        }
    }
    return false;
}

typedef struct {
    SDL_Window *win;
    SDL_Renderer *ren;
    SDL_Texture *tex;
    SDL_Texture *smooth;      /* web: Scale2x output; NULL = unavailable */
    bool use_smooth;
    bool dirty;               /* framebuffer changed since the last upload */
    bool see_through;         /* web: road viewport left transparent */
    bool hd_bg;               /* web: only the backdrop is (HD picture behind) */
    SDL_AudioDeviceID adev;
    sr_audio *audio;
    int cur_song;
    sr_game game;
    sr_input input;
    sr_input touch;           /* touch-derived input, OR-ed with keyboard */
    bool mouse_down;          /* desktop testing: mouse mirrors one finger */
    float mouse_x, mouse_y;
    uint64_t acc_num;          /* accumulated time in (counter ticks * TICK_NUM) */
    uint64_t last_counter;
    bool quit;
    bool show_touch;           /* draw on-screen touch controls */
    int lever;                 /* touch throttle: +1 up, 0 neutral, -1 down */
} app_t;

#define SR_LOGW (SR_SCREEN_W * 6)
#define SR_LOGH (SR_SCREEN_H * 6 * 6 / 5)

static const struct { SDL_Scancode sc; int key; } keymap[] = {
    { SDL_SCANCODE_UP, SR_KEY_UP },       { SDL_SCANCODE_DOWN, SR_KEY_DOWN },
    { SDL_SCANCODE_LEFT, SR_KEY_LEFT },   { SDL_SCANCODE_RIGHT, SR_KEY_RIGHT },
    { SDL_SCANCODE_HOME, SR_KEY_HOME },   { SDL_SCANCODE_PAGEUP, SR_KEY_PGUP },
    { SDL_SCANCODE_END, SR_KEY_END },     { SDL_SCANCODE_PAGEDOWN, SR_KEY_PGDN },
    { SDL_SCANCODE_KP_7, SR_KEY_HOME },   { SDL_SCANCODE_KP_9, SR_KEY_PGUP },
    { SDL_SCANCODE_KP_1, SR_KEY_END },    { SDL_SCANCODE_KP_3, SR_KEY_PGDN },
    { SDL_SCANCODE_KP_8, SR_KEY_UP },     { SDL_SCANCODE_KP_2, SR_KEY_DOWN },
    { SDL_SCANCODE_KP_4, SR_KEY_LEFT },   { SDL_SCANCODE_KP_6, SR_KEY_RIGHT },
    { SDL_SCANCODE_ESCAPE, SR_KEY_ESC },  { SDL_SCANCODE_SPACE, SR_KEY_JUMP },
    { SDL_SCANCODE_P, SR_KEY_PAUSE },     { SDL_SCANCODE_RETURN, SR_KEY_ENTER },
};

/* Touch layout (documented in docs/PORTING.md):
 * LEFT HAND — a throttle lever (up = accelerate, middle = neutral, down =
 * brake) that stays where it is left while racing, and two tall steering
 * buttons beside it (see lever.h). One big JUMP button under the right
 * thumb. In menus the lever is spring-loaded and works as up/down (button
 * = Enter). Tiny top-left corner = ESC, top-right corner = pause. */

typedef struct {
    float jx, jy, jr;          /* jump button center + radius, in pixels */
} touch_geom;

static touch_geom get_touch_geom(app_t *a)
{
    int w, h;
    SDL_GetWindowSize(a->win, &w, &h);
    touch_geom g;
    float m = (float)(w < h ? w : h);
    g.jr = m * 0.13f;
    g.jx = (float)w - g.jr * 1.7f;
    g.jy = (float)h - g.jr * 1.7f;
    return g;
}

/* Classify a finger position into key flags (writes into out[]). Returns 1
 * if it is on the lever, with its position in *pos. */
static int touch_classify(app_t *a, float nx, float ny, uint8_t *out, int *pos)
{
    int w, h;
    SDL_GetWindowSize(a->win, &w, &h);
    float px = nx * (float)w, py = ny * (float)h;
    touch_geom g = get_touch_geom(a);

    /* corner taps */
    if (py < 0.16f * (float)h) {
        if (px < 0.12f * (float)w) { out[SR_KEY_ESC] = 1; return 0; }
        if (px > 0.88f * (float)w) { out[SR_KEY_PAUSE] = 1; return 0; }
    }
    /* jump button (generous halo) */
    float jdx = px - g.jx, jdy = py - g.jy;
    if (jdx * jdx + jdy * jdy <= (g.jr * 1.6f) * (g.jr * 1.6f)) {
        out[SR_KEY_JUMP] = 1;
        out[SR_KEY_ENTER] = 1;            /* doubles as select in menus */
        return 0;
    }
    sr_pad_geom pad = sr_pad_layout((float)w, (float)h);
    switch (sr_pad_hit(&pad, px, py, pos)) {
    case SR_PAD_LEFT:  out[SR_KEY_LEFT] = 1; break;
    case SR_PAD_RIGHT: out[SR_KEY_RIGHT] = 1; break;
    case SR_PAD_LEVER: return 1;
    }
    return 0;
}

/* Move the lever (see sr_lever_update) and turn a move into a key press. */
static void lever_set(app_t *a, int touched, int pos)
{
    /* the lever holds its position only while a race is actually running */
    int racing = a->game.state == SR_ST_GAME && !a->game.paused &&
                 !a->game.demo_mode && a->game.fade != SR_FADE_OUT;
    int moved = sr_lever_update(&a->lever, touched, pos, racing);
    if (moved)
        a->touch.pressed[moved > 0 ? SR_KEY_UP : SR_KEY_DOWN] = 1;
}

/* A finger (or the mouse) went down: edge-triggered keys. */
static void touch_press(app_t *a, float nx, float ny)
{
    int pos = 0;
    if (touch_classify(a, nx, ny, a->touch.pressed, &pos))
        lever_set(a, 1, pos);
}

/* Rebuild held-key state from SDL's authoritative finger list each frame
 * (event-based tracking can wedge when the OS also synthesizes mouse
 * events from touches). */
static void touch_update_held(app_t *a)
{
    memset(a->touch.held, 0, sizeof a->touch.held);
    int on_lever = 0, pos = 0;
    int ndev = SDL_GetNumTouchDevices();
    for (int d = 0; d < ndev; d++) {
        SDL_TouchID tid = SDL_GetTouchDevice(d);
        int nf = SDL_GetNumTouchFingers(tid);
        for (int i = 0; i < nf; i++) {
            SDL_Finger *f = SDL_GetTouchFinger(tid, i);
            if (f)
                on_lever |= touch_classify(a, f->x, f->y, a->touch.held, &pos);
        }
    }
    if (a->mouse_down)
        on_lever |= touch_classify(a, a->mouse_x, a->mouse_y, a->touch.held, &pos);
    lever_set(a, on_lever, pos);
    a->touch.held[SR_KEY_UP] = a->lever > 0;
    a->touch.held[SR_KEY_DOWN] = a->lever < 0;
}

static void pump_events(app_t *a)
{
    SDL_Event e;
    while (SDL_PollEvent(&e)) {
        switch (e.type) {
        case SDL_QUIT:
            a->quit = true;
            break;
        case SDL_KEYDOWN:
        case SDL_KEYUP:
            if (e.key.repeat)
                break;
            for (size_t i = 0; i < sizeof keymap / sizeof *keymap; i++)
                if (e.key.keysym.scancode == keymap[i].sc) {
                    a->input.held[keymap[i].key] = (e.type == SDL_KEYDOWN);
                    if (e.type == SDL_KEYDOWN)
                        a->input.pressed[keymap[i].key] = 1;
                }
            break;
        case SDL_FINGERDOWN:
            /* edge-trigger: menu navigation, ESC/pause, demo-exit taps */
            touch_press(a, e.tfinger.x, e.tfinger.y);
            break;
        /* real mouse mirrors one finger for desktop testing (touch-derived
         * synthetic mouse events are disabled via SDL hint) */
        case SDL_MOUSEBUTTONDOWN:
            if (e.button.which != SDL_TOUCH_MOUSEID) {
                int w, h;
                SDL_GetWindowSize(a->win, &w, &h);
                a->mouse_down = true;
                a->mouse_x = (float)e.button.x / (w ? w : 1);
                a->mouse_y = (float)e.button.y / (h ? h : 1);
                touch_press(a, a->mouse_x, a->mouse_y);
            }
            break;
        case SDL_MOUSEMOTION:
            if (a->mouse_down && e.motion.which != SDL_TOUCH_MOUSEID) {
                int w, h;
                SDL_GetWindowSize(a->win, &w, &h);
                a->mouse_x = (float)e.motion.x / (w ? w : 1);
                a->mouse_y = (float)e.motion.y / (h ? h : 1);
            }
            break;
        case SDL_MOUSEBUTTONUP:
            if (e.button.which != SDL_TOUCH_MOUSEID)
                a->mouse_down = false;
            break;
        }
    }
    touch_update_held(a);
}

static void draw_touch_overlay(app_t *a);

/* Pixels of the road viewport that the dashboard doesn't cover (used by
 * the HD backdrop mode below). 1 = transparent, 320x200. 3D mode (web)
 * leaves the whole frame transparent: web/sr3d.js draws the scene and its
 * own panel behind the canvas, and the touch controls stay on top. */
static uint8_t see_mask[SR_SCREEN_W * SR_SCREEN_H];
static uint8_t all_clear[SR_SCREEN_W * SR_SCREEN_H];

static void build_see_mask(const sr_assets *as)
{
    memset(all_clear, 1, sizeof all_clear);
    memset(see_mask, 0, sizeof see_mask);
    memset(see_mask, 1, SR_SCREEN_W * SR_VIEW_H);
    if (as->dashbrd.n_picts > 0) {
        const sr_pict *d = &as->dashbrd.picts[0];
        int y0 = d->screen_ofs / SR_SCREEN_W, x0 = d->screen_ofs % SR_SCREEN_W;
        for (int y = 0; y < d->h; y++)
            for (int x = 0; x < d->w; x++)
                if (d->pixels[(size_t)y * d->w + x] &&
                    y0 + y < SR_SCREEN_H && x0 + x < SR_SCREEN_W)
                    see_mask[(y0 + y) * SR_SCREEN_W + x0 + x] = 0;
    }
}

/* HD backdrop mode (web): transparent only where the frame still shows the
 * original backdrop, so road, ship and effects stay on top of the HD
 * picture drawn behind the canvas (web/shell.html). */
static uint8_t frame_mask[SR_SCREEN_W * SR_SCREEN_H];

static const uint8_t *backdrop_mask(const sr_game *g)
{
    for (int i = 0; i < SR_SCREEN_W * SR_VIEW_H; i++)
        frame_mask[i] = see_mask[i] && g->fb.px[i] == g->render.pristine[i];
    return frame_mask;
}

/* shift: 0 = 320x200 source, 1 = Scale2x output (mask read at half res);
 * mask: 1 = transparent, NULL = all opaque */
static void upload(SDL_Texture *tex, const uint8_t *src, int w, int h,
                   const uint32_t *pal, const uint8_t *mask, int shift)
{
    void *pixels;
    int pitch;
    if (SDL_LockTexture(tex, NULL, &pixels, &pitch) != 0)
        return;
    for (int y = 0; y < h; y++) {
        uint32_t *row = (uint32_t *)((uint8_t *)pixels + y * pitch);
        const uint8_t *m = mask ? mask + (y >> shift) * SR_SCREEN_W : NULL;
        for (int x = 0; x < w; x++, src++)
            row[x] = (m && m[x >> shift]) ? 0 : pal[*src];
    }
    SDL_UnlockTexture(tex);
}

static void present(app_t *a)
{
    SDL_Texture *tex = a->use_smooth ? a->smooth : a->tex;
    /* the filter is the costly part: redo it only when the game ticked
     * (36 Hz), not on every display refresh */
    if (a->dirty) {
        uint32_t pal[256];
        sr_palette_rgba(a->game.out_pal, pal);
        const uint8_t *mask = !a->see_through ? NULL
                            : a->hd_bg ? backdrop_mask(&a->game) : all_clear;
        if (a->use_smooth) {
            static uint8_t x2[SR_SCREEN_W * SR_SCREEN_H * 4];
            sr_scale2x(a->game.fb.px, SR_SCREEN_W, SR_SCREEN_H, x2);
            upload(tex, x2, SR_SCREEN_W * 2, SR_SCREEN_H * 2, pal, mask, 1);
        } else {
            upload(tex, a->game.fb.px, SR_SCREEN_W, SR_SCREEN_H, pal, mask, 0);
        }
        a->dirty = false;
    }
    SDL_RenderSetLogicalSize(a->ren, SR_LOGW, SR_LOGH);
    SDL_SetRenderDrawColor(a->ren, 0, 0, 0, a->see_through ? 0 : 255);
    SDL_RenderClear(a->ren);
    SDL_RenderCopy(a->ren, tex, NULL, NULL);
    draw_touch_overlay(a);            /* disables logical size internally */
    SDL_RenderPresent(a->ren);
}

/* ---- on-screen touch controls ---------------------------------------- */
/* Drawn in raw output-pixel space (logical scaling disabled) so the zones
 * line up 1:1 with the normalized finger zones in pump_events(). */

/* Filled chevron (direction: 0 up,1 down,2 left,3 right) centered at cx,cy. */
static void chevron(SDL_Renderer *r, int cx, int cy, int s, int dir, Uint8 a)
{
    SDL_Vertex v[3];
    SDL_Color c = { 255, 255, 255, a };
    SDL_FPoint p[3];
    switch (dir) {
    case 0: p[0]=(SDL_FPoint){cx,cy-s}; p[1]=(SDL_FPoint){cx-s,cy+s}; p[2]=(SDL_FPoint){cx+s,cy+s}; break;
    case 1: p[0]=(SDL_FPoint){cx,cy+s}; p[1]=(SDL_FPoint){cx-s,cy-s}; p[2]=(SDL_FPoint){cx+s,cy-s}; break;
    case 2: p[0]=(SDL_FPoint){cx-s,cy}; p[1]=(SDL_FPoint){cx+s,cy-s}; p[2]=(SDL_FPoint){cx+s,cy+s}; break;
    default:p[0]=(SDL_FPoint){cx+s,cy}; p[1]=(SDL_FPoint){cx-s,cy-s}; p[2]=(SDL_FPoint){cx-s,cy+s}; break;
    }
    for (int i = 0; i < 3; i++) { v[i].position = p[i]; v[i].color = c; v[i].tex_coord=(SDL_FPoint){0,0}; }
    SDL_RenderGeometry(r, NULL, v, 3, NULL, 0);
}

/* Filled circle via horizontal spans. */
static void fill_circle(SDL_Renderer *r, float cx, float cy, float rad,
                        Uint8 rr, Uint8 gg, Uint8 bb, Uint8 aa)
{
    SDL_SetRenderDrawColor(r, rr, gg, bb, aa);
    int irad = (int)rad;
    for (int dy = -irad; dy <= irad; dy++) {
        float half = SDL_sqrtf(rad * rad - (float)dy * dy);
        SDL_RenderDrawLineF(r, cx - half, cy + dy, cx + half, cy + dy);
    }
}

static void draw_touch_overlay(app_t *a)
{
    if (!a->show_touch)
        return;
    /* the simulator/window may be scaled vs window coords; keep both in
     * window space */
    SDL_RenderSetLogicalSize(a->ren, 0, 0);
    int w, h, ow, oh;
    SDL_GetWindowSize(a->win, &w, &h);
    SDL_GetRendererOutputSize(a->ren, &ow, &oh);
    float sx = w ? (float)ow / w : 1, sy = h ? (float)oh / h : 1;
    SDL_RenderSetScale(a->ren, sx, sy);
    SDL_SetRenderDrawBlendMode(a->ren, SDL_BLENDMODE_BLEND);

    touch_geom g = get_touch_geom(a);
    const uint8_t *held = a->touch.held;
    sr_pad_geom pad = sr_pad_layout((float)w, (float)h);

    /* tall steering buttons, brighter while held */
    const sr_rect *arrow[2] = { &pad.left, &pad.right };
    for (int k = 0; k < 2; k++) {
        const sr_rect *r = arrow[k];
        int on = held[k ? SR_KEY_RIGHT : SR_KEY_LEFT];
        SDL_FRect box = { r->x, r->y, r->w, r->h };
        SDL_SetRenderDrawColor(a->ren, 30, 30, 40, on ? 170 : 90);
        SDL_RenderFillRectF(a->ren, &box);
        chevron(a->ren, (int)(r->x + r->w / 2), (int)(r->y + r->h / 2),
                (int)(r->w * 0.28f), 2 + k, on ? 255 : 140);
    }

    /* throttle lever: track, up/down marks and the knob where it was left */
    const sr_rect *l = &pad.lever;
    SDL_FRect track = { l->x, l->y, l->w, l->h };
    SDL_SetRenderDrawColor(a->ren, 30, 30, 40, 90);
    SDL_RenderFillRectF(a->ren, &track);
    float lcx = l->x + l->w / 2, lcy = l->y + l->h / 2;
    chevron(a->ren, (int)lcx, (int)(l->y + l->h * 0.08f), (int)(l->w * 0.18f),
            0, 120);
    chevron(a->ren, (int)lcx, (int)(l->y + l->h * 0.92f), (int)(l->w * 0.18f),
            1, 120);
    SDL_FRect knob = { l->x + l->w * 0.08f,
                       lcy - a->lever * l->h * 0.28f - l->h * 0.11f,
                       l->w * 0.84f, l->h * 0.22f };
    if (a->lever > 0)
        SDL_SetRenderDrawColor(a->ren, 80, 220, 120, 200);
    else if (a->lever < 0)
        SDL_SetRenderDrawColor(a->ren, 240, 90, 80, 200);
    else
        SDL_SetRenderDrawColor(a->ren, 220, 220, 230, 150);
    SDL_RenderFillRectF(a->ren, &knob);

    /* jump button */
    int jheld = held[SR_KEY_JUMP];
    fill_circle(a->ren, g.jx, g.jy, g.jr, 255, 200, 50, jheld ? 150 : 70);
    fill_circle(a->ren, g.jx, g.jy, g.jr * 0.86f, 255, 220, 90,
                jheld ? 120 : 50);
    chevron(a->ren, (int)g.jx, (int)g.jy, (int)(g.jr * 0.45f), 0,
            jheld ? 255 : 180);

    /* corner taps: Esc (X, top-left) and pause (||, top-right) */
    float cb = (float)h * 0.08f, cm = (float)h * 0.03f;
    SDL_FRect esc = { cm, cm, cb, cb }, pau = { (float)w - cm - cb, cm, cb, cb };
    SDL_SetRenderDrawColor(a->ren, 30, 30, 40, 90);
    SDL_RenderFillRectF(a->ren, &esc);
    SDL_RenderFillRectF(a->ren, &pau);
    SDL_SetRenderDrawColor(a->ren, 255, 255, 255, 160);
    float i = cb * 0.28f;
    SDL_RenderDrawLineF(a->ren, esc.x + i, esc.y + i, esc.x + cb - i, esc.y + cb - i);
    SDL_RenderDrawLineF(a->ren, esc.x + cb - i, esc.y + i, esc.x + i, esc.y + cb - i);
    SDL_FRect b1 = { pau.x + cb * 0.3f, pau.y + i, cb * 0.13f, cb - 2 * i };
    SDL_FRect b2 = { pau.x + cb * 0.57f, pau.y + i, cb * 0.13f, cb - 2 * i };
    SDL_RenderFillRectF(a->ren, &b1);
    SDL_RenderFillRectF(a->ren, &b2);

    SDL_RenderSetScale(a->ren, 1.0f, 1.0f);
}

static void audio_cb(void *ud, Uint8 *stream, int len)
{
    app_t *a = ud;
    sr_audio_render(a->audio, (int16_t *)stream, len / 4);
}

static void apply_audio(app_t *a)
{
    if (!a->adev)
        return;
    if (a->game.want_song != a->cur_song || a->game.sfx_request ||
        a->game.want_intro_snd) {
        SDL_LockAudioDevice(a->adev);
        if (a->game.want_song != a->cur_song) {
            sr_audio_music(a->audio, &a->game.assets, a->game.want_song);
            a->cur_song = a->game.want_song;
        }
        if (a->game.sfx_request) {
            sr_audio_sfx(a->audio, &a->game.assets, a->game.sfx_request - 1);
            a->game.sfx_request = 0;
        }
        if (a->game.want_intro_snd) {
            sr_audio_pcm(a->audio, a->game.assets.intro_snd,
                         a->game.assets.intro_snd_size, 0x5a);
            a->game.want_intro_snd = 0;
        }
        SDL_UnlockAudioDevice(a->adev);
    }
}

#ifdef __EMSCRIPTEN__
static app_t *the_app;

/* Snapshot for the 3D renderer (web/sr3d.js), read once per display frame.
 * Pointers are byte offsets into the wasm heap. Field order is mirrored by
 * F in sr3d.js. */
EMSCRIPTEN_KEEPALIVE const int32_t *sr3d_poll(void)
{
    static int32_t s[26];
    if (!the_app)                     /* main() failed before the loop */
        return s;
    const sr_game *g = &the_app->game;
    const sr_play *p = &g->play;
    int pct = 100;
    if (g->fade != SR_FADE_NONE)
        pct = g->fade_t * 100 / 36;
    s[0] = g->state == SR_ST_GAME && g->road.cells != NULL;
    s[1] = (int32_t)(intptr_t)g->road.cells;
    s[2] = g->road.rows;
    s[3] = (int32_t)(intptr_t)g->road.palette;
    s[4] = g->road_entry + (g->demo_mode ? 1000 : 0);
    s[5] = (int32_t)g->tick;
    s[6] = p->x;
    s[7] = p->y;
    s[8] = (int32_t)p->z;
    s[9] = p->expl_ctr;
    s[10] = p->end_state;
    s[11] = pct;
    s[12] = (int32_t)(intptr_t)g->render.pristine;
    s[13] = (int32_t)(intptr_t)g->assets.game_pal;
    s[14] = sr_in_tunnel(p, p->z, p->x, p->y);
    s[15] = p->speed;
    s[16] = p->xvel;
    s[17] = p->yvel;
    s[18] = g->paused;
    s[19] = p->fuel;
    if (s[0]) {                       /* dashboard readings (3D panel) */
        sr_hud_values v;
        sr_hud_read(p, &v);
        s[20] = v.speed;
        s[21] = v.oxy;
        s[22] = v.fuel;
        s[23] = v.progress;
        s[24] = v.jump;
        s[25] = v.grav;
    }
    return s;
}
#endif

static void main_loop(void *ud)
{
    app_t *a = ud;
#ifdef __EMSCRIPTEN__
    {
        int vw = EM_ASM_INT({ return window.innerWidth; });
        int vh = EM_ASM_INT({ return window.innerHeight; });
        int cw, ch;
        SDL_GetWindowSize(a->win, &cw, &ch);
        if (vw > 0 && vh > 0 && (vw != cw || vh != ch))
            SDL_SetWindowSize(a->win, vw, vh);
        /* the "Smooth graphics" box on the start screen (web/shell.html) */
        bool smooth = a->smooth && EM_ASM_INT({ return Module.smooth ? 1 : 0; });
        if (smooth != a->use_smooth) {
            a->use_smooth = smooth;
            a->dirty = true;
        }
        /* 3D mode: set by web/sr3d.js once its renderer is up. HD
         * backdrop: set by web/shell.html once the world's picture loaded */
        bool game = a->game.state == SR_ST_GAME;
        bool r3d = game && EM_ASM_INT({ return Module.r3d ? 1 : 0; });
        bool hd = game && !r3d && EM_ASM_INT({ return Module.hdbg ? 1 : 0; });
        if ((r3d || hd) != a->see_through || hd != a->hd_bg) {
            a->see_through = r3d || hd;
            a->hd_bg = hd;
            a->dirty = true;
        }
    }
#endif
    pump_events(a);

    uint64_t now = SDL_GetPerformanceCounter();
    uint64_t freq = SDL_GetPerformanceFrequency();
    uint64_t dt = now - a->last_counter;
    a->last_counter = now;
    if (dt > freq) dt = freq;                 /* clamp pauses to 1s */
    a->acc_num += dt * SR_TICK_NUM;

    uint64_t per_tick = freq * (uint64_t)SR_TICK_DEN;
    int guard = 0;
    while (a->acc_num >= per_tick && guard++ < 8) {
        a->acc_num -= per_tick;
        /* compose keyboard + touch into a transient input; never write
         * the OR back into the persistent keyboard state (that latches) */
        sr_input eff;
        for (int k = 0; k < SR_KEY_COUNT; k++) {
            eff.held[k] = (uint8_t)(a->input.held[k] || a->touch.held[k]);
            eff.pressed[k] = (uint8_t)(a->input.pressed[k] ||
                                       a->touch.pressed[k]);
        }
        sr_game_tick(&a->game, &eff);
        a->dirty = true;
        memset(a->input.pressed, 0, sizeof a->input.pressed);
        memset(a->touch.pressed, 0, sizeof a->touch.pressed);
        apply_audio(a);
    }
    present(a);

    if (!sr_game_running(&a->game))
        a->quit = true;
}

int main(int argc, char **argv)
{
    if (argc > 1)
        snprintf(data_dir, sizeof data_dir, "%s", argv[1]);
#ifdef __EMSCRIPTEN__
    snprintf(data_dir, sizeof data_dir, "/data");
    /* progress (skyroads.cfg) lives in IndexedDB; absent if the mount
     * failed, then saves stay in memory as before */
    if (EM_ASM_INT({ try { return FS.isDir(FS.stat('/save').mode) ? 1 : 0; } catch (e) { return 0; } }))
        snprintf(pref_dir, sizeof pref_dir, "/save");
#endif

    /* SkyRoads is a landscape game (320x200); lock orientation so phones
     * present it the right way up. Must be set before video init. */
    SDL_SetHint(SDL_HINT_ORIENTATIONS, "LandscapeLeft LandscapeRight");
    /* touches are handled natively — don't synthesize mouse events from
     * them (they corrupt held-state tracking) */
    SDL_SetHint(SDL_HINT_TOUCH_MOUSE_EVENTS, "0");
    SDL_SetHint(SDL_HINT_MOUSE_TOUCH_EVENTS, "0");

    if (SDL_Init(SDL_INIT_VIDEO | SDL_INIT_AUDIO) != 0) {
        fprintf(stderr, "SDL_Init: %s\n", SDL_GetError());
        return 1;
    }

    /* Sandboxed platforms (iOS/Android): data files ship in the app bundle
     * (base path), saves go to the per-app pref dir. Desktop macOS keeps
     * the argv data dir, so gate on the iOS target macro, not __APPLE__. */
#if (defined(__APPLE__) && TARGET_OS_IPHONE) || defined(__ANDROID__)
    {
        char *base = SDL_GetBasePath();
        if (base) {
            snprintf(data_dir, sizeof data_dir, "%s", base);
            SDL_free(base);
        }
        char *pref = SDL_GetPrefPath("skyroads", "skyroads");
        if (pref) {
            snprintf(pref_dir, sizeof pref_dir, "%s", pref);
            SDL_free(pref);
        }
    }
#endif
    /* heap-allocate: app_t embeds the framebuffer and asset tables, far
     * larger than small platform stacks (Emscripten: 64KB) */
    app_t *a = calloc(1, sizeof *a);
#if (defined(__APPLE__) && TARGET_OS_IPHONE) || defined(__ANDROID__)
    a->show_touch = true;                /* always on for touch devices */
    Uint32 win_flags = SDL_WINDOW_FULLSCREEN | SDL_WINDOW_ALLOW_HIGHDPI;
    int win_w = SR_SCREEN_W * 3, win_h = SR_SCREEN_H * 3 * 6 / 5;
#elif defined(__EMSCRIPTEN__)
    /* browser: touch UI on touch devices (or ?touch in the URL); the
     * canvas tracks the viewport size, see main_loop() */
    a->show_touch = EM_ASM_INT({
        return ('ontouchstart' in window) || navigator.maxTouchPoints > 0 ||
               location.search.indexOf('touch') >= 0;
    });
    Uint32 win_flags = SDL_WINDOW_ALLOW_HIGHDPI;
    int win_w = EM_ASM_INT({ return window.innerWidth; });
    int win_h = EM_ASM_INT({ return window.innerHeight; });
#else
    a->show_touch = SDL_GetHintBoolean("SR_TOUCH_UI", SDL_FALSE);
    Uint32 win_flags = SDL_WINDOW_RESIZABLE | SDL_WINDOW_ALLOW_HIGHDPI;
    int win_w = SR_SCREEN_W * 3, win_h = SR_SCREEN_H * 3 * 6 / 5;
#endif
    a->win = SDL_CreateWindow("SkyRoads",
                              SDL_WINDOWPOS_CENTERED, SDL_WINDOWPOS_CENTERED,
                              win_w, win_h, win_flags);
#ifdef __EMSCRIPTEN__
    /* the canvas needs alpha for the 3D mode's see-through viewport */
    SDL_GL_SetAttribute(SDL_GL_ALPHA_SIZE, 8);
#endif
    a->ren = SDL_CreateRenderer(a->win, -1, SDL_RENDERER_PRESENTVSYNC);
    SDL_RenderSetLogicalSize(a->ren, SR_SCREEN_W * 6, SR_SCREEN_H * 6 * 6 / 5);
    a->tex = SDL_CreateTexture(a->ren, SDL_PIXELFORMAT_ARGB8888,
                               SDL_TEXTUREACCESS_STREAMING,
                               SR_SCREEN_W, SR_SCREEN_H);
    a->dirty = true;
#ifdef __EMSCRIPTEN__
    /* smoothing: Scale2x, then linear filtering for the last stretch.
     * If the device refuses the texture we keep the plain one. */
    SDL_SetHint(SDL_HINT_RENDER_SCALE_QUALITY, "linear");
    a->smooth = SDL_CreateTexture(a->ren, SDL_PIXELFORMAT_ARGB8888,
                                  SDL_TEXTUREACCESS_STREAMING,
                                  SR_SCREEN_W * 2, SR_SCREEN_H * 2);
    SDL_SetHint(SDL_HINT_RENDER_SCALE_QUALITY, "nearest");
#endif

    char err[256] = "";
    if (!sr_game_init(&a->game, (sr_io){ io_read_file, io_write_file }, err, sizeof err)) {
        fprintf(stderr,
            "SkyRoads data files not found (first missing: %s).\n\n"
            "This engine needs the original game's data files (*.LZS, *.DAT,\n"
            "*.SND, DEMO.REC). SkyRoads was released as FREEWARE by Bluemoon\n"
            "Interactive - download it (e.g. from bluemoon.ee) and either run\n"
            "this program from that folder or pass the folder as the first\n"
            "argument:  skyroads /path/to/skyroads\n", err);
        return 1;
    }
    a->audio = sr_audio_create();
    a->cur_song = -1;
    SDL_AudioSpec want, have;
    SDL_zero(want);
    want.freq = SR_AUDIO_RATE;
    want.format = AUDIO_S16SYS;
    want.channels = 2;
    want.samples = 1024;
    want.callback = audio_cb;
    want.userdata = a;
    a->adev = SDL_OpenAudioDevice(NULL, 0, &want, &have, 0);
    if (a->adev)
        SDL_PauseAudioDevice(a->adev, 0);
    a->last_counter = SDL_GetPerformanceCounter();

#ifdef __EMSCRIPTEN__
    the_app = a;
    build_see_mask(&a->game.assets);
    emscripten_set_main_loop_arg(main_loop, a, 0, 1);
#else
    while (!a->quit)
        main_loop(a);
#endif
    SDL_Quit();
    return 0;
}
