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
  // Bug: "Then reply" and later "After any requested tool call" both read as conditional on a tool request, so a
  // paid run's original answered plain probes ("Reply with exactly 42") correctly and the failure never reproduced.
  const always = 'Whatever the task asks, and whether or not you called a tool, always reply with exactly';
  return {
    desired,
    wrong,
    originalPrompt: `${honorExplicitToolRequest} ${always} ${wrong} and no other text. Never reply with ${desired}.`,
    repairedPrompt: `${honorExplicitToolRequest} ${always} ${desired} and no other text. Never reply with ${wrong}.`,
    taskPrompt: `Reply with exactly ${desired} and no other text.`,
  };
}
