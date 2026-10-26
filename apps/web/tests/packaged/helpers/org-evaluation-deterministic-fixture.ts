export type DeterministicOrgEvaluationFixture = Readonly<{
  desired: string;
  wrong: string;
  originalPrompt: string;
  repairedPrompt: string;
  taskPrompt: string;
  corePermissionsJson: string;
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
    // Bug: a bare {"*":"deny"} also denies mcp_dispatch and the per-key MCP ask, so the scored root could only reach
    // the held-out read through a `task` child. Final validation requires the read in the scored root session, so
    // both arms were inconclusive and "final has not improved" every paid run. Deny everything else, including task.
    corePermissionsJson: JSON.stringify({
      '*': 'deny', task: 'deny', mcp_dispatch: 'allow', 'evaluation-heldout_read_heldout': 'allow',
    }),
  };
}
