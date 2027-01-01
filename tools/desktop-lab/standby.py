import json
import os
from pathlib import Path
import platform
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

app = Path(__file__).resolve().parents[2] / "packages/app"
dist = app / "dist"
native = app / "native"
build = dist / "native"
node = shutil.which("node")
clock = lambda: time.clock_gettime_ns(time.CLOCK_MONOTONIC)


def fixture(root, normal=False):
    for item in ["launch.js", "window-process.js", "build-cache.js"]:
        shutil.copyfile(dist / item, root / item)
    for item in ["desktop-engine.js", "native-desktop.js"]:
        (root / item).symlink_to(dist / item)
    (root / "package.json").write_text('{"type":"module"}')
    if normal:
        header = (native / "standby-window.h").read_text()
        signature = "static int standby_pressure(void) {"
        assert header.count(signature) == 1
        (root / "standby-window.h").write_text(header.replace(signature, signature + " return 0;"))
    text = (native / "window.c").read_text()
    needle = "desktop->surface_presented_at = now;"
    assert text.count(needle) == 1
    text = text.replace(needle, needle + '''
      SDL_Event done = { .type = getenv("PROBE_QUIT") ? SDL_EVENT_QUIT : SDL_EVENT_WINDOW_CLOSE_REQUESTED };
      if (!SDL_PushEvent(&done)) exit(81);''')
    (root / "window.c").write_text(text)
    target = root / "shia-window.app/Contents/MacOS/shia-window"
    target.parent.mkdir(parents=True)
    args = shlex.split((build / "CMakeFiles/shia-window.dir/link.txt").read_text())
    i = args.index("CMakeFiles/shia-window.dir/window.c.o")
    args[args.index("-o") + 1] = target
    args[i:i + 1] = ["-std=gnu17", "-DSHIA_COMPILED_HOME=1", "-I" + str(native), "-I" + str(dist / "renderer-cache"),
                      "-I_deps/sdl3-build/include-revision", "-I_deps/sdl3-src/include", root / "window.c"]
    subprocess.run(args, cwd=build, check=True)


def run(root, profile, policy="auto", quit_app=False, terminate=False):
    env = dict(os.environ, SHIA_RENDER_TRACE="1", SHIA_NATIVE_JOURNEY="0", SDL_VIDEO_DRIVER="dummy",
               SDL_AUDIO_DRIVER="dummy", SDL_RENDER_DRIVER="software", SHIA_STANDBY=policy, SHIA_STANDBY_SECONDS="3")
    if quit_app:
        env["PROBE_QUIT"] = "1"
    start = clock()
    p = subprocess.Popen([dist / "shia-start", root, node, "--profile", profile],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                         env=env, start_new_session=True)
    delay = threading.Timer(18, lambda: os.killpg(p.pid, signal.SIGKILL))
    delay.start()
    events = {}
    detail = {}
    errors = []
    try:
        for raw in p.stderr:
            line = raw.decode(errors="replace").strip()
            if not line.startswith("[shia-desktop] {"):
                errors.append(line[:220])
                continue
            m = json.loads(line.split(" ", 1)[1])
            name = m["event"]
            if "monoNs" in m:
                events[name] = round((m["monoNs"] - start) / 1e6, 4)
            if name in ["window-route", "standby-requested", "window-exit-request", "window-exit", "surface-composition"]:
                detail[name] = m
            if name == "presented":
                events[name] = round((clock() - start) / 1e6, 4)
                if terminate:
                    p.terminate()
        rc = p.wait(timeout=2)
    finally:
        delay.cancel()
        p.stderr.close()
    result = dict(policy=policy, ms=events, details=detail)
    print(result, flush=True)
    assert not rc and "presented" in events and "input-clock" in events, (rc, errors)
    assert detail["surface-composition"].get("reference") and not detail["window-exit"]["forced"]
    assert ("standby-requested" in detail) == (not quit_app and not terminate and policy != "off")
    return result


def live(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


if __name__ == "__main__":
    if sys.platform != "darwin" or len(sys.argv) != 2:
        raise SystemExit("Expected macOS native build and report path")
    data = dict(system=platform.platform(), load=os.getloadavg(), driver="SDL dummy software")
    if os.environ.get("SHIA_LAB_PRESSURE") == "normal":
        data["pressure"] = "simulated normal"
        with tempfile.TemporaryDirectory(prefix="shia-normal-") as temp:
            root = Path(temp)
            profile = root / "profile"
            fixture(root, True)
            data["levels"] = []
            for level in range(4):
                item = run(root, profile)
                route = item["details"]["window-route"]
                assert route["standbyLevel"] == level
                if level:
                    assert route["pid"] == previous
                previous = item["details"]["standby-requested"]["pid"]
                data["levels"].append(item)
                time.sleep(0.6)
            run(root, profile, policy="off")
            time.sleep(0.2)
            assert not live(previous)
            data["cancelled"] = True
        Path(sys.argv[1]).write_text(json.dumps(data, indent=2) + "\n")
        sys.exit(0)
    with tempfile.TemporaryDirectory(prefix="shia-wake-") as temp:
        root = Path(temp)
        profile = root / "profile"
        data["nativeSignal"] = run(dist, profile, terminate=True)
        fixture(root)
        data["close"] = run(root, profile)
        candidate = data["close"]["details"]["standby-requested"]["pid"]
        time.sleep(0.6)
        assert live(candidate), "Standby not available under current system pressure"
        data["wake"] = run(root, profile)
        route = data["wake"]["details"]["window-route"]
        assert route["pid"] == candidate and route["standbyLevel"] == 1
        assert data["wake"]["details"]["standby-requested"]["level"] == 2
        spare = data["wake"]["details"]["standby-requested"]["pid"]
        time.sleep(3.8)
        assert not live(spare), "Expired process still present"
        data["expired"] = True
        data["quit"] = run(root, profile, quit_app=True)
        data["disabled"] = run(root, profile, policy="off")
    Path(sys.argv[1]).write_text(json.dumps(data, indent=2) + "\n")
