#define _DARWIN_C_SOURCE
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "launch-window.h"

int main(int argc, char **argv) {
  trace_entry("launcher-main");
  char executable[PROC_PIDPATHINFO_MAXSIZE];
  if (proc_pidpath(getpid(), executable, sizeof(executable)) <= 0) {
    perror("Shia launcher path");
    return 1;
  }
  char *name = strrchr(executable, '/');
  if (name == NULL) return 1;
  *name = '\0';

  char node[sizeof(executable) + 64];
  char entry[sizeof(executable) + 64];
  snprintf(node, sizeof(node), "%s/../Resources/bin/node", executable);
  snprintf(entry, sizeof(entry), "%s/../Resources/packages/app/dist/launch.js", executable);
  const char *path = getenv("PATH");
  if (path == NULL || *path == '\0') path = "/usr/bin:/bin";
  char *environment;
  if (asprintf(&environment, "%s/../Resources/bin:%s", executable, path) < 0) return 1;
  const int updated = setenv("PATH", environment, 1);
  free(environment);
  if (updated != 0) {
    perror("Shia runtime path");
    return 1;
  }

  char **arguments = calloc((size_t)argc + 4, sizeof(*arguments));
  if (arguments == NULL) return 1;
  arguments[0] = node;
  arguments[1] = "--experimental-vm-modules";
  arguments[2] = entry;
  arguments[3] = "--native";
  for (int i = 1; i < argc; i++) arguments[i + 3] = argv[i];
  char window[sizeof(executable) + 128];
  snprintf(window, sizeof(window), "%s/../Resources/packages/app/dist/shia-window.app/Contents/MacOS/shia-window", executable);
  launch_window(argc, argv, window);
  execv(node, arguments);
  perror("Shia runtime");
  free(arguments);
  return 1;
}
