import { loadQuestionnaires, renderQuestionnaire, scoreQuestionnaire } from "./questionnaires.js";
import { createStorageSession, validRunCode } from "./remote-storage.js";

const ASSET_BASE = "../";
const STORAGE_KEY_PREFIX = "multimodal_xai_pilot_checkpoint_";
const ROUTES = ["A", "B", "C"];
const SCENARIO_INTERACTIONS = new Set([
  "route_inspected", "route_confirmation_opened", "route_confirmation_cancelled",
  "map_zoom", "map_reset", "map_pan", "map_filters_opened", "map_filters_closed", "map_layer_changed"
]);
const PREPARATION = ["intro", "pilot_notice", "consent", "background", "plspq", "training"];
const PAGE_COPY = {
  intro: {
    title: "ברוכים הבאים",
    text: "בפיילוט תתנסו במערכת תומכת החלטה לבחירת מסלולי נסיעה. בכל תרחיש תוכלו לבדוק שלושה מסלולים, לראות את המלצת המערכת ולבחור מסלול לפי דרישות המשימה."
  },
  pilot_notice: {
    title: "גרסת פיילוט לבדיקה",
    text: "התרחישים משמשים להרצת בדיקה. שאלות ההבנה הזמניות מסומנות בתוך השאלונים."
  },
  consent: {
    title: "הסכמה מדעת",
    text: "זהו מסך בדיקה לטופס ההסכמה. נוסח ההסכמה המחקרי יתווסף לאחר אישורו. בהרצה זו משתמשים במזהה בדיקה בלבד."
  },
  training: {
    title: "הדרכה",
    text: "סרטון ההדרכה המקורי מובא כאן באופן זמני להיכרות עם ממשק הניווט. הוראות הניסוי שמופיעות בסרטון שייכות למחקר המקורי. בתרחישים שבפיילוט, קראו את דרישות המשימה, השוו בין המסלולים ובחרו ואשרו מסלול."
  },
  practice_complete: {
    title: "סיום התרגול",
    text: "התרגול הסתיים! כעת נעבור לתרחישי הניסוי"
  },
  end: {
    title: "סיום הניסוי",
    text: "תודה על השתתפותך!"
  }
};

const state = {
  participantId: null,
  runId: null,
  storage: null,
  storageStatus: "",
  scheduleVersion: null,
  flow: [],
  questionnaires: new Map(),
  stepIndex: -1,
  frameContainer: null,
  frame: null,
  loadedScenario: null,
  logs: { pages: [], practice_trials: [], trials: [], questionnaires: [], interactions: [] }
};

const MENTOR_DEMO = true;
const warmedResources = new Set();
const storageConfiguration = Object.freeze({ mode: "local" });

const STORAGE_MESSAGES = {
  pending: "הנתונים נשמרו בדפדפן. ממתינים לאישור השמירה המרכזית.",
  synced: "התקבל אישור לשמירה המרכזית.",
  blocked: "הנתונים נשמרו בדפדפן. השמירה המרכזית דורשת בדיקה."
};

function updateStorageStatus(status) {
  state.storageStatus = STORAGE_MESSAGES[status];
  const element = document.getElementById("centralStorageStatus");
  if (element) element.textContent = state.storageStatus;
}

function assetPath(path) {
  return ASSET_BASE + path;
}

function getScenarioFilePath(step) {
  const params = new URLSearchParams({ scenario: step.trial.scenario_id });
  if (step.condition.audio_enabled) params.set("audio", step.condition.id);
  return assetPath("Scenarios/pilot/index.html?" + params);
}

