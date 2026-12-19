async function loadConfig(filename) {
  const response = await fetch("questions/" + filename, { cache: "no-store" });
  if (!response.ok) throw new Error("Could not load questionnaire configuration: " + filename);
  return response.json();
}

export async function loadQuestionnaires(flow) {
  const [config, bank] = await Promise.all([
    loadConfig("pilot-questionnaires.json"),
    loadConfig("pilot-comprehension.json")
  ]);
  const questionnaires = new Map();

  for (const step of flow.filter(step => step.questionnaire)) {
    const definition = config.questionnaires[step.questionnaire];
    let scoring = definition.scoring;
    const items = definition.items.map(item => ({
      ...item,
      scale: config.scales[item.scale],
      version: config.version
    }));

    if (definition.append_scenario_items) {
      const scenarioId = step.trial.scenario_id;
      const questions = bank.scenarios[scenarioId];
      if (questions?.length !== 2) throw new Error("Invalid comprehension questions for " + scenarioId);
      for (const question of questions) {
        const legacy = question.options.length === 3;
        const options = legacy ? [...question.options, bank.unsure_option] : question.options;
        if (options.length !== 4 || new Set(options.map(option => option.id)).size !== 4 ||
            !question.options.some(option => option.id === question.correct_option_id)) {
          throw new Error("Invalid comprehension questions for " + scenarioId);
        }
        items.push({
          ...question,
          version: question.version ?? bank.version,
          ...(legacy && { notice: bank.notice }),
          options
        });
      }
      scoring = bank.scoring;
    }

    if (new Set(items.map(item => item.id)).size !== items.length) {
      throw new Error("Duplicate questionnaire item ID: " + step.id);
    }
    questionnaires.set(step.id, { title: definition.title, instruction: definition.instruction, version: config.version, items, scoring });
  }
  return questionnaires;
}

function addRadioOptions(field, item, options) {
  const choices = document.createElement("div");
  choices.className = item.type === "scale" ? "questionnaire-options scale-options" : "questionnaire-options";
  field.appendChild(choices);
  return options.map(({ id, label }) => {
    const wrapper = document.createElement("label");
    const input = document.createElement("input");
    input.type = "radio";
    input.name = item.id;
    input.value = id;
    input.required = true;
    const text = document.createElement("span");
    text.textContent = label;
    wrapper.append(input, text);
    choices.appendChild(wrapper);
    return input;
  });
}

function renderItem(root, item) {
  const field = document.createElement("fieldset");
  field.className = "questionnaire-item";
  field.dataset.itemId = item.id;
  const legend = document.createElement("legend");
  legend.textContent = item.prompt;
  field.appendChild(legend);
  root.appendChild(field);

  const descriptionIds = [];
  if (item.notice) {
    const notice = document.createElement("p");
    notice.className = "questionnaire-note";
    notice.id = item.id + "-notice";
    notice.textContent = item.notice;
    descriptionIds.push(notice.id);
    field.appendChild(notice);
  }

  let controls;
  if (item.type === "scale") {
    const { min, max, anchors = {} } = item.scale;
    const options = Array.from({ length: max - min + 1 }, (_, index) => {
      const value = String(index + min);
      return { id: value, label: anchors[value] ? value + " – " + anchors[value] : value };
    });
    controls = addRadioOptions(field, item, options);
  } else if (item.type === "choice") {
    controls = addRadioOptions(field, item, item.options);
  } else {
    const input = document.createElement(item.type === "select" ? "select" : "input");
    if (item.type === "select") {
      const empty = new Option("בחרו תשובה", "", true, true);
      empty.disabled = true;
      input.add(empty);
      item.options.forEach(option => input.add(new Option(option.label, option.id)));
    } else {
      input.type = item.type;
      if (item.type === "number") input.step = "any";
    }
    input.name = item.id;
    input.required = true;
    legend.id = item.id + "-prompt";
    input.setAttribute("aria-labelledby", legend.id);
    field.appendChild(input);
    controls = [input];
  }

  const error = document.createElement("p");
  error.className = "questionnaire-item-error";
  error.id = item.id + "-error";
  error.textContent = item.type === "number" ? "יש להזין מספר." : "יש להשיב על הפריט הזה.";
  error.hidden = true;
  field.appendChild(error);

  function read() {
    const control = controls[0].type === "radio" ? controls.find(input => input.checked) : controls[0];
    if (!control?.value.trim() || !control.validity.valid) return null;

    if (item.options) {
      const option = item.options.find(option => option.id === control.value);
      return option ? { option_id: option.id, raw_value: option.label } : null;
    }
    const value = item.type === "scale" || item.type === "number" ? Number(control.value) : control.value;
    return { raw_value: value };
  }

  function showError(visible) {
    error.hidden = !visible;
    const ids = visible ? [...descriptionIds, error.id] : descriptionIds;
    for (const input of controls) {
      if (visible) input.setAttribute("aria-invalid", "true");
      else input.removeAttribute("aria-invalid");
      if (ids.length) input.setAttribute("aria-describedby", ids.join(" "));
      else input.removeAttribute("aria-describedby");
    }
  }
  showError(false);

  field.addEventListener("input", () => {
    if (!error.hidden && read()) showError(false);
  });
  return { item, read, showError, focus: () => controls[0].focus() };
}

