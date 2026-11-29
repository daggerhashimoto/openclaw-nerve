/** Shared test fixtures for the ask_user question dock. */

/** The prompt the lifestyle agent sent: three questions answered together. */
export function lifestyleRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: 'q-1',
    agentId: 'lifestyle',
    sessionKey: 'agent:lifestyle:main',
    runId: 'run-1',
    createdAtMs: 1_000,
    expiresAtMs: 901_000,
    status: 'pending',
    questions: [
      {
        questionId: 'use_moment',
        header: 'Use moment',
        question: 'When will you use this most?',
        options: [
          { label: 'Mornings (Recommended)', description: 'Before work' },
          { label: 'Evenings' },
        ],
      },
      {
        questionId: 'glance_job',
        header: 'Glance job',
        question: 'What should a glance tell you?',
        multiSelect: true,
        options: [
          { label: 'Weather' },
          { label: 'Calendar' },
          { label: 'Commute', value: 'commute_time' },
        ],
      },
      {
        questionId: 'tuna_identity',
        header: 'Tuna',
        question: 'Which tuna is it?',
        options: [{ label: 'Skipjack' }, { label: 'Albacore' }],
      },
    ],
    ...overrides,
  };
}