function buildFlow(schedule) {
  const { conditions, practice, trials } = schedule;
  const validTrial = trial => /^SCN_\d{3}_H$/.test(trial?.scenario_id);
  const validTrials = condition => {
    const scoped = condition.trials ?? trials;
    return Array.isArray(scoped) && scoped.length === trials.length && scoped.length > 0 &&
      new Set([practice.id, ...scoped.map(trial => trial.id)]).size === scoped.length + 1 &&
      scoped.every(validTrial);
  };
  if (!schedule.schedule_version || !conditions.length || !Array.isArray(trials) || !validTrial(practice) ||
      new Set(conditions.map(({ id }) => id)).size !== conditions.length || !conditions.every(validTrials)) {
    throw new Error("Invalid pilot schedule");
  }

  const steps = PREPARATION.map(type => ({
    id: "pre:" + type,
    type,
    questionnaire: ["background", "plspq"].includes(type) ? type : null
  }));

  for (const condition of conditions) {
    const add = (key, details = {}) => steps.push({ id: condition.id + ":" + key, type: key, condition, ...details });
    add("condition_intro");
    add(practice.id, { type: "scenario", phase: "practice", trial: practice });
    add("practice_complete", { phase: "practice" });
    const conditionTrials = condition.trials ?? trials;
    conditionTrials.forEach((trial, index) => {
      const context = { phase: "experiment", trial, trialNumber: index + 1 };
      add(trial.id, { ...context, type: "scenario" });
      add(trial.id + ":post_scenario", { ...context, type: "post_scenario", questionnaire: "post_scenario" });
    });
    add("nasa_tlx", { questionnaire: "nasa_tlx" });
    add("tias", { questionnaire: "tias" });
  }

  return [...steps, { id: "end", type: "end" }];
}

function describeStep(step) {
  return {
    step_id: step.id,
    step_type: step.type,
    condition_id: step.condition?.id ?? null,
    phase: step.phase ?? null,
    trial_id: step.trial ? step.condition.id + ":" + step.trial.id : null,
    scenario_id: step.trial?.scenario_id ?? null,
    trial_number: step.trialNumber ?? null,
    questionnaire_id: step.questionnaire ?? null
  };
}

function storageKey() {
  return STORAGE_KEY_PREFIX + state.scheduleVersion + ":" + state.participantId;
}

function makeSnapshot(index, logs) {
  const step = state.flow[index];
  return {
    participant_id: state.participantId,
    run_id: state.runId,
    run_type: "synthetic",
    schedule_version: state.scheduleVersion,
    progress: {
      ...describeStep(step),
      completed_condition_ids: state.flow.slice(0, index)
        .filter(previous => previous.type === "tias")
        .map(previous => previous.condition.id),
      completed: step.type === "end"
    },
    logs
  };
}

function persistToStorage(index, logs, checkpoint = true) {
  state.storage.save(makeSnapshot(index, logs), checkpoint);
}

function enterStep(index, logs, now = Date.now(), resumedAt = null) {
  const pages = logs.pages.slice();
  const previous = pages.at(-1);
  if (previous?.exit_ts === null) {
    const end = resumedAt === null ? now : Math.min(now, resumedAt);
    pages[pages.length - 1] = {
      ...previous,
      exit_ts: Math.max(previous.enter_ts, end),
      ...(resumedAt !== null && { interrupted: true })
    };
  }
  pages.push({ ...describeStep(state.flow[index]), enter_ts: now, exit_ts: null });
  const updatedLogs = { ...logs, pages };

  try {
    persistToStorage(index, updatedLogs);
  } catch {
    window.alert("לא ניתן לשמור את ההתקדמות בדפדפן. בדקו שהאחסון המקומי זמין ונסו שוב.");
    return false;
  }
  state.stepIndex = index;
  state.logs = updatedLogs;
  render();
  return true;
}

function advance(step, now = Date.now(), details = {}) {
  if (state.flow[state.stepIndex] !== step) return;
  enterStep(state.stepIndex + 1, { ...state.logs, ...details }, now);
}

