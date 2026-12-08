const manifestUrl = new URL("audio/manifest.json", import.meta.url);
const mediaDirectory = new URL("media/", manifestUrl);

function clipUrl(path) {
  if (typeof path !== "string" || !path) return null;
  const url = new URL(path, manifestUrl);
  return url.origin === mediaDirectory.origin && url.pathname.startsWith(mediaDirectory.pathname) &&
    url.pathname !== mediaDirectory.pathname && !url.search && !url.hash ? url.href : null;
}

export async function loadScenarioAudio(scenarioId, conditionId, segments, onLayoutChange) {
  const frame = window.frameElement;
  const visitId = crypto.randomUUID();
  let sequence = 0;
  let version = null;
  const record = (action, playback = {}, details = {}) => {
    const { target, audio, id } = playback;
    frame?.dispatchEvent(new CustomEvent("scenario-audio", { detail: {
      action,
      conditionId,
      scenarioId,
      eventId: visitId + ":" + ++sequence,
      timestamp: Date.now(),
      metadata: {
        audio_manifest_version: version,
        explanation_level: target?.level ?? null,
        route_id: target?.routeId ?? null,
        segment_id: target?.segmentId ?? null,
        audio_id: target?.clipId ?? null,
        playback_id: id ?? null,
        position_seconds: Number.isFinite(audio?.currentTime) ? audio.currentTime : null,
        duration_seconds: Number.isFinite(audio?.duration) ? audio.duration : null,
        ...details
      }
    }}));
  };

  try {
    const response = await fetch(manifestUrl);
    if (!response.ok) throw new Error("manifest_unavailable");
    const manifest = await response.json();
    if (typeof manifest.version !== "string") throw new Error("manifest_invalid");
    version = manifest.version;
    const binding = manifest.scenarios?.[scenarioId]?.[conditionId];
    if (!binding) throw new Error("scenario_binding_missing");
    version = binding.version ?? version;

    const targets = new Map();
    const missing = [];
    function add(key, level, routeId, segmentId, clipId, label) {
      const url = binding.pending === true ? null : clipUrl(manifest.clips?.[clipId]);
      if (url || (binding.pending === true && typeof clipId === "string" && clipId)) {
        targets.set(key, { key, level, routeId, segmentId, clipId, label, url });
      } else {
        missing.push(key);
      }
    }

    add("general", "general", null, null, binding.general, "הנחיה כללית");
    for (const route of new Set(segments.map(segment => segment.route))) {
      add("route:" + route, "route", route, null, binding.routes?.[route], "מסלול " + route);
    }
    for (const segment of segments) {
      add(segment.id, "segment", segment.route, segment.id, binding.segments?.[segment.id],
        "מסלול " + segment.route + " – מקטע " + segment.segment);
    }
    if (missing.length) record("audio_configuration_error", {}, { error_code: "missing_bindings", missing_targets: missing });
    addInstructions(manifest, missing.length > 0, binding);
    return createPlayer(frame, targets, record, onLayoutChange);
  } catch (error) {
    record("audio_configuration_error", {}, { error_code: error.message });
    addInstructions(null, true);
    return null;
  }
}

function addInstructions(manifest, incomplete, binding) {
  const slot = document.getElementById("scenario-audio-tools");
  const instructions = binding?.pending === true
    ? "הקלטות לתרחיש זה עדיין אינן זמינות. אפשר לבחור מסלול ולהמשיך."
    : binding?.instructions ?? manifest?.instructions;
  const temporary = binding?.temporary ?? manifest?.temporary;
  if (instructions) {
    const help = document.createElement("p");
    help.className = "scenario-audio-instructions";
    help.textContent = instructions;
    if (binding?.pending === true) help.setAttribute("role", "status");
    slot.appendChild(help);
  }
  if (temporary && manifest.testNotice) {
    const notice = document.createElement("p");
    notice.className = "scenario-audio-notice";
    notice.textContent = manifest.testNotice;
    slot.appendChild(notice);
  }
  if (incomplete) {
    const warning = document.createElement("p");
    warning.setAttribute("role", "status");
    warning.textContent = "חלק מקובצי השמע אינם זמינים. אפשר להמשיך בבחירת מסלול.";
    slot.appendChild(warning);
  }
  slot.hidden = false;
}

function speakerIcon() {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", "M3 9h4l5-4v14l-5-4H3z M15 9a4 4 0 0 1 0 6 M18 6a8 8 0 0 1 0 12");
  svg.appendChild(path);
  return svg;
}

function formatTime(seconds) {
  const tenths = Math.floor(seconds * 10);
  const minutes = Math.floor(tenths / 600);
  const remainder = ((tenths % 600) / 10).toFixed(1).padStart(4, "0");
  return minutes + ":" + remainder;
}

