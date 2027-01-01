#ifndef SHIA_STANDBY_H
#define SHIA_STANDBY_H

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>
#ifdef __APPLE__
#include <libproc.h>
#include <sys/sysctl.h>
#endif

enum { STANDBY_LIGHT = 1, STANDBY_WINDOW, STANDBY_TEXTURE, STANDBY_CHANNELS = 4 };
typedef struct {
  uint64_t launcher, window, session;
} StandbyKey;

static inline void trace_entry(const char *event) {
  const char *trace = getenv("SHIA_RENDER_TRACE");
  if (trace && !strcmp(trace, "1")) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    fprintf(stderr, "[shia-desktop] {\"event\":\"%s\",\"monoNs\":%llu}\n", event,
      (unsigned long long)t.tv_sec * 1000000000ULL + t.tv_nsec);
  }
}

static inline uint64_t standby_now(void) {
  struct timespec ts;
#ifdef __linux__
  clock_gettime(CLOCK_BOOTTIME, &ts);
#else
  clock_gettime(CLOCK_MONOTONIC, &ts);
#endif
  return (uint64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static uint64_t standby_image(const char *path) {
  struct stat st;
  if (stat(path, &st) || !S_ISREG(st.st_mode)) return 0;
  return (uint64_t)st.st_ino ^ ((uint64_t)st.st_dev << 32) ^
    (uint64_t)st.st_mtime * 1099511628211ULL ^ (uint64_t)st.st_size;
}

static uint64_t standby_process(pid_t pid) {
#ifdef __APPLE__
  char path[PROC_PIDPATHINFO_MAXSIZE];
  if (proc_pidpath(pid, path, sizeof path) <= 0) return 0;
#else
  char path[64];
  snprintf(path, sizeof path, "/proc/%d/exe", (int)pid);
#endif
  return standby_image(path);
}

static pid_t standby_peer(int fd, uint64_t expected) {
  pid_t pid;
#ifdef __APPLE__
  uid_t uid;
  gid_t gid;
  socklen_t length = sizeof pid;
  if (getpeereid(fd, &uid, &gid) || uid != geteuid() ||
      getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &length) || length != sizeof pid) return -1;
#else
  struct ucred cred;
  socklen_t length = sizeof cred;
  if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &length) || cred.uid != geteuid()) return -1;
  pid = cred.pid;
#endif
  return pid > 0 && expected && standby_process(pid) == expected ? pid : -1;
}

static bool standby_path(StandbyKey key, struct sockaddr_un *addr, bool create) {
  char dir[48];
  if (!key.launcher || !key.window || !key.session) return false;
  snprintf(dir, sizeof dir, "/tmp/shia-%u", (unsigned)geteuid());
  if (create && mkdir(dir, 0700) && errno != EEXIST) return false;
  struct stat st;
  if (lstat(dir, &st) || !S_ISDIR(st.st_mode) || st.st_uid != geteuid() || (st.st_mode & 077)) return false;
  memset(addr, 0, sizeof *addr);
  addr->sun_family = AF_UNIX;
#ifdef __APPLE__
  addr->sun_len = sizeof *addr;
#endif
  const int size = snprintf(addr->sun_path, sizeof addr->sun_path, "%s/w-%llx-%llx-%llx", dir,
    (unsigned long long)key.launcher, (unsigned long long)key.window, (unsigned long long)key.session);
  return size > 0 && (size_t)size < sizeof addr->sun_path;
}

static bool standby_socket(int fd) {
  if (fd < 0 || fcntl(fd, F_SETFD, FD_CLOEXEC) || fcntl(fd, F_SETFL, O_NONBLOCK)) return false;
#ifdef __APPLE__
  int on = 1;
  if (setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, sizeof on)) return false;
#endif
  return true;
}

static bool standby_readable(int fd, int ms) {
  struct pollfd p = { .fd = fd, .events = POLLIN };
  return poll(&p, 1, ms) == 1 && (p.revents & POLLIN);
}

typedef union {
  struct cmsghdr align;
  unsigned char bytes[CMSG_SPACE(sizeof(int) * STANDBY_CHANNELS)];
} StandbyRights;

#ifdef __APPLE__
#define STANDBY_SEND 0
#else
#define STANDBY_SEND MSG_NOSIGNAL
#endif
#endif
