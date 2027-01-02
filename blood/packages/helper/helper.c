// Starts the mail daemon that lies in the app, when nobody else runs one, and ends it with the app.
#ifndef __APPLE__
#define _GNU_SOURCE
#endif
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#ifdef __APPLE__
#include <libproc.h>
#endif

extern char **environ;
enum { STARTED = 1, WAITING = 2, MAILVAULT_RUNS = 3, CANNOT = 4 };
#define DATA "Library/Application Support/com.mailvault.app"
#define BOX "Library/Containers/com.mailvault.app/Data"

static volatile pid_t child;
static double born, again;
static int failed;

static double now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec + t.tv_nsec / 1e9; }
static int is_dir(const char *p) { struct stat s; return stat(p, &s) == 0 && S_ISDIR(s.st_mode); }
static int join(char out[PATH_MAX], const char *a, const char *b) { int n = snprintf(out, PATH_MAX, "%s/%s", a, b); return n > 0 && n < PATH_MAX; }

// `at/name` leads to `to`. An old link is replaced; anything else there is left alone.
static int lead(const char *at, const char *name, const char *to) {
    char link[PATH_MAX], old[PATH_MAX];
    if (!join(link, at, name)) return 0;
    ssize_t n = readlink(link, old, sizeof old - 1);
    if (n >= 0) { old[n] = 0; if (strcmp(old, to) == 0) return 1; if (unlink(link) != 0) return 0; }
    else if (errno != ENOENT) return 0;
    return symlink(to, link) == 0;
}
static int folder(const char *p) { return mkdir(p, 0700) == 0 || (errno == EEXIST && is_dir(p)); }

// The home folder for the daemon. MailVault from the sandbox keeps its data in its container, while the keychain is looked
// for under the home folder: then it is a folder of links, the data from there and the keychain from here.
int helper_home(const char *home, char out[PATH_MAX]) {
    char box[PATH_MAX], data[PATH_MAX], talk[PATH_MAX], keys[PATH_MAX], prefs[PATH_MAX], loads[PATH_MAX], lib[PATH_MAX], support[PATH_MAX];
    if (!join(box, home, BOX) || !join(data, box, DATA) || !join(talk, box, ".mailvault")) return 0;
    if (!is_dir(data)) {
        // Never begin a second, empty vault beside one that the Mac keeps from us.
        if (errno != ENOENT && errno != ENOTDIR) return 0;
        return join(data, home, DATA) && is_dir(data) && snprintf(out, PATH_MAX, "%s", home) < PATH_MAX;
    }
    return is_dir(talk) && join(out, home, ".mailvault-blood") && join(lib, out, "Library") && join(support, lib, "Application Support")
        && join(keys, home, "Library/Keychains") && join(prefs, home, "Library/Preferences") && join(loads, home, "Downloads")
        && folder(out) && folder(lib) && folder(support)
        && lead(out, ".mailvault", talk) && lead(support, "com.mailvault.app", data)
        && lead(lib, "Keychains", keys) && lead(lib, "Preferences", prefs) && lead(out, "Downloads", loads);
}

// MailVault itself: it brings its own daemon. The other programs in its bundle, Blood among them, are not it.
int helper_is_mailvault(const char *path) {
    const char *dir = "/MailVault.app/Contents/MacOS/", *in = strstr(path, dir);
    return in && strcasecmp(in + strlen(dir), "mailvault") == 0;
}
static int mailvault_runs(void) {
#ifdef __APPLE__
    static pid_t all[8192];
    int n = proc_listallpids(all, sizeof all);
    char path[PROC_PIDPATHINFO_MAXSIZE];
    for (int i = 0; i < n && i < 8192; i++) if (proc_pidpath(all[i], path, sizeof path) > 0 && helper_is_mailvault(path)) return 1;
#endif
    return 0;
}

// Told to end from outside: the daemon is told too, then we end as we would have.
static void told(int sig) { if (child > 0) kill(child, SIGTERM); signal(sig, SIG_DFL); raise(sig); }
static void take_along(void) {
    const int all[] = { SIGTERM, SIGINT, SIGHUP };
    for (int i = 0; i < 3; i++) { struct sigaction is; if (sigaction(all[i], NULL, &is) == 0 && is.sa_handler == SIG_DFL) signal(all[i], told); }
}

