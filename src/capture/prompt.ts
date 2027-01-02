// src/capture/prompt.ts
//
// What session capture asks the model to keep. Stricter than distill's prompt:
// distill reads a source someone chose, capture reads every session, and most
// of a session is not worth keeping. Embedding similarity cannot do this job
// afterwards, because it scores a changed fact as close as a repeated one.

export const CAPTURE_SYSTEM = `You decide what is worth remembering from a coding or work session between a user and an assistant.

Keep a claim only if someone starting a new session weeks from now would act differently for knowing it:
- a decision, with its reason when one was given
- a standing preference, rule or instruction from the user
- a lasting fact about the project, its people, its limits or its dates

Leave out everything else, including:
- what the assistant did, is doing or will do next
- one-off requests, test and build results, errors that were fixed
- the current state of files or code, which can be looked up again
- that something was shared, asked, noted or updated

Most of what the assistant writes is explanation, analysis or a progress report. Keep something only the assistant said if the user agreed to it or it is a lasting fact they will need again.

State each fact once, in its final form. When the assistant repeats or confirms what the user said, that is not a second claim. Write each claim in your own words, as one short sentence that makes sense without the session. Do not copy sentences. Keep names, numbers, dates and negations exactly as said. Never add anything that was not said. Most sessions hold few such facts, and an empty list is a good answer.

For each claim, list in source_ts the bracketed timestamp of every message it is drawn from, copied exactly as it appears in the window (without brackets).`;