function downloadLogs() {
  const snapshot = makeSnapshot(state.stepIndex, state.logs);
  const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = state.participantId + "_pilot_log.json";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function createButton(text, type = "button") {
  const button = document.createElement("button");
  button.type = type;
  button.textContent = text;
  return button;
}

function addHeading(root, text) {
  const title = document.createElement("h1");
  title.className = "page-title";
  title.textContent = text;
  root.appendChild(title);
}

function addText(root, text, className = "page-content") {
  const paragraph = document.createElement("p");
  paragraph.className = className;
  paragraph.textContent = text;
  root.appendChild(paragraph);
  return paragraph;
}

function makeForm(root, buttonText, onSubmit) {
  const form = document.createElement("form");
  const fields = document.createElement("div");
  fields.className = "form-group";
  const buttons = document.createElement("div");
  buttons.className = "button-group";
  const submit = createButton(buttonText, "submit");
  buttons.appendChild(submit);
  form.append(fields, buttons);
  form.addEventListener("submit", event => {
    event.preventDefault();
    onSubmit();
  });
  root.appendChild(form);
  return { form, fields, submit };
}

function addField(root, id, labelText, type) {
  const label = document.createElement("label");
  label.htmlFor = id;
  label.textContent = labelText;
  const input = document.createElement("input");
  input.id = id;
  input.name = id;
  input.type = type;
  input.required = true;

  if (type === "checkbox") root.append(input, label);
  else root.append(label, input);
  return input;
}

// Warm only the next scenario and shared assets during reading/answering time.
// Browser HTTP caching handles freshness and reuse, including across iframe visits.
function warmNextScenario() {
  const next = state.flow.slice(state.stepIndex + 1).find(step => step.type === "scenario");
  if (!next || navigator.connection?.saveData) return;
  const prefix = assetPath("Scenarios/pilot/");
  const id = next.trial.scenario_id;
  const resources = ["index.html", "heatmap.css", "heatmap.js", "map-viewport.js", "score-display.js",
    "cividis.json", "vendor/maplibre-gl/dist/maplibre-gl.css",
    "vendor/maplibre-gl/dist/maplibre-gl.js", "vendor/mapbox-gl-rtl-text/dist/mapbox-gl-rtl-text.js",
    `data/${id}.json`, `data/${id}.png`];
  if (next.condition.audio_enabled) resources.push("scenario-audio.js", "audio/manifest.json");
  for (const resource of resources) {
    const url = prefix + resource;
    if (warmedResources.has(url)) continue;
    warmedResources.add(url);
    fetch(url, { priority: "low" }).then(response => {
      if (!response.ok) throw new Error("Prefetch unavailable");
      return response.arrayBuffer();
    }).catch(() => warmedResources.delete(url));
  }
}

async function startParticipant(code) {
  const response = await fetch("participants_json/PDEMO.json", { cache: "no-store" });
  if (!response.ok) throw new Error("The pilot schedule could not be loaded");
  const schedule = await response.json();
  if (schedule.participant_id !== "PDEMO") throw new Error("Invalid participant schedule");
  const flow = buildFlow(schedule);
  state.questionnaires = await loadQuestionnaires(flow);
  state.flow = flow;
  state.participantId = schedule.participant_id;
  state.scheduleVersion = schedule.schedule_version;
  const storage = createStorageSession({
    config: storageConfiguration, code, participantId: state.participantId,
    scheduleVersion: state.scheduleVersion, storageKey: storageKey(), report: updateStorageStatus
  });
  let saved;
  try {
    saved = await storage.connect();
    if (saved) {
      const index = state.flow.findIndex(step => step.id === saved.progress?.step_id);
      if (index < 0 || saved.participant_id !== state.participantId ||
          saved.schedule_version !== state.scheduleVersion ||
          !Number.isFinite(saved.saved_at) ||
          !Object.keys(state.logs).every(key => Array.isArray(saved.logs?.[key]))) {
        throw new Error("The saved checkpoint is incompatible with the pilot schedule");
      }
      state.runId = storageConfiguration.runId ?? saved.run_id ?? crypto.randomUUID();
      state.storage = storage;
      if (!saved.run_id) persistToStorage(index, saved.logs, false);
      storage.kick();
      return { saved, index };
    }
  } catch (error) {
    storage.close();
    throw error;
  }
  state.runId = storageConfiguration.runId ?? crypto.randomUUID();
  state.storage = storage;
  if (enterStep(0, state.logs)) return;
  storage.close();
  state.storage = null;
  throw new Error("The local checkpoint could not be saved.");
}

function renderLoginPage(root) {
  addHeading(root, "כניסה למערכת");
  addText(root, "להרצה המקומית השתמשו במזהה הבדיקה PDEMO.");
  const error = addText(root, "", "error");
  error.hidden = true;
  error.setAttribute("role", "alert");
  let runCode;
  const { fields, submit } = makeForm(root, "כניסה", async () => {
    if (input.value.trim().toUpperCase() !== "PDEMO") {
      error.textContent = "מזהה הבדיקה הזמין הוא PDEMO.";
      error.hidden = false;
      input.focus();
      return;
    }
    const code = runCode?.value.trim();
    if (runCode && !validRunCode(code)) {
      error.textContent = "הזינו את קוד הרצת הבדיקה.";
      error.hidden = false;
      runCode.focus();
      return;
    }

    error.hidden = true;
    submit.disabled = true;
    try {
      const result = await startParticipant(code);
      if (runCode) {
        runCode.value = "";
        runCode.disabled = true;
      }
      if (!result) return;
      const { saved, index } = result;
      input.disabled = true;
      const completed = state.flow[index].type === "end";
      const resume = createButton(completed ? "הצגת מסך הסיום" : "המשך מהנקודה האחרונה");
      resume.onclick = () => {
        if (completed) {
          state.stepIndex = index;
          state.logs = saved.logs;
          render();
        } else {
          enterStep(index, saved.logs, Date.now(), saved.saved_at);
        }
      };
      addText(fields, completed ? "הרצת הבדיקה כבר הושלמה." : "נמצאה התקדמות שמורה בדפדפן.");
      fields.appendChild(resume);
      resume.focus();
    } catch {
      error.textContent = storageConfiguration.mode === "local"
        ? "לא ניתן לפתוח את הרצת הבדיקה. בדקו שהשרת המקומי והאחסון בדפדפן זמינים."
        : "לא ניתן לפתוח את הרצת הבדיקה. בדקו את הקוד, את החיבור ואת מצב ההרצה בחלונות אחרים.";
      error.hidden = false;
    } finally {
      if (!input.disabled) submit.disabled = false;
    }
  });
  const input = addField(fields, "participantId", "מזהה משתתף", "text");
  input.placeholder = "PDEMO";
  input.autocomplete = "off";
  input.dir = "ltr";
  if (storageConfiguration.mode !== "local") {
    runCode = addField(fields, "pilotRunCode", "קוד הרצת בדיקה", "password");
    runCode.autocomplete = "off";
    runCode.dir = "ltr";
  }
  input.focus();
}

function renderConsentPage(root, step) {
  const { fields } = makeForm(root, "המשך", () => {
    const now = Date.now();
    const interaction = { interaction_type: "demo_consent_confirmed", timestamp: now, placeholder: true };
    advance(step, now, { interactions: [...state.logs.interactions, interaction] });
  });
  addField(fields, "pilotConsent", "קראתי את ההודעה ואני מאשר/ת להמשיך בהרצת הבדיקה.", "checkbox");
}

function renderVideoPage(root, step) {
  addText(root, "לתשומת לבך: צבעי התצוגה במערכת נבחרו תוך התחשבות גם במשתמשים שמתקשים להבחין בין צבעים מסוימים.");
  const wrapper = document.createElement("div");
  wrapper.className = "video-wrapper";
  const video = document.createElement("video");
  video.id = "experimentVideo";
  video.controls = true;
  video.playsInline = true;
  video.preload = "metadata";
  const status = addText(wrapper, "סרטון ההדרכה נטען…");
  status.setAttribute("role", "status");
  wrapper.appendChild(video);
  root.appendChild(wrapper);
  const { submit } = makeForm(root, "המשך לתנאי הראשון", () => {
    video.pause();
    advance(step);
    if (!video.isConnected) {
      video.removeAttribute("src");
      video.load();
    }
  });
  submit.disabled = !MENTOR_DEMO;
  video.addEventListener("ended", () => { submit.disabled = false; });

  function showVideoError() {
    status.hidden = false;
    status.textContent = "סרטון ההדרכה לא נטען. אפשר להמשיך בבדיקת הרצף.";
    submit.disabled = false;
  }

  video.addEventListener("loadedmetadata", () => { status.hidden = true; });
  video.addEventListener("error", showVideoError);
  // The browser streams the original MP4 directly and can request byte ranges.
  video.src = assetPath("Videos/Introduction.mp4");
}

function renderTrialPage(step) {
  const container = document.createElement("div");
  container.id = "scenario-iframe-container-" + step.trial.scenario_id;
  container.style.cssText = "position:fixed;inset:0;z-index:1000;background:#0b0f17;";
  const frame = document.createElement("iframe");
  frame.id = "scenario-iframe-" + step.trial.scenario_id;
  frame.title = step.phase === "practice" ? "תרחיש תרגול" : "תרחיש ניווט " + step.trialNumber;
  frame.style.cssText = "width:100%;height:100%;border:0;display:block;";
  if (step.condition.audio_enabled) {
    const received = new Set();
    frame.addEventListener("scenario-audio", ({ detail }) => {
      if (state.frame !== frame || state.flow[state.stepIndex] !== step ||
          detail?.conditionId !== step.condition.id || detail.scenarioId !== step.trial.scenario_id ||
          !detail.action.startsWith("audio_") || received.has(detail.eventId)) return;
      received.add(detail.eventId);
      recordInteraction(detail.action, {
        ...detail.metadata,
        audio_event_id: detail.eventId,
        timestamp: detail.timestamp
      });
    });
  }
  frame.src = getScenarioFilePath(step);
  container.appendChild(frame);
  state.frame = frame;
  state.frameContainer = container;
  document.body.appendChild(container);
}

function renderQuestionnairePage(root, step) {
  const definition = state.questionnaires.get(step.id);
  const { form, fields } = makeForm(root, "המשך", () => {
    if (state.flow[state.stepIndex] !== step) return;
    const answers = readAnswers();
    if (!answers) return;

    const now = Date.now();
    const context = describeStep(step);
    const answerContext = {
      participant_id: state.participantId,
      condition_id: context.condition_id,
      scenario_id: context.scenario_id,
      trial_id: context.trial_id,
      trial_number: context.trial_number,
      round_id: context.trial_id ?? context.condition_id ?? step.id,
      questionnaire_id: context.questionnaire_id,
      questionnaire_version: definition.version,
      saved_at: now
    };
    const score = scoreQuestionnaire(definition, answers);
    const entry = {
      ...context,
      ...answerContext,
      questionnaire_type: step.questionnaire,
      enter_ts: state.logs.pages.at(-1).enter_ts,
      exit_ts: now,
      answers: answers.map(answer => ({ ...answerContext, ...answer })),
      ...(score && { score })
    };
    advance(step, now, { questionnaires: [...state.logs.questionnaires, entry] });
  });
  const readAnswers = renderQuestionnaire(form, fields, definition);
}

function render() {
  const root = document.getElementById("app");
  root.replaceChildren();
  root.dir = "rtl";
  state.frameContainer?.remove();
  state.frame = null;
  state.frameContainer = null;
  state.loadedScenario = null;

  const step = state.flow[state.stepIndex];
  if (!step) {
    renderLoginPage(root);
    return;
  }
  if (step.type === "scenario") {
    renderTrialPage(step);
    return;
  }

  warmNextScenario();
  const copy = step.questionnaire ? state.questionnaires.get(step.id) :
    step.type === "condition_intro" ? step.condition : PAGE_COPY[step.type];
  addHeading(root, copy.title);
  if (copy.text) addText(root, copy.text);
  window.scrollTo(0, 0);

  if (step.type === "consent") {
    renderConsentPage(root, step);
  } else if (step.type === "training") {
    renderVideoPage(root, step);
  } else if (step.type === "end") {
    if (storageConfiguration.mode !== "local") {
      const status = addText(root, state.storageStatus || STORAGE_MESSAGES.pending);
      status.id = "centralStorageStatus";
      status.setAttribute("role", "status");
    }
    const download = createButton("הורדת לוג JSON מקומי");
    download.onclick = downloadLogs;
    root.appendChild(download);
  } else if (step.questionnaire) {
    renderQuestionnairePage(root, step);
  } else {
    const labels = { condition_intro: "התחלת התרגול", practice_complete: "התחלת הניסוי" };
    makeForm(root, labels[step.type] ?? "המשך", () => advance(step));
  }
}

window.addEventListener("message", event => {
  const step = state.flow[state.stepIndex];
  if (step?.type !== "scenario" || event.source !== state.frame?.contentWindow ||
      event.origin !== window.location.origin || event.data?.scenarioId !== step.trial.scenario_id) return;

  const { type, route, recommendedRoute, correctRoute } = event.data;
  const now = Date.now();
  const start = state.logs.pages.at(-1).enter_ts;

  if (type === "scenario_loaded") {
    if (state.loadedScenario || !ROUTES.includes(recommendedRoute) || !ROUTES.includes(correctRoute)) return;
    state.loadedScenario = { timestamp: now, readyAt: performance.now(), recommendedRoute, correctRoute };
    recordInteraction("scenario_loaded", { timestamp: now, start_ts: start });
    return;
  }

  const loaded = state.loadedScenario;
  if (type === "scenario_interaction" && loaded) {
    const { action, routeId, layer, visible, direction } = event.data;
    if (SCENARIO_INTERACTIONS.has(action)) recordInteraction(action, {
      ...(ROUTES.includes(routeId) && { route_id: routeId }),
      ...(["routes", "traffic", "toll", "comm", "parks", "all"].includes(layer) && { layer }),
      ...(typeof visible === "boolean" && { visible }),
      ...(["in", "out"].includes(direction) && { direction })
    });
    return;
  }
  if (type !== "scenario_route_selected" || !loaded || !ROUTES.includes(route)) return;

  const entry = {
    ...describeStep(step),
    participant_id: state.participantId,
    user_route: route,
    true_route: loaded.correctRoute,
    ai_route: loaded.recommendedRoute,
    rec_correct: loaded.correctRoute === loaded.recommendedRoute,
    followed_ai: route === loaded.recommendedRoute,
    chose_true_optimal: route === loaded.correctRoute,
    start_ts: start,
    loaded_ts: loaded.timestamp,
    end_ts: now,
    decision_start_ts: loaded.timestamp,
    load_time_ms: loaded.timestamp - start,
    decision_time_ms: Math.max(0, Math.round(performance.now() - loaded.readyAt))
  };
  const collection = step.phase === "practice" ? "practice_trials" : "trials";
  stopScenarioAudio();
  advance(step, now, { [collection]: [...state.logs[collection], entry] });
});

function recordInteraction(type, details = {}) {
  const step = state.flow[state.stepIndex];
  if (!step || step.type === "end") return;
  const entry = { ...details, ...describeStep(step), participant_id: state.participantId,
    interaction_type: type, timestamp: details.timestamp ?? Date.now() };
  state.logs.interactions.push(entry);
  try {
    persistToStorage(state.stepIndex, state.logs, false);
  } catch {
    // The next attempt to advance will report failure to save the checkpoint.
  }
}

function stopScenarioAudio() {
  state.frame?.dispatchEvent(new Event("scenario-audio-exit"));
}

window.addEventListener("pagehide", () => {
  stopScenarioAudio();
  document.querySelector("#experimentVideo")?.pause();
  state.storage?.close();
});
window.addEventListener("pageshow", event => {
  if (event.persisted && state.storage) window.location.reload();
});
window.addEventListener("online", () => state.storage?.kick());
document.addEventListener("visibilitychange", () => recordInteraction(document.hidden ? "tab_hidden" : "tab_visible"));
window.addEventListener("resize", () => recordInteraction("window_resize", {
  inner_w: window.innerWidth,
  inner_h: window.innerHeight
}));
document.addEventListener("DOMContentLoaded", async () => {
  try {
    render();
  } catch {
    const error = addText(document.getElementById("app"), "לא ניתן לטעון את הגדרות השמירה.", "error");
    error.setAttribute("role", "alert");
  }
});