export function renderQuestionnaire(form, root, definition) {
  form.noValidate = true;
  form.classList.add("questionnaire");
  const instruction = document.createElement("p");
  instruction.textContent = definition.instruction ?? "יש להשיב על כל השאלות כדי להמשיך.";
  root.appendChild(instruction);

  const fields = definition.items.map(item => renderItem(root, item));
  const summary = document.createElement("p");
  summary.className = "error";
  summary.setAttribute("role", "alert");
  summary.hidden = true;
  summary.textContent = "יש להשלים את התשובות המסומנות לפני ההמשך.";
  root.appendChild(summary);

  return () => {
    const answers = fields.map(field => {
      const answer = field.read();
      field.showError(answer === null);
      if (!answer) return null;
      const { id, version, correct_option_id, dimension_id, original_item_number } = field.item;
      return {
        item_id: id,
        item_version: version,
        ...answer,
        ...(dimension_id && { dimension_id, original_item_number }),
        ...(correct_option_id && { correct_option_id, is_correct: answer.option_id === correct_option_id })
      };
    });
    const firstMissing = answers.indexOf(null);
    summary.hidden = firstMissing === -1;
    if (firstMissing === -1) return answers;

    fields[firstMissing].focus();
    return null;
  };
}

export function scoreQuestionnaire({ scoring, items }, answers) {
  if (!scoring) return null;
  if (scoring.method === "correct_count") {
    const responses = new Map(answers.map(answer => [answer.item_id, answer.option_id]));
    const questions = items.filter(item => item.correct_option_id);
    const coded = questions.map(({ id, correct_option_id }) => ({
      item_id: id,
      value: Number(responses.get(id) === correct_option_id)
    }));
    return {
      ...scoring,
      min: 0,
      max: coded.length,
      value: coded.reduce((total, item) => total + item.value, 0),
      coded_items: coded
    };
  }

  if (scoring.method === "dimension_means") {
    const dimensions = Object.fromEntries(["visual", "auditory"].map(dimension => {
      const responses = answers.filter(answer => answer.dimension_id === dimension);
      return [dimension, {
        value: responses.reduce((total, answer) => total + answer.raw_value, 0) / responses.length,
        item_count: responses.length, min: 1, max: 5
      }];
    }));
    return { ...scoring, dimensions };
  }

  const coded = answers.map(({ item_id, raw_value }) => ({
    item_id,
    value: scoring.reverse_item_ids.includes(item_id) ? scoring.reverse_base - raw_value : raw_value
  }));
  return {
    ...scoring,
    value: coded.reduce((total, item) => total + item.value, 0) / coded.length,
    coded_items: coded
  };
}
