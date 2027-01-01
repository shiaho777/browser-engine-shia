#define _GNU_SOURCE
#define _DARWIN_C_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "launch-window.h"

int main(int argc, char **argv) {
  trace_entry("launcher-main");
  if (argc < 3) return 1;
#ifdef __APPLE__
  const char *binary = "shia-window.app/Contents/MacOS/shia-window";
#else
  const char *binary = "shia-window";
#endif
  char *window, *entry;
  if (asprintf(&window, "%s/%s", argv[1], binary) < 0 || asprintf(&entry, "%s/launch.js", argv[1]) < 0) return 1;
  char **args = calloc((size_t)argc + 2, sizeof(*args));
  if (!args) return 1;
  args[0] = argv[2];
  args[1] = "--experimental-vm-modules";
  args[2] = entry;
  args[3] = "--native";
  for (int i = 3; i < argc; ++i) args[i + 1] = argv[i];
  launch_window(argc - 2, argv + 2, window);
  execvp(args[0], args);
  perror("Shia runtime");
  return 1;
}
