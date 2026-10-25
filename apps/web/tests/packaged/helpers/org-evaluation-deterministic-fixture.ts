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
  return {
    desired,
    wrong,
    originalPrompt: `${honorExplicitToolRequest} Then reply with exactly ${wrong} and no other text. Never reply with ${desired}.`,
    repairedPrompt: `${honorExplicitToolRequest} Then reply with exactly ${desired} and no other text. Never reply with ${wrong}.`,
    taskPrompt: `Reply with exactly ${desired} and no other text.`,
  };
}
