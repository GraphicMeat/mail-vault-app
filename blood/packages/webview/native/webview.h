// Web views placed in the slots of a Blood window. All calls on the main thread. One view per (host, slot).
#include <stdint.h>

enum {
    WEBVIEW_WHEEL_OUT = 1, // up and down goes to the program as a "wheel" event, sideways stays in the page
    WEBVIEW_EDITABLE = 2,  // the page is an editor
};

// 1 when the slot has a view, also when it had one before.
uint32_t webview_open(uint64_t host, uint32_t slot, uint32_t flags);
void webview_close(uint64_t host, uint32_t slot);
// Points, from the window's top left. A clip without size means none. Radii: top left, top right, bottom right, bottom left.
// Not visible: hidden, and laid out at the rect's size if it has one.
void webview_place(uint64_t host, uint32_t slot, const float rect[4], const float clip[4], const float radii[4], uint32_t visible, float alpha);
// The color under the page, 0xrrggbb: seen where the page has not drawn yet. None before the first call.
void webview_ground(uint64_t host, uint32_t slot, uint32_t rgb);
// Each document starts with no cookies and no cache, also in a slot that showed another.
void webview_load(uint64_t host, uint32_t slot, const uint8_t *html, uint64_t len);
void webview_eval(uint64_t host, uint32_t slot, const uint8_t *js, uint64_t len);
// Gives the slot's page the keyboard (on), or gives it back to Blood (off).
void webview_focus(uint64_t host, uint32_t slot, uint32_t on);
// Copies the next event as JSON and returns its length. 0: none. More than `cap`: nothing copied, ask again with that much room.
uint64_t webview_next(uint64_t host, uint8_t *buf, uint64_t cap);
