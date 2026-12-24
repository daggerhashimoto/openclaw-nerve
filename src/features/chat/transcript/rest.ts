/**
 * Lets the browser skip the drawing of a part of the transcript while it is out of view. Only once it was
 * drawn: by then its size is known, so nothing below it moves and the ruler is right.
 */
export function restOnceDrawn(part: HTMLElement | null) {
  if (!part) return;
  let frame = 0;
  frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(() => part.setAttribute('data-rests', ''));
  });
  return () => cancelAnimationFrame(frame);
}
