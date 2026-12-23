/**
 * Keys pressed between the one that picks a card up and the moment dnd-kit listens for the next. It
 * begins only after it has drawn the drag, so on a busy machine a quick arrow would scroll the page
 * and a quick Space would leave the card in the hand. They are kept here and given to it then.
 */
export class EarlyKeys {
  private kept: KeyboardEvent[] = [];
  private keep = (event: KeyboardEvent) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    this.kept.push(event);
  };

  constructor() {
    // The key that picked the card up is on its way past the document already, so it is not heard here
    document.addEventListener('keydown', this.keep, { capture: true });
  }

  /** Stops keeping, and sends what was kept once more, in its order. */
  release() {
    document.removeEventListener('keydown', this.keep, { capture: true });
    const { kept } = this;
    this.kept = [];
    for (const event of kept) event.target?.dispatchEvent(new KeyboardEvent('keydown', event));
  }
}