function createPlayer(frame, targets, record, onLayoutChange) {
  const bar = document.getElementById("scenario-player");
  const title = bar.querySelector(".scenario-player-title");
  const status = bar.querySelector(".scenario-player-status");
  const elapsed = bar.querySelector(".scenario-player-elapsed");
  const duration = bar.querySelector(".scenario-player-duration");
  const progress = bar.querySelector(".scenario-player-progress");
  const play = bar.querySelector("[data-control='play']");
  const stop = bar.querySelector("[data-control='stop']");
  const restart = bar.querySelector("[data-control='restart']");
  const previouslyPlayed = new Set();
  let current = null;

  function renderTimeline(audio) {
    if (current?.audio !== audio) return;
    const position = audio.currentTime;
    const length = audio.duration;
    const hasDuration = Number.isFinite(length) && length > 0;
    elapsed.textContent = formatTime(position);
    duration.textContent = hasDuration ? formatTime(length) : "–";
    progress.max = hasDuration ? length : 1;
    progress.value = hasDuration ? position : 0;
  }

  function show(target, message, active) {
    renderTimeline(current.audio);
    title.textContent = target.label;
    status.textContent = message;
    play.disabled = active;
    stop.disabled = !active;
    if (bar.hidden) {
      bar.hidden = false;
      onLayoutChange();
    }
  }

  function interrupt(action, details) {
    if (!current?.active) return;
    current.audio.pause();
    current.active = false;
    record(action, current, details);
  }

  function start(target, source, resume = false) {
    current?.listeners.abort();
    if (current && !resume) {
      current.audio.pause();
      current.audio.removeAttribute("src");
      current.audio.load();
      current.audio.remove();
    }

    const audio = resume ? current.audio : document.createElement("audio");
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    const attempt = { target, audio, listeners, id: crypto.randomUUID(), active: true, started: false };
    current = attempt;
    if (!resume) {
      audio.preload = "none";
      audio.hidden = true;
      bar.appendChild(audio);
    }
    show(target, "טוען שמע…", true);

    function failed(code) {
      if (current !== attempt || !attempt.active) return;
      audio.pause();
      attempt.active = false;
      record("audio_error", attempt, { error_code: code, source_control: source });
      show(target, "לא ניתן להשמיע את הקובץ. אפשר לבחור הסבר אחר או להמשיך.", false);
    }
    for (const event of ["loadedmetadata", "durationchange", "timeupdate"]) {
      audio.addEventListener(event, () => renderTimeline(audio), options);
    }
    audio.addEventListener("error", () => failed("media_" + audio.error?.code), options);
    audio.addEventListener("playing", () => {
      if (current !== attempt || !attempt.active || attempt.started) return;
      attempt.started = true;
      record("audio_play_started", attempt, { source_control: source });
      if (!resume && previouslyPlayed.has(target.clipId)) {
        record("audio_replay", attempt, { source_control: source });
      }
      previouslyPlayed.add(target.clipId);
      show(target, "מתנגן", true);
    }, options);
    audio.addEventListener("ended", () => {
      if (current !== attempt || !attempt.active) return;
      attempt.active = false;
      record("audio_ended", attempt);
      show(target, "ההשמעה הסתיימה", false);
    }, options);

    if (!resume) audio.src = target.url;
    audio.play().catch(error => failed(error.name));
  }

  play.onclick = () => {
    record("audio_play_requested", current, { source_control: "play" });
    const { audio } = current;
    // Resume the buffered clip without reopening its URL or seeking on a new element.
    start(current.target, "play", !audio.ended && !audio.error && audio.currentTime > 0);
  };
  stop.onclick = () => {
    interrupt("audio_stop", { source_control: "stop" });
    show(current.target, "השמע נעצר", false);
  };

  function startAgain(target, source) {
    if (current?.target === target) {
      if (current.active) current.audio.pause();
      current.active = false;
      record("audio_restart", current, { source_control: source });
    } else {
      interrupt("audio_switched", { next_audio_id: target.clipId, source_control: source });
    }
    start(target, source);
  }

  restart.onclick = () => startAgain(current.target, "restart");

  function stopOnExit() {
    interrupt("audio_exit_stop");
  }
  frame?.addEventListener("scenario-audio-exit", stopOnExit);
  window.addEventListener("pagehide", stopOnExit);

  return {
    makeButton(key) {
      const target = targets.get(key);
      if (!target) return null;
      const description = target.level === "general" ? target.label : "הסבר על " + target.label;
      const label = target.url ? "השמע " + description : description + " · ההקלטה עדיין אינה זמינה";
      const button = document.createElement("button");
      button.type = "button";
      button.className = "scenario-audio-button";
      button.dataset.audioTarget = target.key;
      button.dataset.audioId = target.clipId;
      button.setAttribute("aria-label", label);
      button.title = label;
      button.appendChild(speakerIcon());
      button.disabled = !target.url;
      if (button.disabled) return button;
      button.onclick = event => {
        event.stopPropagation();
        record("audio_button_clicked", current?.target === target ? current : { target }, { source_control: "target" });
        startAgain(target, "target");
      };
      return button;
    }
  };
}
