#include <stdlib.h>
#include <string.h>
#include <CommonCrypto/CommonDigest.h>
#include <mach/mach.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <signal.h>
#include "launch-window.h"

static const char *mode;
static int pipes[3], wake_fd;
static pid_t engine;
static bool echoed, adopted, submitted;
static Uint8 bar[32];

static void stamp(const char *label) {
  fprintf(stderr, "@entry %s %llu\n", label, (unsigned long long)clock_gettime_nsec_np(CLOCK_MONOTONIC));
}

static long long cpu_us(void) {
  struct rusage r;
  if (getrusage(RUSAGE_SELF, &r)) exit(65);
  return ((long long)r.ru_utime.tv_sec + r.ru_stime.tv_sec) * 1000000 + r.ru_utime.tv_usec + r.ru_stime.tv_usec;
}

static void park(void) {
  task_vm_info_data_t info;
  mach_msg_type_number_t n = TASK_VM_INFO_COUNT;
  if (task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&info, &n) != KERN_SUCCESS) exit(66);
  fprintf(stderr, "@footprint %llu %llu\n", (unsigned long long)info.phys_footprint,
    (unsigned long long)info.resident_size);
  const long long cpu = cpu_us();
  stamp("parked");
  char command;
  if (read(wake_fd, &command, 1) != 1 || command != 'W') exit(67);
  close(wake_fd);
  stamp("wake");
  fprintf(stderr, "@cpu %lld\n", cpu_us() - cpu);
}

static void connect_shell(void) {
  if (strcmp(mode, "direct") && (wake_fd = fcntl(0, F_DUPFD_CLOEXEC, 20)) < 0) exit(68);
  const int target[] = {0, 1, 3};
  for (int i = 0; i < 3; i++) {
    int pair[2];
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair)) exit(69);
    pipes[i] = fcntl(pair[0], F_DUPFD_CLOEXEC, 10);
    if (pipes[i] < 0 || dup2(pair[1], target[i]) < 0) exit(70);
    if (pair[0] != target[i]) close(pair[0]);
    if (pair[1] != target[i]) close(pair[1]);
  }
}

static void spawn_shell(void) {
  char *args[] = { getenv("PROBE_NODE"), "--experimental-vm-modules", getenv("PROBE_ENTRY"),
    "--native", "--profile", getenv("PROBE_PROFILE"), NULL };
  posix_spawn_file_actions_t actions;
  if (posix_spawn_file_actions_init(&actions) ||
      posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0) ||
      posix_spawn_file_actions_addopen(&actions, 1, "/dev/null", O_WRONLY, 0) ||
      posix_spawn_file_actions_addclose(&actions, 3)) exit(71);
  for (int i = 0; i < 3; i++) {
    if (posix_spawn_file_actions_adddup2(&actions, pipes[i], 4 + i)) exit(72);
  }
  struct timespec now;
  clock_gettime(CLOCK_REALTIME, &now);
  char info[128];
  snprintf(info, sizeof info, "4,5,6,%d,%lld", getpid(), (long long)now.tv_sec * 1000 + now.tv_nsec / 1000000);
  if (setenv("SHIA_WINDOW_FDS", info, 1)) exit(73);
  stamp("spawnNode");
  if (posix_spawn(&engine, args[0], &actions, NULL, args, environ)) exit(74);
  posix_spawn_file_actions_destroy(&actions);
  for (int i = 0; i < 3; i++) close(pipes[i]);
}

static void finish_shell(void) {
  if (!adopted || !echoed) exit(75);
  if (engine) {
    fflush(stdout);
    close(0); close(1); close(3);
    int status;
    if (waitpid(engine, &status, 0) != engine || !WIFEXITED(status) || WEXITSTATUS(status)) exit(76);
  }
}

static void region(Desktop *d, SDL_Rect rect, Uint8 *digest) {
  SDL_Surface *s = SDL_RenderReadPixels(d->renderer, &rect);
  if (!s) exit(77);
  SDL_Surface *raw = SDL_ConvertSurface(s, SDL_PIXELFORMAT_RGBA32);
  SDL_DestroySurface(s);
  if (!raw || raw->w != rect.w || raw->h != rect.h || raw->pitch != rect.w * 4) exit(78);
  CC_SHA256(raw->pixels, (CC_LONG)(raw->pitch * rect.h), digest);
  SDL_DestroySurface(raw);
}

static void check_frame(Desktop *d) {
  const SDL_Rect field = { ADDRESS_LEFT, 0, 960 - ADDRESS_LEFT - 100, TOOLBAR_HEIGHT };
  if (!submitted) region(d, field, bar);
  if (!echoed && d->editing_address && !strcmp(d->draft.text, "shia-test")) {
    Uint8 value[32];
    region(d, field, value);
    if (!memcmp(bar, value, sizeof value)) exit(79);
  }
  if (d->surface_token && !adopted) {
    Uint8 value[32];
    region(d, (SDL_Rect){0, TOOLBAR_HEIGHT, 960, 682}, value);
    if (!d->home || memcmp(d->home->hash, value, sizeof value) ||
        !d->editing_address || strcmp(d->draft.text, "shia-test")) exit(80);
  }
}

static void after_present(Desktop *d) {
  if (!submitted) {
    if (!d->home || !d->surface) exit(81);
    stamp("home");
    submitted = true;
  }
  if (!echoed && d->editing_address && !strcmp(d->draft.text, "shia-test")) {
    stamp("echo");
    echoed = true;
    if (strcmp(mode, "control")) spawn_shell();
  }
  if (d->surface_token && !adopted) {
    stamp("adopt");
    adopted = true;
  }
}

static void inject_text(Desktop *d) {
  stamp("ready");
  SDL_Event input = { .type = SDL_EVENT_TEXT_INPUT };
  input.text.windowID = SDL_GetWindowID(d->window);
  input.text.text = "shia-test";
  if (!SDL_PushEvent(&input)) exit(82);
}
