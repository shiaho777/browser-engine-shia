import hashlib
import json
import os
import platform
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

lab = Path(__file__).resolve().parent
app = lab.parents[1] / 'packages' / 'app'
dist = app / 'dist'
build = dist / 'native'
native = app / 'native'
node = shutil.which('node')


def clock():
    return time.clock_gettime_ns(time.CLOCK_MONOTONIC)


def replace(source, old, new):
    if source.count(old) != 1:
        raise ValueError('Source changed at ' + old)
    return source.replace(old, new)


def prepare(root):
    src = (native / 'window.c').read_text()
    src = replace(src, '} Desktop;', '} Desktop;\n#include "entry.h"')
    src = replace(src, '  setvbuf(stdout, NULL, _IOLBF, 0);', '''
  stamp("windowMain");
  mode = getenv("PROBE_MODE");
  const bool lab_hidden = !strcmp(mode, "hidden") || !strcmp(mode, "texture");
  if (strcmp(mode, "control")) connect_shell();
  if (!strcmp(mode, "process")) park();
  if ((!lab_hidden && strcmp(mode, "control")) && !initial_home(getenv("PROBE_PROFILE"), NULL)) return 83;
  setvbuf(stdout, NULL, _IOLBF, 0);''')
    src = replace(src, 'flags = (hidden ? SDL_WINDOW_HIDDEN', 'flags = ((hidden || lab_hidden) ? SDL_WINDOW_HIDDEN')
    src = replace(src, '  if (!SDL_Init(SDL_INIT_VIDEO)) {', '  stamp("beforeVideo");\n  if (!SDL_Init(SDL_INIT_VIDEO)) {')
    src = replace(src, '  if (!SDL_CreateWindowAndRenderer(', '  stamp("video");\n  if (!SDL_CreateWindowAndRenderer(')
    src = replace(src, '  if (!desktop.window) {', '  stamp("window");\n  if (!desktop.window) {')
    src = replace(src, '  printf("home-program 1\\n");', '''
  if (lab_hidden) {
    if (!strcmp(mode, "texture") && !display_home(&desktop, home_frame(desktop.window, NULL), 0)) return 84;
    park();
    if (!initial_home(getenv("PROBE_PROFILE"), NULL) || !SDL_ShowWindow(desktop.window)) return 85;
    SDL_PumpEvents();
    stamp("shown");
  }
  printf("home-program 1\\n");''')
    src = replace(src, '  const bool initial_draw = draw(&desktop, 0);', '  stamp("texture");\n  const bool initial_draw = draw(&desktop, 0);')
    src = replace(src, '  const bool presented = rendered && SDL_RenderPresent(renderer);', '''
  check_frame(desktop);
  const bool presented = rendered && SDL_RenderPresent(renderer);
  if (presented) after_present(desktop);''')
    src = replace(src, '  while (running && next_event(&desktop, &event)) {', '''
  inject_text(&desktop);
  while (running && !adopted && next_event(&desktop, &event)) {''')
    src = replace(src, '  return result;\n}', '  finish_shell();\n  return result;\n}')
    (root / 'window.c').write_text(src)
    launcher = (native / 'start.c').read_text()
    launcher = replace(launcher, '  if (argc < 3)', '  stamp("launcherMain");\n  if (argc < 3)')
    launcher = replace(launcher, '  execvp(args[0], args);', '  stamp("spawnNode");\n  execvp(args[0], args);')
    helper = (native / 'launch-window.h').read_text()
    helper = replace(helper, 'extern char **environ;', '''
extern char **environ;
static void stamp(const char *name) {
  fprintf(stderr, "@entry %s %llu\\n", name, (unsigned long long)clock_gettime_nsec_np(CLOCK_MONOTONIC));
}''')
    helper = replace(helper, '  if (!level && posix_spawn(&pid,', '  stamp("spawnWindow");\n  if (!level && posix_spawn(&pid,')
    (root / 'start.c').write_text(launcher)
    (root / 'launch-window.h').write_text(helper)
    subprocess.run(['/usr/bin/clang', '-O3', '-I' + str(native), root / 'start.c', '-o', root / 'start'], check=True)
    (root / 'launch.js').symlink_to(dist / 'launch.js')
    target = root / 'shia-window.app/Contents/MacOS/shia-window'
    target.parent.mkdir(parents=True)
    link = shlex.split((build / 'CMakeFiles/shia-window.dir/link.txt').read_text())
    index = link.index('CMakeFiles/shia-window.dir/window.c.o')
    link[link.index('-o') + 1] = target
    link[index:index + 1] = ['-std=gnu17', '-Wno-deprecated-declarations', '-DSHIA_COMPILED_HOME=1',
        '-I' + str(native), '-I' + str(lab), '-I' + str(dist / 'renderer-cache'),
        '-I_deps/sdl3-build/include-revision', '-I_deps/sdl3-src/include', root / 'window.c']
    subprocess.run(link, cwd=build, check=True)
    return target


