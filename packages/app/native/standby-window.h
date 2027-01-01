#include "standby.h"
#include <sys/file.h>

typedef struct {
  StandbyKey key;
  struct sockaddr_un addr;
  int listener, lock;
  int level;
  uint64_t start, deadline;
  bool bound;
} Standby;

static int standby_pressure(void) {
#ifdef __APPLE__
  int value = 0;
  size_t size = sizeof value;
  if (sysctlbyname("kern.memorystatus_vm_pressure_level", &value, &size, NULL, 0)) return 1;
  return value >= 4 ? 2 : value >= 2 ? 1 : 0;
#else
  FILE *file = fopen("/proc/meminfo", "r");
  if (!file) return 1;
  char line[160];
  unsigned long available = 0;
  while (fgets(line, sizeof line, file) && sscanf(line, "MemAvailable: %lu", &available) != 1) {}
  fclose(file);
  return available < 512 * 1024 ? 2 : available < 1536 * 1024 ? 1 : 0;
#endif
}

static void standby_finish(Standby *s) {
  if (s->bound) {
    unlink(s->addr.sun_path);
    char path[sizeof s->addr.sun_path + 8];
    snprintf(path, sizeof path, "%s.lock", s->addr.sun_path);
    unlink(path);
  }
  if (s->listener >= 0) close(s->listener);
  if (s->lock >= 0) close(s->lock);
}

static bool standby_begin(Standby *s, const char *spec) {
  unsigned long long launcher, window, session;
  int level, seconds;
  char extra;
  if (sscanf(spec, "%llx:%llx:%llx:%d:%d%c", &launcher, &window, &session, &level, &seconds, &extra) != 5 ||
      level < STANDBY_LIGHT || level > STANDBY_TEXTURE || seconds < 1 || seconds > 60) return false;
  s->key = (StandbyKey){launcher, window, session};
  const int pressure = standby_pressure();
  if (pressure >= 2 || standby_process(getpid()) != window || !standby_path(s->key, &s->addr, true)) return false;
  s->level = pressure ? STANDBY_LIGHT : level;
  s->start = standby_now();
  s->deadline = s->start + (uint64_t)(pressure && seconds > 5 ? 5 : seconds) * 1000;
  if (dup2(STDIN_FILENO, 3) < 0) return false;
  char path[sizeof s->addr.sun_path + 8];
  snprintf(path, sizeof path, "%s.lock", s->addr.sun_path);
  s->lock = open(path, O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW, 0600);
  if (s->lock < 0 || flock(s->lock, LOCK_EX | LOCK_NB)) return false;
  struct stat st;
  if (!lstat(s->addr.sun_path, &st)) {
    if (!S_ISSOCK(st.st_mode) || st.st_uid != geteuid() || unlink(s->addr.sun_path)) return false;
  }
  s->listener = socket(AF_UNIX, SOCK_STREAM, 0);
  if (!standby_socket(s->listener) || bind(s->listener, (struct sockaddr *)&s->addr, sizeof s->addr)) return false;
  s->bound = true;
  return listen(s->listener, 1) == 0;
}

static int standby_receive(Standby *s, int fd) {
  if (!standby_socket(fd) || standby_peer(fd, s->key.launcher) <= 0 || !standby_readable(fd, 20)) return 0;
  unsigned char request;
  struct iovec vec = {&request, 1};
  StandbyRights rights = {0};
  struct msghdr msg = { .msg_iov = &vec, .msg_iovlen = 1, .msg_control = rights.bytes, .msg_controllen = sizeof rights.bytes };
  if (recvmsg(fd, &msg, 0) != 1) return -1;
  const struct cmsghdr *c = CMSG_FIRSTHDR(&msg);
  int files[STANDBY_CHANNELS];
  if ((msg.msg_flags & MSG_CTRUNC) || !c || c->cmsg_level != SOL_SOCKET || c->cmsg_type != SCM_RIGHTS ||
      c->cmsg_len != CMSG_LEN(sizeof files) || (request & 0xfc) != 0x10) return -1;
  memcpy(files, CMSG_DATA(c), sizeof files);
  const int targets[] = {0, 1, 3, 2};
  for (int i = 0; i < STANDBY_CHANNELS; i++) {
    if (files[i] <= 3 || dup2(files[i], targets[i]) < 0) return -1;
    close(files[i]);
  }
  const unsigned char level = (unsigned char)s->level;
  unsigned char commit;
  if (send(fd, &level, 1, STANDBY_SEND) != 1 || !standby_readable(fd, 250) ||
      recv(fd, &commit, 1, 0) != 1 || commit != 'Y') return -1;
  return request;
}

static int standby_wait(Standby *s) {
  uint64_t check = s->start + 1000;
  for (;;) {
    const uint64_t now = standby_now();
    if (now >= s->deadline) return -1;
    if (now >= check) {
      const int pressure = standby_pressure();
      if (pressure >= 2 || (pressure && s->level > STANDBY_LIGHT)) return -1;
      if (pressure && s->deadline > now + 3000) s->deadline = now + 3000;
      check = now + 1000;
    }
    if (s->level > STANDBY_LIGHT) {
      SDL_Event event;
      while (SDL_PollEvent(&event)) {
        if (event.type == SDL_EVENT_QUIT || event.type == SDL_EVENT_WINDOW_CLOSE_REQUESTED ||
            event.type == SDL_EVENT_RENDER_TARGETS_RESET || event.type == SDL_EVENT_RENDER_DEVICE_RESET ||
            event.type == SDL_EVENT_RENDER_DEVICE_LOST || event.type == SDL_EVENT_WINDOW_SHOWN) return -1;
      }
    }
    int ms = (int)((s->deadline < check ? s->deadline : check) - now);
    if (s->level > STANDBY_LIGHT && ms > 100) ms = 100;
    struct pollfd p = { .fd = s->listener, .events = POLLIN };
    int rc = poll(&p, 1, ms);
    if (!rc || (rc < 0 && errno == EINTR)) continue;
    if (rc < 0 || !(p.revents & POLLIN)) return -1;
    int fd = accept(s->listener, NULL, NULL);
    if (fd < 0) continue;
    const int request = standby_receive(s, fd);
    close(fd);
    if (request) return request;
  }
}
