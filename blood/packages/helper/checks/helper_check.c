// cc -o /tmp/helper_check packages/helper/checks/helper_check.c && /tmp/helper_check
#include "../helper.c"
#include <assert.h>
#undef NDEBUG

static char root[] = "/tmp/helper.XXXXXX";
static void sh(const char *line) { char all[PATH_MAX + 400]; snprintf(all, sizeof all, "cd %s && %s", root, line); if (system(all) != 0) { printf("BAD %s\n", line); exit(1); } }
static uint32_t tend(const char *home) {
    char h[PATH_MAX], b[PATH_MAX]; join(h, root, home); join(b, root, "daemon");
    return helper_tend((const uint8_t *)h, strlen(h), (const uint8_t *)b, strlen(b));
}
// An app with its daemon, ended by `sig`; with 0 it runs on as `stays`. Returns the daemon's process.
static pid_t stays;
static pid_t app(const char *bin, int sig) {
    int pipe_[2]; assert(pipe(pipe_) == 0);
    pid_t it = fork(); assert(it >= 0);
    if (it == 0) { child = 0; start(bin, root); pid_t c = child; if (write(pipe_[1], &c, sizeof c) < 0) _exit(1); for (;;) pause(); }
    pid_t d = 0; assert(read(pipe_[0], &d, sizeof d) == sizeof d && d > 0); close(pipe_[0]); close(pipe_[1]);
    usleep(300000);
    stays = it;
    if (sig) { int how; kill(it, sig); assert(waitpid(it, &how, 0) == it && WIFSIGNALED(how) && WTERMSIG(how) == sig); usleep(300000); }
    return d;
}
int main(void) {
    assert(mkdtemp(root));
    sh("printf '#!/bin/sh\\necho \"$HOME\" > \"$HOME/.mailvault/seen\"\\n[ -e \"$HOME/.mailvault/die\" ] && exit 1\\nexec sleep 30\\n' > daemon && chmod +x daemon");
    // Nobody ever used MailVault here: nothing is begun.
    sh("mkdir none"); assert(tend("none") == CANNOT); sh("[ -z \"$(ls -A none)\" ]");
    // From the sandbox: data from the container, keychain from the home folder.
    sh("mkdir -p 'box/" BOX "/" DATA "' box/" BOX "/.mailvault box/Library/Keychains && echo k > box/Library/Keychains/login && echo m > 'box/" BOX "/" DATA "/mail'");
    assert(tend("box") == STARTED); usleep(400000);
    assert(tend("box") == WAITING);
    sh("grep -q '/box/.mailvault-blood$' box/" BOX "/.mailvault/seen");
    sh("grep -q k box/.mailvault-blood/Library/Keychains/login && grep -q m 'box/.mailvault-blood/" DATA "/mail'");
    pid_t was = child; helper_end(); assert(child == 0 && kill(was, 0) != 0);
    // Again over the links of the last time.
    again = 0; assert(tend("box") == STARTED); helper_end();
    // Something of the person's own in the place of a link is left alone.
    sh("rm box/.mailvault-blood/Downloads && mkdir box/.mailvault-blood/Downloads && echo x > box/.mailvault-blood/Downloads/own");
    assert(tend("box") == CANNOT); sh("[ -f box/.mailvault-blood/Downloads/own ]");
    // Without the sandbox: the home folder itself. One that ends at once is not started over and over.
    sh("mkdir -p 'free/" DATA "' free/.mailvault && touch free/.mailvault/die");
    assert(tend("free") == STARTED); usleep(400000);
    assert(tend("free") == WAITING && child == 0 && failed == 1);
    sh("grep -q '/free$' free/.mailvault/seen && [ ! -e free/.mailvault-blood ]");
    assert(helper_is_mailvault("/Applications/MailVault.app/Contents/MacOS/MailVault"));
    assert(helper_is_mailvault("/Applications/MailVault.app/Contents/MacOS/mailvault"));
    assert(!helper_is_mailvault("/Applications/MailVault.app/Contents/MacOS/mailvault-daemon"));
    // Blood in MailVault's own bundle is not MailVault, or it would wait for itself.
    assert(!helper_is_mailvault("/Applications/MailVault.app/Contents/MacOS/mailvault-blood"));
    assert(!helper_is_mailvault("/Applications/MailVault.app/Contents/MacOS/mailvault-fm-helper"));
    // Told to end, the app takes its daemon along.
    sh("printf '#include <unistd.h>\\nint main(void) { for (;;) pause(); }\\n' > s.c && cc -o mine s.c && cp mine other");
    char mine[PATH_MAX], other[PATH_MAX]; join(mine, root, "mine"); join(other, root, "other");
    pid_t told = app(mine, SIGTERM); if (kill(told, 0) == 0) { kill(told, SIGKILL); printf("BAD told to end, and its daemon stays\n"); return 1; }
    assert(!helper_is_mailvault("/Users/a/Applications/MailVault Blood.app/Contents/MacOS/mailvault-blood"));
#ifdef __APPLE__
    // Killed, it can't: the next start ends what is left, and only what is ours and has lost its app.
    pid_t left = app(mine, SIGKILL), strange = app(other, SIGKILL), used = app(mine, 0);
    assert(kill(left, 0) == 0);
    helper_sweep((const uint8_t *)mine, strlen(mine)); usleep(300000);
    int swept = kill(left, 0) != 0, spared = kill(strange, 0) == 0 && kill(used, 0) == 0;
    kill(left, SIGKILL); kill(strange, SIGKILL); kill(used, SIGKILL); kill(stays, SIGKILL);
    if (!swept || !spared) { printf("BAD left over: ended %d, others spared %d\n", swept, spared); return 1; }
    // The Mac's keychain is found through a folder of links.
    char home[PATH_MAX], out[PATH_MAX], line[PATH_MAX * 3];
    const char *real = getenv("HOME"); join(home, root, "keys");
    snprintf(line, sizeof line, "mkdir -p keys/Library && ln -s '%s/Library/Keychains' '%s/Library/Preferences' keys/Library/ && a=$(security default-keychain) && b=$(HOME='%s' security default-keychain) && [ -n \"$a\" ] && [ \"$(basename \"$a\")\" = \"$(basename \"$b\")\" ]", real, real, home);
    (void)out; sh(line);
#endif
    sh("rm -rf none box free daemon keys"); rmdir(root);
    puts("ok");
}
