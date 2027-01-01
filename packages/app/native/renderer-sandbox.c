#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <net/if.h>
#include <sched.h>
#include <sys/ioctl.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>

#define REJECT(call) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_##call, 0, 1), BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)

static void fail(const char *what) {
  perror(what);
  _exit(126);
}

static int private_loopback(void) {
  if (unshare(CLONE_NEWNET) != 0) return 0;
  const int fd = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return 0;
  struct ifreq device = { .ifr_name = "lo" };
  int ready = ioctl(fd, SIOCGIFFLAGS, &device) == 0;
  if (ready) {
    device.ifr_flags |= IFF_UP;
    ready = ioctl(fd, SIOCSIFFLAGS, &device) == 0;
  }
  close(fd);
  return ready;
}

static void restrict_calls(int network, int loopback) {
  struct sock_filter filters[] = {
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_X86_64, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
    BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socket, 0, 11),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, network ? 8 : 7, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_INET, network || loopback ? 2 : 1, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_INET6, network ? 1 : 0, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[1])),
    BPF_STMT(BPF_ALU | BPF_AND | BPF_K, 15),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SOCK_STREAM, 2, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SOCK_DGRAM, network ? 1 : 0, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socketpair, 0, 4),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    REJECT(kill), REJECT(tkill), REJECT(pidfd_send_signal), REJECT(ptrace), REJECT(process_vm_readv), REJECT(process_vm_writev), REJECT(pidfd_getfd),
    REJECT(mount), REJECT(umount2), REJECT(move_mount), REJECT(pivot_root), REJECT(chroot),
    REJECT(bpf), REJECT(perf_event_open), REJECT(userfaultfd), REJECT(open_by_handle_at),
    REJECT(unshare), REJECT(setns), REJECT(kexec_load), REJECT(init_module), REJECT(finit_module),
    REJECT(delete_module), REJECT(keyctl), REJECT(request_key), REJECT(add_key),
    REJECT(io_uring_setup), REJECT(io_uring_enter), REJECT(io_uring_register),
    REJECT(chmod), REJECT(fchmod), REJECT(fchmodat), REJECT(chown), REJECT(fchown), REJECT(fchownat),
    REJECT(link), REJECT(linkat), REJECT(symlink), REJECT(symlinkat),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)
  };
  struct sock_fprog policy = { .len = sizeof filters / sizeof filters[0], .filter = filters };
  if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &policy) < 0) fail("Renderer seccomp");
}

static void grant(int rules, const char *path, char mode, int optional) {
  int fd = open(path, O_PATH | O_CLOEXEC);
  if (fd < 0 && optional && errno == ENOENT) return;
  if (fd < 0) fail(path);
  struct stat info;
  if (fstat(fd, &info) < 0) fail("Renderer path");
  struct landlock_path_beneath_attr rule = {
    .allowed_access = LANDLOCK_ACCESS_FS_READ_FILE, .parent_fd = fd
  };
  if (S_ISDIR(info.st_mode)) {
    rule.allowed_access |= LANDLOCK_ACCESS_FS_READ_DIR;
    if (mode == 'w') rule.allowed_access |= LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_MAKE_DIR |
      LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_REFER;
  }
  if (mode == 'x' && S_ISREG(info.st_mode)) rule.allowed_access |= LANDLOCK_ACCESS_FS_EXECUTE;
  if (mode == 'w') rule.allowed_access |= LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE;
  if (syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &rule, 0) < 0) fail(path);
  close(fd);
}

int main(int argc, char **argv) {
  const int abi = syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
  if (abi < 3) {
    fputs("Shia requires Landlock ABI 3 or newer for renderer isolation\n", stderr);
    return 126;
  }
  struct landlock_ruleset_attr attr = { .handled_access_fs = (LANDLOCK_ACCESS_FS_TRUNCATE << 1) - 1 };
  const int rules = syscall(SYS_landlock_create_ruleset, &attr, sizeof attr, 0);
  if (rules < 0) fail("Renderer Landlock");
  const char *paths[] = { "/lib", "/lib64", "/usr/lib", "/usr/lib64", "/usr/share/fonts",
    "/usr/local/share/fonts", "/usr/share/zoneinfo", "/usr/share/locale", "/usr/share/ca-certificates",
    "/etc/ssl/certs", "/etc/ld.so.cache", "/etc/resolv.conf", "/etc/nsswitch.conf", "/etc/hosts",
    "/etc/gai.conf", "/etc/localtime", "/etc/fonts", "/var/cache/fontconfig", "/dev/urandom",
    "/dev/random", "/proc/self/status", "/proc/self/stat", "/proc/meminfo", "/sys/devices/system/cpu" };
  for (size_t i = 0; i < sizeof paths / sizeof paths[0]; i++) grant(rules, paths[i], 'r', 1);
  grant(rules, "/lib64/ld-linux-x86-64.so.2", 'x', 1);
  grant(rules, "/dev/null", 'w', 0);
  const int network = argc > 1 && !strcmp(argv[1], "--network-service");
  int i = network ? 2 : 1;
  for (; i < argc && strcmp(argv[i], "--"); i++) {
    if (!argv[i][0] || !strchr("rwx", argv[i][0]) || argv[i][1] != '/') return 126;
    grant(rules, argv[i] + 1, argv[i][0], 0);
  }
  if (++i >= argc || argv[i][0] != '/') return 126;
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0) fail("Renderer privileges");
  const int loopback = !network && private_loopback();
  if (!network && setenv("SHIA_MEDIA_TRANSPORT", loopback ? "private" : "file", 1) != 0) fail("Renderer media transport");
  if (syscall(SYS_landlock_restrict_self, rules, 0) < 0) fail("Renderer restrictions");
  close(rules);
  restrict_calls(network, loopback);
  execv(argv[i], argv + i);
  fail("Renderer exec");
}
