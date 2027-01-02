// Only macOS has these parts. Everywhere else they do nothing.
#include <stddef.h>
#include <stdint.h>

void macparts_hold_lights(uint64_t host, double left, double middle) { (void)host; (void)left; (void)middle; }
void macparts_follow_edges(uint64_t host) { (void)host; }
void macparts_raise(uint64_t host) { (void)host; }
void macparts_app_menu(uint64_t host, const uint8_t *words, size_t len) { (void)host; (void)words; (void)len; }
uint32_t macparts_in_front(uint64_t host) { (void)host; return 0; }
void macparts_watch_looks(uint64_t host) { (void)host; }
void macparts_accept_drops(uint64_t host) { (void)host; }
void macparts_drag_ready(uint64_t host) { (void)host; }
uint32_t macparts_drag_file(uint64_t host, const uint8_t *path, size_t path_len, const uint8_t *name, size_t name_len) {
    (void)host; (void)path; (void)path_len; (void)name; (void)name_len;
    return 0;
}
void macparts_password_open(uint64_t host, uint32_t slot) { (void)host; (void)slot; }
void macparts_password_place(uint64_t host, uint32_t slot, double x, double y, double w, double h,
                             double cx, double cy, double cw, double ch, uint32_t visible) {
    (void)host; (void)slot; (void)x; (void)y; (void)w; (void)h; (void)cx; (void)cy; (void)cw; (void)ch; (void)visible;
}
void macparts_password_focus(uint64_t host, uint32_t slot) { (void)host; (void)slot; }
uint64_t macparts_password_read(uint64_t host, uint32_t slot, uint8_t *out, size_t cap) {
    (void)host; (void)slot; (void)out; (void)cap;
    return 0;
}
void macparts_password_close(uint64_t host, uint32_t slot) { (void)host; (void)slot; }
uint64_t macparts_next(uint64_t host, uint8_t *out, size_t cap) { (void)host; (void)out; (void)cap; return 0; }
uint64_t macparts_picture(const uint8_t *bytes, size_t len, uint32_t side, uint32_t *size, size_t size_len, uint8_t *out, size_t cap) {
    (void)bytes; (void)len; (void)side; (void)size; (void)size_len; (void)out; (void)cap;
    return 0;
}
uint32_t macparts_open(uint64_t host, uint64_t ticket, const uint8_t *path, size_t path_len, const uint8_t *with, size_t with_len) {
    (void)host; (void)ticket; (void)path; (void)path_len; (void)with; (void)with_len;
    return 0;
}
uint64_t macparts_programs(const uint8_t *path, size_t path_len, uint8_t *out, size_t cap) { (void)path; (void)path_len; (void)out; (void)cap; return 0; }
void macparts_links_ready(void) {}
void macparts_links_to(uint64_t host) { (void)host; }
uint32_t macparts_mail_app(void) { return 0; }
uint32_t macparts_mail_app_make(uint64_t host, uint64_t ticket) { (void)host; (void)ticket; return 0; }
uint32_t macparts_login_item(uint32_t set, uint64_t *why_len, size_t one, uint8_t *out, size_t cap) {
    (void)set; (void)out; (void)cap;
    if (one) why_len[0] = 0;
    return 3;
}
uint32_t macparts_app_icon(const uint8_t *bytes, size_t len) { (void)bytes; (void)len; return 0; }
uint32_t macparts_reopen(void) { return 0; }
uint32_t macparts_eject(uint64_t host, uint64_t ticket, const uint8_t *path, size_t path_len) { (void)host; (void)ticket; (void)path; (void)path_len; return 0; }
void macparts_watch_presses(uint64_t host, uint32_t on) { (void)host; (void)on; }
