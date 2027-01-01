const scheduleAhead = 0.4;
const pcmAhead = 6;
const staleVideoMs = 400;
const discontinuity = 0.35;

export function createAudioOutput() {
  let tab = null;
  let context = null;
  let timer = null;
  let pendingRequests = 0;
  const tracks = new Map();

  function stop(track) {
    track.timeline.length = 0;
    track.cursor = 0;
    track.correction = 0;
    for (const source of track.sources) {
      source.stop();
      source.disconnect();
    }
    track.sources.clear();
  }

  function remove(key, track) {
    stop(track);
    track.gain.disconnect();
    track.requests.abort();
    tracks.delete(key);
  }

  function reset() {
    for (const [key, track] of tracks) remove(key, track);
    if (timer !== null) clearInterval(timer);
    timer = null;
    tab = null;
  }

  async function unlock(event) {
    if (!event.isTrusted || typeof AudioContext !== "function") return;
    try {
      context ??= new AudioContext({ latencyHint: "interactive" });
      if (context.state !== "running") await context.resume();
    } catch {
      return;
    }
    tick();
  }

  function deviceTime(at) {
    const output = context.getOutputTimestamp?.();
    return output?.performanceTime > 0 ? output.contextTime + (at - output.performanceTime) / 1000 : context.currentTime;
  }

  function position(key) {
    const track = tracks.get(key);
    if (context?.state !== "running" || !track?.latest.playing || track.latest.volume === 0) return undefined;
    const now = deviceTime(performance.now());
    const part = track.timeline.findLast((entry) => entry.start <= now && now <= entry.end);
    return part === undefined ? undefined : part.time + (now - part.start) * part.rate;
  }

  function request(track, index) {
    const { buffers, requests, latest } = track;
    if (buffers.has(index) || index >= latest.bufferedEnd || pendingRequests >= 2) return;
    const entry = { buffer: null, retryAt: Infinity };
    buffers.set(index, entry);
    const query = new URLSearchParams({ key: latest.key, start: String(index) });
    pendingRequests += 1;
    void (async () => {
      try {
        const res = await fetch(`/api/tabs/${tab}/audio.pcm?${query}`, { signal: requests.signal });
        if (res.status !== 200) return;
        const channels = Number(res.headers.get("x-channels"));
        const sampleRate = Number(res.headers.get("x-sample-rate"));
        const samples = new Float32Array(await res.arrayBuffer());
        const length = samples.length / channels;
        if (!Number.isInteger(length) || length <= 0 || length > sampleRate || requests.signal.aborted) return;
        const buffer = context.createBuffer(channels, length, sampleRate);
        for (let channel = 0; channel < channels; channel += 1) {
          const output = buffer.getChannelData(channel);
          for (let frame = 0; frame < length; frame += 1) output[frame] = samples[frame * channels + channel];
        }
        entry.buffer = buffer;
      } catch {
        return;
      } finally {
        pendingRequests -= 1;
        entry.retryAt = performance.now() + 120;
      }
    })();
  }

  function fill(track, nowMs, now) {
    const { latest, shownAt, buffers } = track;
    if (!latest.playing || latest.volume === 0 || (latest.video && nowMs - shownAt > staleVideoMs)) {
      if (track.timeline.length !== 0) stop(track);
      return;
    }
    const minimum = now + 0.012;
    const deviceLead = Math.max(0, Math.min(0.12, minimum - deviceTime(nowMs)));
    const position = latest.time + (deviceLead + Math.min(0.08, (nowMs - shownAt) / 1000)) * latest.rate;
    const index = Math.floor(position);
    const nextIndex = Math.floor(track.cursor === 0 ? position : track.mediaCursor);
    for (const [start, entry] of buffers) {
      if (start < Math.min(index, nextIndex) - 1 || start >= Math.max(index, nextIndex) + pcmAhead || (entry.retryAt <= nowMs &&
          (entry.buffer === null || start + entry.buffer.duration + 0.005 < Math.min(start + 1, latest.bufferedEnd)))) {
        buffers.delete(start);
      }
    }
    for (let start = nextIndex; start < nextIndex + pcmAhead; start += 1) request(track, start);
    if (track.cursor === 0 || track.cursor < now - 0.015) {
      const buffer = buffers.get(index)?.buffer;
      if (track.cursor !== 0) stop(track);
      if (!buffer || position >= Math.min(latest.bufferedEnd, index + buffer.duration)) return;
      track.mediaCursor = position;
      track.cursor = minimum;
    }
    const rate = latest.rate * (1 + track.correction);
    while (track.cursor < now + scheduleAhead) {
      const time = track.mediaCursor;
      const start = Math.floor(time + 1e-7);
      const buffer = buffers.get(start)?.buffer;
      if (!buffer) break;
      const offset = Math.max(0, time - start);
      const end = Math.min(start + buffer.duration, latest.bufferedEnd, time + (now + scheduleAhead - track.cursor) * rate);
      const duration = end - time;
      if (duration <= 1 / buffer.sampleRate) {
        if (end >= start + 1 - 1 / buffer.sampleRate) {
          track.mediaCursor = start + 1;
          continue;
        }
        break;
      }
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = rate;
      source.connect(track.gain);
      track.sources.add(source);
      source.onended = () => {
        source.disconnect();
        track.sources.delete(source);
      };
      source.start(track.cursor, offset, duration);
      track.cursor += duration / rate;
      track.timeline.push({ start: track.cursor - duration / rate, end: track.cursor, time, rate });
      track.mediaCursor = end;
    }
    while (track.timeline.length > 1 && track.timeline[1].end < now - 0.2) {
      track.timeline.shift();
    }
  }

  function tick() {
    if (context?.state !== "running") return;
    const nowMs = performance.now();
    const now = context.currentTime;
    for (const track of tracks.values()) fill(track, nowMs, now);
  }

  function show(id, playback, videoClock = NaN) {
    if (tab !== id) reset();
    tab = id;
    if (context === null) return;
    const keys = new Set(playback.map(({ key }) => key));
    for (const [key, track] of tracks) if (!keys.has(key)) remove(key, track);
    const shownAt = performance.now();
    const now = deviceTime(shownAt);
    for (const latest of playback) {
      let track = tracks.get(latest.key);
      if (track === undefined) {
        const gain = context.createGain();
        gain.connect(context.destination);
        track = { gain, buffers: new Map(), requests: new AbortController(), sources: new Set(), timeline: [],
          cursor: 0, mediaCursor: 0, correction: 0, latest, shownAt };
        tracks.set(latest.key, track);
      }
      const presented = track.timeline.findLast((part) => part.start <= now && now <= part.end);
      if (!latest.playing || latest.revision !== track.latest.revision) {
        stop(track);
      } else if (presented !== undefined && latest.time !== track.latest.time) {
        const audible = presented.time + (now - presented.start) * presented.rate;
        const reference = latest.video && Number.isFinite(videoClock) ? videoClock : latest.time;
        const error = reference - audible;
        if (Math.abs(latest.time - audible) > discontinuity) stop(track);
        else track.correction = Math.max(-0.04, Math.min(0.04, track.correction * 0.75 + error * 0.25));
      }
      track.gain.gain.value = latest.volume;
      if (latest.time !== track.latest.time || track.cursor === 0) track.shownAt = shownAt;
      track.latest = latest;
    }
    if (tracks.size > 0 && timer === null) timer = setInterval(tick, 40);
    if (tracks.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    tick();
  }

  return { show, position, reset, unlock };
}
