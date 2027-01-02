// No web view here: every call does nothing.
#include "webview.h"

uint32_t webview_open(uint64_t host, uint32_t slot, uint32_t flags) { (void)host; (void)slot; (void)flags; return 0; }
void webview_close(uint64_t host, uint32_t slot) { (void)host; (void)slot; }
void webview_place(uint64_t host, uint32_t slot, const float rect[4], const float clip[4], const float radii[4], uint32_t visible, float alpha) {
    (void)host; (void)slot; (void)rect; (void)clip; (void)radii; (void)visible; (void)alpha;
}
void webview_load(uint64_t host, uint32_t slot, const uint8_t *html, uint64_t len) { (void)host; (void)slot; (void)html; (void)len; }
void webview_eval(uint64_t host, uint32_t slot, const uint8_t *js, uint64_t len) { (void)host; (void)slot; (void)js; (void)len; }
void webview_focus(uint64_t host, uint32_t slot, uint32_t on) { (void)host; (void)slot; (void)on; }
uint64_t webview_next(uint64_t host, uint8_t *buf, uint64_t cap) { (void)host; (void)buf; (void)cap; return 0; }
void webview_ground(uint64_t host, uint32_t slot, uint32_t rgb) { (void)host; (void)slot; (void)rgb; }