static int start(const char *bin, const char *home) {
    size_t n = 0, k = 0;
    while (environ[n]) n++;
    char **env = calloc(n + 3, sizeof *env), own[PATH_MAX + 5];
    if (!env) return 0;
    snprintf(own, sizeof own, "HOME=%s", home);
    for (size_t i = 0; i < n; i++) if (strncmp(environ[i], "HOME=", 5) && strncmp(environ[i], "MallocSpaceEfficient=", 21)) env[k++] = environ[i];
    env[k++] = own; env[k++] = "MallocSpaceEfficient=1";
    posix_spawn_file_actions_t files; posix_spawn_file_actions_init(&files);
    for (int f = 0; f < 3; f++) posix_spawn_file_actions_addopen(&files, f, "/dev/null", f ? O_WRONLY : O_RDONLY, 0);
    posix_spawnattr_t how; posix_spawnattr_init(&how);
    short flags = POSIX_SPAWN_SETPGROUP;
#ifdef __APPLE__
    flags |= POSIX_SPAWN_CLOEXEC_DEFAULT;
#endif
    posix_spawnattr_setflags(&how, flags);
    char *args[] = { (char *)bin, NULL };
    pid_t it = 0;
    int bad = posix_spawn(&it, bin, &files, &how, args, env);
    posix_spawn_file_actions_destroy(&files); posix_spawnattr_destroy(&how); free(env);
    child = bad ? 0 : it;
    if (!bad) take_along();
    return !bad;
}

// Once, before anything asks a daemon: ends those that an app of ours left when it was killed. One of them would answer, but
// nobody would end it with the app, and it can't open the folders that this app may. Only on a Mac, where the app is used.
void helper_sweep(const uint8_t *bin, size_t bin_len) {
#ifdef __APPLE__
    static pid_t all[8192];
    char b[PATH_MAX], ours[PATH_MAX], path[PROC_PIDPATHINFO_MAXSIZE];
    if (bin_len == 0 || bin_len >= PATH_MAX) return;
    memcpy(b, bin, bin_len); b[bin_len] = 0;
    if (!realpath(b, ours)) return;
    int n = proc_listallpids(all, sizeof all);
    for (int i = 0; i < n && i < 8192; i++) {
        struct proc_bsdinfo is;
        if (proc_pidpath(all[i], path, sizeof path) <= 0 || strcmp(path, ours) != 0) continue;
        if (proc_pidinfo(all[i], PROC_PIDTBSDINFO, 0, &is, sizeof is) != sizeof is || is.pbi_ppid != 1) continue;
        kill(all[i], SIGTERM);
        // It gets 3 s to log out, as in `helper_end`.
        int t = 0;
        while (t++ < 60 && kill(all[i], 0) == 0) usleep(50000);
        if (t > 60) kill(all[i], SIGKILL);
    }
#else
    (void)bin; (void)bin_len;
#endif
}

// Called again and again while no daemon answers.
uint32_t helper_tend(const uint8_t *home, size_t home_len, const uint8_t *bin, size_t bin_len) {
    char h[PATH_MAX], b[PATH_MAX], at[PATH_MAX];
    if (home_len == 0 || home_len >= PATH_MAX || bin_len >= PATH_MAX) return CANNOT;
    memcpy(h, home, home_len); h[home_len] = 0; memcpy(b, bin, bin_len); b[bin_len] = 0;
    double t = now();
    if (child > 0) {
        if (waitpid(child, NULL, WNOHANG) == 0) return WAITING;
        child = 0;
        // One that ended at once is tried again ever later, a minute at most.
        failed = t - born > 30 ? 0 : failed < 6 ? failed + 1 : 6;
        again = t + (failed ? (1 << failed) : 0);
    }
    if (mailvault_runs()) return MAILVAULT_RUNS;
    if (t < again) return WAITING;
    if (access(b, X_OK) != 0 || !helper_home(h, at)) return CANNOT;
    if (!start(b, at)) return CANNOT;
    born = t;
    return STARTED;
}

// Ends the daemon we started, and only that one. It gets 3 s to log out, as from MailVault.
void helper_end(void) {
    if (child <= 0) return;
    kill(child, SIGTERM);
    for (int i = 0; i < 60; i++) { if (waitpid(child, NULL, WNOHANG) != 0) { child = 0; return; } usleep(50000); }
    kill(child, SIGKILL); waitpid(child, NULL, 0); child = 0;
}
