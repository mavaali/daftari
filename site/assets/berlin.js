(() => {
  const desk = document.querySelector(".desk");
  const files = [...desk.querySelectorAll(".files a")];
  const papers = [...desk.querySelectorAll("article")];
  const read = new Set();
  const progress = desk.querySelector("#progress");
  const choices = document.querySelector(".choices");
  const result = document.querySelector("#result");
  const reset = document.querySelector(".reset");
  const feedback = document.querySelector("#feedback");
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
    if (focus) {
      papers[index].querySelector("h2").focus({ preventScroll: true });
      const anchor = window.matchMedia("(max-width: 740px)").matches ? papers[index] : desk;
      anchor.scrollIntoView({ block: "start" });
    }
  }

  function navigate(initial) {
    const index = files.findIndex(link => link.hash === location.hash);
    if (index >= 0) show(index, !initial);
    else if (initial || !location.hash) show(0, false);
    if (location.hash === "#decision" && !initial) call.focus({ preventScroll: true });
  }

  const responses = {
    send: "The go order only authorized planning. FR-027 stops the operation, regardless of NIGHTINGALE’s grade.",
    plant: "You stopped the crossing, but the chief’s order says nothing conclusive about AMBER’s identity.",
    hold: "That’s supported. You separated the chief’s order from the two conflicting claims."
  };
  choices.hidden = false;
  choices.addEventListener("click", event => {
    const choice = event.target.closest("[data-answer]");
    if (!choice) return;
    for (const button of choices.children) button.setAttribute("aria-pressed", String(button === choice));
    feedback.textContent = responses[choice.dataset.answer];
    result.open = true;
    reset.hidden = false;
    if (feedback.getBoundingClientRect().bottom > innerHeight) feedback.scrollIntoView({ block: "center" });
  });

  reset.addEventListener("click", () => {
    read.clear();
    result.open = false;
    reset.hidden = true;
    feedback.textContent = "";
    for (const button of choices.children) button.setAttribute("aria-pressed", "false");
    history.replaceState(null, "", "#fr-014");
    show(0, true);
  });
  window.addEventListener("hashchange", () => navigate(false));
  navigate(true);
})();