def sample(root, entry, mode, index):
    profile = root / ('session-%d' % index)
    profile.mkdir(mode=0o700)
    args = [entry, '--audio-pipe', '--home']
    if mode == 'control':
        args = [root / 'start', root, node, '--profile', profile]
    env = dict(os.environ, PROBE_PROFILE=str(profile), PROBE_ENTRY=str(dist / 'launch.js'),
        PROBE_NODE=node, PROBE_MODE=mode, SHIA_RENDER_TRACE='1', SHIA_NATIVE_JOURNEY='0',
        SDL_VIDEO_DRIVER='dummy', SDL_AUDIO_DRIVER='dummy', SDL_RENDER_DRIVER='software')
    env.pop('SHIA_WINDOW_FDS', None)
    ticks = {}
    stats = {}
    errors = []
    begin = start = clock()
    proc = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE, env=env, start_new_session=True)

    def terminate():
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass

    timer = threading.Timer(30, terminate)
    timer.start()
    try:
        for raw in proc.stderr:
            line = raw.decode(errors='replace').strip()
            if line.startswith('@entry '):
                _, label, at = line.split()
                ticks[label] = int(at)
                if label == 'parked':
                    time.sleep(0.5)
                    start = clock()
                    proc.stdin.write(b'W')
                    proc.stdin.flush()
            elif line.startswith('@footprint '):
                _, footprint, resident = line.split()
                stats.update(footprintBytes=int(footprint), residentBytes=int(resident))
            elif line.startswith('@cpu '):
                stats['parkCpuUs'] = int(line.split()[1])
            elif line.startswith('[shia-desktop] {'):
                item = json.loads(line.split(' ', 1)[1])
                if item['event'] == 'surface-composition':
                    stats['reference'] = item.get('reference', False)
                if item['event'] == 'presented':
                    ticks['ackObserved'] = clock()
            else:
                errors.append(line[:220])
        rc = proc.wait(timeout=2)
    finally:
        timer.cancel()
        if proc.poll() is None:
            terminate()
        proc.stdin.close()
        proc.stderr.close()
    if rc or not stats.get('reference') or not {'home', 'ready', 'echo', 'adopt', 'ackObserved'} <= ticks.keys():
        raise RuntimeError((mode, rc, ticks, stats, errors[-6:]))
    if mode != 'control' and ticks['spawnNode'] < ticks['echo']:
        raise ValueError('Engine launched before echo')
    if 'parked' in ticks:
        stats['prepareMs'] = round((ticks['parked'] - begin) / 1e6, 4)
        stats['waitMs'] = round((start - ticks['parked']) / 1e6, 4)
    marks = {k: round((v - start) / 1e6, 4) for k, v in ticks.items() if v >= start}
    if not 0 < marks['home'] <= marks['ready'] <= marks['echo'] <= marks['adopt']:
        raise ValueError(marks)
    print(index, mode, marks, stats, flush=True)
    return dict(mode=mode, ms=marks, **stats)


if __name__ == '__main__':
    if sys.platform != 'darwin' or not node or len(sys.argv) != 2:
        raise SystemExit('Expected macOS, local build and JSON output path')
    report = dict(system=platform.platform(), node=subprocess.check_output([node, '-v'], text=True).strip(),
        driver='SDL dummy software', clock='CLOCK_MONOTONIC', samples=[])
    with tempfile.TemporaryDirectory(prefix='shia-entry-') as directory:
        root = Path(directory)
        binary = prepare(root)
        report['load'] = os.getloadavg()
        report['windowSource'] = hashlib.sha256((native / 'window.c').read_bytes()).hexdigest()
        for i, mode in enumerate(['direct', 'control', 'control', 'direct', 'direct', 'control', 'process', 'hidden', 'texture']):
            report['samples'].append(sample(root, binary, mode, i))
    Path(sys.argv[1]).write_text(json.dumps(report, indent=2) + '\n')
