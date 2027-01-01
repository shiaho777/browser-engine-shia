#include "standby.h"

static StandbyKey standby_key(const char *window, const char *profile) {
  const char *parts[] = {profile, getenv("DISPLAY"), getenv("WAYLAND_DISPLAY"), getenv("XDG_RUNTIME_DIR"),
    getenv("SDL_VIDEO_DRIVER"), getenv("SDL_RENDER_DRIVER"), getenv("SDL_AUDIO_DRIVER"), getenv("LANG")};
  uint64_t hash = 14695981039346656037ULL;
  for (size_t i = 0; i < sizeof parts / sizeof parts[0]; ++i) {
    if (parts[i]) for (const unsigned char *p = (const unsigned char *)parts[i]; *p; ++p)
      hash = (hash ^ *p) * 1099511628211ULL;
    hash *= 1099511628211ULL;
  }
  return (StandbyKey){standby_process(getpid()), standby_image(window), hash};
}

static int standby_claim(StandbyKey key, int channels[3][2], bool home, bool trace, pid_t *pid) {
  struct sockaddr_un addr;
  if (!standby_path(key, &addr, false)) return 0;
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  int level = 0;
  if (!standby_socket(fd) || connect(fd, (struct sockaddr *)&addr, sizeof addr)) goto done;
  const pid_t candidate = standby_peer(fd, key.window);
  if (candidate <= 0) goto done;
  if (!channels) {
    send(fd, "X", 1, STANDBY_SEND);
    goto done;
  }
  unsigned char request = 0x10 | (home ? 1 : 0) | (trace ? 2 : 0);
  struct iovec vec = {&request, 1};
  StandbyRights rights = {0};
  struct msghdr msg = { .msg_iov = &vec, .msg_iovlen = 1, .msg_control = rights.bytes, .msg_controllen = sizeof rights.bytes };
  struct cmsghdr *c = CMSG_FIRSTHDR(&msg);
  const int files[] = { channels[0][1], channels[1][1], channels[2][1], STDERR_FILENO };
  c->cmsg_level = SOL_SOCKET;
  c->cmsg_type = SCM_RIGHTS;
  c->cmsg_len = CMSG_LEN(sizeof files);
  memcpy(CMSG_DATA(c), files, sizeof files);
  unsigned char result;
  if (sendmsg(fd, &msg, STANDBY_SEND) != 1 || !standby_readable(fd, 20) ||
      recv(fd, &result, 1, 0) != 1 || result < STANDBY_LIGHT || result > STANDBY_TEXTURE ||
      send(fd, "Y", 1, STANDBY_SEND) != 1) goto done;
  *pid = candidate;
  level = result;
done:
  if (fd >= 0) close(fd);
  return level;
}
