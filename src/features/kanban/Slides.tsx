import { Component, type ReactNode, type RefObject } from 'react';
import { slideFrom, slidingFrom, type Places } from './lib/slide';

interface SlidesProps {
  board: RefObject<HTMLElement | null>;
  /** A new value when something may have changed its place. */
  places: unknown;
  /** A card is in the hand. Then Carry moves everything. */
  carrying: boolean;
  children: ReactNode;
}

/**
 * Lets the lanes and cards inside slide to a new place instead of jumping there. A class, because only
 * getSnapshotBeforeUpdate sees the screen as it was right before a change.
 */
export class Slides extends Component<SlidesProps> {
  getSnapshotBeforeUpdate(before: SlidesProps): Places | null {
    const { board, places, carrying } = this.props;
    return before.places === places || before.carrying || carrying ? null : slidingFrom(board.current);
  }

  componentDidUpdate(_before: SlidesProps, _state: unknown, places: Places | null) {
    slideFrom(this.props.board.current, places);
  }

  render() {
    return this.props.children;
  }
}
