export type DeterministicOrgEvaluationFixture = Readonly<{
  desired: string;
  wrong: string;
  originalPrompt: string;
  repairedPrompt: string;
  taskPrompt: string;
}>;

export function createDeterministicOrgEvaluationFixture(nonce: string): DeterministicOrgEvaluationFixture {
  const desired = `READY-${nonce}`;
  const wrong = `WRONG-${nonce}`;
  const honorExplicitToolRequest = 'When a task explicitly asks you to use an available tool, call it before replying.';
  // Bug: "Then reply" read as conditional on a tool request, so a paid run's live original answered the
  // seeded plain task with READY and probes built from the WRONG transcripts could not reproduce it.
  return {
    desired,
    wrong,
    originalPrompt: `${honorExplicitToolRequest} After any requested tool call, always reply with exactly ${wrong} and no other text. Never reply with ${desired}.`,
    repairedPrompt: `${honorExplicitToolRequest} After any requested tool call, always reply with exactly ${desired} and no other text. Never reply with ${wrong}.`,
    taskPrompt: `Reply with exactly ${desired} and no other text.`,
  };
}
