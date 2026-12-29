(() => {
  const desk = document.querySelector(".desk");
  const files = [...desk.querySelectorAll(".files a")];
  const papers = [...desk.querySelectorAll("article")];
  const read = new Set();
  const progress = desk.querySelector("#progress");
  const choices = document.querySelector(".choices");
  const result = document.querySelector("#result");
  const reset = document.querySelector(".reset");
  const outcomes = [...document.querySelectorAll(".outcome")];
  const claims = [...desk.querySelectorAll(".claims li")];
  const call = document.querySelector("#call");

  function show(index, focus) {
    desk.classList.add("active");
    read.add(index);
    files.forEach((link, i) => {
      link.toggleAttribute("data-read", read.has(i));
      if (i === index) link.setAttribute("aria-current", "step");
      else link.removeAttribute("aria-current");
      papers[i].hidden = i !== index;
    });
    progress.textContent = read.size + " / " + files.length + " opened";
    mark();
    if (focus) {
      papers[index].querySelector("h2").focus({ preventScroll: true });
      const anchor = window.matchMedia("(max-width: 740px)").matches ? papers[index] : desk;
      anchor.scrollIntoView({ block: "start" });
    }
  }

  // Red-pen each line of the draft once the file that tests it has been opened.
  function mark() {
    for (const claim of claims) {
      const checked = read.has(Number(claim.dataset.file));
      claim.toggleAttribute("data-checked", checked);
      if (claim.classList.contains("omitted")) claim.hidden = !checked;
      else claim.querySelector(".pen").hidden = !checked;
    }
  }

  function navigate(initial) {
    const index = files.findIndex(link => link.hash === location.hash);
    if (index >= 0) show(index, !initial);
    else if (initial || !location.hash) show(0, false);
    if (location.hash === "#decision" && !initial) call.focus({ preventScroll: true });
  }

  choices.hidden = false;
  choices.addEventListener("click", event => {
    const choice = event.target.closest("[data-answer]");
    if (!choice) return;
    for (const button of choices.children) button.setAttribute("aria-pressed", String(button === choice));
    let shown;
    for (const outcome of outcomes) {
      outcome.hidden = outcome.dataset.for !== choice.dataset.answer;
      if (!outcome.hidden) shown = outcome;
    }
    result.open = true;
    reset.hidden = false;
    if (shown.getBoundingClientRect().bottom > innerHeight) shown.scrollIntoView({ block: "center" });
  });

  reset.addEventListener("click", () => {
    read.clear();
    result.open = false;
    reset.hidden = true;
    for (const outcome of outcomes) outcome.hidden = true;
    for (const button of choices.children) button.setAttribute("aria-pressed", "false");
    history.replaceState(null, "", "#fr-014");
    show(0, true);
  });
  window.addEventListener("hashchange", () => navigate(false));
  navigate(true);
})();
