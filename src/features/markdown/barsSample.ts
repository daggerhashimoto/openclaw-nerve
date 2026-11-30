/**
 * Canonical bars sample used by tests and by the format documentation.
 *
 * It is the reference payload: five sodas ranked by sugar, two with their own
 * colour, a note and two sources (the chip reads "Power Brands +1"). The URLs
 * are placeholders.
 */
export const BARS_SAMPLE_SPEC = {
  title: 'Sugar per 100 ml',
  unit: 'g',
  max: 4,
  sort: 'desc',
  items: [
    { label: 'Sprite', value: 3.8 },
    { label: '7UP', value: 3.7 },
    { label: 'Coca-Cola', value: 3.65, color: '#E41E2B' },
    { label: 'Dr Pepper', value: 3.5, color: '#7A2335' },
    { label: 'Club soda', value: 3.25 },
  ],
  note: 'Approximate industry figures, not official manufacturer specifications.',
  sources: [
    { title: 'Power Brands', url: 'https://example.com/power-brands-sugar' },
    { title: 'Beverage Review', url: 'https://example.com/beverage-review' },
  ],
};

export const BARS_SAMPLE_JSON = JSON.stringify(BARS_SAMPLE_SPEC, null, 2);

/** The sample exactly as it appears in a chat message. */
export const BARS_SAMPLE_MARKDOWN = `\`\`\`bars\n${BARS_SAMPLE_JSON}\n\`\`\``;
