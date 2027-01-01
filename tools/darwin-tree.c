#include <node_api.h>
#include <libproc.h>
#include <mach/mach_time.h>
#include <sys/proc_info.h>
#include <string.h>
#include <stdlib.h>

static void number(napi_env env, napi_value row, const char *name, double value) {
  napi_value n;
  napi_create_double(env, value, &n);
  napi_set_named_property(env, row, name, n);
}

static napi_value sample(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg, rows;
  int32_t root;
  if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || !argc ||
      napi_get_value_int32(env, arg, &root) != napi_ok || root <= 0) return NULL;
  mach_timebase_info_data_t scale;
  mach_timebase_info(&scale);
  const double ms = (double)scale.numer / scale.denom / 1000000;
  napi_create_array(env, &rows);
  size_t capacity = 64, count = 1, written = 0;
  pid_t *pids = malloc(capacity * sizeof(pid_t));
  if (!pids) goto failed;
  pids[0] = root;
  for (size_t i = 0; i < count; ++i) {
    const pid_t pid = pids[i];
    struct proc_taskallinfo task;
    if (proc_pidinfo(pid, PROC_PIDTASKALLINFO, 0, &task, sizeof(task)) != sizeof(task)) continue;
    napi_value row, name;
    napi_create_object(env, &row);
    number(env, row, "pid", pid);
    number(env, row, "parent", task.pbsd.pbi_ppid);
    number(env, row, "rss", task.ptinfo.pti_resident_size);
    number(env, row, "cpuMs", (task.ptinfo.pti_total_user + task.ptinfo.pti_total_system) * ms);
    napi_create_string_utf8(env, task.pbsd.pbi_comm, strnlen(task.pbsd.pbi_comm, sizeof(task.pbsd.pbi_comm)), &name);
    napi_set_named_property(env, row, "name", name);
    napi_set_element(env, rows, written++, row);
    for (;;) {
      int space = (int)((capacity - count) * sizeof(pid_t));
      int bytes = space ? proc_listpids(PROC_PPID_ONLY, pid, pids + count, space) : 0;
      if (bytes < space) {
        if (bytes > 0) count += bytes / sizeof(pid_t);
        break;
      }
      if (capacity >= 65536) goto failed;
      capacity *= 2;
      pid_t *next = realloc(pids, capacity * sizeof(pid_t));
      if (!next) goto failed;
      pids = next;
    }
  }
  free(pids);
  return rows;
failed:
  free(pids);
  napi_throw_error(env, NULL, "Cannot enumerate process tree");
  return NULL;
}

NAPI_MODULE_INIT() {
  napi_value fn;
  napi_create_function(env, "sample", NAPI_AUTO_LENGTH, sample, NULL, &fn);
  return fn;
}
