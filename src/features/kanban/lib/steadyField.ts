/**
 * Keeps the field somebody types in where it is on screen. What stands above it changes while it is
 * open: steps come, a result gets longer, a card arrives. The area scrolls along by as much as the
 * field would have moved. Where it cannot scroll that far it gets room above or below its content,
 * which goes again as soon as that shows nowhere.
 */
const FIELDS = 'input, textarea';

/** The text field somebody types in, when it is inside `area`. */
export function fieldInUse(area: HTMLElement): HTMLElement | null {
  const field = document.activeElement;
  return field instanceof HTMLElement && field.matches(FIELDS) && area.contains(field) ? field : null;
}

const topOf = (element: HTMLElement) => element.getBoundingClientRect().top;

export class SteadyField {
  private area: HTMLElement;
  /** The one element inside the area. It draws the room as --room-above and --room-below. */
  private content: HTMLElement;
  private seat: { field: HTMLElement; top: number } | null = null;
  private above = 0;
  private below = 0;
  private stop: () => void;

  constructor(area: HTMLElement, content: HTMLElement) {
    this.area = area;
    this.content = content;
    // Parts that draw themselves anew change the height too, between a drawing of the whole and the next
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => this.hold());
    observer?.observe(content);
    area.addEventListener('focusin', this.take);
    area.addEventListener('scroll', this.scrolled, { passive: true });
    window.addEventListener('resize', this.sit);
    this.stop = () => {
      observer?.disconnect();
      area.removeEventListener('focusin', this.take);
      area.removeEventListener('scroll', this.scrolled);
      window.removeEventListener('resize', this.sit);
    };
  }

  end() {
    this.stop();
  }

  private makeRoom(above: number, below: number) {
    this.above = above;
    this.below = below;
    this.content.style.setProperty('--room-above', `${above}px`);
    this.content.style.setProperty('--room-below', `${below}px`);
  }

  /** Call it after every change of the content, before it is painted. */
  hold() {
    const { area } = this;
    const field = fieldInUse(area);
    if (!field) {
      this.seat = null;
      return;
    }
    const last = this.seat?.field === field ? this.seat.top : topOf(field);
    if (Math.abs(topOf(field) - last) >= 0.5) {
      area.scrollBy(0, topOf(field) - last);
      const short = topOf(field) - last;
      // Room above is no longer needed when the field is too low. Without it the area is as much
      // shorter as the field is higher
      if (short >= 0.5) this.makeRoom(Math.max(0, this.above - short), this.below + short);
      else if (short <= -0.5) this.makeRoom(this.above - short, this.below);
      if (Math.abs(short) >= 0.5) area.scrollBy(0, topOf(field) - last);
    }
    this.seat = { field, top: topOf(field) };
  }

  /** Where the field stands from the moment somebody goes into it, before anything is drawn anew. */
  private take = () => {
    const field = fieldInUse(this.area);
    if (field && this.seat?.field !== field) this.seat = { field, top: topOf(field) };
  };

  private scrolled = () => {
    const { area, above, below } = this;
    if (above > 0 && area.scrollTop >= above) {
      const top = area.scrollTop - above;
      this.makeRoom(0, below);
      area.scrollTop = top;
    } else if (below > 0 && area.scrollTop <= Math.max(0, area.scrollHeight - area.clientHeight - below)) {
      this.makeRoom(above, 0);
    }
    this.sit();
  };

  /** Moved by the reader, the field is where the reader wants it. */
  private sit = () => {
    if (this.seat) this.seat.top = topOf(this.seat.field);
  };
}
