import { filesBack, missingCount, REATTACH, type LeftOutFile, type MissingFiles, type StagedAttachment } from '../composerDrafts';

/** What keeps a message from going out, and how the box says it beside Send. */
export interface FileHold {
  /** Which files, and in what way. Another hold has another key. */
  key: string;
  why: string;
  /** Said once somebody tried to send all the same. */
  pressed: string;
}

const files = (count: number) => (count === 1 ? '1 file' : `${count} files`);

export const isPending = ({ stage }: StagedAttachment) => stage === 'preparing' || stage === 'uploading';

/** Which files are not in the message, and why not. */
export function leftOutWords(leftOut: readonly LeftOutFile[]): string {
  return [...new Set(leftOut.map(({ why }) => why))]
    .map((reason) => `${reason} Not added: ${leftOut.filter(({ why }) => why === reason).map(({ name }) => name).join(', ')}.`)
    .join(' ');
}

/** What to do about the files that a reload lost, and how many of them are back. */
export function missingWords(missing: MissingFiles, back: number): string {
  const count = missingCount(missing);
  if (!Number.isFinite(count)) return REATTACH;
  const lost = count === 1 ? 'your file' : `your ${count} files`;
  return `Draft restored. Reattach ${lost} before sending.${back > 0 ? ` ${back} of ${count} attached.` : ''}`;
}

/**
 * The one check before a message goes out, by whatever way: every file of it has to be ready, and it goes
 * without one that was chosen for it, or that a reload lost, only once somebody said so.
 */
export function fileHold(
  items: readonly StagedAttachment[], leftOut: readonly LeftOutFile[] = [], missing?: MissingFiles,
): FileHold | null {
  const held = items.filter((item) => item.stage);
  const lost = missing ? missingCount(missing) - filesBack(items) : 0;
  if (held.length === 0 && leftOut.length === 0 && !missing) return null;
  const key = [
    ...held.map((item) => `${item.id} ${item.stage}`), ...leftOut.map(({ id }) => `${id} left out`), ...(missing ? [`${lost} missing`] : []),
  ].join('|');
  if (held.some((item) => item.stage === 'failed')) return { key, why: 'Retry or remove', pressed: 'Not sent. Retry or remove' };
  const refused = held.filter((item) => item.stage === 'refused').length;
  if (refused > 0) return { key, why: `Remove ${files(refused)}`, pressed: `Not sent. Remove ${files(refused)}` };
  if (leftOut.length > 0) return { key, why: `${files(leftOut.length)} not added`, pressed: `Not sent. ${files(leftOut.length)} not added` };
  if (held.length === 0) {
    const why = Number.isFinite(lost) ? `${files(lost)} missing` : 'Files missing';
    return { key, why, pressed: `Not sent. ${why}` };
  }
  const uploading = held.filter((item) => item.stage === 'uploading').length;
  return {
    key,
    why: uploading > 0 ? `${uploading} uploading` : held.length === 1 ? 'Preparing file' : `Preparing ${files(held.length)}`,
    pressed: held.length === 1 ? 'Wait for file' : `Wait for ${files(held.length)}`,
  };
}

/** What a screen reader hears of the files as a whole. Percentages are left out, and a failure is said by its file. */
export function filesSaid(items: readonly StagedAttachment[], sending: number): string {
  if (items.length === 0) return '';
  if (sending > 0) return `Sending ${files(sending)}`;
  const uploading = items.filter((item) => item.stage === 'uploading').length;
  if (uploading > 0) return `Uploading ${files(uploading)}`;
  const preparing = items.filter((item) => item.stage === 'preparing').length;
  if (preparing > 0) return `Preparing ${files(preparing)}`;
  return items.some((item) => item.stage) ? '' : `${files(items.length)} ready to send`;
}
