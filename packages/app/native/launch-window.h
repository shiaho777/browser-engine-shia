#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdbool.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <time.h>

#include "standby-client.h"

extern char **environ;

static bool initial_home(const char *profile, const char *url) {
  if (url) return !strcmp(url, "engine://home");
  if (!profile) return true;
  char *file;
  if (asprintf(&file, "%s/session.json", profile) < 0) return false;
  const int fd = open(file, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC);
  bool home = false;
  if (fd < 0) {
    if (errno == ENOENT) {
      char *backup;
      if (asprintf(&backup, "%s.bak", file) >= 0) {
        struct stat info;
        home = lstat(backup, &info) < 0 && errno == ENOENT;
        free(backup);
      }
    }
  } else {
    struct stat info;
    const char marker[] = "{\"home\":true,";
    char bytes[sizeof marker - 1];
    home = !fstat(fd, &info) && S_ISREG(info.st_mode) && read(fd, bytes, sizeof bytes) == sizeof bytes &&
      !memcmp(bytes, marker, sizeof bytes);
    close(fd);
  }
  free(file);
  return home;
}

static void launch_window(int argc, char **argv, char *window) {
  unsetenv("SHIA_WINDOW_FDS");
  unsetenv("SHIA_WINDOW_STANDBY");
  const char *journey = getenv("SHIA_NATIVE_JOURNEY");
  if (journey && !strcmp(journey, "1")) return;
  const char *user = getenv("HOME");
  char *default_profile = NULL;
  if (!user || asprintf(&default_profile, "%s/.browser-engine-shia/profile", user) < 0) return;
  const char *profile = default_profile, *url = NULL;
  bool native = true, cancel = false;
  for (int i = 1; i < argc; ++i) {
    if (!strcmp(argv[i], "--profile") && i + 1 < argc) profile = argv[++i];
    else if (!strcmp(argv[i], "--temp-profile")) profile = NULL;
    else if (!strcmp(argv[i], "--url") && i + 1 < argc) url = argv[++i];
    else if (!strcmp(argv[i], "--clear-history") || !strcmp(argv[i], "--clear-site-data")) {
      cancel = true;
      native = false;
    }
    else if (strcmp(argv[i], "--native") && strcmp(argv[i], "--no-open") && strcmp(argv[i], "--open")) {
      native = false;
      break;
    }
  }
  const char *policy = getenv("SHIA_STANDBY");
  const bool disabled = policy && (!strcmp(policy, "off") || !strcmp(policy, "0"));
  StandbyKey key = {0};
  if (profile && (native || cancel)) {
    key = standby_key(window, profile);
    if (cancel || disabled) standby_claim(key, NULL, false, false, NULL);
  }
  const bool home = native && initial_home(profile, url);
  free(default_profile);
  if (!native) return;
  int channels[3][2] = {{-1,-1}, {-1,-1}, {-1,-1}};
  const int targets[] = {0, 1, 3};
  posix_spawn_file_actions_t actions;
  if (posix_spawn_file_actions_init(&actions)) return;
  for (int i = 0; i < 3; ++i) {
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, channels[i])) goto done;
    if (channels[i][0] < 3 || channels[i][1] <= 3 ||
        fcntl(channels[i][0], F_SETFD, FD_CLOEXEC) < 0 ||
        fcntl(channels[i][1], F_SETFD, FD_CLOEXEC) < 0 ||
        posix_spawn_file_actions_adddup2(&actions, channels[i][1], targets[i])) goto done;
  }
  char *args[] = { window, "--audio-pipe", home ? "--home" : NULL, NULL };
  pid_t pid;
  struct timespec started;
  clock_gettime(CLOCK_REALTIME, &started);
  const char *trace = getenv("SHIA_RENDER_TRACE");
  if (trace && !strcmp(trace, "1")) fprintf(stderr, "[shia-desktop] {\"event\":\"launcher-window\",\"home\":%s}\n", home ? "true" : "false");
  trace_entry("window-request");
  const int level = disabled ? 0 : standby_claim(key, channels, home, trace && !strcmp(trace, "1"), &pid);
  if (!level && posix_spawn(&pid, window, &actions, NULL, args, environ)) goto done;
  if (!disabled && key.window && key.launcher && key.session) {
    char spec[96];
    snprintf(spec, sizeof spec, "%llx:%llx:%llx:%d", (unsigned long long)key.launcher,
      (unsigned long long)key.window, (unsigned long long)key.session, level);
    setenv("SHIA_WINDOW_STANDBY", spec, 1);
  }
  if (trace && !strcmp(trace, "1")) fprintf(stderr, "[shia-desktop] {\"event\":\"window-route\",\"standbyLevel\":%d,\"pid\":%d}\n", level, (int)pid);
  char info[128];
  snprintf(info, sizeof info, "%d,%d,%d,%d,%lld", channels[0][0], channels[1][0], channels[2][0],
    (int)pid, (long long)started.tv_sec * 1000 + started.tv_nsec / 1000000);
  for (int i = 0; i < 3; ++i) if (fcntl(channels[i][0], F_SETFD, 0) < 0) goto done;
  if (!setenv("SHIA_WINDOW_FDS", info, 1)) {
    for (int i = 0; i < 3; ++i) channels[i][0] = -1;
  }
done:
  posix_spawn_file_actions_destroy(&actions);
  for (int i = 0; i < 3; ++i) {
    if (channels[i][0] >= 0) close(channels[i][0]);
    if (channels[i][1] >= 0) close(channels[i][1]);
  }
}
